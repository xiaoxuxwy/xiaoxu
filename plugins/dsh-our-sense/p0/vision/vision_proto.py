# -*- coding: utf-8 -*-
"""「观听·见微」P0 公开视觉轻轨原型（可跑、可测、无私有字段）。

验证 docs/av-sense-design.md §3 / §4.1：
  - PTS 探测：ffprobe format/stream start_time + packet=pts_time,flags（不扫 -show_frames）
    t_media = stream_pts - fmt_start；记录 stream_meta.{fmt_start_s,a_start_s,v_start_s}
  - 对齐度量：视觉白闪帧 PTS vs 音频能量峰值时刻 → residual_ms
    >150 minor_drift / >300 alignment_suspect（严格大于；正 = 音频滞后于视觉）
  - 镜头切分：PySceneDetect ContentDetector（失败回退 OpenCV 直方图+帧差）
  - 关键帧：每镜头 mid 帧（避开白闪帧），不每帧都看
  - 画质标记：Laplacian 方差、亮度、分辨率
  - OCR：RapidOCR-ONNXRuntime 只跑关键帧
  - 输出：§3.3 公开 sense_timeline.json 子集（无 private/faces/expressions/facial_cues）

命令行：
  py -X utf8 vision_proto.py suite [--fixtures DIR] [--out DIR] [--no-ocr]
  py -X utf8 vision_proto.py video <video> --out <dir> [--source auto|synthetic]
  py -X utf8 vision_proto.py selftest [--runs DIR]

可作为模块导入：
  from vision_proto import (
      probe_format_and_streams, probe_packet_pts, audio_energy_peak,
      classify_alignment, compute_alignment, detect_flash_frames,
      extract_frame_metrics, detect_shots, select_keyframes, extract_keyframe_images,
      get_ocr_engine, run_ocr_on_keyframes, assess_quality, process_video, run_suite,
  )
"""
from __future__ import annotations

import argparse
import bisect
import importlib.metadata
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np

try:
    import cv2
except Exception as exc:  # pragma: no cover
    raise SystemExit("需要 opencv-python（系统 Python 已有 cv2）：%s" % exc)

_PKG_ROOT = Path(__file__).resolve().parents[2]          # 包根（p0/vision -> p0 -> 包根）
_WORKSPACE = _PKG_ROOT.parents[1]                       # 包根上两级（兼容旧布局：tools/our-sense -> 工作区根）


def _env_path(name):
    v = os.environ.get(name, "").strip()
    return os.path.normpath(v) if v else None


def _exe_name(name):
    return name + (".exe" if os.name == "nt" else "")


def _resolve_bin(name, env_name):
    """env 优先 -> PATH -> <workspace>\\tools\\bin -> <包根>\\bin（都不存在时返回旧布局候选）。"""
    v = _env_path(env_name)
    if v and os.path.isfile(v):
        return v
    w = shutil.which(name)
    if w:
        return w
    for cand in (
        os.path.join(str(_WORKSPACE), "tools", "bin", _exe_name(name)),
        os.path.join(str(_PKG_ROOT), "bin", _exe_name(name)),
    ):
        if os.path.isfile(cand):
            return cand
    return os.path.join(str(_WORKSPACE), "tools", "bin", _exe_name(name))


def _tmp_root():
    v = _env_path("SENSE_TMP_DIR")
    if v:
        return v
    for cand in (os.path.join(str(_WORKSPACE), "tmp"), os.path.join(str(_PKG_ROOT), "tmp")):
        if os.path.isdir(cand):
            return cand
    return tempfile.gettempdir()


FFMPEG = _resolve_bin("ffmpeg", "SENSE_FFMPEG")
FFPROBE = _resolve_bin("ffprobe", "SENSE_FFPROBE")
PYLIB = os.path.join(str(_PKG_ROOT), "p0", "pylib")

DEFAULT_FIXTURES = _env_path("SENSE_FIXTURES_DIR") or os.path.join(_tmp_root(), "vision_fixtures")
DEFAULT_RUNS = _env_path("SENSE_RUNS_DIR") or os.path.join(_tmp_root(), "vision_runs")

SCHEMA_VERSION = "0.7"
SENSE_VERSION = "0.7"
ADDON_API_VERSION = "1"
AUDIO_SIDECAR = "dsh-our-ear 0.2.4"

# §4.6 通用物体轨迹：yolox_nano 首选（P0 实测），2 fps 采样；把 packet PTS 传给 objects_proto
# （VFR 用真实 PTS；核对通过才采用。旧值 skipped_vfr 仅保留给旧 timeline 兼容，不再产出）
OBJECTS_MODEL = "yolox_nano"
OBJECTS_SAMPLE_FPS = 2.0
OBJECTS_PROTO_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "objects", "objects_proto.py")
OBJECTS_STATUS_VALUES = ("ok", "disabled", "skipped_vfr", "skipped_time_mismatch", "error")

# 懒加载的 objects 原型模块（按包根相对路径加载，不放进 sys.path 前段）
_OBJECTS_PROTO = None


def load_objects_proto():
    """按路径加载 p0/objects/objects_proto.py；它自己会把 p0/objects 放进 sys.path。"""
    global _OBJECTS_PROTO
    if _OBJECTS_PROTO is not None:
        return _OBJECTS_PROTO
    p = os.path.normpath(OBJECTS_PROTO_PATH)
    if not os.path.isfile(p):
        raise RuntimeError("objects_proto 不存在：%s" % p)
    spec = importlib.util.spec_from_file_location("our_sense_objects_proto", p)
    if spec is None or spec.loader is None:
        raise RuntimeError("无法加载 objects_proto：%s" % p)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    try:
        spec.loader.exec_module(mod)
    except Exception:
        sys.modules.pop(spec.name, None)
        raise
    _OBJECTS_PROTO = mod
    return mod


# --------------------------------------------------------------------------- #
# 小工具
# --------------------------------------------------------------------------- #
def _elapsed_ms(t0: float) -> float:
    return round((time.perf_counter() - t0) * 1000.0, 1)


def _r3(v: float) -> float:
    return round(float(v), 3)


def _jsonable(obj: Any) -> Any:
    if isinstance(obj, np.floating):
        return float(obj)
    if isinstance(obj, np.integer):
        return int(obj)
    if isinstance(obj, np.ndarray):
        return obj.tolist()
    if isinstance(obj, (list, tuple)):
        return [_jsonable(x) for x in obj]
    if isinstance(obj, dict):
        return {str(k): _jsonable(v) for k, v in obj.items()}
    return obj


def _ensure_pylib() -> None:
    if PYLIB not in sys.path:
        sys.path.append(PYLIB)  # 放最后：系统 numpy/cv2 优先


# --------------------------------------------------------------------------- #
# 1. PTS 探测
# --------------------------------------------------------------------------- #
def probe_format_and_streams(video: str) -> dict:
    """一次 ffprobe 拿 format/stream 的 start_time/duration 与视频基础信息。"""
    cmd = [
        FFPROBE, "-v", "error",
        "-show_entries",
        "format=start_time,duration:stream=codec_type,start_time,width,height,"
        "avg_frame_rate,r_frame_rate,nb_frames,duration,codec_name,sample_rate,channels",
        "-of", "json", str(video),
    ]
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if p.returncode != 0:
        raise RuntimeError("ffprobe format/stream failed: " + (p.stderr or "")[-600:])
    j = json.loads(p.stdout or "{}")
    streams = j.get("streams", []) or []
    fmt = j.get("format", {}) or {}

    def _f(x, default=0.0):
        try:
            return float(x)
        except (TypeError, ValueError):
            return default

    v = next((s for s in streams if s.get("codec_type") == "video"), {}) or {}
    a = next((s for s in streams if s.get("codec_type") == "audio"), {}) or {}
    fmt_start = _f(fmt.get("start_time"))
    return {
        "fmt_start_s": fmt_start,
        "fmt_duration_s": _f(fmt.get("duration")),
        "a_start_s": _f(a.get("start_time")) if a else fmt_start,
        "v_start_s": _f(v.get("start_time")) if v else fmt_start,
        "video": {
            "codec_name": v.get("codec_name"),
            "width": int(v.get("width") or 0),
            "height": int(v.get("height") or 0),
            "avg_frame_rate": v.get("avg_frame_rate"),
            "r_frame_rate": v.get("r_frame_rate"),
            "nb_frames": int(v["nb_frames"]) if str(v.get("nb_frames", "")).isdigit() else None,
            "duration_s": _f(v.get("duration")),
        },
        "audio": {
            "codec_name": a.get("codec_name"),
            "sample_rate": int(a["sample_rate"]) if str(a.get("sample_rate", "")).isdigit() else None,
            "channels": int(a["channels"]) if str(a.get("channels", "")).isdigit() else None,
            "duration_s": _f(a.get("duration")),
        },
        "has_video": bool(v),
        "has_audio": bool(a),
    }


def probe_packet_pts(video: str, fmt_start_s: float = 0.0) -> dict:
    """用 packet 头拿每帧显示 PTS（不打 -show_frames、不解码整片）。

    ffprobe -select_streams v:0 -show_entries packet=pts_time,flags -of csv=p=0
    返回按显示时间升序的媒体时间（已减 fmt_start）；flags 含 'K' 的为关键包。
    """
    cmd = [
        FFPROBE, "-v", "error", "-select_streams", "v:0",
        "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", str(video),
    ]
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if p.returncode != 0:
        raise RuntimeError("ffprobe packet failed: " + (p.stderr or "")[-600:])
    rows: list[tuple[float, str]] = []
    n_no_pts = 0
    for line in p.stdout.splitlines():
        s = line.strip()
        if not s:
            continue
        parts = [x.strip() for x in s.split(",")]
        if len(parts) < 2:
            continue
        try:
            pts = float(parts[0])
        except ValueError:
            n_no_pts += 1
            continue
        rows.append((pts, parts[1]))
    # 显示顺序 = PTS 升序（对 B 帧视频，packet 是解码顺序，这里按显示 PTS 排序，
    # 与解码器输出帧顺序一致；每 packet 一帧的视频成立）
    rows.sort(key=lambda r: r[0])
    pts_media = [round(r[0] - fmt_start_s, 6) for r in rows]
    key_pts = [round(r[0] - fmt_start_s, 6) for r in rows if "K" in r[1]]
    return {
        "pts_media_s": pts_media,
        "keyframe_pts_media_s": key_pts,
        "n_packets": len(rows),
        "n_no_pts": n_no_pts,
    }


# --------------------------------------------------------------------------- #
# 2. 对齐：白闪帧 PTS vs 音频能量峰值
# --------------------------------------------------------------------------- #
def classify_alignment(residual_ms: float) -> str:
    """对齐判档：|residual| > 300 → alignment_suspect；> 150 → minor_drift；否则 ok。

    严格大于（恰好 300.0 仍为 minor_drift）。与设计 §3.2 一致。
    """
    a = abs(float(residual_ms))
    if a > 300.0:
        return "alignment_suspect"
    if a > 150.0:
        return "minor_drift"
    return "ok"


def compute_alignment(flash_media_t: float, audio_peak_media_t: float,
                      source: str = "auto") -> dict:
    """由实测的视觉白闪时刻与音频能量峰值时刻算 alignment_check。

    residual_ms = (audio_peak_media_t - flash_media_t) * 1000，正 = 音频滞后。
    offset_estimate = residual_ms / 1000（秒，正 = 音频滞后）。
    event_lag_ms 记录这次实测的时差（= residual_ms）；离线媒体没有连续时钟斜率，
    clock_drift_ms = 0.0（见 REPORT.md 口径说明）。
    """
    residual_ms = (float(audio_peak_media_t) - float(flash_media_t)) * 1000.0
    return {
        "state": classify_alignment(residual_ms),
        "offset_estimate": _r3(residual_ms / 1000.0),
        "residual_ms": round(residual_ms, 1),
        "clock_drift_ms": 0.0,
        "event_lag_ms": round(residual_ms, 1),
        "source": source,
        "measured": True,
    }


def decode_audio_f32(video: str, sr: int = 16000) -> np.ndarray:
    """ffmpeg 解码音轨为单声道 float32（16 kHz）样本；解码输出从音频流起点起算。"""
    cmd = [
        FFMPEG, "-v", "error", "-i", str(video), "-vn",
        "-ac", "1", "-ar", str(sr), "-f", "f32le", "pipe:1",
    ]
    p = subprocess.run(cmd, capture_output=True)
    if p.returncode != 0:
        raise RuntimeError("ffmpeg audio decode failed: " + p.stderr.decode("utf-8", "replace")[-600:])
    if not p.stdout:
        return np.zeros(0, dtype=np.float64)
    return np.frombuffer(p.stdout, dtype="<f4").astype(np.float64)


def audio_energy_peak(x: np.ndarray, sr: int = 16000, hop_ms: float = 5.0,
                      win_ms: float = 20.0) -> dict:
    """短时 RMS 包络的峰值时刻（秒，相对音频流起点；窗口中心）。

    返回 peak_t_stream_s / peak_rms / silent / n_samples。
    """
    if x is None or len(x) == 0:
        return {"peak_t_stream_s": None, "peak_rms": 0.0, "silent": True, "n_samples": 0}
    w = max(1, int(round(sr * win_ms / 1000.0)))
    h = max(1, int(round(sr * hop_ms / 1000.0)))
    if len(x) < w:
        rms = float(np.sqrt(np.mean(x ** 2)))
        return {"peak_t_stream_s": len(x) / (2.0 * sr), "peak_rms": rms, "silent": rms < 1e-4,
                "n_samples": len(x)}
    sq = x.astype(np.float64) ** 2
    cs = np.concatenate(([0.0], np.cumsum(sq)))
    starts = np.arange(0, len(x) - w + 1, h)
    rms = np.sqrt(np.maximum((cs[starts + w] - cs[starts]) / w, 0.0))
    k = int(np.argmax(rms))
    peak_rms = float(rms[k])
    peak_t = (float(starts[k]) + w / 2.0) / sr
    return {"peak_t_stream_s": float(peak_t), "peak_rms": peak_rms,
            "silent": peak_rms < 1e-4, "n_samples": len(x)}


# --------------------------------------------------------------------------- #
# 3. 逐帧画质指标 + 白闪帧检测
# --------------------------------------------------------------------------- #
def extract_frame_metrics(video: str) -> dict:
    """cv2 顺序解码全片一遍：每帧灰度均值（亮度）+ Laplacian 方差（清晰度）。"""
    cap = cv2.VideoCapture(str(video))
    if not cap.isOpened():
        raise RuntimeError("cv2 打不开视频: " + str(video))
    mean_luma: list[float] = []
    lap_var: list[float] = []
    width = height = 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        if height == 0:
            height, width = frame.shape[:2]
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        mean_luma.append(float(gray.mean()))
        lap_var.append(float(cv2.Laplacian(gray, cv2.CV_32F).var()))
    cap.release()
    return {"mean_luma": mean_luma, "lap_var": lap_var,
            "width": int(width), "height": int(height), "n_frames": len(mean_luma)}


def detect_flash_frames(pts_media_s: list[float], mean_luma: list[float],
                        abs_threshold: float = 200.0,
                        delta_over_median: float = 60.0) -> list[dict]:
    """白闪帧检测：整帧平均亮度 ≥ max(200, 中位数+60)。

    合成夹具为整帧纯白；真实视频的白闪/强光需另行标定（见 REPORT 限制）。
    """
    arr = np.asarray(mean_luma, dtype=float)
    if arr.size == 0:
        return []
    base = float(np.median(arr))
    thr = max(float(abs_threshold), base + float(delta_over_median))
    out: list[dict] = []
    for i, v in enumerate(arr):
        if i < len(pts_media_s) and float(v) >= thr:
            out.append({"frame_index": i, "t": _r3(pts_media_s[i]), "luma": round(float(v), 2)})
    return out


# --------------------------------------------------------------------------- #
# 4. 镜头切分
# --------------------------------------------------------------------------- #
def _scene_score(stats, frame_idx: int) -> float:
    try:
        v = stats.get_metrics(frame_idx, ["content_val"])[0]
        return float(v) if v is not None else 0.0
    except Exception:
        return 0.0


def _shots_from_cuts(cuts: list[int], pts_media: list[float], duration_s: float,
                     score_at=None):
    """由「真实帧索引」切点构造 shots。score_at(idx) 返回该帧的切分分数。"""
    n = len(pts_media)
    bounds = sorted(set(cuts)) + [n]
    shots: list[dict] = []
    internals: list[dict] = []
    for k in range(len(bounds) - 1):
        s, e = bounds[k], bounds[k + 1]
        if e <= s:
            continue
        t0 = _r3(pts_media[s])
        t1 = _r3(pts_media[e]) if e < n else _r3(duration_s)
        sc = 0.0
        if k > 0 and score_at is not None:
            sc = round(float(score_at(s)), 4)
        shots.append({"t0": t0, "t1": t1, "score": sc})
        internals.append({"start_idx": s, "end_idx_excl": e, "t0": t0, "t1": t1})
    return shots, internals


def _frame_index_for_seconds(pts_media: list[float], sec: float) -> tuple[int, float]:
    """在真实 packet PTS 序列里找离 sec 最近的帧索引，返回 (idx, abs_diff)。二分（pts 升序）。"""
    n = len(pts_media)
    if n == 0:
        return 0, float("inf")
    i = bisect.bisect_left(pts_media, sec)
    if i <= 0:
        return 0, abs(float(pts_media[0]) - sec)
    if i >= n:
        return n - 1, abs(float(pts_media[-1]) - sec)
    a, b = i - 1, i
    da = abs(float(pts_media[a]) - sec)
    db = abs(float(pts_media[b]) - sec)
    if da <= db:
        # 同距取最早帧（与线性扫描 d < best_d 一致；pts 可能有重复值）
        while a > 0 and pts_media[a - 1] == pts_media[a]:
            a -= 1
        return a, da
    return b, db


def _new_content_detector(threshold: float = 27.0, min_scene_len: int = 8,
                          pts_media=None, meta=None):
    """为一条视频新建有状态的 ContentDetector（跨片必须新建；单线程顺序喂）。

    CFR：min_scene_len 用帧数（int，同原参数）；VFR：换算成真实秒（min_scene_len/avg_fps），
    避免 FlashFilter(merge) 用 avg fps 假帧号比较；timecode 始终用真实 packet PTS 秒。
    返回 (det, fps)。
    """
    _ensure_pylib()
    from scenedetect import ContentDetector
    v = ((meta or {}).get("video") or {})
    fps = _fps_value(v.get("avg_frame_rate")) or 25.0
    msl: int | float = int(min_scene_len)
    if pts_media:
        is_cfr = True
        try:
            if meta:
                is_cfr, _, _ = classify_timebase(list(pts_media), meta)
            else:
                # 独立入口无 meta：按 PTS 间隔均匀性兜底判 VFR（口径同 classify_timebase）
                p = [float(x) for x in pts_media]
                if len(p) >= 2:
                    diffs = [p[i + 1] - p[i] for i in range(len(p) - 1)]
                    s = sorted(diffs)
                    med = s[len(s) // 2]
                    is_cfr = med > 0 and max(abs(d - med) for d in diffs) <= max(0.002, 0.05 * med)
        except Exception:
            is_cfr = True
        if not is_cfr:
            msl = float(min_scene_len) / float(fps)
    det = ContentDetector(threshold=float(threshold), min_scene_len=msl)
    return det, float(fps)


def _finalize_scenedetect_cuts(pts_media: list[float], flash_frame_indices, duration_s: float,
                               raw_cut_seconds: list[float], scores_by_idx: list[float],
                               threshold: float = 27.0, min_scene_len: int = 8,
                               scenedetect_version: str = "unknown"):
    """ContentDetector 原始切点（真实秒）→ 帧索引 → flash 过滤 → shots / internals / info。

    切点帧的分数取该帧自身的逐帧 _frame_score（scores_by_idx[cut_frame]）；FlashFilter(MERGE)
    吐出切点时当前帧不一定是切点帧。
    """
    n = len(pts_media)
    flash_set = set(int(i) for i in flash_frame_indices)
    raw_seconds = sorted(set(round(float(s), 3) for s in raw_cut_seconds))
    if not raw_seconds or raw_seconds[0] > 1e-6:
        raw_seconds = [0.0] + raw_seconds   # scene_list 首场景起点 0.0（等价旧 raw_cut_seconds）
    raw_cuts: list[int] = []
    unmapped: list[float] = []
    for sec in raw_seconds:
        if sec <= 1e-6:
            raw_cuts.append(0)
            continue
        idx, diff = _frame_index_for_seconds(pts_media, sec)
        if diff > 0.06:  # 离任何真实帧 PTS 都超过 60 ms → 不采用
            unmapped.append(round(sec, 3))
            continue
        raw_cuts.append(int(idx))
    raw_cuts = sorted(set(raw_cuts))

    def _score_at(idx: int) -> float:
        if 0 <= idx < len(scores_by_idx):
            v = scores_by_idx[idx]
            return float(v) if v is not None else 0.0
        return 0.0

    def _is_flash_cut(c: int) -> bool:
        return c > 0 and (c in flash_set or (c - 1) in flash_set)

    dropped = [c for c in raw_cuts if _is_flash_cut(c)]
    cuts = [c for c in raw_cuts if not _is_flash_cut(c)]
    if not cuts or cuts[0] != 0:
        cuts = [0] + cuts
    cuts = sorted(set(c for c in cuts if 0 <= c < n))
    shots, internals = _shots_from_cuts(cuts, pts_media, duration_s, score_at=_score_at)
    info = {
        "backend": "scenedetect",
        "scenedetect_version": scenedetect_version,
        "threshold": float(threshold),
        "min_scene_len_frames": int(min_scene_len),
        "raw_cut_seconds": raw_seconds,
        "raw_cut_frames": raw_cuts,
        "unmapped_cut_seconds": unmapped,
        "dropped_flash_cut_frames": dropped,
        "cut_frames": cuts,
        "cut_seconds": [round(float(pts_media[c]), 3) for c in cuts],
        "content_val_at_cut": {str(c): round(_score_at(c), 3) for c in cuts if c > 0},
        "time_mapping": "real packet PTS seconds as ContentDetector timecode -> cut frame index (VFR safe)",
    }
    return shots, internals, info


def detect_shots_scenedetect(video: str, pts_media: list[float], flash_frame_indices,
                             duration_s: float, threshold: float = 27.0,
                             min_scene_len: int = 8, meta: dict | None = None):
    """独立入口：cv2 顺序解码 + ContentDetector 直接喂帧（与单遍主路径同一套逻辑）。

    - 缩图复刻 SceneManager auto_downscale（INTER_LINEAR，256 宽基准），不挂 StatsManager；
    - timecode 用真实 packet PTS 秒（pts_media_s），不用 FrameTimecode(idx, fps) 假帧号；
    - 逐帧存 _frame_score → 切点分数取 scores[cut_frame]；末尾 post_process；
    - 白闪后处理：切点帧或前一帧是白闪 → 丢弃（与旧版一致）。
    """
    _ensure_pylib()
    from scenedetect import FrameTimecode
    from scenedetect.scene_manager import compute_downscale_factor
    det, fps = _new_content_detector(threshold, min_scene_len, pts_media, meta)
    cap = cv2.VideoCapture(str(video))
    if not cap.isOpened():
        raise RuntimeError("cv2 打不开视频: " + str(video))
    scores: list[float] = []
    raw_cut_seconds: list[float] = []
    sw = sh = 0
    idx = 0
    last_tc = None
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            if idx >= len(pts_media):
                raise RuntimeError("pts_media 长度不足：解码到第 %d 帧但 pts 只有 %d 条" % (idx, len(pts_media)))
            if sh == 0:
                h, w = frame.shape[:2]
                ds = compute_downscale_factor(max(w, h))
                sw, sh = max(1, round(w / ds)), max(1, round(h / ds))
            small = cv2.resize(frame, (sw, sh), interpolation=cv2.INTER_LINEAR)
            tc = FrameTimecode(float(pts_media[idx]), fps)
            cuts_tc = det.process_frame(tc, small)
            sc = det._frame_score
            scores.append(float(sc) if sc is not None else 0.0)
            for c in cuts_tc:
                raw_cut_seconds.append(round(float(c.seconds), 3))
            last_tc = tc
            idx += 1
        if last_tc is not None:
            for c in det.post_process(last_tc):
                raw_cut_seconds.append(round(float(c.seconds), 3))
    finally:
        cap.release()
    return _finalize_scenedetect_cuts(
        pts_media, flash_frame_indices, duration_s, raw_cut_seconds, scores,
        threshold=threshold, min_scene_len=min_scene_len,
        scenedetect_version=_pkg_version("scenedetect"))


def detect_shots_cv2(video: str, pts_media: list[float], flash_frame_indices,
                     duration_s: float, threshold: float = 0.22,
                     min_len_frames: int = 4):
    """OpenCV 回退：缩略图 HSV 直方图 Bhattacharyya + 灰度帧差，合并成切点。"""
    cap = cv2.VideoCapture(str(video))
    if not cap.isOpened():
        raise RuntimeError("cv2 打不开视频: " + str(video))
    scores: list[float] = []
    prev_hist = None
    prev_gray = None
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        small = cv2.resize(frame, (64, 36), interpolation=cv2.INTER_AREA)
        hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
        hist = cv2.calcHist([hsv], [0, 1], None, [16, 8], [0, 180, 0, 256]).flatten()
        hist = hist / (float(hist.sum()) + 1e-9)
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY).astype(np.float32)
        if prev_hist is None:
            scores.append(0.0)
        else:
            hd = float(cv2.compareHist(prev_hist, hist, cv2.HISTCMP_BHATTACHARYYA))
            mad = float(np.mean(np.abs(gray - prev_gray))) / 255.0
            scores.append(0.65 * hd + 1.2 * mad)
        prev_hist, prev_gray = hist, gray
    cap.release()
    n = min(len(scores), len(pts_media))
    flash_set = set(int(i) for i in flash_frame_indices)
    cuts = [0]
    last = 0
    for i in range(1, n):
        if scores[i] < threshold:
            continue
        if i - last < min_len_frames:
            continue
        if i in flash_set or (i - 1) in flash_set:  # 不把白闪当作内容切换
            continue
        cuts.append(i)
        last = i
    shots, internals = _shots_from_cuts(cuts, pts_media[:n], duration_s,
                                        score_at=lambda i: scores[i])
    info = {"backend": "opencv", "threshold": float(threshold),
            "min_len_frames": int(min_len_frames), "cut_frames": cuts,
            "scores_round": [round(s, 4) for s in scores]}
    return shots, internals, info


def detect_shots(video: str, pts_media: list[float], flash_frame_indices,
                 duration_s: float, shot_detector: str = "auto", meta: dict | None = None):
    """按 shot_detector 选后端：auto=先 PySceneDetect，失败回退 OpenCV。"""
    if shot_detector not in ("auto", "scenedetect", "cv2"):
        raise ValueError("shot_detector 只能是 auto|scenedetect|cv2")
    if shot_detector in ("auto", "scenedetect"):
        try:
            return detect_shots_scenedetect(video, pts_media, flash_frame_indices, duration_s, meta=meta)
        except Exception as exc:
            if shot_detector == "scenedetect":
                raise
            shots, internals, info = detect_shots_cv2(
                video, pts_media, flash_frame_indices, duration_s)
            info["scenedetect_error"] = f"{type(exc).__name__}: {exc}"
            return shots, internals, info
    return detect_shots_cv2(video, pts_media, flash_frame_indices, duration_s)


def single_pass_decode(video: str, pts_media: list[float], meta: dict | None = None, *,
                       threshold: float = 27.0, min_scene_len: int = 8,
                       run_objects: bool = True, objects_model: str = OBJECTS_MODEL,
                       objects_sample_fps: float = OBJECTS_SAMPLE_FPS,
                       shot_detector: str = "auto", progress_cb=None,
                       keyframe_out_dir=None) -> dict:
    """单次顺序解码：同一条 cv2 帧流上同时完成
      (a) 帧特征：全分辨率 BGR2GRAY → mean、Laplacian(CV_32F).var()（公式同 extract_frame_metrics）
      (b) 镜头切分：ContentDetector 直接喂缩图（auto_downscale → 256×144 INTER_LINEAR），
          timecode 用真实 packet PTS 秒；同实例单线程顺序、跨片新建；末尾 post_process；
          切点分数取该切点帧自身的逐帧 _frame_score（scores[cut_frame]）
      (c) objects：同一循环按采样 stride 喂帧给 ObjectsSession（检测+跟踪），不再二次打开视频
      (d) keyframes（仅当 keyframe_out_dir 传入）：同一帧流里用 InlineKeyframeCollector 收 mid 帧，
          不再二次解码整片；白闪闪避所需的最终 flash 集合在全片结束后才知，由 resolve 阶段取值

    进度：循环开始对 demux / shots / objects 都发 done=0（running），循环中按真实帧进度推进
    （total=总帧数，最后一条留给调用方 finalize/校验后的 done 语义文案）。
    错误：帧特征失败直接抛 RuntimeError("stage=demux: ...")；镜头/objects 失败记
    shot_error / objects_error（带 stage= 与原因，不静默吞），由调用方决定回退或标 status。
    """
    t_pass0 = time.perf_counter()
    pts = [float(x) for x in (pts_media or [])]
    mean_luma: list[float] = []
    lap_var: list[float] = []
    width = height = 0
    t_read = t_feat = t_shot = t_objects = 0.0
    sw = sh = 0
    raw_cut_seconds: list[float] = []
    det_scores: list[float] = []
    objects_res = None
    objects_error = None
    shots_error = None
    det = None
    det_fps = 25.0
    sc_version = "unknown"
    last_tc = None
    obj_session = None
    shot_setup_ms = obj_setup_ms = 0.0
    use_scene = shot_detector in ("auto", "scenedetect")
    kfx = None
    if keyframe_out_dir is not None and use_scene:
        kfx = InlineKeyframeCollector(keyframe_out_dir, pts, mean_luma)

    def _prog(stage, done, tot, detail=""):
        if progress_cb is not None:
            progress_cb(stage, done, tot, detail)

    cap = cv2.VideoCapture(str(video))
    if not cap.isOpened():
        raise RuntimeError("stage=demux: cv2 打不开视频: " + str(video))
    try:
        try:
            cap_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        except Exception:
            cap_frames = 0
        frame_total = len(pts) if pts else cap_frames
        total = max(1, int(frame_total))
        step = max(1, total // 200)   # 节流：~200 次进度上报/片

        # 三条并行线都进入 running（前端按 stage key 画线；total=真实总帧数）
        _prog("demux", 0, total, "single pass decode: frame metrics")
        _prog("shots", 0, total if use_scene else 1,
              "ContentDetector threshold=%s min_scene_len=%d" % (threshold, min_scene_len))
        if run_objects:
            _prog("objects", 0, total, "model=%s" % objects_model)
        else:
            _prog("objects", 1, 1, "skipped: run_objects=False")

        # --- 镜头检测器（每条视频新建实例；有状态、单线程顺序喂）---
        if use_scene:
            t0 = time.perf_counter()
            try:
                _ensure_pylib()
                from scenedetect import FrameTimecode
                from scenedetect.scene_manager import compute_downscale_factor
                det, det_fps = _new_content_detector(threshold, min_scene_len, pts, meta)
                sc_version = _pkg_version("scenedetect")
            except Exception as exc:
                det = None
                shots_error = "stage=shots: ContentDetector 初始化失败（%s: %s）" % (
                    type(exc).__name__, exc)
            shot_setup_ms = _elapsed_ms(t0)

        # --- objects 流式会话（同一帧流；失败记 objects_error，不静默）---
        if run_objects:
            t0 = time.perf_counter()
            try:
                obj_mod = load_objects_proto()
                try:
                    cap_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0) or 30.0
                except Exception:
                    cap_fps = 30.0
                try:
                    cap_n = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
                except Exception:
                    cap_n = 0
                obj_session = obj_mod.ObjectsSession(
                    video, model=objects_model, sample_fps=float(objects_sample_fps),
                    pts_media=(pts or None), native_fps=cap_fps, nframes=cap_n)
            except Exception as exc:
                obj_session = None
                objects_error = "stage=objects: 初始化失败（%s: %s）" % (type(exc).__name__, exc)
            obj_setup_ms = _elapsed_ms(t0)

        idx = 0
        while True:
            tr0 = time.perf_counter()
            ok, frame = cap.read()
            t_read += time.perf_counter() - tr0
            if not ok:
                break
            if height == 0:
                height, width = frame.shape[:2]

            # (a) 帧特征（全分辨率；逐字同 extract_frame_metrics）
            tf0 = time.perf_counter()
            try:
                gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
                mean_luma.append(float(gray.mean()))
                lap_var.append(float(cv2.Laplacian(gray, cv2.CV_32F).var()))
            except Exception as exc:
                raise RuntimeError("stage=demux: 第 %d 帧特征失败（%s: %s）" % (
                    idx, type(exc).__name__, exc)) from exc
            t_feat += time.perf_counter() - tf0
            has_pts = idx < len(pts)
            if kfx is not None:
                kfx.add_frame(idx, frame)

            # (b) 镜头切分：缩图 256×144 INTER_LINEAR（1920×1080 时 downscale=7.5）
            if use_scene and det is not None:
                ts0 = time.perf_counter()
                if not has_pts:
                    shots_error = ("stage=shots: 解码到第 %d 帧但 packet PTS 只有 %d 条，"
                                   "无法映射真实时间" % (idx, len(pts)))
                    det = None
                else:
                    try:
                        if sw == 0:
                            ds = compute_downscale_factor(max(width, height))
                            sw, sh = max(1, round(width / ds)), max(1, round(height / ds))
                        small = cv2.resize(frame, (sw, sh), interpolation=cv2.INTER_LINEAR)
                        tc = FrameTimecode(float(pts[idx]), det_fps)   # 真实 PTS 秒，非 idx/fps
                        cuts_tc = det.process_frame(tc, small)
                        sc = det._frame_score
                        det_scores.append(float(sc) if sc is not None else 0.0)
                        for c in cuts_tc:
                            sec = round(float(c.seconds), 3)
                            raw_cut_seconds.append(sec)
                            if kfx is not None and sec > 1e-6:
                                cidx, cdiff = _frame_index_for_seconds(pts, sec)
                                if cdiff <= 0.06 and cidx > 0:
                                    # 与 _finalize_scenedetect_cuts 的 _is_flash_cut 对齐：
                                    # cut 帧或前一帧可能是白闪（luma>=200，因 flash 阈值 >=200）→ 暂不切，
                                    # 让镜头合并（全片结束后最终 keyframes 若不符会走回退补取）。
                                    li = float(mean_luma[cidx]) if cidx < len(mean_luma) else 0.0
                                    lp = float(mean_luma[cidx - 1]) if 0 <= cidx - 1 < len(mean_luma) else 0.0
                                    if li < KJ_INLINE_FLASH_LUMA_FLOOR and lp < KJ_INLINE_FLASH_LUMA_FLOOR:
                                        kfx.on_cut(int(cidx))
                        last_tc = tc
                    except Exception as exc:
                        shots_error = "stage=shots: 第 %d 帧 ContentDetector 失败（%s: %s）" % (
                            idx, type(exc).__name__, exc)
                        det = None
                t_shot += time.perf_counter() - ts0

            # (c) objects：同一帧流按 stride 喂（不二次解码视频）
            if obj_session is not None:
                to0 = time.perf_counter()
                try:
                    if len(pts) > 0 and not has_pts:
                        raise ValueError(
                            "pts_media_length_mismatch: decoded frames exceed pts_media length %d" % len(pts))
                    obj_session.feed(idx, frame)
                except Exception as exc:
                    objects_error = "stage=objects: 第 %d 帧失败（%s: %s）" % (
                        idx, type(exc).__name__, exc)
                    obj_session = None   # 停用；错误进 warnings，不静默
                t_objects += time.perf_counter() - to0

            idx += 1
            # 真实进度（节流）；progress_cb 异常不吞（协作式取消）
            if (idx % step == 0) or (idx == len(pts)) or (idx == total):
                d = idx if idx < total else max(1, total - 1)
                _prog("demux", d, total, "frame=%d/%d decode+features (single pass)" % (idx, total))
                if use_scene and det is not None:
                    _prog("shots", d, total, "frame=%d raw_cuts=%d" % (idx, len(raw_cut_seconds)))
                if obj_session is not None:
                    _prog("objects", d, total, "frame=%d samples=%d dets=%d" % (
                        idx, obj_session.n_samples, obj_session.n_dets))

        # 末尾 post_process（FlashFilter(MERGE) 可能吐出 pending 切点）
        if use_scene and det is not None and last_tc is not None:
            try:
                for c in det.post_process(last_tc):
                    sec = round(float(c.seconds), 3)
                    raw_cut_seconds.append(sec)
                    if kfx is not None and sec > 1e-6:
                        cidx, cdiff = _frame_index_for_seconds(pts, sec)
                        if cdiff <= 0.06 and cidx > 0:
                            li = float(mean_luma[cidx]) if cidx < len(mean_luma) else 0.0
                            lp = float(mean_luma[cidx - 1]) if 0 <= cidx - 1 < len(mean_luma) else 0.0
                            if li < KJ_INLINE_FLASH_LUMA_FLOOR and lp < KJ_INLINE_FLASH_LUMA_FLOOR:
                                kfx.on_cut(int(cidx))
            except Exception as exc:
                shots_error = "stage=shots: post_process 失败（%s: %s）" % (
                    type(exc).__name__, exc)
                det = None

        # objects 收尾（帧/PTS 对齐校验 + tracks → objects）
        if obj_session is not None:
            tf = time.perf_counter()
            try:
                objects_res = obj_session.finish(idx)
            except Exception as exc:
                objects_error = "stage=objects: finish 失败（%s: %s）" % (
                    type(exc).__name__, exc)
                objects_res = None
            t_objects += time.perf_counter() - tf
    finally:
        cap.release()

    shot_result = None
    if use_scene and det is not None and shots_error is None:
        shot_result = {"raw_cut_seconds": raw_cut_seconds, "scores": det_scores,
                       "scenedetect_version": sc_version}
    kf_res = None
    if kfx is not None:
        try:
            kf_res = kfx.finish(idx)
        except Exception as exc:
            kf_res = {"written": {}, "pending": [], "evicted": [], "missing": sorted(kfx.missing),
                      "error": "stage=keyframes: inline finish 失败（%s: %s）" % (
                          type(exc).__name__, exc)}
    stage_ms = {
        "single_pass": _elapsed_ms(t_pass0),
        "decode_read": round(t_read * 1000.0, 1),
        "features": round(t_feat * 1000.0, 1),
        "frame_features": round((t_read + t_feat) * 1000.0, 1),
        "shot_detect": round(shot_setup_ms + t_shot * 1000.0, 1),
        "objects": round(obj_setup_ms + t_objects * 1000.0, 1),
        "keyframe_inline": round(
            (kf_res.get("t_encode_ms", 0.0) + kf_res.get("t_io_ms", 0.0)) if kf_res else 0.0, 1),
    }
    return {
        "metrics": {"mean_luma": mean_luma, "lap_var": lap_var,
                    "width": int(width), "height": int(height), "n_frames": len(mean_luma)},
        "shot": shot_result,
        "shot_error": shots_error,
        "shot_detector": shot_detector,
        "scenedetect_version": sc_version,
        "objects": objects_res,
        "objects_error": objects_error,
        "objects_loaded": run_objects,
        "keyframes": kf_res,
        "stage_ms": stage_ms,
    }


# --------------------------------------------------------------------------- #
# 5. 关键帧
# --------------------------------------------------------------------------- #
# ---- 在线关键帧（mid 帧）合成：单遍解码时顺手取帧，不再二次解码整片 ----
KJ_INLINE_QUALITY = 92
KJ_INLINE_FLASH_LUMA_FLOOR = 200.0   # detect_flash_frames 的绝对阈值下界：mid luma < 200 必非白闪
KJ_INLINE_CAND_HALF_WINDOW = 16      # 等最终 flash 集合时，mid 邻近 ±16 帧候选（覆盖闪避偏移）
KJ_INLINE_WINDOW_GUARD = 32          # 窗口下界额外保留帧数：容忍 cut 延迟（实测 0 帧） + 闪避候选（±16）
KJ_INLINE_BGR_BUDGET_BYTES = 1536 * 1024 * 1024   # 原始 BGR 候选帧内存预算（1080p ≈ 258 帧）；超出则把最旧候选编成 JPEG 字节
KJ_INLINE_JPG_BUDGET_BYTES = 768 * 1024 * 1024    # 已编码候选字节预算；超出丢最旧并记为不可提供（回退）


def _kf_rel_path(pts_media: list[float], frame_index: int) -> tuple[str, float]:
    t = _r3(pts_media[frame_index])
    return f"keyframes/k_{int(round(t * 100)):04d}.jpg", t


def _kf_jpeg_bytes(frame) -> bytes:
    ok, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), KJ_INLINE_QUALITY])
    if not ok:
        raise RuntimeError("cv2.imencode JPEG 失败")
    return buf.tobytes()


class InlineKeyframeCollector:
    """单遍解码期间的 mid 帧收集器（不二次解码、不改关键帧语义）。

    语义与 select_keyframes 对齐：每镜头 mid=(start+end-1)//2；若 mid 是白闪，按
    mid-1, mid+1, mid-2, mid+2… 取第一个非白闪帧。白闪阈值 = detect_flash_frames 的
    max(200, median+60) >= 200，所以：
      - mid 的 mean_luma < 200 → 必非白闪 → 立即写最终 JPEG（与 extract 同编码器同参数）；
      - mid 的 mean_luma >= 200 → 可能白闪 → 暂存 [mid±W]∩镜头 的候选帧字节，
        等全片结束（flash 集合已知）后由 resolve_inline_keyframes 按最终 keyframes 取帧。

    帧缓存：单遍循环每来一帧就加入当前未结束镜头的窗口；帧 x 仍可能成为未来 mid 当且仅当
    x >= (shot_start+idx)//2（未来切点只会让 mid 右移），再向下留 WINDOW_GUARD 帧容忍 cut
    延迟与闪避。窗口内原始 BGR 超出预算时，把最旧的编码为 JPEG bytes（q92，与最终产物同格式，
    质量无损）；bytes 也超出预算则丢最旧并记 evicted（该帧不可提供 → resolve 时回退）。
    """

    def __init__(self, out_dir, pts_media: list[float], mean_luma: list[float]):
        self.out = Path(out_dir)
        (self.out / "keyframes").mkdir(parents=True, exist_ok=True)
        self.pts = [float(x) for x in pts_media]
        self.mean_luma = mean_luma
        self.shot_start = 0
        self.win_bgr: dict[int, Any] = {}
        self.win_jpg: dict[int, bytes] = {}
        self.bgr_bytes = 0
        self.jpg_bytes = 0
        self.peak_bgr_bytes = 0
        self.peak_jpg_bytes = 0
        self.written: dict[int, str] = {}
        self.pending: list[dict] = []
        self.evicted: set[int] = set()
        self.missing: set[int] = set()
        self.t_encode = 0.0
        self.t_io = 0.0
        self.n_encoded = 0
        self.n_written = 0

    # ---- 帧窗口 ----
    def add_frame(self, idx: int, frame) -> None:
        self.win_bgr[idx] = frame
        self.bgr_bytes += int(frame.nbytes)
        # 帧 x 仍可能成为未来 mid ⇔ x >= (shot_start+idx)//2；再留 GUARD 容忍 cut 延迟/闪避
        lower = (self.shot_start + idx) // 2 - KJ_INLINE_WINDOW_GUARD
        for k in list(self.win_bgr):
            if k < lower:
                self.bgr_bytes -= int(self.win_bgr[k].nbytes)
                del self.win_bgr[k]
        for k in list(self.win_jpg):
            if k < lower:
                self.jpg_bytes -= len(self.win_jpg[k])
                del self.win_jpg[k]
        self._spill()
        if self.bgr_bytes > self.peak_bgr_bytes:
            self.peak_bgr_bytes = self.bgr_bytes
        if self.jpg_bytes > self.peak_jpg_bytes:
            self.peak_jpg_bytes = self.jpg_bytes

    def _spill(self) -> None:
        """原始 BGR 超预算 → 把最旧的候选编成 JPEG bytes；bytes 超预算 → 丢最旧记 evicted。"""
        while self.bgr_bytes > KJ_INLINE_BGR_BUDGET_BYTES and len(self.win_bgr) > 1:
            k = next(iter(self.win_bgr))
            frame = self.win_bgr.pop(k)
            self.bgr_bytes -= int(frame.nbytes)
            try:
                t0 = time.perf_counter()
                data = _kf_jpeg_bytes(frame)
                self.t_encode += time.perf_counter() - t0
                self.n_encoded += 1
            except Exception:
                self.evicted.add(k)
                continue
            self.win_jpg[k] = data
            self.jpg_bytes += len(data)
            while self.jpg_bytes > KJ_INLINE_JPG_BUDGET_BYTES and self.win_jpg:
                kk = next(iter(self.win_jpg))
                dd = self.win_jpg.pop(kk)
                self.jpg_bytes -= len(dd)
                self.evicted.add(kk)
        if self.jpg_bytes > self.peak_jpg_bytes:
            self.peak_jpg_bytes = self.jpg_bytes

    def _frame_bytes(self, idx: int):
        """取某帧的 JPEG q92 字节：窗口里有原始帧就现编，否则用已编码的缓存字节。"""
        if idx in self.win_bgr:
            try:
                t0 = time.perf_counter()
                data = _kf_jpeg_bytes(self.win_bgr[idx])
                self.t_encode += time.perf_counter() - t0
                self.n_encoded += 1
                return data
            except Exception:
                return None
        return self.win_jpg.get(idx)

    # ---- 镜头结束时定 mid 帧 ----
    def _write_frame(self, frame_idx: int, data: bytes) -> None:
        rel, _t = _kf_rel_path(self.pts, frame_idx)
        p = self.out / rel
        t0 = time.perf_counter()
        p.write_bytes(data)
        self.t_io += time.perf_counter() - t0
        self.written[int(frame_idx)] = str(p)
        self.n_written += 1

    def _close_shot(self, cut_idx: int) -> None:
        s = int(self.shot_start)
        e = int(cut_idx)
        if e <= s:
            return
        mid = (s + e - 1) // 2
        try:
            luma = float(self.mean_luma[mid])
        except Exception:
            luma = 0.0
        if luma < KJ_INLINE_FLASH_LUMA_FLOOR:
            data = self._frame_bytes(mid)
            if data is None:
                self.missing.add(mid)
            else:
                self._write_frame(mid, data)
        else:
            # 可能白闪：暂存邻域候选，全片结束知道 flash 集合后再取最终帧
            cands: dict[int, bytes] = {}
            lo = max(s, mid - KJ_INLINE_CAND_HALF_WINDOW)
            hi = min(e - 1, mid + KJ_INLINE_CAND_HALF_WINDOW)
            for j in range(lo, hi + 1):
                data = self._frame_bytes(j)
                if data is not None:
                    cands[j] = data
            if mid not in cands:
                self.missing.add(mid)
            self.pending.append({"start": s, "end": e, "mid": mid, "frames": cands})
        # 新镜头从 cut_idx 开始：旧镜头的窗口帧丢掉（< cut_idx），保留 cut_idx.. 的帧（延迟 cut）
        for k in list(self.win_bgr):
            if k < e:
                self.bgr_bytes -= int(self.win_bgr[k].nbytes)
                del self.win_bgr[k]
        for k in list(self.win_jpg):
            if k < e:
                self.jpg_bytes -= len(self.win_jpg[k])
                del self.win_jpg[k]
        self.shot_start = e

    def on_cut(self, cut_idx: int) -> None:
        """ContentDetector 吐出一个切点帧索引（新镜头第一帧）时调用。"""
        self._close_shot(int(cut_idx))

    def finish(self, n_frames: int) -> dict:
        self._close_shot(int(n_frames))
        self.win_bgr.clear()
        self.win_jpg.clear()
        self.bgr_bytes = 0
        self.jpg_bytes = 0
        return {
            "written": dict(self.written),
            "pending": list(self.pending),
            "evicted": sorted(self.evicted),
            "missing": sorted(self.missing),
            "t_encode_ms": round(self.t_encode * 1000.0, 1),
            "t_io_ms": round(self.t_io * 1000.0, 1),
            "n_encoded": self.n_encoded,
            "n_written": self.n_written,
            "peak_bgr_bytes": self.peak_bgr_bytes,
            "peak_jpg_bytes": self.peak_jpg_bytes,
        }


def resolve_inline_keyframes(out_dir, inline: dict | None,
                             keyframes: list[dict]) -> tuple[dict, list]:
    """把在线收集结果对到最终 keyframes（select_keyframes 的产物）：返回 (image_paths, missing_kfs)。

    最终帧已在 written → 用该文件；在 pending 邻域候选里 → 写出该帧到 kf.path；
    否则（被 evicted / 白闪合并改了镜头边界 / 闪避超出邻域窗口）→ 进 missing，由调用方回退。
    """
    out = Path(out_dir)
    paths: dict[int, str] = {}
    missing: list[dict] = []
    if not inline:
        return paths, list(keyframes)
    written = inline.get("written") or {}
    cands: dict[int, bytes] = {}
    for grp in inline.get("pending") or []:
        for k, v in (grp.get("frames") or {}).items():
            cands[int(k)] = v
    for kf in keyframes:
        fi = int(kf["frame_index"])
        target = out / kf["path"]
        if fi in written:
            src = Path(str(written[fi]))
            if src.is_file():
                if str(src) == str(target):
                    paths[fi] = str(src)
                    continue
                try:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(src.read_bytes())
                    paths[fi] = str(target)
                    continue
                except Exception:
                    pass
        if fi in cands:
            try:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(cands[fi])
                paths[fi] = str(target)
                continue
            except Exception:
                pass
        if target.is_file():
            paths[fi] = str(target)
            continue
        missing.append(kf)
    return paths, missing


def select_keyframes(shots_internal: list[dict], pts_media: list[float],
                     flash_frame_indices=(),
                     duration_s: float | None = None) -> list[dict]:
    """每镜头选 mid 帧（避开白闪帧），返回带 shot 索引的内部结构。"""
    flash_set = set(int(i) for i in flash_frame_indices)
    out: list[dict] = []
    for si, sh in enumerate(shots_internal):
        s, e = sh["start_idx"], sh["end_idx_excl"]
        if e <= s:
            continue
        mid = (s + e - 1) // 2
        if mid in flash_set:
            for d in range(1, e - s + 1):
                cand = [x for x in (mid - d, mid + d) if s <= x < e and x not in flash_set]
                if cand:
                    mid = cand[0]
                    break
        t = _r3(pts_media[mid])
        out.append({
            "frame_index": int(mid),
            "t": t,
            "path": f"keyframes/k_{int(round(t * 100)):04d}.jpg",
            "why": "shot_mid",
            "shot_index": int(si),
            "shot_t0": sh["t0"],
            "shot_t1": sh["t1"],
        })
    return out


def extract_keyframe_images(video: str, keyframes: list[dict], out_dir: str | Path) -> dict:
    """顺序解码一遍视频，把选中的关键帧帧存成 JPEG（quality 92）。返回 frame_index -> 绝对路径。

    与在线路径（InlineKeyframeCollector）共用同一编码：cv2.imencode JPEG q92 后写文件，
    两条路径产出的字节一致。此函数现在只作回退用（在线收集缺失帧时）。
    """
    out = Path(out_dir)
    (out / "keyframes").mkdir(parents=True, exist_ok=True)
    need = {int(k["frame_index"]): k for k in keyframes}
    saved: dict[int, str] = {}
    cap = cv2.VideoCapture(str(video))
    if not cap.isOpened():
        raise RuntimeError("cv2 打不开视频: " + str(video))
    i = 0
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            if i in need:
                p = out / need[i]["path"]
                p.parent.mkdir(parents=True, exist_ok=True)
                data = _kf_jpeg_bytes(frame)
                p.write_bytes(data)
                saved[i] = str(p)
            i += 1
    finally:
        cap.release()
    return saved


# --------------------------------------------------------------------------- #
# 6. OCR
# --------------------------------------------------------------------------- #
def _pkg_version(name: str) -> str:
    try:
        return importlib.metadata.version(name)
    except Exception:
        try:
            return importlib.metadata.version(name.replace("_", "-"))
        except Exception:
            return "unknown"


_OCR_RUNTIME: dict = {}


def _dml_enabled() -> bool:
    """DML 默认开；SENSE_DML=0/false/no/off 可关。"""
    return str(os.environ.get("SENSE_DML", "1")).strip().lower() not in ("0", "false", "no", "off")


def _ocr_provider_map(engine) -> dict:
    """尽力读 RapidOCR 三个子模型的实际 providers（读不到返回 {}）。"""
    out: dict = {}
    paths = {
        "det": (("text_det", "infer", "session"), ("text_det", "session")),
        "cls": (("text_cls", "infer", "session"), ("text_cls", "session")),
        "rec": (("text_rec", "session", "session"), ("text_rec", "infer", "session")),
    }
    for key, candidates in paths.items():
        for attrs in candidates:
            obj = engine
            try:
                for a in attrs:
                    obj = getattr(obj, a)
                out[key] = list(obj.get_providers())
                break
            except Exception:
                continue
    return out


def get_ocr_engine():
    """加载 RapidOCR-ONNXRuntime 引擎（首次较慢，约 1 s；之后可复用）。

    DML 默认开：RapidOCR(det_use_dml=True, cls_use_dml=True, rec_use_dml=True)；
    构造异常回退 RapidOCR()（CPU），warning 记进 _OCR_RUNTIME（由 process_video 写进
    timeline.warnings / bench），不静默。实际 providers 从三个子模型读出。
    """
    global _OCR_RUNTIME
    from rapidocr_onnxruntime import RapidOCR
    want_dml = _dml_enabled()
    info: dict = {"requested": "dml" if want_dml else "cpu",
                  "provider": "CPUExecutionProvider", "providers": {}, "warnings": []}
    if want_dml:
        try:
            eng = RapidOCR(det_use_dml=True, cls_use_dml=True, rec_use_dml=True)
            pm = _ocr_provider_map(eng)
            info["providers"] = pm
            if pm:
                has_dml = any("DmlExecutionProvider" in v for v in pm.values())
                info["provider"] = "DmlExecutionProvider" if has_dml else "CPUExecutionProvider"
                if not has_dml:
                    info["warnings"].append(
                        "stage=ocr: 请求 DML 但实际 providers 无 DmlExecutionProvider（%s），按实际 CPU 运行" % pm)
            else:
                info["provider"] = "DmlExecutionProvider(请求，实际未能读取)"
            _OCR_RUNTIME = info
            return eng
        except Exception as exc:
            info["warnings"].append(
                "stage=ocr: DirectML 构造失败，回退 CPU（%s: %s）" % (type(exc).__name__, exc))
    try:
        eng = RapidOCR()
    except Exception as exc:
        info["warnings"].append("stage=ocr: CPU 构造也失败（%s: %s）" % (type(exc).__name__, exc))
        _OCR_RUNTIME = info
        raise
    pm = _ocr_provider_map(eng)
    info["providers"] = pm
    info["provider"] = ("DmlExecutionProvider"
                        if pm and any("DmlExecutionProvider" in v for v in pm.values())
                        else "CPUExecutionProvider")
    _OCR_RUNTIME = info
    return eng


def _conf_label(conf: float) -> str:
    if conf >= 0.85:
        return "high"
    if conf >= 0.60:
        return "medium"
    if conf >= 0.40:
        return "low"
    return "unsure"


def run_ocr_on_keyframes(engine, keyframes: list[dict], image_paths: dict) -> tuple[list[dict], list[dict]]:
    """对关键帧跑 RapidOCR；每个关键帧的多个文本块拼成一条 ocr 记录。

    ocr 条目 t0/t1 = 该关键帧所代表镜头的区间；conf = 该帧各文本块置信度的最小值（保守）。
    evidence_kind = "detector"（检测器输出）；confidence 离散档 high|medium|low|unsure。
    """
    ocr_entries: list[dict] = []
    blocks_detail: list[dict] = []
    for kf in keyframes:
        path = image_paths.get(int(kf["frame_index"]))
        if not path:
            blocks_detail.append({"t": kf["t"], "frame_index": kf["frame_index"], "error": "no image saved"})
            continue
        t0 = time.perf_counter()
        try:
            result, elapse = engine(path)
        except Exception as exc:
            blocks_detail.append({"t": kf["t"], "frame_index": kf["frame_index"],
                                  "error": f"{type(exc).__name__}: {exc}"})
            continue
        ms = _elapsed_ms(t0)
        blocks: list[dict] = []
        if result:
            for item in result:
                try:
                    box, text, score = item[0], str(item[1]), float(item[2])
                except Exception:
                    continue
                blocks.append({"text": text, "conf": round(score, 4), "box": _jsonable(box)})
        blocks_detail.append({"t": kf["t"], "frame_index": kf["frame_index"],
                              "ms": ms, "elapse": _jsonable(elapse), "blocks": blocks})
        if blocks:
            text = " | ".join(b["text"] for b in blocks if b["text"])
            conf = round(min(b["conf"] for b in blocks), 4)
            ocr_entries.append({
                "t0": kf["shot_t0"], "t1": kf["shot_t1"], "text": text, "conf": conf,
                "evidence_kind": "detector", "confidence": _conf_label(conf),
            })
    return ocr_entries, blocks_detail


# --------------------------------------------------------------------------- #
# 7. 画质
# --------------------------------------------------------------------------- #
def assess_quality(metrics: dict, flash_frame_indices, audio_peak_info: dict):
    """quality.visual: low_res / dark / blurry / ok；quality.audio: silent / ok（仅判非静音）。"""
    m = metrics["mean_luma"]
    lap = metrics["lap_var"]
    n = int(metrics["n_frames"])
    flash_set = set(int(i) for i in flash_frame_indices)
    valid = [i for i in range(n) if i not in flash_set] or list(range(n))
    med_luma = float(np.median([m[i] for i in valid])) if valid else 0.0
    med_lap = float(np.median([lap[i] for i in valid])) if valid else 0.0
    w, h = int(metrics["width"]), int(metrics["height"])
    if min(w, h) < 360:
        visual = "low_res"
    elif med_luma < 45.0:
        visual = "dark"
    elif med_lap < 60.0:
        visual = "blurry"
    else:
        visual = "ok"
    audio = "silent" if bool(audio_peak_info.get("silent", False)) else "ok"
    detail = {
        "median_luma": round(med_luma, 2),
        "median_lap_var": round(med_lap, 2),
        "width": w, "height": h,
        "thresholds": {"low_res_short_side_lt": 360, "dark_median_luma_lt": 45.0,
                       "blurry_median_lap_var_lt": 60.0},
    }
    return {"visual": visual, "audio": audio}, detail


# --------------------------------------------------------------------------- #
# 8. 单条视频 → sense_timeline.json + bench
# --------------------------------------------------------------------------- #
# ---- 8a. 通用物体轨迹集成（§4.6）：CFR 时间基准校验 + PTS 映射 ----
def _fps_value(text):
    """'25/1' / '25' → float；解析不了 → None。"""
    try:
        if isinstance(text, str) and "/" in text:
            a, b = text.split("/", 1)
            b = float(b)
            return float(a) / b if b else None
        return float(text)
    except (TypeError, ValueError, ZeroDivisionError):
        return None


def classify_timebase(pts_media_s: list[float], meta: dict) -> tuple[bool, str, dict]:
    """CFR 判定：名义 avg==r（容差 1%）且 packet PTS 间隔均匀（相对中位数 ±5%，下限 2 ms）。

    objects_proto 的采样时间用 frame_idx/native_fps，VFR 下这个公式不成立 → 不可用。
    返回 (is_cfr, reason, stats)。
    """
    v = (meta or {}).get("video", {}) or {}
    avg = _fps_value(v.get("avg_frame_rate"))
    r = _fps_value(v.get("r_frame_rate"))
    stats: dict = {
        "avg_fps": round(avg, 4) if avg else None,
        "r_fps": round(r, 4) if r else None,
        "n_pts": len(pts_media_s or []),
    }
    pts = pts_media_s or []
    if len(pts) < 2:
        return False, "too_few_pts", stats
    diffs = [float(pts[i + 1]) - float(pts[i]) for i in range(len(pts) - 1)]
    s = sorted(diffs)
    med = s[len(s) // 2]
    if med <= 0:
        return False, "non_positive_interval", stats
    spread = max(abs(d - med) for d in diffs)
    tol = max(0.002, 0.05 * med)
    stats.update({
        "interval_median_s": round(med, 4),
        "interval_max_dev_s": round(spread, 4),
        "tol_s": round(tol, 4),
    })
    if avg is not None and r is not None and r > 0 and abs(avg - r) > 0.01 * r:
        return False, "fps_mismatch", stats
    if spread > tol:
        return False, "irregular_pts", stats
    return True, "ok", stats


def objects_time_check(pts_media_s: list[float], native_fps, stride, n_samples) -> tuple[bool, dict]:
    """核对 objects_proto 的采样时刻帧号（k*stride）在真实 packet PTS 上的落点，
    与 origin + idx/native_fps 的最大偏差是否 ≤ max(20 ms, 半帧)。不通过则不采用 objects。"""
    info: dict = {"ok": False, "max_dev_s": None, "pts_origin_s": None}
    try:
        fps = float(native_fps)
        stride = int(stride)
        n = int(n_samples)
    except (TypeError, ValueError):
        info["reason"] = "bad_params"
        return False, info
    pts = pts_media_s or []
    if not fps or fps <= 0 or stride <= 0 or n <= 0 or not pts:
        info["reason"] = "bad_params"
        return False, info
    origin = float(pts[0])
    info["pts_origin_s"] = round(origin, 4)
    worst = 0.0
    for k in range(n):
        idx = k * stride
        if idx >= len(pts):
            info["reason"] = "frame_count_exceeds_pts"
            return False, info
        dev = abs(float(pts[idx]) - (origin + idx / fps))
        worst = max(worst, dev)
    info["max_dev_s"] = round(worst, 4)
    tol = max(0.02, 0.5 / fps)
    info["tol_s"] = round(tol, 4)
    if worst > tol:
        info["reason"] = "pts_not_cfr_mapping"
        return False, info
    info["ok"] = True
    return True, info


def map_objects_times(objects: list[dict], pts_media_s: list[float], native_fps) -> list[dict]:
    """旧 CFR 路径：把 objects_proto 的 frame_idx/native_fps 时间换算成真实媒体时间（已减 fmt_start）。

    idx = round(t*native_fps) → t_media = pts_media_s[idx]；对象的 t0/t1 取映射后各状态的最小/最大时刻。
    速度（velocity / speed_px_s）在 CFR 下与 origin 无关，原样保留。
    （新路径把 pts_media 直接传给 objects_proto，时间戳已是媒体时间，不再走这里。）
    """
    pts = pts_media_s or []
    try:
        fps = float(native_fps)
    except (TypeError, ValueError):
        fps = 0.0
    if not pts or fps <= 0:
        return []

    def _map(t):
        try:
            idx = int(round(float(t) * fps))
        except (TypeError, ValueError):
            return None
        idx = min(max(idx, 0), len(pts) - 1)
        return _r3(pts[idx])

    out: list[dict] = []
    for o in objects or []:
        if not isinstance(o, dict):
            continue
        c = dict(o)
        states = []
        for s in o.get("states") or []:
            if not isinstance(s, dict):
                continue
            st = dict(s)
            if "t" in st:
                tv = _map(st.get("t"))
                if tv is not None:
                    st["t"] = tv
            states.append(st)
        c["states"] = states
        tv = [s["t"] for s in states if isinstance(s.get("t"), (int, float))]
        if tv:
            c["t0"] = min(tv)
            c["t1"] = max(tv)
        else:
            for k in ("t0", "t1"):
                if k in c:
                    mv = _map(c[k])
                    if mv is not None:
                        c[k] = mv
        out.append(c)
    return out


def objects_pts_check(pts_media_s: list[float], res: dict) -> tuple[bool, dict]:
    """核对 objects_proto 的 PTS 采样模式（time_source="pts"）：采样时刻与 packet PTS 对齐。

    res.sample_frame_indices[k] ↔ res.sample_times_s[k]（3 位小数）应等于 round(pts[idx], 3)，
    且采样时刻单调不减、所有 object states 的 t 落在 pts 范围内。容差 1.5 ms。
    """
    info: dict = {"ok": False, "mode": "pts", "max_dev_s": None, "reason": None}
    pts = pts_media_s or []
    try:
        s_idx = [int(i) for i in (res.get("sample_frame_indices") or [])]
        s_t = [float(t) for t in (res.get("sample_times_s") or [])]
    except (TypeError, ValueError):
        info["reason"] = "bad_params"
        return False, info
    info["n_samples"] = len(s_t)
    if not pts or not s_idx or len(s_idx) != len(s_t) or len(s_t) != int(res.get("n_samples") or 0):
        info["reason"] = "missing_sample_times"
        return False, info
    worst = 0.0
    prev = None
    for idx, t in zip(s_idx, s_t):
        if idx < 0 or idx >= len(pts):
            info["reason"] = "frame_index_exceeds_pts"
            return False, info
        dev = abs(t - round(float(pts[idx]), 3))
        worst = max(worst, dev)
        if prev is not None and t < prev - 1e-9:
            info["reason"] = "non_monotonic_times"
            return False, info
        prev = t
    lo, hi = float(pts[0]) - 0.002, float(pts[-1]) + 0.002
    for o in res.get("objects") or []:
        if not isinstance(o, dict):
            continue
        for s in o.get("states") or []:
            try:
                tv = float(s.get("t"))
            except (TypeError, ValueError, AttributeError):
                info["reason"] = "bad_state_time"
                return False, info
            if tv < lo or tv > hi:
                info["reason"] = "state_time_out_of_pts_range"
                return False, info
    info["max_dev_s"] = round(worst, 6)
    info["tol_s"] = 0.0015
    if worst > 0.0015:
        info["reason"] = "sample_time_not_pts_aligned"
        return False, info
    info["ok"] = True
    return True, info


def _default_media_id(video: str) -> str:
    stem = Path(video).stem
    stem = re.sub(r"[^A-Za-z0-9_-]+", "-", stem).strip("-") or "media"
    return "m-" + stem


def _media_root_for_out(out_dir: str | Path) -> Path | None:
    """auto 判定：out_dir 形如 <media_root>/media/<media_id>（父目录名 media）时返回 <media_root>。"""
    out = Path(out_dir).resolve()
    if out.parent.name.lower() == "media":
        return out.parent.parent
    return None


def media_index_entry(timeline: dict, timeline_path: str | Path | None = None) -> dict:
    """一条公开轻索引条目（§7.5）：只放公开摘要字段，不含私有轨。"""
    tl = timeline if isinstance(timeline, dict) else {}
    ac = tl.get("alignment_check") or {}
    vis = ((tl.get("tracks") or {}).get("visual") or {})
    entry = {
        "schema_version": SCHEMA_VERSION,
        "media_id": tl.get("media_id"),
        "created_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "duration_s": tl.get("duration_s"),
        "path": str(timeline_path) if timeline_path else "",
        "quality": tl.get("quality") or {},
        "alignment_state": ac.get("state"),
        "alignment_measured": bool(ac.get("measured", False)),
    }
    if "objects" in vis or "objects_status" in vis:
        entry["objects_count"] = len(vis.get("objects") or [])
        entry["objects_status"] = vis.get("objects_status")
    return entry


def update_media_index(out_dir: str | Path, timeline: dict, timeline_path: str | Path | None = None,
                       *, media_root: str | Path | None = None) -> Path | None:
    """维护 <media_root>/media_index.json（公开轻索引 §7.5），按 media_id 覆盖更新，原子写。

    - media_root 未给时自动推断：仅当 out_dir 父目录名为 `media`（<root>/media/<id>）才写；
      返回 None 表示不写（避免污染 tmp/vision_runs 之类的套件输出目录）；
    - entries 以 media_id 为键覆盖；损坏的旧索引先备份为 media_index.json.corrupt-<ts> 再重建；
    - 写临时文件 → fsync → os.replace（读-改-写在同进程内完成；跨进程并发未加锁，见报告）。
    - audio_track 不写入条目：process_video 时音频尚未合流（attach_ear_audio 在其后），
      写进去会过期误导；需要时由 sidecar 侧补更新。
    """
    out = Path(out_dir)
    root = Path(media_root) if media_root else _media_root_for_out(out)
    if root is None:
        return None
    root.mkdir(parents=True, exist_ok=True)
    idx_path = root / "media_index.json"
    data: dict = {}
    if idx_path.is_file():
        try:
            data = json.loads(idx_path.read_text(encoding="utf-8"))
        except Exception:
            data = {}
            try:
                backup = root / ("media_index.json.corrupt-%d" % int(time.time()))
                idx_path.replace(backup)
            except Exception:
                pass
    entries = data.get("entries") if isinstance(data, dict) else None
    if not isinstance(entries, dict):
        entries = {}
    entry = media_index_entry(timeline, timeline_path)
    mid = entry.get("media_id")
    if not mid:
        return None
    entries[str(mid)] = entry
    payload = {
        "schema_version": SCHEMA_VERSION,
        "updated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "entries": entries,
    }
    tmp_path = root / ("media_index.json.tmp.%d" % os.getpid())
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(_jsonable(payload), f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, idx_path)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
    return idx_path


def process_video(video: str, out_dir: str | Path, media_id: str | None = None,
                  source: str = "auto", run_ocr: bool = True, ocr_engine=None,
                  shot_detector: str = "auto", run_objects: bool = True,
                  objects_model: str = OBJECTS_MODEL,
                  objects_sample_fps: float = OBJECTS_SAMPLE_FPS,
                  verbose: bool = False,
                  media_index: bool | None = None,
                  progress_cb=None):
    """跑完整公开视觉轻轨，写 sense_timeline.json + 关键帧 jpg，返回 (timeline, bench)。

    A+C 主路径为单遍解码（single_pass_decode：同一 cv2 帧流做帧特征 + 镜头切分 + objects）；
    关键帧抽取与 OCR 仍单独读帧/推理。
    media_index: None（默认）= 仅当 out_dir 形如 <root>/media/<id> 时自动更新 <root>/media_index.json；
    True = 强制写（out_dir 父目录不算 media 时落到 out_dir 父目录）；False = 不写。
    progress_cb: 可选回调 progress_cb(stage, done, total, detail)；demux / shots / objects 三条线
    在单遍循环里同时进入 running 并各自按真实帧推进；keyframes / ocr / assemble 依次（0→1 进行/完成）。
    """
    t_all = time.perf_counter()
    video = str(video)
    if shot_detector not in ("auto", "scenedetect", "cv2"):
        raise ValueError("shot_detector 只能是 auto|scenedetect|cv2")
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    stages: dict[str, float] = {}
    warnings: list[str] = []

    def _progress(stage: str, done: float, total: float, detail: str = "") -> None:
        # 进度回调不吞异常：调用方（如任务线程）可用异常做协作式取消
        if progress_cb is not None:
            progress_cb(stage, done, total, detail)

    _progress("demux", 0, 1, "probe format/streams + packet PTS")

    # ---- probe ----
    t = time.perf_counter()
    meta = probe_format_and_streams(video)
    stages["probe_meta"] = _elapsed_ms(t)

    t = time.perf_counter()
    pts_info = probe_packet_pts(video, meta["fmt_start_s"])
    stages["probe_packet_pts"] = _elapsed_ms(t)
    pts = pts_info["pts_media_s"]

    # ---- 单遍解码 A+C：帧特征 + 镜头切分 + objects（同一 cv2 帧流；三条进度线并行推进）----
    sp = single_pass_decode(
        video, pts, meta, shot_detector=shot_detector,
        run_objects=run_objects, objects_model=objects_model,
        objects_sample_fps=float(objects_sample_fps), progress_cb=_progress,
        keyframe_out_dir=out)
    # objects 的检测/跟踪在单遍循环里已经结束：立刻发它的 done，把耗时定在单遍结束这一刻。
    # 否则 done 要等到 OCR（可能几分钟）之后才发，界面把 OCR 的等待也计进 objects 耗时。
    # 之后的 time_check / 映射只改 objects_status / warnings；1588 行那次 done 只更新 summary，
    # _apply_step_locked 对已 done 的 step 用 setdefault 保留 elapsed_ms，不会把耗时拉长。
    if run_objects:
        _obj = sp.get("objects")
        _obj_n = len(_obj.get("objects") or []) if isinstance(_obj, dict) else 0
        _obj_st = "error" if (sp.get("objects_error") or not isinstance(_obj, dict)) else "ok"
        _progress("objects", 1, 1, "status=%s objects=%d" % (_obj_st, _obj_n))
    metrics = sp["metrics"]
    stages["frame_features"] = sp["stage_ms"]["frame_features"]
    stages["shot_detect"] = sp["stage_ms"]["shot_detect"]
    stages["objects"] = sp["stage_ms"]["objects"]
    stages["single_pass"] = sp["stage_ms"]["single_pass"]
    stages["decode_read"] = sp["stage_ms"]["decode_read"]
    if sp.get("shot_error") and shot_detector == "scenedetect":
        raise RuntimeError(sp["shot_error"])

    # ---- duration ----
    if len(pts) > 0:
        last_gap = (pts[-1] - pts[-2]) if len(pts) > 1 else 0.04
        dur = meta["fmt_duration_s"] or meta["video"]["duration_s"] or (pts[-1] + last_gap)
    else:
        dur = meta["fmt_duration_s"] or 0.0
    duration_s = _r3(dur)
    _progress("demux", 1, 1, "duration=%.3fs video=%s audio=%s" % (
        duration_s, meta["has_video"], meta["has_audio"]))

    # ---- audio peak ----
    t = time.perf_counter()
    audio_ok = False
    audio_peak: dict = {"peak_t_stream_s": None, "peak_rms": 0.0, "silent": True, "n_samples": 0}
    audio_offset_s = _r3(meta["a_start_s"] - meta["fmt_start_s"])
    if meta["has_audio"]:
        try:
            x = decode_audio_f32(video, sr=16000)
            audio_peak = audio_energy_peak(x, sr=16000, hop_ms=5.0, win_ms=20.0)
            audio_ok = audio_peak["peak_t_stream_s"] is not None
        except Exception as exc:
            audio_peak = {"peak_t_stream_s": None, "peak_rms": 0.0, "silent": True,
                          "n_samples": 0,
                          "error": "stage=audio_peak: %s: %s" % (type(exc).__name__, exc)}
            warnings.append("stage=audio_peak: 音频峰值解码失败（%s: %s）" % (
                type(exc).__name__, exc))
    stages["audio_peak"] = _elapsed_ms(t)

    # ---- flash + alignment ----
    t = time.perf_counter()
    flash = detect_flash_frames(pts, metrics["mean_luma"])
    flash_indices = [f["frame_index"] for f in flash]
    stages["flash_detect"] = _elapsed_ms(t)

    alignment: dict
    alignment_detail: dict
    if audio_ok and flash:
        flash_t = float(flash[0]["t"])
        audio_peak_media = float(audio_offset_s) + float(audio_peak["peak_t_stream_s"])
        alignment = compute_alignment(flash_t, audio_peak_media, source=source)
        alignment_detail = {
            "flash_pts_media_s": flash_t,
            "audio_peak_media_s": round(audio_peak_media, 3),
            "audio_offset_s": audio_offset_s,
            "n_flash_frames": len(flash),
            "flash_frames": flash,
            "audio_peak_rms": round(float(audio_peak["peak_rms"]), 4),
        }
    else:
        alignment = {
            "state": "ok", "offset_estimate": 0.0, "residual_ms": 0.0,
            "clock_drift_ms": 0.0, "event_lag_ms": 0.0, "source": source,
            "measured": False,
        }
        alignment_detail = {
            "flash_frames": flash, "n_flash_frames": len(flash),
            "audio_peak_media_s": None, "note": "未检测到白闪帧或音轨/峰值，无法测残差；state=ok 不代表对齐良好",
        }

    # ---- shots：单遍收集的真实 PTS 切点 → finalize（或 auto/cv2 回退 OpenCV 直方图）----
    shots: list[dict] = []
    internals: list[dict] = []
    det_info: dict = {}
    if sp.get("shot") is not None and shot_detector != "cv2":
        try:
            shots, internals, det_info = _finalize_scenedetect_cuts(
                pts, flash_indices, duration_s,
                sp["shot"]["raw_cut_seconds"], sp["shot"]["scores"],
                threshold=27.0, min_scene_len=8,
                scenedetect_version=sp.get("scenedetect_version") or _pkg_version("scenedetect"))
        except Exception as exc:
            sp["shot_error"] = "stage=shots: finalize 失败（%s: %s）" % (type(exc).__name__, exc)
            sp["shot"] = None
    if sp.get("shot") is None:
        err = sp.get("shot_error") or "stage=shots: ContentDetector 不可用"
        if shot_detector == "scenedetect":
            raise RuntimeError(err)
        t = time.perf_counter()
        shots, internals, det_info = detect_shots_cv2(video, pts, flash_indices, duration_s)
        det_info["scenedetect_error"] = err
        stages["shot_detect"] = round(stages.get("shot_detect", 0.0) + _elapsed_ms(t), 1)
        if shot_detector == "auto":
            warnings.append("%s；回退 OpenCV 直方图" % err)
    _progress("shots", 1, 1, "shots=%d" % len(shots))

    # ---- keyframes ----
    _progress("keyframes", 0, 1, "select + extract")
    keyframes = select_keyframes(internals, pts, flash_indices)
    inline = sp.get("keyframes") if isinstance(sp.get("keyframes"), dict) else None
    stages["keyframe_inline"] = (
        float(sp["stage_ms"].get("keyframe_inline", 0.0)) if inline else 0.0)
    t = time.perf_counter()
    image_paths, missing_kfs = resolve_inline_keyframes(out, inline, keyframes)
    resolve_ms = _elapsed_ms(t)
    if inline and inline.get("error"):
        warnings.append(str(inline["error"]))
    kf_fallback = 0
    if missing_kfs:
        # 在线缓存覆盖不到（白闪合并改了镜头边界 / 闪避超出邻域窗口 / 被 evicted / cv2 回退）：
        # 只对缺失的关键帧回退顺序解码补取。
        kf_fallback = len(missing_kfs)
        t_fb = time.perf_counter()
        image_paths.update(extract_keyframe_images(video, missing_kfs, out))
        stages["keyframe_fallback"] = _elapsed_ms(t_fb)
    stages["keyframe_extract"] = round(
        stages["keyframe_inline"] + resolve_ms
        + float(stages.get("keyframe_fallback", 0.0)), 1)
    _progress("keyframes", 1, 1, "keyframes=%d" % len(keyframes))

    # ---- OCR ----
    ocr_entries: list[dict] = []
    ocr_blocks_detail: list[dict] = []
    ocr_load_ms = 0.0
    ocr_provider: str | None = None
    stages["ocr_load"] = 0.0
    stages["ocr"] = 0.0
    if run_ocr and keyframes:
        _progress("ocr", 0, 1, "RapidOCR")
        t = time.perf_counter()
        if ocr_engine is None:
            ocr_engine = get_ocr_engine()
            ocr_load_ms = _elapsed_ms(t)
            stages["ocr_load"] = ocr_load_ms
            oinfo = dict(_OCR_RUNTIME or {})
            ocr_provider = oinfo.get("provider")
            for w in oinfo.get("warnings") or []:
                warnings.append(str(w))
        else:
            pm = _ocr_provider_map(ocr_engine)
            ocr_provider = ("DmlExecutionProvider"
                            if pm and any("DmlExecutionProvider" in v for v in pm.values())
                            else ("CPUExecutionProvider" if pm else "external"))
        t = time.perf_counter()
        ocr_entries, ocr_blocks_detail = run_ocr_on_keyframes(ocr_engine, keyframes, image_paths)
        stages["ocr"] = _elapsed_ms(t)
        ocr_errs = [b for b in ocr_blocks_detail if b.get("error")]
        if ocr_errs:
            sample = "; ".join("t=%s: %s" % (b.get("t"), b.get("error")) for b in ocr_errs[:3])
            warnings.append("stage=ocr: %d/%d keyframes failed: %s" % (
                len(ocr_errs), len(keyframes), sample))
        _progress("ocr", 1, 1, "ocr=%d ocr_errors=%d" % (len(ocr_entries), len(ocr_errs)))
    else:
        _progress("ocr", 1, 1, "skipped: run_ocr=%s keyframes=%d" % (run_ocr, len(keyframes)))

    # ---- objects (§4.6)：单遍循环里已按 stride 喂帧检测；这里只做校验/状态/映射 ----
    objects_entries: list[dict] = []
    objects_status = "disabled"
    objects_info: dict = {"model": objects_model, "sample_fps": float(objects_sample_fps)}
    is_cfr, cfr_reason, tb_stats = classify_timebase(pts, meta)
    objects_info["timebase"] = tb_stats
    objects_info["cfr"] = is_cfr
    objects_info["cfr_reason"] = cfr_reason
    if run_objects:
        res = sp.get("objects")
        if sp.get("objects_error"):
            objects_status = "error"
            objects_info["error"] = sp["objects_error"]
            warnings.append(sp["objects_error"])
        elif res is None:
            objects_status = "error"
            objects_info["error"] = "stage=objects: 未返回结果（未知原因）"
            warnings.append(objects_info["error"])
        else:
            try:
                for w in res.get("warnings") or []:
                    warnings.append(str(w))
                time_source = res.get("time_source")
                objects_info.update({
                    "timing": res.get("timing"),
                    "provider": res.get("provider"),
                    "providers": res.get("providers"),
                    "native_fps": res.get("native_fps"),
                    "effective_sample_fps": res.get("sample_fps"),
                    "stride": res.get("stride"),
                    "n_samples": res.get("n_samples"),
                    "n_dets": res.get("n_dets"),
                    "reset_count": res.get("reset_count"),
                    "n_raw_objects": len(res.get("objects") or []),
                    "time_source": time_source,
                    "sample_times_s": res.get("sample_times_s"),
                })
                if time_source == "pts":
                    # 时间戳已是媒体 PTS：只核对采样时刻与 packet PTS 对齐
                    ok_time, tinfo = objects_pts_check(pts, res)
                    objects_info["time_check"] = tinfo
                    if not ok_time:
                        objects_status = "skipped_time_mismatch"
                        objects_info["reason"] = tinfo.get("reason")
                        warnings.append("stage=objects: time_check 未通过（%s）" % tinfo.get("reason"))
                    else:
                        objects_entries = res.get("objects") or []
                        objects_status = "ok"
                        objects_info["n_objects"] = len(objects_entries)
                else:
                    # 旧 CFR 路径（objects_proto 返回 cfr 时）：按 CFR 校验后映射 PTS
                    ok_time, tinfo = objects_time_check(
                        pts, res.get("native_fps"), res.get("stride"), res.get("n_samples"))
                    objects_info["time_check"] = tinfo
                    if not ok_time:
                        objects_status = "skipped_time_mismatch"
                        objects_info["reason"] = tinfo.get("reason")
                        warnings.append("stage=objects: time_check 未通过（%s）" % tinfo.get("reason"))
                    else:
                        objects_entries = map_objects_times(
                            res.get("objects") or [], pts, res.get("native_fps"))
                        objects_status = "ok"
                        objects_info["n_objects"] = len(objects_entries)
            except Exception as exc:
                objects_status = "error"
                objects_info["error"] = "stage=objects: 校验/映射失败（%s: %s）" % (
                    type(exc).__name__, exc)
                warnings.append(objects_info["error"])
        # 这次 done 只把最终 status/objects 数写进 summary：objects 的 elapsed 已由单遍结束时的
        # done 定住（_apply_step_locked 对已 done 的 step 只在 elapsed_ms 缺失时才填），不会再被拉长。
        _progress("objects", 1, 1, "status=%s objects=%d" % (objects_status, len(objects_entries)))
    else:
        _progress("objects", 1, 1, "skipped: run_objects=False")

    # ---- quality ----
    quality, quality_detail = assess_quality(metrics, flash_indices, audio_peak)

    # ---- assemble ----
    _progress("assemble", 0, 1, "assemble timeline + write sense_timeline.json/bench.json")
    t = time.perf_counter()
    mid_str = media_id or _default_media_id(video)
    timeline = {
        "schema_version": SCHEMA_VERSION,
        "media_id": mid_str,
        "duration_s": duration_s,
        "stream_meta": {
            "fmt_start_s": _r3(meta["fmt_start_s"]),
            "a_start_s": _r3(meta["a_start_s"]),
            "v_start_s": _r3(meta["v_start_s"]),
        },
        "audio_offset_s": audio_offset_s,
        "audio_track": "missing",
        "warnings": warnings,
        "tracks": {
            "audio": {"speech": [], "vad": [], "acoustics": [], "events": [], "speakers": []},
            "visual": {
                "shots": shots,
                "keyframes": [
                    {"t": kf["t"], "path": kf["path"], "why": kf["why"]}
                    for kf in keyframes
                ],
                "ocr": ocr_entries,
                "objects": objects_entries,
                "objects_status": objects_status,
                "scenes": [],
            },
        },
        "quality": quality,
        "alignment_check": alignment,
        "provenance": {
            "audio_sidecar": AUDIO_SIDECAR,
            "sense_version": SENSE_VERSION,
            "addon_api_version": ADDON_API_VERSION,
            "models": {
                "ocr": {"name": "RapidOCR-ONNXRuntime", "version": _pkg_version("rapidocr_onnxruntime"),
                        "provider": ocr_provider},
                "shot_detect": {
                    "name": "PySceneDetect ContentDetector" if det_info.get("backend") == "scenedetect"
                    else "opencv_histogram_frame_diff",
                    "version": det_info.get("scenedetect_version") or cv2.__version__,
                },
                "features": {"name": "opencv", "version": cv2.__version__},
                "objects": {
                    "name": objects_model,
                    "sample_fps": float(objects_sample_fps),
                    "status": objects_status,
                    "time_mapping": "real packet PTS: t_media = pts_media_s[frame_index] = stream_pts - fmt_start"
                                    " (CFR fallback: frame_idx/native_fps -> packet PTS)",
                    "provider": objects_info.get("provider"),
                    "providers": objects_info.get("providers"),
                },
            },
        },
    }
    timeline = _jsonable(timeline)
    tl_path = out / "sense_timeline.json"
    tl_path.write_text(json.dumps(timeline, ensure_ascii=False, indent=2), encoding="utf-8")
    # ---- media_index.json（公开轻索引 §7.5）：默认仅当 out_dir 形如 <root>/media/<id> 时写 ----
    index_path = None
    index_error = None
    try:
        if media_index is None:
            media_root = _media_root_for_out(out)
        elif media_index:
            media_root = _media_root_for_out(out) or out.resolve().parent
        else:
            media_root = None
        if media_root is not None:
            index_path = update_media_index(out, timeline, tl_path.resolve(), media_root=media_root)
    except Exception as exc:
        # 索引失败不拖垮主产物：记进 bench，不抛
        index_error = f"{type(exc).__name__}: {exc}"
    stages["assemble_write"] = _elapsed_ms(t)
    stages["total"] = _elapsed_ms(t_all)

    bench = {
        "name": mid_str,
        "video": video,
        "media_id": mid_str,
        "timeline_path": str(tl_path),
        "n_packets": pts_info["n_packets"],
        "n_pts": len(pts),
        "n_frame_features": metrics["n_frames"],
        "frames_aligned": (metrics["n_frames"] == len(pts)),
        "n_frames": len(pts),
        "fps_avg": meta["video"]["avg_frame_rate"],
        "resolution": [metrics["width"], metrics["height"]],
        "shot_count": len(shots),
        "keyframe_count": len(keyframes),
        "ocr_entry_count": len(ocr_entries),
        "ocr_provider": ocr_provider,
        "ocr_texts": [e["text"] for e in ocr_entries],
        "ocr_conf_min": [e["conf"] for e in ocr_entries],
        "objects_status": objects_status,
        "objects_count": len(objects_entries),
        "objects_info": objects_info,
        "warnings": warnings,
        "alignment": alignment,
        "alignment_detail": alignment_detail,
        "media_index_path": str(index_path) if index_path else None,
        "media_index_error": index_error,
        "quality": quality,
        "quality_detail": quality_detail,
        "shot_backend": det_info.get("backend"),
        "shot_info": {k: v for k, v in det_info.items() if k != "scores_round"},
        "keyframes": keyframes,
        "image_paths": {str(k): v for k, v in image_paths.items()},
        "keyframe_inline": {
            k: (inline.get(k) if inline else None)
            for k in ("t_encode_ms", "t_io_ms", "n_encoded", "n_written",
                      "peak_bgr_bytes", "peak_jpg_bytes")
        } if inline else None,
        "keyframe_fallback_frames": kf_fallback,
        "ocr_blocks": ocr_blocks_detail,
        "stages_ms": stages,
        "ocr_engine_load_ms": ocr_load_ms,
        "stream_meta": timeline["stream_meta"],
        "duration_s": duration_s,
        "audio_peak": audio_peak,
        "source": source,
        "bench_written_at": time.time(),
    }
    bench = _jsonable(bench)
    (out / "bench.json").write_text(json.dumps(bench, ensure_ascii=False, indent=2), encoding="utf-8")
    if verbose:
        ac = alignment
        print(f"[{mid_str}] frames={len(pts)} shots={len(shots)} kf={len(keyframes)} "
              f"ocr={len(ocr_entries)} objects={len(objects_entries)}({objects_status}) "
              f"residual_ms={ac['residual_ms']} state={ac['state']} "
              f"total_ms={stages['total']}", flush=True)
    _progress("assemble", 1, 1, "timeline + bench written")
    return timeline, bench


# --------------------------------------------------------------------------- #
# 9. 夹具套件
# --------------------------------------------------------------------------- #
def run_suite(fixtures_dir: str = DEFAULT_FIXTURES, out_root: str = DEFAULT_RUNS,
              run_ocr: bool = True, shot_detector: str = "auto",
              run_objects: bool = True, verbose: bool = True) -> dict:
    fixture_dir = Path(fixtures_dir)
    out = Path(out_root)
    out.mkdir(parents=True, exist_ok=True)
    manifest = json.loads((fixture_dir / "fixtures_manifest.json").read_text(encoding="utf-8"))
    engine = None
    load_ms = 0.0
    if run_ocr:
        t = time.perf_counter()
        engine = get_ocr_engine()
        load_ms = _elapsed_ms(t)
    results: list[dict] = []
    for clip in manifest.get("clips", []):
        name = clip["name"]
        video = clip["file"]
        mid = "m-" + re.sub(r"[^A-Za-z0-9_-]+", "-", name)
        tl, bench = process_video(
            video, out / name, media_id=mid, source="synthetic",
            run_ocr=run_ocr, ocr_engine=engine, shot_detector=shot_detector,
            run_objects=run_objects, verbose=verbose,
        )
        bench["expected_residual_ms"] = clip.get("expected_residual_ms")
        bench["expected_flash_media_times_s"] = clip.get("flash_media_times_s")
        bench["expected_beep_center_media_t_s"] = clip.get("beep_center_media_t_s")
        bench["residual_error_ms"] = round(
            float(bench["alignment"]["residual_ms"]) - float(clip.get("expected_residual_ms") or 0.0), 1)
        results.append(bench)
        if verbose:
            print(f"    expected={clip.get('expected_residual_ms'):.0f} ms  "
                  f"measured={bench['alignment']['residual_ms']} ms  err={bench['residual_error_ms']} ms  "
                  f"state={bench['alignment']['state']}", flush=True)
    suite_bench = {
        "suite": "vision-p0",
        "fixtures_manifest": str(fixture_dir / "fixtures_manifest.json"),
        "out_root": str(out),
        "ocr_engine_load_ms_suite": round(load_ms, 1),
        "clips": results,
        "generated_at_unix": time.time(),
    }
    suite_bench = _jsonable(suite_bench)
    (out / "bench.json").write_text(json.dumps(suite_bench, ensure_ascii=False, indent=2), encoding="utf-8")
    if verbose:
        print(f"[suite] {len(results)} clips -> {out / 'bench.json'} (ocr load {round(load_ms, 1)} ms)", flush=True)
    return suite_bench


# --------------------------------------------------------------------------- #
# 10. 自测
# --------------------------------------------------------------------------- #
FORBIDDEN_KEYS = {"private", "faces", "expressions", "facial_cues"}
REQUIRED_TOP = ["schema_version", "media_id", "duration_s", "stream_meta", "audio_offset_s",
                "tracks", "quality", "alignment_check", "provenance"]
REQUIRED_STREAM_META = ["fmt_start_s", "a_start_s", "v_start_s"]
REQUIRED_VISUAL = ["shots", "keyframes", "ocr", "scenes"]
VALID_VISUAL_QUALITY = {"ok", "low_res", "dark", "blurry"}
VALID_AUDIO_QUALITY = {"ok", "noisy", "silent"}
VALID_ALIGN_STATES = {"ok", "minor_drift", "alignment_suspect"}


def _find_forbidden(obj, path="") -> list[str]:
    hits: list[str] = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            p = f"{path}.{k}" if path else k
            if k in FORBIDDEN_KEYS:
                hits.append(p)
            hits.extend(_find_forbidden(v, p))
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            hits.extend(_find_forbidden(v, f"{path}[{i}]"))
    return hits


def validate_timeline(tl: dict) -> list[str]:
    """校验公开 schema 子集 + 判档一致性；返回问题列表（空 = 通过）。"""
    errs: list[str] = []
    if not isinstance(tl, dict):
        return ["timeline 不是 dict"]
    for k in REQUIRED_TOP:
        if k not in tl:
            errs.append(f"缺少顶层键 {k}")
    sm = tl.get("stream_meta", {})
    for k in REQUIRED_STREAM_META:
        if k not in sm:
            errs.append(f"stream_meta 缺少 {k}")
    tr = tl.get("tracks", {})
    for k in ("audio", "visual"):
        if k not in tr:
            errs.append(f"tracks 缺少 {k}")
    vis = tr.get("visual", {})
    for k in REQUIRED_VISUAL:
        if k not in vis:
            errs.append(f"tracks.visual 缺少 {k}")
    aud = tr.get("audio", {})
    for k in ("speech", "vad", "acoustics", "events", "speakers"):
        if k not in aud:
            errs.append(f"tracks.audio 缺少 {k}")
    q = tl.get("quality", {})
    # 纯音频（media_kind=="audio"，无视频轨）：视觉不适用 → 允许 not_applicable 哨兵；
    # 其它时间轴仍只认固定枚举（质量/对齐/物体轨都是）。
    audio_only = tl.get("media_kind") == "audio"
    if q.get("visual") not in VALID_VISUAL_QUALITY and not (audio_only and q.get("visual") == "not_applicable"):
        errs.append(f"quality.visual 非法: {q.get('visual')}")
    if q.get("audio") not in VALID_AUDIO_QUALITY:
        errs.append(f"quality.audio 非法: {q.get('audio')}")
    ac = tl.get("alignment_check", {})
    for k in ("state", "offset_estimate", "residual_ms", "clock_drift_ms", "event_lag_ms", "source",
              "measured"):
        if k not in ac:
            errs.append(f"alignment_check 缺少 {k}")
    if "measured" in ac and not isinstance(ac.get("measured"), bool):
        errs.append(f"alignment_check.measured 必须是 bool: {ac.get('measured')!r}")
    align_na = bool(audio_only and ac.get("state") == "not_applicable" and ac.get("measured") is False)
    if ac.get("state") not in VALID_ALIGN_STATES and not align_na:
        errs.append(f"alignment_check.state 非法: {ac.get('state')}")
    elif (not align_na and "residual_ms" in ac
          and ac.get("state") != classify_alignment(ac["residual_ms"])):
        errs.append(f"alignment_check.state 与 residual_ms 不一致: {ac.get('state')} vs "
                    f"{classify_alignment(ac['residual_ms'])}")
    for i, s in enumerate(vis.get("shots", [])):
        for k in ("t0", "t1", "score"):
            if k not in s:
                errs.append(f"shots[{i}] 缺少 {k}")
        if "t0" in s and "t1" in s and s["t1"] < s["t0"]:
            errs.append(f"shots[{i}] t1 < t0")
    for i, kf in enumerate(vis.get("keyframes", [])):
        for k in ("t", "path", "why"):
            if k not in kf:
                errs.append(f"keyframes[{i}] 缺少 {k}")
    for i, o in enumerate(vis.get("ocr", [])):
        for k in ("t0", "t1", "text", "conf"):
            if k not in o:
                errs.append(f"ocr[{i}] 缺少 {k}")
    # §4.6 通用物体轨迹（可选字段：旧 timeline 无此键仍通过）
    if ("objects_status" in vis and vis.get("objects_status") not in OBJECTS_STATUS_VALUES
            and not (audio_only and vis.get("objects_status") == "not_applicable")):
        errs.append(f"tracks.visual.objects_status 非法: {vis.get('objects_status')}")
    if "objects" in vis:
        objs = vis.get("objects")
        if not isinstance(objs, list):
            errs.append("tracks.visual.objects 不是 list")
        else:
            for i, o in enumerate(objs):
                if not isinstance(o, dict):
                    errs.append(f"objects[{i}] 不是 dict")
                    continue
                for k in ("track_id", "cls", "t0", "t1", "states", "state", "evidence_kind"):
                    if k not in o:
                        errs.append(f"objects[{i}] 缺少 {k}")
                if "state" in o and o.get("state") not in ("clear", "weak", "unclear"):
                    errs.append(f"objects[{i}].state 非法: {o.get('state')}")
                tt0, tt1 = o.get("t0"), o.get("t1")
                if isinstance(tt0, (int, float)) and isinstance(tt1, (int, float)) and tt1 < tt0:
                    errs.append(f"objects[{i}] t1 < t0")
                states = o.get("states")
                if not isinstance(states, list) or not states:
                    errs.append(f"objects[{i}].states 需要非空 list")
                else:
                    for j, s in enumerate(states):
                        if not isinstance(s, dict):
                            errs.append(f"objects[{i}].states[{j}] 不是 dict")
                            continue
                        for k in ("t", "bbox", "conf"):
                            if k not in s:
                                errs.append(f"objects[{i}].states[{j}] 缺少 {k}")
                        bb = s.get("bbox")
                        if not (isinstance(bb, list) and len(bb) == 4):
                            errs.append(f"objects[{i}].states[{j}].bbox 需要 4 元 list")
    # 音频合流状态（可选字段，由 audio_merge 写；单独跑视觉时为 missing）
    if "audio_track" in tl and tl.get("audio_track") not in ("ok", "missing"):
        errs.append(f"audio_track 非法: {tl.get('audio_track')}")
    if "warnings" in tl and not isinstance(tl.get("warnings"), list):
        errs.append("warnings 不是 list")
    for hit in _find_forbidden(tl):
        errs.append(f"公开文件出现禁止字段: {hit}")
    if tl.get("schema_version") != SCHEMA_VERSION:
        errs.append(f"schema_version 不是 {SCHEMA_VERSION}")
    return errs


def run_selftest(runs_dir: str | None = None) -> bool:
    ok = True
    checks: list[tuple[str, bool, str]] = []

    def chk(name, cond, detail=""):
        nonlocal ok
        checks.append((name, bool(cond), detail))
        if not cond:
            ok = False

    # --- 判档边界（严格大于）---
    chk("classify 0", classify_alignment(0.0) == "ok")
    chk("classify 150.0 → ok", classify_alignment(150.0) == "ok")
    chk("classify 150.1 → minor_drift", classify_alignment(150.1) == "minor_drift")
    chk("classify 300.0 → minor_drift", classify_alignment(300.0) == "minor_drift")
    chk("classify 300.1 → alignment_suspect", classify_alignment(300.1) == "alignment_suspect")
    chk("classify -400 → alignment_suspect", classify_alignment(-400.0) == "alignment_suspect")

    # --- compute_alignment ---
    a = compute_alignment(2.0, 2.3)
    chk("compute +300 ms", abs(a["residual_ms"] - 300.0) < 1e-6 and a["state"] == "minor_drift"
        and abs(a["offset_estimate"] - 0.3) < 1e-9, json.dumps(a))
    a = compute_alignment(2.0, 2.45)
    chk("compute +450 ms", a["state"] == "alignment_suspect" and a["residual_ms"] == 450.0)
    a = compute_alignment(2.0, 1.9)
    chk("compute -100 ms", a["state"] == "ok" and a["residual_ms"] == -100.0)
    chk("rounding 3 decimals", a["offset_estimate"] == -0.1)
    chk("compute measured=true", a.get("measured") is True)

    # --- objects PTS 采样核对（新路径 time_source=pts）---
    import copy as _copy

    _ppts = [0.0, 0.08, 0.16, 0.24, 0.32]
    _pres = {"time_source": "pts", "n_samples": 3, "sample_frame_indices": [0, 2, 4],
             "sample_times_s": [0.0, 0.16, 0.32],
             "objects": [{"t0": 0.0, "t1": 0.32, "states": [{"t": 0.0}, {"t": 0.32}]}]}
    _ok, _d = objects_pts_check(_ppts, _pres)
    chk("objects pts check aligned", _ok, json.dumps(_d))
    _bad = _copy.deepcopy(_pres); _bad["sample_times_s"][1] = 0.10
    _ok, _d = objects_pts_check(_ppts, _bad)
    chk("objects pts check 偏差被拒", (not _ok) and _d.get("reason") == "sample_time_not_pts_aligned",
        json.dumps(_d))

    # --- objects / audio_track 可选 schema 断言 ---
    import copy as _copy

    def _min_tl():
        return {
            "schema_version": SCHEMA_VERSION, "media_id": "m-selftest", "duration_s": 1.0,
            "stream_meta": {"fmt_start_s": 0.0, "a_start_s": 0.0, "v_start_s": 0.0},
            "audio_offset_s": 0.0, "audio_track": "missing", "warnings": [],
            "tracks": {
                "audio": {"speech": [], "vad": [], "acoustics": [], "events": [], "speakers": []},
                "visual": {
                    "shots": [{"t0": 0.0, "t1": 1.0, "score": 0.0}],
                    "keyframes": [], "ocr": [],
                    "objects": [{
                        "track_id": "obj1", "cls": "cup", "t0": 0.2, "t1": 0.8,
                        "states": [{"t": 0.2, "bbox": [1, 2, 3, 4], "conf": 0.9},
                                   {"t": 0.8, "bbox": [1, 2, 3, 4], "conf": 0.8}],
                        "state": "clear", "evidence_kind": "detector",
                        "velocity": [0.0, 0.0], "speed_px_s": 0.0,
                    }],
                    "objects_status": "ok",
                    "scenes": [],
                },
            },
            "quality": {"visual": "ok", "audio": "ok"},
            "alignment_check": {"state": "ok", "offset_estimate": 0.0, "residual_ms": 0.0,
                                "clock_drift_ms": 0.0, "event_lag_ms": 0.0, "source": "auto",
                                "measured": True},
            "provenance": {"audio_sidecar": AUDIO_SIDECAR, "sense_version": SENSE_VERSION,
                           "addon_api_version": ADDON_API_VERSION, "models": {}},
        }

    good = _min_tl()
    chk("objects schema valid", not validate_timeline(good), "; ".join(validate_timeline(good)))
    b = _copy.deepcopy(good); b["tracks"]["visual"]["objects"][0]["state"] = "bad"
    chk("objects.state 非法被拒", any("objects[0].state" in e for e in validate_timeline(b)))
    b = _copy.deepcopy(good); b["tracks"]["visual"]["objects"][0]["t1"] = 0.1
    chk("objects t1<t0 被拒", any("t1 < t0" in e for e in validate_timeline(b)))
    b = _copy.deepcopy(good); b["tracks"]["visual"]["objects"][0].pop("track_id")
    chk("objects 缺 track_id 被拒", any("track_id" in e for e in validate_timeline(b)))
    b = _copy.deepcopy(good); b["tracks"]["visual"]["objects"][0]["states"][0]["bbox"] = [1, 2, 3]
    chk("objects bbox 非 4 元被拒", any("bbox" in e for e in validate_timeline(b)))
    b = _copy.deepcopy(good); b["audio_track"] = "weird"
    chk("audio_track 非法被拒", any("audio_track" in e for e in validate_timeline(b)))
    b = _copy.deepcopy(good); b["alignment_check"]["measured"] = False
    chk("alignment measured=false 占位合法", not validate_timeline(b), "; ".join(validate_timeline(b)))
    b = _copy.deepcopy(good); b["alignment_check"].pop("measured")
    chk("alignment 缺 measured 被拒", any("measured" in e for e in validate_timeline(b)))
    b = _copy.deepcopy(good); b["alignment_check"]["measured"] = "yes"
    chk("alignment measured 非 bool 被拒", any("measured" in e for e in validate_timeline(b)))
    b = _copy.deepcopy(good); del b["tracks"]["visual"]["objects"]; del b["tracks"]["visual"]["objects_status"]
    chk("旧 timeline 无 objects 仍通过", not validate_timeline(b), "; ".join(validate_timeline(b)))
    b = _copy.deepcopy(good); b["tracks"]["visual"]["objects"] = []; b["tracks"]["visual"]["objects_status"] = "skipped_vfr"
    chk("VFR 跳过 objects 合法", not validate_timeline(b), "; ".join(validate_timeline(b)))

    # --- media_index.json helper（临时目录，不碰真实数据）---
    import tempfile as _tempfile
    import shutil as _shutil

    _root = Path(_tempfile.mkdtemp(prefix="sense_selftest_idx_"))
    try:
        _tl1 = _copy.deepcopy(good); _tl1["media_id"] = "m-a"; _tl1["duration_s"] = 1.0
        _out = _root / "media" / "m-a"; _out.mkdir(parents=True)
        _ip = update_media_index(_out, _tl1, _out / "sense_timeline.json")
        chk("media_index auto 写到 <root>/media_index.json",
            isinstance(_ip, Path) and _ip == _root / "media_index.json" and _ip.is_file())
        _idx = json.loads(_ip.read_text(encoding="utf-8")) if isinstance(_ip, Path) and _ip.is_file() else {}
        _e = (_idx.get("entries") or {}).get("m-a") or {}
        _need = ["schema_version", "media_id", "created_at", "duration_s", "path", "quality",
                 "alignment_state", "alignment_measured", "objects_count"]
        chk("media_index 条目字段齐", all(k in _e for k in _need) and _e.get("alignment_measured") is True,
            json.dumps(_e, ensure_ascii=False))
        _tl2 = _copy.deepcopy(_tl1); _tl2["duration_s"] = 2.5
        update_media_index(_out, _tl2, _out / "sense_timeline.json")
        _tl3 = _copy.deepcopy(_tl1); _tl3["media_id"] = "m-b"
        _out3 = _root / "media" / "m-b"; _out3.mkdir(parents=True)
        update_media_index(_out3, _tl3, _out3 / "sense_timeline.json")
        _idx2 = json.loads(_ip.read_text(encoding="utf-8")) if isinstance(_ip, Path) and _ip.is_file() else {}
        _ents = _idx2.get("entries") or {}
        chk("media_index 按 media_id 覆盖+追加",
            set(_ents.keys()) == {"m-a", "m-b"} and _ents["m-a"].get("duration_s") == 2.5)
        _other = _root / "runs" / "clip"; _other.mkdir(parents=True)
        _ip_auto = update_media_index(_other, _tl1, _other / "sense_timeline.json")
        chk("media_index 非 media 目录 auto 不写",
            _ip_auto is None and not (_root / "runs" / "media_index.json").exists())
        chk("media_index 无遗留 tmp", not list(_root.rglob("media_index.json.tmp.*")))
    finally:
        _shutil.rmtree(_root, ignore_errors=True)

    # --- 已产出的 timeline 校验 ---
    rd = Path(runs_dir or DEFAULT_RUNS)
    tl_files = sorted(rd.glob("*/sense_timeline.json"))
    for f in tl_files:
        tl = json.loads(f.read_text(encoding="utf-8"))
        errs = validate_timeline(tl)
        chk(f"validate {f.parent.name}", not errs, "; ".join(errs))

    passed = sum(1 for _, c, _ in checks if c)
    for name, cond, detail in checks:
        print(("PASS " if cond else "FAIL ") + name + (("  " + detail) if (detail and not cond) else ""))
    print(f"[selftest] {passed}/{len(checks)} passed; timelines checked: {len(tl_files)}")
    return ok


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #
def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="vision_proto.py", description="观听·见微 P0 公开视觉轻轨原型")
    sub = ap.add_subparsers(dest="cmd")

    ps = sub.add_parser("suite", help="在合成夹具上跑全套并输出 bench.json")
    ps.add_argument("--fixtures", default=DEFAULT_FIXTURES)
    ps.add_argument("--out", default=DEFAULT_RUNS)
    ps.add_argument("--no-ocr", action="store_true")
    ps.add_argument("--no-objects", action="store_true")
    ps.add_argument("--shot-detector", default="auto", choices=["auto", "scenedetect", "cv2"])

    pv = sub.add_parser("video", help="处理单个视频")
    pv.add_argument("video")
    pv.add_argument("--out", required=True)
    pv.add_argument("--media-id", default=None)
    pv.add_argument("--source", default="auto", choices=["auto", "synthetic"])
    pv.add_argument("--no-ocr", action="store_true")
    pv.add_argument("--no-objects", action="store_true")
    pv.add_argument("--shot-detector", default="auto", choices=["auto", "scenedetect", "cv2"])

    pt = sub.add_parser("selftest", help="对齐度量/判档边界 + 已产出 timeline 校验")
    pt.add_argument("--runs", default=DEFAULT_RUNS)

    args = ap.parse_args(argv)
    if args.cmd == "suite":
        run_suite(args.fixtures, args.out, run_ocr=not args.no_ocr,
                  shot_detector=args.shot_detector, run_objects=not args.no_objects, verbose=True)
        return 0
    if args.cmd == "video":
        process_video(args.video, args.out, media_id=args.media_id, source=args.source,
                      run_ocr=not args.no_ocr, shot_detector=args.shot_detector,
                      run_objects=not args.no_objects, verbose=True)
        return 0
    if args.cmd == "selftest":
        return 0 if run_selftest(args.runs) else 1
    ap.print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())
