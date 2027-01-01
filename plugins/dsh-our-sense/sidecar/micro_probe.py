# -*- coding: utf-8 -*-
"""micro_probe.py - 观听·见微 v0.6 显微探针（原型，0 新模型权重）

纯物理复算：ffmpeg + OpenCV + numpy + Pillow。
不加载任何模型权重，不做身份/情绪/文字判断；只出物理量测与轨迹图。

四块原语:
  burst_frames(src, t0, t1, fps=30, roi=None, out_dir=None)  局部高帧率解帧（真实 PTS）
  audio_envelope(src, t0, t1, band_hz=(2000,8000), hop_ms=10) 毫秒级高频声学包络
  track_points(frames, pts=None, ...)                          LK 亚像素点追踪 + FB 校验
  render_projection(tracks, audio_env, out_png, rigid_ratio)   两点刚体延长线投影 -> 白底 PNG
聚合入口:
  micro_probe(src_or_media, t0, t1, mode=..., ...) -> dict

时间约定（方案 §3.1）:
  t_media = stream_pts - fmt_start（ffmpeg -copyts 保留的 stream PTS，见 ffprobe frame.pts_time）。
  不用帧号×fps 推时间（VFR 也能拿到真实时间码）。

CLI:
  python micro_probe.py burst  --src X --t0 0.5 --t1 2.5 [--fps 30] [--roi x,y,w,h] [--out-dir D]
  python micro_probe.py audio  --src X --t0 0.5 --t1 2.5 [--band 2000,8000] [--hop-ms 10]
  python micro_probe.py track  --src X --t0 0.5 --t1 2.5 [--fps 30] [--roi ...] [--seeds "x,y;x,y"]
                               [--rigid 2.0] [--active "a,b;c,d"] [--out-dir D]
  python micro_probe.py run    --src X --t0 0.5 --t1 2.5 --mode burst_frames|audio_envelope|track_project
  (--src 接受本地文件路径，或 media_id —— 从 <data>/media/<id>/ 的 meta.json / media_meta.json 找源路径)
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import sys
import time
from pathlib import Path

import numpy as np

import sense_paths  # noqa: E402  (sidecar 同目录)

# ---------------------------------------------------------------- 常量 / 错误

MAX_WINDOW_S = 15.0
MAX_FRAMES = 900
ALLOWED_FPS = (15, 30, 60)
DEFAULT_BAND_HZ = (2000.0, 8000.0)
DEFAULT_HOP_MS = 10.0
DEFAULT_WIN_MS = 20.0
DEFAULT_SR = 16000

# 状态: ok | uncertain | lost
STATUS_OK = "ok"
STATUS_UNCERTAIN = "uncertain"
STATUS_LOST = "lost"


class MicroProbeError(Exception):
    """带错误码的探针错误；CLI 会转成 {"ok": false, "error": code}。"""

    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}" if message else code)


# ---------------------------------------------------------------- 路径 / 工具

def _repo_root() -> Path:
    # 兼容旧布局：包根上两级（tools/our-sense -> 工作区根，如 <workspace>）
    return Path(sense_paths.workspace_root())


def _find_bin(name: str) -> str:
    """ffmpeg / ffprobe：SENSE_* / 无前缀 env -> PATH -> <workspace>\\tools\\bin -> <包根>\\bin。"""
    found = sense_paths.find_bin(name, ("SENSE_" + name.upper(), name.upper()))
    if found:
        return found
    raise MicroProbeError("ERR_FFMPEG_MISSING", f"cannot find {name} (tools/bin or PATH)")


def _default_data_dir() -> Path:
    for env in ("SENSE_DATA_DIR", "EAR_DATA_DIR"):
        v = os.environ.get(env)
        if v and Path(v).is_dir():
            return Path(v)
    root = _repo_root()
    cand = root / "tools" / "our-ear" / "data"
    if cand.is_dir():
        return cand
    pkg_data = Path(sense_paths.PKG_ROOT) / "data"
    if pkg_data.is_dir():
        return pkg_data
    return root / "data"


def _run(cmd, timeout=300, input_bytes=None):
    try:
        p = subprocess.run(
            cmd,
            input=input_bytes,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        raise MicroProbeError("ERR_TIMEOUT", f"subprocess timeout after {timeout}s: {cmd[0]}")
    return p.returncode, p.stdout, p.stderr


def _parse_rate(s) -> float:
    try:
        if "/" in str(s):
            a, b = str(s).split("/", 1)
            b = float(b)
            return float(a) / b if b else 0.0
        return float(s)
    except Exception:
        return 0.0


def _probe_media(src: str) -> dict:
    """ffprobe 一次性拿 format/stream 元数据（不扫全部帧）。"""
    ffprobe = _find_bin("ffprobe")
    cmd = [
        ffprobe, "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", src,
    ]
    rc, out, err = _run(cmd, timeout=60)
    if rc != 0:
        raise MicroProbeError("ERR_PROBE_FAILED", (err or b"").decode("utf-8", "replace")[:400])
    try:
        d = json.loads((out or b"{}").decode("utf-8", "replace"))
    except Exception as e:
        raise MicroProbeError("ERR_PROBE_FAILED", f"bad ffprobe output: {e}")
    fmt = d.get("format", {}) or {}
    streams = d.get("streams", []) or []
    v = next((s for s in streams if s.get("codec_type") == "video"), None)
    a = next((s for s in streams if s.get("codec_type") == "audio"), None)

    def _f(x, default=0.0):
        try:
            return float(x)
        except Exception:
            return default

    info = {
        "fmt_start": _f(fmt.get("start_time"), 0.0),
        "duration": _f(fmt.get("duration"), 0.0),
        "format_name": fmt.get("format_name", ""),
        "has_video": v is not None,
        "has_audio": a is not None,
        "v_start": _f(v.get("start_time"), 0.0) if v else None,
        "a_start": _f(a.get("start_time"), 0.0) if a else None,
        "width": int(v.get("width", 0)) if v else 0,
        "height": int(v.get("height", 0)) if v else 0,
        "fps": _parse_rate(v.get("avg_frame_rate", "0/1")) if v else 0.0,
        "r_fps": _parse_rate(v.get("r_frame_rate", "0/1")) if v else 0.0,
        "v_codec": v.get("codec_name", "") if v else "",
        "a_codec": a.get("codec_name", "") if a else "",
        "a_sample_rate": int(a.get("sample_rate", 0) or 0) if a else 0,
    }
    if info["fps"] <= 0:
        info["fps"] = info["r_fps"]
    return info


# ---------------------------------------------------------------- 源解析

def resolve_source(src_or_media, data_dir=None):
    """返回 (src_path, media_id|None)。

    - 若传入的是存在的文件路径 -> 直接使用，media_id=None。
    - 否则当作 media_id，在 <data>/media/<id>/ 下找源路径：
        优先 media_meta.json（方案 §7.5 的字段名），再找现有 ear 的 meta.json（字段 src / source_path），
        再找 timeline.json 的 media 字段。
      找不到或源文件不存在 -> 抛 MicroProbeError("ERR_SRC_NOT_FOUND")。
    """
    s = str(src_or_media)
    p = Path(s)
    if p.is_file():
        return str(p.resolve()), None

    root = Path(data_dir) if data_dir else _default_data_dir()
    mdir = root / "media" / s
    if not mdir.is_dir():
        raise MicroProbeError("ERR_SRC_NOT_FOUND", f"neither a file path nor a known media_id: {s}")

    key_order = ("source_path", "src", "path", "video_path", "source", "media_path", "file")
    for fn in ("media_meta.json", "meta.json", "timeline.json"):
        f = mdir / fn
        if not f.is_file():
            continue
        try:
            d = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        # timeline 的源信息可能在 media 子对象里
        cand_objs = [d]
        if isinstance(d.get("media"), dict):
            cand_objs.append(d["media"])
        for obj in cand_objs:
            if not isinstance(obj, dict):
                continue
            for k in key_order:
                v = obj.get(k)
                if not isinstance(v, str) or not v.strip():
                    continue
                vp = Path(v)
                for cand in (vp, mdir / vp, _repo_root() / vp):
                    if cand.is_file():
                        return str(cand.resolve()), s
    raise MicroProbeError(
        "ERR_SRC_NOT_FOUND",
        f"media {s}: no usable source path in media_meta.json/meta.json/timeline.json "
        f"(dir={mdir}); pass --src <video path>",
    )


# ---------------------------------------------------------------- 1) burst_frames

_SHOWINFO_PTS = re.compile(r"pts_time:\s*([-+]?[0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?)")


def burst_frames(src, t0, t1, fps=30, roi=None, out_dir=None,
                 max_frames=MAX_FRAMES, max_window_s=MAX_WINDOW_S):
    """局部高帧率解帧，保留真实 stream PTS。

    返回 dict:
      ok, mode="burst_frames", src, t0, t1 (实际窗口, 秒, 媒体时间), t0_req, t1_req,
      fps_requested, source_fps, fmt_start_s,
      frames: [{"index", "t" (=t_media), "t_stream_pts", "path"}, ...],
      frame_count, out_dir, roi,
      truncated (bool), truncated_reason (None|"window"|"max_frames"|"actual_frames"),
      limits: {max_window_s, max_frames}, warnings: [...],
      pts_source: 说明文字, evidence_kind: "measured"

    实现:
      ffmpeg -copyts -ss t0 -t dur -i src -an -vf [crop=...,][select=...,]showinfo
             -fps_mode passthrough -frames:v max_frames frames/f_%06d.png
      - showinfo 打在 select 之后、输出之前，pts_time 是 stream PTS（实测 -copyts 下保留原始值）。
      - t_media = pts_time - format.start_time。
      - 源帧率高于请求 fps（> fps*1.05）时用 select 滤镜按时间间隔抽帧（不重写 PTS）；
        源帧率 <= 请求 fps 时保留全部源帧（不插值）。fps 同时用于估算上限。
      - 硬上限：窗口 <= max_window_s（默认 15s），帧数 <= max_frames（默认 900）。
    """
    fps = float(fps)
    if fps <= 0:
        raise MicroProbeError("ERR_BAD_ARGS", f"fps must be > 0, got {fps}")
    t0 = float(t0)
    t1 = float(t1)
    if t1 <= t0:
        raise MicroProbeError("ERR_BAD_ARGS", f"need t1 > t0, got t0={t0} t1={t1}")
    if t0 < 0:
        raise MicroProbeError("ERR_BAD_ARGS", f"t0 must be >= 0, got {t0}")
    max_window_s = min(float(max_window_s), MAX_WINDOW_S)
    max_frames = min(int(max_frames), MAX_FRAMES)
    if max_frames < 1:
        raise MicroProbeError("ERR_BAD_ARGS", "max_frames must be >= 1")

    src = str(src)
    info = _probe_media(src)
    if not info["has_video"]:
        raise MicroProbeError("ERR_NO_VIDEO", f"{src}: no video stream")
    if roi is not None:
        roi = [int(v) for v in roi]
        if len(roi) != 4:
            raise MicroProbeError("ERR_BAD_ARGS", "roi must be [x, y, w, h]")
        rx, ry, rw, rh = roi
        if rx < 0 or ry < 0 or rw <= 0 or rh <= 0 or rx + rw > info["width"] or ry + rh > info["height"]:
            raise MicroProbeError("ERR_ROI_INVALID",
                                  f"roi={roi} outside frame {info['width']}x{info['height']}")

    warnings = []
    truncated = False
    reasons = []
    t1_req = t1
    t0_req = t0

    # 窗口上限
    if t1 - t0 > max_window_s:
        t1 = t0 + max_window_s
        truncated = True
        reasons.append("window")
        warnings.append(f"window {t1_req - t0:.3f}s > {max_window_s}s -> truncated to {max_window_s}s")

    # 帧数上限（按请求 fps 估算，先截窗口）
    est = int(math.ceil((t1 - t0) * fps))
    if est > max_frames:
        t1 = t0 + max_frames / fps
        truncated = True
        reasons.append("max_frames")
        warnings.append(f"est frames {est} > {max_frames} -> t1 truncated to {t1:.3f}s")
        est = max_frames
    dur = t1 - t0

    out_dir = Path(out_dir) if out_dir else Path(_default_tmp_dir(src, t0, t1))
    frames_dir = out_dir / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)
    # 清掉上一次的帧（只清本函数写的 f_*.png）
    for old in frames_dir.glob("f_*.png"):
        try:
            old.unlink()
        except OSError:
            pass

    src_fps = info["fps"] or 0.0
    resample = src_fps > fps * 1.05
    if resample:
        step = (1.0 / fps) * 0.92
        vf_select = f"select='isnan(prev_selected_t)+gte(t-prev_selected_t,{step:.6f})'"
    else:
        vf_select = None

    vf_parts = []
    if roi is not None:
        rx, ry, rw, rh = roi
        vf_parts.append(f"crop={rw}:{rh}:{rx}:{ry}:exact=1")
    if vf_select:
        vf_parts.append(vf_select)
    vf_parts.append("showinfo")
    vf = ",".join(vf_parts)

    pattern = str(frames_dir / "f_%06d.png")
    cmd = [
        _find_bin("ffmpeg"), "-hide_banner", "-nostats", "-loglevel", "info", "-y",
        "-copyts", "-ss", f"{t0:.6f}", "-t", f"{dur:.6f}", "-i", src,
        "-an", "-vf", vf, "-fps_mode", "passthrough",
        "-frames:v", str(max_frames), "-q:v", "1", "-start_number", "0", pattern,
    ]
    rc, out, err = _run(cmd, timeout=600)
    err_txt = (err or b"").decode("utf-8", "replace")
    files = sorted(frames_dir.glob("f_*.png"))
    if not files:
        raise MicroProbeError("ERR_DECODE_FAILED",
                              f"ffmpeg produced no frames (rc={rc}): {err_txt[-400:]}")
    pts = []
    for line in err_txt.splitlines():
        if "Parsed_showinfo" not in line:
            continue
        m = _SHOWINFO_PTS.search(line)
        if m:
            pts.append(float(m.group(1)))
    if len(pts) < len(files):
        raise MicroProbeError(
            "ERR_PTS_MISMATCH",
            f"showinfo pts lines ({len(pts)}) < decoded frames ({len(files)})",
        )
    # -frames:v 会让 showinfo 多打一行（被截掉的那帧）——只取实际写出的帧数
    pts = pts[:len(files)]

    fmt_start = info["fmt_start"]
    frames = []
    prev_pts = None
    non_mono = False
    for i, p in enumerate(files):
        stream_pts = pts[i]
        if prev_pts is not None and stream_pts < prev_pts - 1e-6:
            non_mono = True
        prev_pts = stream_pts
        t_media = round(stream_pts - fmt_start, 6)
        frames.append({
            "index": i,
            "t": t_media,
            "t_stream_pts": round(stream_pts, 6),
            "path": str(p),
        })

    n = len(frames)
    if n >= max_frames and (truncated or est < max_frames):
        if "max_frames" not in reasons:
            reasons.append("actual_frames")
        truncated = True
        warnings.append(f"decoded frames hit hard cap {max_frames} (actual source frame count higher than est)")
    if non_mono:
        warnings.append("PTS non-monotonic in window; kept file order (do not assume uniform spacing)")
    if resample:
        warnings.append(f"source fps {src_fps:.2f} > requested {fps:g}; frame selection by PTS interval (no timestamp rewrite)")
    elif src_fps and src_fps < fps * 0.95:
        warnings.append(f"source fps {src_fps:.2f} < requested {fps:g}; kept every source frame (no interpolation)")

    return {
        "ok": True,
        "mode": "burst_frames",
        "evidence_kind": "measured",
        "src": src,
        "t0": round(t0, 6),
        "t1": round(t1, 6),
        "t0_req": round(t0_req, 6),
        "t1_req": round(t1_req, 6),
        "fps_requested": fps,
        "source_fps": round(src_fps, 4) if src_fps else None,
        "fmt_start_s": fmt_start,
        "v_start_s": info["v_start"],
        "frames": frames,
        "frame_count": n,
        "out_dir": str(out_dir),
        "roi": roi,
        "roi_offset": [roi[0], roi[1]] if roi else [0, 0],
        "truncated": truncated,
        "truncated_reason": ",".join(reasons) if reasons else None,
        "limits": {"max_window_s": max_window_s, "max_frames": max_frames},
        "warnings": warnings,
        "pts_source": "ffmpeg showinfo pts_time with -copyts; t_media = stream_pts - fmt_start",
    }


def _default_tmp_dir(src: str, t0: float, t1: float) -> str:
    stem = Path(src).stem or "media"
    stem = re.sub(r"[^A-Za-z0-9_.-]+", "_", stem)[:40] or "media"
    base = _repo_root() / "tmp"
    try:
        base.mkdir(parents=True, exist_ok=True)
    except OSError:
        base = Path(os.environ.get("TEMP", "."))
    return str(base / f"micro_{stem}_{t0:.2f}-{t1:.2f}_{int(time.time() * 1000) % 100000}")


# ---------------------------------------------------------------- 2) audio_envelope

def _bandpass_fft(x: np.ndarray, sr: int, lo: float, hi: float) -> np.ndarray:
    """零相位 FFT 矩形带通（numpy 自实现，不用 scipy）。"""
    n = len(x)
    if n == 0:
        return x
    X = np.fft.rfft(x)
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    mask = (freqs >= lo) & (freqs <= hi)
    X = X * mask
    return np.fft.irfft(X, n=n)


def audio_envelope(src, t0, t1, band_hz=DEFAULT_BAND_HZ, hop_ms=DEFAULT_HOP_MS,
                   win_ms=DEFAULT_WIN_MS, sample_rate=DEFAULT_SR,
                   rel_threshold=0.15, min_active_ms=20.0, merge_gap_ms=40.0,
                   onset_k=3.0, max_window_s=MAX_WINDOW_S):
    """毫秒级高频声学探针。

    解 16k 单声道 PCM -> 去直流 -> 可选 FFT 带通 -> 短时 RMS 包络 / 谱通量 onset ->
    活跃微区间（阈值法，default-uncalibrated）。

    返回 dict:
      ok, mode="audio_envelope", src, t0, t1(实际窗口), t0_req, t1_req, truncated,
      sample_rate, band_hz, hop_ms, win_ms,
      t: [帧中心时间(媒体秒)], rms: [...], norm: [...] (0..1, 除以最大), onset_strength: [...] (0..1),
      peak_rms, peak_t, onset_times: [...], active_intervals: [[ts, te], ...],
      threshold: {...}, limits: {...}, warnings: [...], evidence_kind: "measured"
    时间对齐：样本 i 对应媒体时间 t0 + i/sr（ffmpeg -ss 输入 seek 精确到帧，实测偏差见报告）。
    局限：16k 采样 Nyquist=8k，band_hz 上限就是 8000；>8000 会被拒绝（ERR_BAND_INVALID）。
    阈值是经验默认（未标定），不代表任何语义结论。
    """
    src = str(src)
    t0 = float(t0)
    t1 = float(t1)
    if t1 <= t0:
        raise MicroProbeError("ERR_BAD_ARGS", f"need t1 > t0, got t0={t0} t1={t1}")
    if t0 < 0:
        raise MicroProbeError("ERR_BAD_ARGS", f"t0 must be >= 0, got {t0}")
    sr = int(sample_rate)
    if sr < 16000:
        sr = 16000  # 2-8k 带通需要 >=16k
    nyq = sr / 2.0
    if band_hz is not None:
        if len(band_hz) != 2:
            raise MicroProbeError("ERR_BAND_INVALID", "band_hz must be [low, high]")
        lo, hi = float(band_hz[0]), float(band_hz[1])
        if not (0 < lo < hi <= nyq):
            raise MicroProbeError(
                "ERR_BAND_INVALID",
                f"band_hz={band_hz} invalid for sr={sr} (0 < lo < hi <= {nyq}); "
                f"16k sampling cannot represent > 8000 Hz",
            )
        band = [lo, hi]
    else:
        band = None
    hop_ms = float(hop_ms)
    win_ms = float(win_ms)
    if hop_ms <= 0 or win_ms <= 0:
        raise MicroProbeError("ERR_BAD_ARGS", "hop_ms / win_ms must be > 0")
    if win_ms < hop_ms:
        win_ms = hop_ms

    max_window_s = min(float(max_window_s), MAX_WINDOW_S)
    truncated = False
    reasons = []
    warnings = []
    t0_req, t1_req = t0, t1
    if t1 - t0 > max_window_s:
        t1 = t0 + max_window_s
        truncated = True
        reasons.append("window")
        warnings.append(f"window {t1_req - t0:.3f}s > {max_window_s}s -> truncated to {max_window_s}s")
    dur = t1 - t0

    cmd = [
        _find_bin("ffmpeg"), "-hide_banner", "-loglevel", "error", "-nostats",
        "-ss", f"{t0:.6f}", "-t", f"{dur:.6f}", "-i", src,
        "-vn", "-map", "0:a:0?", "-ac", "1", "-ar", str(sr),
        "-f", "f32le", "pipe:1",
    ]
    rc, out, err = _run(cmd, timeout=300)
    err_txt = (err or b"").decode("utf-8", "replace")
    if rc != 0 and not out:
        raise MicroProbeError("ERR_AUDIO_DECODE", f"ffmpeg audio decode failed: {err_txt[:400]}")
    if not out:
        raise MicroProbeError("ERR_AUDIO_DECODE", "no audio samples decoded (no audio stream in window?)")
    x = np.frombuffer(out, dtype="<f4").astype(np.float64)
    if len(x) < 8:
        raise MicroProbeError("ERR_AUDIO_DECODE", f"too few audio samples: {len(x)}")
    x = x - x.mean()
    if band is not None:
        x = _bandpass_fft(x, sr, band[0], band[1])

    n = len(x)
    win = max(1, int(round(sr * win_ms / 1000.0)))
    hop = max(1, int(round(sr * hop_ms / 1000.0)))
    if n < win:
        xp = np.zeros(win, dtype=np.float64)
        xp[:n] = x
        x = xp
        n = win
        warnings.append("audio shorter than win_ms; zero-padded")
    nframes = 1 + (n - win) // hop
    w = np.hanning(win)
    w_norm = float(np.sqrt(np.sum(w * w)))
    rms = np.empty(nframes, dtype=np.float64)
    flux = np.zeros(nframes, dtype=np.float64)
    nfft = 1 << int(math.ceil(math.log2(max(win, 64))))
    prev_mag = None
    for i in range(nframes):
        seg = x[i * hop: i * hop + win]
        rms[i] = float(np.sqrt(np.sum((seg * w) ** 2)) / w_norm)
        mag = np.log1p(np.abs(np.fft.rfft(seg * w, n=nfft)))
        if prev_mag is not None:
            diff = mag - prev_mag
            flux[i] = float(np.sum(np.clip(diff, 0.0, None)))
        prev_mag = mag
    t_frames = t0 + (np.arange(nframes) * hop + win / 2.0) / sr
    max_rms = float(rms.max()) if nframes else 0.0
    norm = rms / max_rms if max_rms > 0 else np.zeros_like(rms)
    max_flux = float(flux.max())
    flux_norm = flux / max_flux if max_flux > 0 else np.zeros_like(flux)

    # onset 检测：median + k*MAD 阈值 + 局部极大 + 非极大抑制
    med = float(np.median(flux_norm))
    mad = float(np.median(np.abs(flux_norm - med))) * 1.4826
    thr_on = max(med + onset_k * mad, 0.12)
    nms = max(1, int(round(60.0 / hop_ms)))
    onset_idx = []
    for i in range(1, nframes - 1):
        v = flux_norm[i]
        if v < thr_on:
            continue
        if v < flux_norm[i - 1] or v <= flux_norm[i + 1]:
            continue
        if onset_idx and i - onset_idx[-1] < nms:
            if v > flux_norm[onset_idx[-1]]:
                onset_idx[-1] = i
            continue
        onset_idx.append(i)
    onset_times = [round(float(t_frames[i]), 6) for i in onset_idx]

    # 活跃微区间：norm >= rel_threshold，合并小间隙，剔除太短
    thr_e = float(rel_threshold) * 1.0
    mask = norm >= thr_e
    runs = []
    i = 0
    while i < nframes:
        if mask[i]:
            j = i
            while j + 1 < nframes and mask[j + 1]:
                j += 1
            runs.append((i, j))
            i = j + 1
        else:
            i += 1
    hop_s = hop / sr
    win_s = win / sr
    intervals = []
    for (i0, i1) in runs:
        ts = float(t_frames[i0] - hop_s / 2.0)
        te = float(t_frames[i1] + hop_s / 2.0)
        if intervals and ts - intervals[-1][1] <= merge_gap_ms / 1000.0:
            intervals[-1][1] = max(intervals[-1][1], te)
        else:
            intervals.append([ts, te])
    intervals = [[round(a, 6), round(b, 6)] for (a, b) in intervals
                 if (b - a) * 1000.0 >= float(min_active_ms) - 1e-6]
    peak_t = float(t_frames[int(np.argmax(norm))]) if nframes else t0

    return {
        "ok": True,
        "mode": "audio_envelope",
        "evidence_kind": "measured",
        "src": src,
        "t0": round(t0, 6),
        "t1": round(t1, 6),
        "t0_req": round(t0_req, 6),
        "t1_req": round(t1_req, 6),
        "truncated": truncated,
        "truncated_reason": ",".join(reasons) if reasons else None,
        "sample_rate": sr,
        "band_hz": band,
        "hop_ms": hop_ms,
        "win_ms": win_ms,
        "t": [round(float(v), 6) for v in t_frames],
        "rms": [round(float(v), 8) for v in rms],
        "norm": [round(float(v), 6) for v in norm],
        "onset_strength": [round(float(v), 6) for v in flux_norm],
        "peak_rms": round(max_rms, 8),
        "peak_t": round(peak_t, 6),
        "onset_times": onset_times,
        "active_intervals": intervals,
        "threshold": {
            "mode": "default-uncalibrated",
            "rel_threshold": float(rel_threshold),
            "min_active_ms": float(min_active_ms),
            "merge_gap_ms": float(merge_gap_ms),
            "onset_k": float(onset_k),
            "energy_threshold_norm": float(rel_threshold),
            "onset_threshold_norm": round(thr_on, 6),
        },
        "limits": {"max_window_s": max_window_s},
        "warnings": warnings,
        "notes": "16k mono PCM; FFT zero-phase bandpass; rms=Hann-windowed per-frame; t=frame center (media time)",
    }


def _audio_unavailable(code, message, t0=None, t1=None, t0_req=None, t1_req=None,
                       warnings=None):
    """audio_envelope 无法解码（无音轨 / 无采样）时的降级块。

    track_project 里只有 ERR_AUDIO_DECODE 走这里：视觉照常产出，音频如实标明不可用。
    不伪造任何量测数字：列表为空、active_intervals=None（表示未量测）；
    ok=False / available=False / error / reason 供上层与前端辨认。
    """
    return {
        "ok": False,
        "available": False,
        "mode": "audio_envelope",
        "error": str(code),
        "reason": str(message),
        "message": str(message),
        "t0": t0,
        "t1": t1,
        "t0_req": t0_req,
        "t1_req": t1_req,
        "truncated": False,
        "truncated_reason": None,
        "sample_rate": None,
        "band_hz": None,
        "hop_ms": None,
        "win_ms": None,
        "t": [],
        "rms": [],
        "norm": [],
        "onset_strength": [],
        "peak_rms": None,
        "peak_t": None,
        "onset_times": [],
        "active_intervals": None,
        "threshold": None,
        "limits": {},
        "warnings": list(warnings or []),
        "notes": "audio unavailable; no acoustic measurement",
    }


# ---------------------------------------------------------------- 3) track_points

def _load_gray(path: str) -> np.ndarray:
    """支持中文路径的灰度读图。"""
    buf = np.fromfile(str(path), dtype=np.uint8)
    img = cv2_imdecode(buf)
    if img is None:
        raise MicroProbeError("ERR_READ_FRAME", f"cannot read frame: {path}")
    return img


def cv2_imdecode(buf: np.ndarray) -> np.ndarray:
    import cv2
    return cv2.imdecode(buf, cv2.IMREAD_GRAYSCALE)


def _normalize_frames(frames):
    """frames -> [{'t': float, 'path': str}]。"""
    out = []
    warns = []
    plain = False
    if isinstance(frames, dict):
        frames = frames.get("frames", [])
    else:
        plain = all(isinstance(f, (str, os.PathLike)) for f in frames)
    for i, f in enumerate(frames):
        if isinstance(f, dict):
            p = f.get("path") or f.get("file")
            t = f.get("t", i)
            if p is None:
                raise MicroProbeError("ERR_BAD_FRAMES", f"frame {i} has no path")
            out.append({"t": float(t), "path": str(p)})
        elif isinstance(f, (str, os.PathLike)):
            out.append({"t": float(i), "path": str(f)})
        else:
            raise MicroProbeError("ERR_BAD_FRAMES", f"unsupported frame entry {i}: {type(f)}")
    if not out:
        raise MicroProbeError("ERR_BAD_FRAMES", "frames is empty")
    if plain:
        warns.append("frames given as plain paths: t is frame index, not media time")
    return out, warns


def track_points(frames, pts=None, fb_thresh=1.0, win_size=21, max_level=3,
                 max_corners=8, quality=0.01, min_distance=8):
    """LK 亚像素稀疏点追踪 + 前后向一致性过滤（FB error）。

    参数:
      frames: burst_frames 的返回 dict / [{"t","path"}, ...] / [path, ...]
      pts: 种子点 [[x, y], ...]（输入帧图像坐标系 = 裁剪后的 ROI 坐标）；
           省略时 cv2.goodFeaturesToTrack 在当前（ROI 裁剪后）首帧上自动找角点。
      fb_thresh: FB 误差阈值（px）；err > fb_thresh -> valid False / status "lost"。
                 err > 0.6*fb_thresh（但 <= 阈值）-> valid True / status "uncertain"。
    输出 per seed: samples=[{"t","x","y","valid","err","status"}, ...]。
    丢失后不重捕（不硬猜），该 seed 之后一直 lost（x,y 停在上次位置）。
    """
    import cv2

    frs, warns = _normalize_frames(frames)
    gray0 = _load_gray(frs[0]["path"])
    H, W = gray0.shape[:2]
    if pts is None:
        corners = cv2.goodFeaturesToTrack(
            gray0, maxCorners=int(max_corners), qualityLevel=float(quality),
            minDistance=float(min_distance),
        )
        if corners is None or len(corners) < 1:
            raise MicroProbeError("ERR_NO_FEATURES",
                                  "goodFeaturesToTrack found no corners in first frame")
        seeds = corners.reshape(-1, 2).astype(np.float32)
        seed_mode = "auto_corners"
    else:
        arr = np.asarray(pts, dtype=np.float32)
        if arr.ndim != 2 or arr.shape[1] != 2 or len(arr) < 1:
            raise MicroProbeError("ERR_BAD_ARGS", "pts must be [[x, y], ...] with >= 1 point")
        seeds = arr
        seed_mode = "given"

    nseed = len(seeds)
    # per-seed state
    samples = [[{"t": round(frs[0]["t"], 6), "x": float(seeds[j, 0]), "y": float(seeds[j, 1]),
                 "valid": True, "err": 0.0, "status": STATUS_OK}] for j in range(nseed)]
    alive = np.ones(nseed, dtype=bool)
    cur = seeds.copy()
    last_err = np.zeros(nseed, dtype=np.float64)

    lk_params = dict(
        winSize=(int(win_size), int(win_size)),
        maxLevel=int(max_level),
        criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 30, 0.01),
    )
    prev_gray = gray0
    for k in range(1, len(frs)):
        gray = _load_gray(frs[k]["path"])
        tk = float(frs[k]["t"])
        if gray.shape != prev_gray.shape:
            raise MicroProbeError("ERR_SHAPE_CHANGED", f"frame {k} shape changed")
        idx = np.nonzero(alive)[0]
        if len(idx) > 0:
            p0 = cur[idx].reshape(-1, 1, 2).astype(np.float32)
            p1, st1, _e1 = cv2.calcOpticalFlowPyrLK(prev_gray, gray, p0, None, **lk_params)
            if p1 is None:
                fb = np.full(len(idx), np.inf)
                ok = np.zeros(len(idx), dtype=bool)
                nxt = p0.reshape(-1, 2).copy()
            else:
                p0r, st2, _e2 = cv2.calcOpticalFlowPyrLK(gray, prev_gray, p1, None, **lk_params)
                p1f = p1.reshape(-1, 2)
                nxt = p1f.astype(np.float64)
                back = p0r.reshape(-1, 2) if p0r is not None else p0.reshape(-1, 2)
                fb = np.linalg.norm(p0.reshape(-1, 2) - back.astype(np.float64), axis=1)
                st1f = st1.reshape(-1) if st1 is not None else np.ones(len(idx))
                st2f = st2.reshape(-1) if st2 is not None else np.ones(len(idx))
                inside = ((p1f[:, 0] >= 1) & (p1f[:, 0] <= W - 2) &
                          (p1f[:, 1] >= 1) & (p1f[:, 1] <= H - 2))
                ok = (st1f == 1) & (st2f == 1) & inside & (fb <= float(fb_thresh))
            for m, j in enumerate(idx):
                e = float(fb[m]) if np.isfinite(fb[m]) else None
                if ok[m]:
                    cur[j] = nxt[m]
                    last_err[j] = e if e is not None else 0.0
                    st = STATUS_UNCERTAIN if e is not None and e > 0.6 * float(fb_thresh) else STATUS_OK
                    samples[j].append({"t": round(tk, 6), "x": float(cur[j, 0]), "y": float(cur[j, 1]),
                                       "valid": True, "err": round(e, 4) if e is not None else None,
                                       "status": st})
                else:
                    alive[j] = False
                    if e is not None:
                        last_err[j] = e
                    samples[j].append({"t": round(tk, 6), "x": float(cur[j, 0]), "y": float(cur[j, 1]),
                                       "valid": False, "err": round(e, 4) if e is not None else None,
                                       "status": STATUS_LOST})
        # lost seeds: 保持最后位置，标 lost
        for j in range(nseed):
            if not alive[j] and samples[j][-1]["t"] != round(tk, 6):
                samples[j].append({"t": round(tk, 6), "x": float(cur[j, 0]), "y": float(cur[j, 1]),
                                   "valid": False,
                                   "err": round(float(last_err[j]), 4) if last_err[j] else None,
                                   "status": STATUS_LOST})
        prev_gray = gray

    seeds_out = []
    for j in range(nseed):
        sm = samples[j]
        lost_at = next((s["t"] for s in sm if s["status"] == STATUS_LOST), None)
        valid_n = sum(1 for s in sm if s["valid"])
        seeds_out.append({
            "id": j,
            "x0": float(seeds[j, 0]),
            "y0": float(seeds[j, 1]),
            "samples": sm,
            "valid_frames": valid_n,
            "lost_at": lost_at,
            "valid_ratio": round(valid_n / max(1, len(sm)), 4),
        })
    if seed_mode == "auto_corners":
        warns.append("auto seeds from goodFeaturesToTrack on first (ROI-cropped) frame; "
                     "order is arbitrary - not guaranteed to be the two pen ends")

    return {
        "ok": True,
        "mode": "track_points",
        "evidence_kind": "measured",
        "method": "cv2.calcOpticalFlowPyrLK + forward-backward check",
        "coord_space": "input frame pixels (ROI-cropped if burst_frames got a roi)",
        "image_size": [W, H],
        "seed_mode": seed_mode,
        "fb_thresh": float(fb_thresh),
        "win_size": int(win_size),
        "max_level": int(max_level),
        "seeds": seeds_out,
        "frame_times": [round(f["t"], 6) for f in frs],
        "warnings": warns,
    }


# ---------------------------------------------------------------- 3b) align_lag

def _zscore(a: np.ndarray) -> np.ndarray:
    a = np.asarray(a, dtype=np.float64)
    sd = float(np.std(a))
    if sd <= 1e-12:
        return np.zeros_like(a)
    return (a - float(np.mean(a))) / sd


def align_lag(audio_env, tracks, max_lag_ms=200.0, min_corr=0.3, min_sharpness=1.3, seed_ids=None):
    """声学瞬态(onset 通量) vs 视觉运动加速度(速度差分幅值) 归一化互相关。

    约定: lag_ms > 0 表示音频相对视觉的滞后（audio 晚于 visual），
          由互相关峰位置换算: lag = (k - (len(v)-1)) * hop。
    可靠判据（经验、未标定）:
      - 样本数 >= 20；peak_corr >= min_corr；峰比第二峰（去掉 ±50ms 邻域）>= min_sharpness。
    """
    if tracks is None:
        raise MicroProbeError("ERR_BAD_ARGS", "tracks is None")
    seeds = tracks.get("seeds", [])
    if seed_ids is None:
        seed_ids = list(range(len(seeds)))
    ta = np.asarray(audio_env["t"], dtype=np.float64)
    fa = np.asarray(audio_env["onset_strength"], dtype=np.float64)
    if len(ta) < 20:
        return {"ok": True, "lag_ms": None, "peak_corr": 0.0, "reliable": False,
                "reason": "too few audio frames", "hop_ms": audio_env["hop_ms"]}
    # 视觉加速度：每个 seed 的 speed 序列
    acc_curve = np.zeros(len(ta), dtype=np.float64)
    any_vis = False
    for sid in seed_ids:
        if sid >= len(seeds):
            continue
        sm = seeds[sid]["samples"]
        tv, vv = [], []
        for i in range(1, len(sm)):
            if sm[i]["valid"] and sm[i - 1]["valid"]:
                dt = sm[i]["t"] - sm[i - 1]["t"]
                if dt > 1e-6:
                    sp = math.hypot(sm[i]["x"] - sm[i - 1]["x"], sm[i]["y"] - sm[i - 1]["y"]) / dt
                    tv.append(sm[i]["t"])
                    vv.append(sp)
        if len(tv) >= 3:
            tv = np.asarray(tv)
            vv = np.asarray(vv)
            acc = np.abs(np.diff(vv))
            acc_t = 0.5 * (tv[1:] + tv[:-1])
            acc_interp = np.interp(ta, acc_t, acc, left=0.0, right=0.0)
            m = np.nanmax(acc_interp)
            if m > 0:
                acc_curve += acc_interp / m
                any_vis = True
    if not any_vis:
        return {"ok": True, "lag_ms": None, "peak_corr": 0.0, "reliable": False,
                "reason": "no valid visual motion for acceleration", "hop_ms": audio_env["hop_ms"]}
    v = _zscore(acc_curve)
    a = _zscore(fa)
    if float(np.std(a)) <= 1e-12 or float(np.std(v)) <= 1e-12:
        return {"ok": True, "lag_ms": None, "peak_corr": 0.0, "reliable": False,
                "reason": "flat signal", "hop_ms": audio_env["hop_ms"]}
    corr = np.correlate(a, v, mode="full") / (np.linalg.norm(a) * np.linalg.norm(v) + 1e-12)
    hop_s = float(audio_env["hop_ms"]) / 1000.0
    lags = (np.arange(len(corr)) - (len(v) - 1)) * hop_s
    lim = max_lag_ms / 1000.0
    sel = np.abs(lags) <= lim + 1e-9
    if not np.any(sel):
        return {"ok": True, "lag_ms": None, "peak_corr": 0.0, "reliable": False,
                "reason": "no lag candidates in range", "hop_ms": audio_env["hop_ms"]}
    corr_s = corr[sel]
    lags_s = lags[sel]
    k = int(np.argmax(np.abs(corr_s)))
    peak = float(corr_s[k])
    lag = float(lags_s[k])
    # 第二峰（排除峰附近 ±50ms）
    mask = np.abs(lags_s - lag) > 0.05
    second = float(np.max(np.abs(corr_s[mask]))) if np.any(mask) else 0.0
    sharp = abs(peak) / (abs(second) + 1e-12)
    reliable = bool(abs(peak) >= min_corr and sharp >= min_sharpness)
    return {
        "ok": True,
        "lag_ms": round(lag * 1000.0, 2),
        "peak_corr": round(peak, 4),
        "second_corr": round(second, 4),
        "sharpness": round(sharp, 3),
        "reliable": reliable,
        "hop_ms": float(audio_env["hop_ms"]),
        "max_lag_ms": float(max_lag_ms),
        "sign_convention": "lag_ms > 0 means audio transient lags visual acceleration (audio later)",
        "method": "normalized cross-correlation: audio onset_strength vs |d(speed)/dt| (resampled, z-scored)",
        "thresholds": {"min_corr": min_corr, "min_sharpness": min_sharpness,
                       "mode": "default-uncalibrated"},
        "warnings": ([] if reliable else
                     ["cross-modal lag not reliable: correlation weak or not sharp; treat as hypothesis"]),
    }


# ---------------------------------------------------------------- 4) render_projection

def _in_intervals(t: float, intervals) -> bool:
    for iv in intervals:
        if len(iv) >= 2 and iv[0] <= t <= iv[1]:
            return True
    return False


def render_projection(tracks, audio_env, out_png, rigid_ratio=1.0, active_intervals=None,
                      width=1200, height=1400, audio_band_h=210, max_gap_s=0.25,
                      title=None):
    """两点刚体延长线投影 -> 白底高对比 PNG（轨迹 + 底部声压包络对照）。

    A = seeds[0]（笔杆尾端）, B = seeds[1]（靠近虎口的笔身点）
      P_tip = B + rigid_ratio * (B - A)
    只画 active_intervals 内的帧（默认用 audio_env["active_intervals"]；都无 -> 全帧 + warning）。
    A/B 同帧都 valid 且落在 active 区间才画；段内相邻帧时间差 <= max_gap_s 才连线。
    返回 dict: out_png, width, height, state("ok"|"weak"|"uncertain"), point_count, segment_count,
            active_intervals, rigid_ratio, canvas_transform, warnings, evidence_kind="derived_geometry"。
    """
    import cv2

    seeds = (tracks or {}).get("seeds", [])
    if len(seeds) < 2:
        raise MicroProbeError("ERR_NEED_TWO_SEEDS",
                              f"render_projection needs 2 seeds (A=seeds[0], B=seeds[1]), got {len(seeds)}")
    warnings = []
    if active_intervals is None:
        active_intervals = (audio_env or {}).get("active_intervals")
    if active_intervals is None:
        warnings.append("no active_intervals (neither given nor in audio_env): all valid frames drawn")
    intervals = [list(map(float, iv)) for iv in (active_intervals or [])]
    k = float(rigid_ratio)

    A = seeds[0]["samples"]
    B = seeds[1]["samples"]
    n = min(len(A), len(B))
    pts_total = []
    for i in range(n):
        a, b = A[i], B[i]
        t = float(a["t"])
        ok_ab = bool(a.get("valid")) and bool(b.get("valid"))
        if ok_ab and (not intervals or _in_intervals(t, intervals)):
            x = float(b["x"]) + k * (float(b["x"]) - float(a["x"]))
            y = float(b["y"]) + k * (float(b["y"]) - float(a["y"]))
            pts_total.append((t, x, y))
    valid_candidates = sum(1 for i in range(n) if A[i].get("valid") and B[i].get("valid"))
    active_frame_total = sum(1 for i in range(n)
                             if (not intervals or _in_intervals(float(A[i]["t"]), intervals)))
    point_count = len(pts_total)

    W, H = int(width), int(height)
    Ht = H - int(audio_band_h)
    img = np.full((H, W, 3), 255, dtype=np.uint8)

    # ---- 坐标变换（轨迹区 [0,0,W,Ht)）
    pad = 70
    transform = {"scale": None, "off_x": None, "off_y": None, "bbox": None}
    drawn_pts = []
    if point_count > 0:
        xs = [p[1] for p in pts_total]
        ys = [p[2] for p in pts_total]
        bx0, bx1, by0, by1 = min(xs), max(xs), min(ys), max(ys)
        bw = max(bx1 - bx0, 1e-6)
        bh = max(by1 - by0, 1e-6)
        scale = min((W - 2 * pad) / bw, (Ht - 2 * pad) / bh)
        scale = min(scale, 6.0)
        if not math.isfinite(scale) or scale <= 0:
            scale = 1.0
        cx = (bx0 + bx1) / 2.0
        cy = (by0 + by1) / 2.0
        off_x = W / 2.0 - cx * scale
        off_y = Ht / 2.0 - cy * scale
        transform = {"scale": round(scale, 6), "off_x": round(off_x, 4), "off_y": round(off_y, 4),
                     "bbox": [round(bx0, 4), round(by0, 4), round(bx1, 4), round(by1, 4)]}
        for (t, x, y) in pts_total:
            drawn_pts.append((t, int(round(x * scale + off_x)), int(round(y * scale + off_y))))
        # 淡灰网格
        for gx in range(0, W, 100):
            cv2.line(img, (gx, 0), (gx, Ht), (235, 235, 235), 1)
        for gy in range(0, Ht, 100):
            cv2.line(img, (0, gy), (W, gy), (235, 235, 235), 1)

    # ---- 轨迹段
    segs = []          # [(i0, i1)] inclusive
    cur_seg = None
    for i in range(len(drawn_pts)):
        t, x, y = drawn_pts[i]
        if cur_seg is None:
            cur_seg = [i, i]
        else:
            pt, px, py = drawn_pts[i - 1]
            if t - pt <= max_gap_s:
                cv2.line(img, (px, py), (x, y), (20, 20, 20), 3, cv2.LINE_AA)
                cur_seg[1] = i
            else:
                segs.append(tuple(cur_seg))
                cur_seg = [i, i]
    if cur_seg is not None:
        segs.append(tuple(cur_seg))

    for si, (i0, i1) in enumerate(segs):
        t0s, x0s, y0s = drawn_pts[i0]
        t1s, x1s, y1s = drawn_pts[i1]
        cv2.circle(img, (x0s, y0s), 8, (0, 170, 0), -1, cv2.LINE_AA)
        cv2.circle(img, (x1s, y1s), 8, (0, 0, 220), -1, cv2.LINE_AA)
        label = f"S{si + 1} t={t0s:.2f}s"
        lx = min(max(8, x0s + 12), W - 170)
        ly = min(max(16, y0s - 14), Ht - 8)
        cv2.putText(img, label, (lx, ly), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (0, 110, 0), 1, cv2.LINE_AA)

    title = title or f"micro_probe projection | P_tip = B + {k:g}*(B-A) | active-only | seeds: A=#{0} B=#{1}"
    cv2.putText(img, title, (12, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.52, (30, 30, 30), 1, cv2.LINE_AA)
    if point_count == 0:
        msg = "NO VALID ACTIVE POINTS  (state: uncertain)"
        (tw, th), _ = cv2.getTextSize(msg, cv2.FONT_HERSHEY_SIMPLEX, 0.9, 2)
        cv2.putText(img, msg, ((W - tw) // 2, Ht // 2), cv2.FONT_HERSHEY_SIMPLEX, 0.9,
                    (60, 60, 60), 2, cv2.LINE_AA)

    # ---- 底部声压包络带
    y_band0 = Ht
    cv2.rectangle(img, (0, y_band0), (W - 1, H - 1), (250, 250, 250), -1)
    cv2.line(img, (0, y_band0), (W - 1, y_band0), (200, 200, 200), 1)
    cv2.putText(img, "audio envelope (norm, 10ms hop; uncalibrated thresholds)",
                (12, y_band0 + 18), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (40, 40, 40), 1, cv2.LINE_AA)
    if audio_env is not None and audio_env.get("t"):
        at = np.asarray(audio_env["t"], dtype=np.float64)
        an = np.asarray(audio_env["norm"], dtype=np.float64)
        a0, a1 = float(at[0]), float(at[-1])
        if a1 <= a0:
            a1 = a0 + 1.0
        ml, mr = 20, 20
        yb_top = y_band0 + 28
        yb_bot = H - 22
        # active 区间底色
        for iv in intervals:
            xa = ml + int((max(iv[0], a0) - a0) / (a1 - a0) * (W - ml - mr))
            xb = ml + int((min(iv[1], a1) - a0) / (a1 - a0) * (W - ml - mr))
            if xb > xa:
                cv2.rectangle(img, (xa, yb_top), (xb, yb_bot), (255, 238, 200), -1)
        pts_poly = []
        for tt, nn in zip(at, an):
            x = ml + int((tt - a0) / (a1 - a0) * (W - ml - mr))
            y = yb_bot - int(float(nn) * (yb_bot - yb_top))
            pts_poly.append([x, max(yb_top, min(yb_bot, y))])
        if len(pts_poly) >= 2:
            cv2.polylines(img, [np.asarray(pts_poly, dtype=np.int32)], False, (40, 40, 160), 1, cv2.LINE_AA)
        cv2.putText(img, f"t={a0:.2f}s", (ml, H - 6), cv2.FONT_HERSHEY_SIMPLEX, 0.4, (90, 90, 90), 1, cv2.LINE_AA)
        txt = f"t={a1:.2f}s"
        (tw, _), _ = cv2.getTextSize(txt, cv2.FONT_HERSHEY_SIMPLEX, 0.4, 1)
        cv2.putText(img, txt, (W - mr - tw, H - 6), cv2.FONT_HERSHEY_SIMPLEX, 0.4, (90, 90, 90), 1, cv2.LINE_AA)
    else:
        cv2.putText(img, "(no audio envelope supplied)", (12, y_band0 + 44),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.45, (120, 120, 120), 1, cv2.LINE_AA)

    out_png = Path(out_png)
    out_png.parent.mkdir(parents=True, exist_ok=True)
    ok_enc, buf = cv2.imencode(".png", img)
    if not ok_enc:
        raise MicroProbeError("ERR_WRITE_PNG", f"cv2.imencode failed for {out_png}")
    buf.tofile(str(out_png))

    if point_count == 0:
        state = "uncertain"
    elif active_frame_total > 0 and point_count < 0.5 * active_frame_total:
        state = "weak"
    else:
        state = "ok"
    if state != "ok":
        warnings.append(f"projection state={state}: point_count={point_count}, "
                        f"active_frame_total={active_frame_total}, valid_candidates={valid_candidates}")

    return {
        "ok": True,
        "mode": "render_projection",
        "evidence_kind": "derived_geometry",
        "out_png": str(out_png),
        "width": W,
        "height": H,
        "state": state,
        "point_count": point_count,
        "segment_count": len(segs),
        "valid_candidates": valid_candidates,
        "active_frame_total": active_frame_total,
        "rigid_ratio": k,
        "active_intervals": intervals,
        "audio_band_h": int(audio_band_h),
        "canvas_transform": transform,
        "warnings": warnings,
        "notes": "P_tip is a geometric extrapolation from tracked points A=seeds[0], B=seeds[1]; "
                 "white bg / black trajectory / green start / red end; audio envelope at bottom",
    }


# ---------------------------------------------------------------- 4.5) lip_motion（可选档，不识字）

LIP_NOTE = "量测线索，不识字、不做转写；不代表语义/情绪判断。"
LIP_DEFAULT_DARK_K = 0.5
LIP_DEFAULT_MOTION_THRESHOLD = 0.08
LIP_DEFAULT_ACTIVITY_WINDOW_MS = 200.0
LIP_DEFAULT_MERGE_GAP_MS = 80.0
LIP_DEFAULT_TOGETHER_JACCARD = 0.40
LIP_MIN_FRAMES = 4
LIP_RESIZE_W = 48
LIP_RESIZE_H = 24
LIP_AUTO_FACE_SCALE = 1.1
LIP_AUTO_FACE_NEIGHBORS = 5


def _validate_lip_roi(roi):
    """lip_roi [x,y,w,h] → 4 个整数像素；x,y>=0, w,h>0。非法抛 ERR_BAD_LIP_ROI。"""
    if not isinstance(roi, (list, tuple)) or len(roi) != 4:
        raise MicroProbeError("ERR_BAD_LIP_ROI", "lip_roi must be [x, y, w, h]")
    vals = []
    for v in roi:
        if isinstance(v, bool):
            raise MicroProbeError("ERR_BAD_LIP_ROI", "lip_roi must be 4 finite numbers")
        try:
            fv = float(v)
        except (TypeError, ValueError):
            raise MicroProbeError("ERR_BAD_LIP_ROI", "lip_roi must be 4 finite numbers")
        if not math.isfinite(fv):
            raise MicroProbeError("ERR_BAD_LIP_ROI", "lip_roi must be 4 finite numbers")
        vals.append(fv)
    x, y, w, h = vals
    if x < 0 or y < 0 or w <= 0 or h <= 0:
        raise MicroProbeError("ERR_BAD_LIP_ROI", "lip_roi needs x,y>=0 and w,h>0")
    if any(v != int(v) for v in vals):
        raise MicroProbeError("ERR_BAD_LIP_ROI", "lip_roi coordinates must be integer pixels")
    return [int(x), int(y), int(w), int(h)]


def _lip_error(code, message, warnings=None):
    """唇动档无法量测时的容错结果（不让整个探针失败）。"""
    return {
        "ok": False,
        "mode": "lip_motion",
        "error": str(code),
        "message": str(message),
        "evidence_kind": "measured",
        "alignment_evidence_kind": "derived_geometry",
        "not_speech_recognition": True,
        "roi": None,
        "roi_mode": "none",
        "roi_local": None,
        "face_box": None,
        "alignment": "uncertain",
        "confidence": "low",
        "reason": str(message),
        "warnings": list(warnings or []),
        "thresholds": {
            "mode": "default-uncalibrated",
            "dark_k": LIP_DEFAULT_DARK_K,
            "openness_motion_threshold": LIP_DEFAULT_MOTION_THRESHOLD,
            "activity_window_ms": LIP_DEFAULT_ACTIVITY_WINDOW_MS,
            "merge_gap_ms": LIP_DEFAULT_MERGE_GAP_MS,
            "together_jaccard_min": LIP_DEFAULT_TOGETHER_JACCARD,
            "hop_ms": DEFAULT_HOP_MS,
            "min_frames": LIP_MIN_FRAMES,
        },
        "note": LIP_NOTE,
    }


def _auto_face_mouth_roi(gray, warnings):
    """cv2 Haar 正脸 cascade → (face_box, mouth_box) 局部坐标；失败返回 (None, None)。

    只用于可选唇动档定位嘴部 ROI（脸框下半部 45%），不做身份判断。
    """
    try:
        import cv2
    except Exception as e:  # noqa: BLE001
        warnings.append("auto lip ROI unavailable: cv2 import failed (%s); pass lip_roi" % e)
        return None, None
    xml = ""
    try:
        try:
            base_dir = cv2.data.haarcascades
        except Exception:  # noqa: BLE001
            base_dir = ""
        if base_dir:
            cand = os.path.join(str(base_dir), "haarcascade_frontalface_default.xml")
            if os.path.isfile(cand):
                xml = cand
        if not xml:
            mod_dir = os.path.dirname(getattr(cv2, "__file__", "") or "")
            cand = os.path.join(mod_dir, "data", "haarcascade_frontalface_default.xml")
            if os.path.isfile(cand):
                xml = cand
        if not xml:
            warnings.append("auto lip ROI unavailable: haarcascade_frontalface_default.xml not found; pass lip_roi")
            return None, None
        clf = cv2.CascadeClassifier(xml)
        if clf.empty():
            warnings.append("auto lip ROI unavailable: Haar cascade failed to load; pass lip_roi")
            return None, None
        faces = clf.detectMultiScale(gray, scaleFactor=LIP_AUTO_FACE_SCALE,
                                     minNeighbors=LIP_AUTO_FACE_NEIGHBORS, minSize=(48, 48))
    except Exception as e:  # noqa: BLE001
        warnings.append("auto lip ROI failed: %s: %s; pass lip_roi" % (type(e).__name__, e))
        return None, None
    if faces is None or len(faces) == 0:
        return None, None
    best = max([tuple(int(v) for v in r) for r in faces], key=lambda r: r[2] * r[3])
    fx, fy, fw, fh = best
    my = fy + int(round(fh * 0.55))
    mh = max(1, fy + fh - my)
    return [fx, fy, fw, fh], [fx, my, max(1, fw), mh]


def _mouth_openness(gray, roi_local, resize=(LIP_RESIZE_W, LIP_RESIZE_H), dark_k=0.5):
    """单帧嘴部 ROI → 开合度标量 [0,1]：每列最长暗区垂直游程的平均 / ROI 高度。

    灰度缩到固定小图 → 自适应暗阈值 mean - dark_k*std → 列向最长连续暗游程。
    只是量测线索（default-uncalibrated），不识字。
    """
    import cv2
    x, y, w, h = [int(v) for v in roi_local]
    crop = gray[y:y + h, x:x + w]
    if crop.size == 0:
        return None
    small = cv2.resize(crop, (int(resize[0]), int(resize[1])),
                       interpolation=cv2.INTER_AREA).astype(np.float64)
    mu = float(small.mean())
    sd = float(small.std())
    if sd < 1e-6:
        return 0.0
    mask = small < (mu - float(dark_k) * sd)
    H, W = mask.shape
    if not mask.any():
        return 0.0
    runs = np.zeros(W, dtype=np.float64)
    for c in range(W):
        col = mask[:, c]
        if not col.any():
            continue
        best = 0
        cur = 0
        for v in col:
            if v:
                cur += 1
                if cur > best:
                    best = cur
            else:
                cur = 0
        runs[c] = best
    return float(runs.mean()) / float(H)


def _rolling_activity(openness, times, window_ms):
    """逐帧活动量：±window_ms/2 内 openness 的 peak-to-peak（上下方向的变化量）。"""
    n = len(openness)
    act = np.zeros(n, dtype=np.float64)
    if n == 0:
        return act
    half = max(0.0, float(window_ms) / 2000.0)
    for i in range(n):
        ti = float(times[i])
        j0 = int(np.searchsorted(times, ti - half, side="left"))
        j1 = int(np.searchsorted(times, ti + half, side="right"))
        vals = openness[j0:j1]
        if len(vals) < 2:
            j0 = max(0, i - 1)
            j1 = min(n, i + 2)
            vals = openness[j0:j1]
        act[i] = float(vals.max() - vals.min()) if len(vals) else 0.0
    return act


def _lip_audio_intervals(audio_env, hop_s):
    """audio_env → (available, active_intervals, threshold_norm)。缺音频返回 (False, None, None)。"""
    if not isinstance(audio_env, dict):
        return False, None, None
    thr_cfg = audio_env.get("threshold") if isinstance(audio_env.get("threshold"), dict) else {}
    ai = audio_env.get("active_intervals")
    if isinstance(ai, list):
        ivs = []
        for it in ai:
            try:
                a, b = float(it[0]), float(it[1])
            except (TypeError, ValueError, IndexError):
                continue
            if b > a:
                ivs.append([a, b])
        thr = thr_cfg.get("energy_threshold_norm", thr_cfg.get("rel_threshold"))
        return True, ivs, (float(thr) if isinstance(thr, (int, float)) else None)
    ta = audio_env.get("t")
    na = audio_env.get("norm")
    if isinstance(ta, list) and isinstance(na, list) and len(ta) == len(na) and len(ta) > 0:
        thr = thr_cfg.get("energy_threshold_norm", thr_cfg.get("rel_threshold"))
        if not isinstance(thr, (int, float)):
            thr = 0.15
        tt = np.asarray(ta, dtype=np.float64)
        nn = np.asarray(na, dtype=np.float64)
        if len(tt) >= 2:
            dts = np.diff(tt)
            hh = float(np.median(dts[dts > 0])) if np.any(dts > 0) else hop_s
        else:
            hh = hop_s
        ivs = []
        on = False
        st = 0.0
        prev = 0.0
        for j in range(len(tt)):
            if nn[j] >= float(thr):
                if not on:
                    on = True
                    st = float(tt[j] - hh / 2.0)
                prev = float(tt[j] + hh / 2.0)
            elif on:
                ivs.append([st, prev])
                on = False
        if on:
            ivs.append([st, prev])
        merged = []
        for a, b in ivs:
            if merged and a - merged[-1][1] <= 0.04:
                merged[-1][1] = max(merged[-1][1], b)
            else:
                merged.append([a, b])
        return True, merged, float(thr)
    return False, None, None


def lip_motion(frames, audio_env=None, lip_roi=None, fps=None, t0=None, t1=None,
               roi_offset=(0, 0), dark_k=LIP_DEFAULT_DARK_K,
               motion_threshold=LIP_DEFAULT_MOTION_THRESHOLD,
               activity_window_ms=LIP_DEFAULT_ACTIVITY_WINDOW_MS,
               merge_gap_ms=LIP_DEFAULT_MERGE_GAP_MS,
               together_jaccard_min=LIP_DEFAULT_TOGETHER_JACCARD,
               resize=(LIP_RESIZE_W, LIP_RESIZE_H)):
    """唇动量测（可选档）：不识字、不做转写、不输出文字/情绪结论。

    从已解出的局部帧里取嘴部 ROI（lip_roi 手动，或 cv2 Haar 正脸→下半部嘴区自动），
    每帧算一个「开合度」标量（嘴部上下方向的暗区垂直游程），再取 ±activity_window_ms/2
    内的 peak-to-peak 作为逐帧活动量；活动 >= motion_threshold 记为 mouth_active。
    与已有 10ms 声学 active_intervals 在同一时间网格上求：
      mouth_active_s / mouth_active_ratio / audio_active_s / audio_active_ratio /
      overlap_s / mouth_without_audio_s / audio_without_mouth_s，
    并给粗分类 alignment: together | mouth_only | audio_only | none | uncertain。

    frames: burst_frames 的返回 dict / [{"t","path"}, ...]（与 track_points 一致）。
    lip_roi: [x,y,w,h]，全帧坐标（当 burst 用了 roi 裁剪时，roi_offset 是裁剪起点）。
    audio_env: audio_envelope 的返回；None 或缺 active_intervals/norm → audio_available False，
      alignment=uncertain（不崩）。
    阈值都是经验默认（default-uncalibrated），写进 thresholds 供复核；confidence 最高只到 medium。
    """
    import cv2  # noqa: F401  (确认依赖可用；实际读图用 _load_gray)

    if float(motion_threshold) <= 0:
        raise MicroProbeError("ERR_BAD_ARGS", "motion_threshold must be > 0")
    if float(dark_k) < 0:
        raise MicroProbeError("ERR_BAD_ARGS", "dark_k must be >= 0")
    frs, w0 = _normalize_frames(frames)
    warnings = list(w0)
    n = len(frs)
    if n < LIP_MIN_FRAMES:
        raise MicroProbeError("ERR_LIP_TOO_FEW_FRAMES",
                              "need >= %d frames to measure lip motion, got %d" % (LIP_MIN_FRAMES, n))
    try:
        ox, oy = int(roi_offset[0]), int(roi_offset[1])
    except Exception:  # noqa: BLE001
        ox, oy = 0, 0

    times = np.asarray([float(f["t"]) for f in frs], dtype=np.float64)
    gray0 = _load_gray(frs[0]["path"])
    Hd, Wd = gray0.shape[:2]

    face_full = None
    if lip_roi is not None:
        full_roi = _validate_lip_roi(lip_roi)
        local = [full_roi[0] - ox, full_roi[1] - oy, full_roi[2], full_roi[3]]
        if local[0] < 0 or local[1] < 0 or local[0] + local[2] > Wd or local[1] + local[3] > Hd:
            raise MicroProbeError(
                "ERR_LIP_ROI_OUT_OF_FRAME",
                "lip_roi=%s outside decoded frame %dx%d (burst roi offset %d,%d)" % (
                    full_roi, Wd, Hd, ox, oy))
        roi_mode = "manual"
        roi = full_roi
    else:
        tries = []
        for idx in (0, n // 2, n - 1):
            if idx not in tries:
                tries.append(idx)
        local = None
        for idx in tries:
            g = gray0 if idx == 0 else _load_gray(frs[idx]["path"])
            if g.shape[:2] != (Hd, Wd):
                continue
            fbox, mbox = _auto_face_mouth_roi(g, warnings)
            if mbox is not None:
                local = mbox
                face_full = [fbox[0] + ox, fbox[1] + oy, fbox[2], fbox[3]]
                break
        if local is None:
            raise MicroProbeError(
                "ERR_LIP_ROI_REQUIRED",
                "auto face detection found no face (tried frames %s); pass lip_roi=[x,y,w,h]" % (
                    ",".join(str(i) for i in tries)))
        roi_mode = "auto_face"
        roi = [local[0] + ox, local[1] + oy, local[2], local[3]]

    rw, rh = int(resize[0]), int(resize[1])
    openness = []
    for i, f in enumerate(frs):
        gray = gray0 if i == 0 else _load_gray(f["path"])
        if gray.shape[:2] != (Hd, Wd):
            raise MicroProbeError(
                "ERR_LIP_FRAME_SIZE",
                "frame %d size %s differs from first frame %s" % (i, gray.shape[:2], (Hd, Wd)))
        val = _mouth_openness(gray, local, resize=(rw, rh), dark_k=float(dark_k))
        openness.append(0.0 if val is None else float(val))
    openness = np.asarray(openness, dtype=np.float64)

    diffs = np.diff(times)
    pos = diffs[diffs > 1e-9]
    dt_med = float(np.median(pos)) if len(pos) else 0.0
    if dt_med <= 0:
        dt_med = (1.0 / float(fps)) if (fps and float(fps) > 0) else 0.05
        warnings.append("frame timestamps not increasing; assumed dt=%.4fs" % dt_med)
    fps_eff = 1.0 / dt_med if dt_med > 0 else None
    if fps_eff is not None and fps_eff < 14.0:
        warnings.append("effective sampling fps %.2f < 15; lip motion may be under-sampled" % fps_eff)

    if t0 is None:
        if isinstance(audio_env, dict) and isinstance(audio_env.get("t0"), (int, float)):
            t0 = float(audio_env["t0"])
        else:
            t0 = float(times[0] - dt_med / 2.0)
    if t1 is None:
        if isinstance(audio_env, dict) and isinstance(audio_env.get("t1"), (int, float)):
            t1 = float(audio_env["t1"])
        else:
            t1 = float(times[-1] + dt_med / 2.0)
    t0, t1 = float(t0), float(t1)
    if t1 <= t0:
        raise MicroProbeError("ERR_BAD_ARGS",
                              "need t1 > t0 for lip_motion, got t0=%s t1=%s" % (t0, t1))

    act = _rolling_activity(openness, times, float(activity_window_ms))
    active = act >= float(motion_threshold)
    merge_gap_s = float(merge_gap_ms) / 1000.0
    intervals = []
    for i in range(n):
        if not active[i]:
            continue
        a = max(float(times[i] - dt_med / 2.0), t0)
        b = min(float(times[i] + dt_med / 2.0), t1)
        if b <= a:
            continue
        if intervals and a - intervals[-1][1] <= merge_gap_s:
            intervals[-1][1] = max(intervals[-1][1], b)
        else:
            intervals.append([a, b])

    hop_s = DEFAULT_HOP_MS / 1000.0
    if isinstance(audio_env, dict):
        hm = audio_env.get("hop_ms")
        if isinstance(hm, (int, float)) and float(hm) > 0:
            hop_s = float(hm) / 1000.0
    audio_available, audio_intervals, audio_threshold = _lip_audio_intervals(audio_env, hop_s)
    if not audio_available:
        warnings.append("audio envelope unavailable (no active_intervals/norm); "
                        "audio_* are 0 and alignment is uncertain")

    n_grid = int(math.floor((t1 - t0) / hop_s + 1e-9))
    if n_grid < 1:
        n_grid = 1
        warnings.append("window shorter than one audio hop (%.1f ms); used a single grid bin" % (hop_s * 1000.0))
    grid = t0 + (np.arange(n_grid, dtype=np.float64) + 0.5) * hop_s
    total_s = float(n_grid) * hop_s

    def _imask(ivs):
        m = np.zeros(n_grid, dtype=bool)
        for a, b in ivs:
            m |= (grid >= a) & (grid < b)
        return m

    mouth_mask = _imask(intervals)
    audio_mask = _imask(audio_intervals) if audio_intervals is not None else np.zeros(n_grid, dtype=bool)
    mouth_active_s = float(mouth_mask.sum()) * hop_s
    audio_active_s = float(audio_mask.sum()) * hop_s
    overlap_s = float((mouth_mask & audio_mask).sum()) * hop_s
    mouth_wo_s = float((mouth_mask & ~audio_mask).sum()) * hop_s
    audio_wo_s = float((~mouth_mask & audio_mask).sum()) * hop_s
    union_s = mouth_active_s + audio_active_s - overlap_s
    jacc = (overlap_s / union_s) if union_s > 0 else 0.0

    if not audio_available:
        alignment = "uncertain"
        reason = "audio envelope unavailable; cannot judge mouth/audio co-occurrence"
    elif mouth_active_s <= 0 and audio_active_s <= 0:
        alignment = "none"
        reason = "neither mouth motion nor audio activity"
    elif mouth_active_s > 0 and audio_active_s <= 0:
        alignment = "mouth_only"
        reason = "mouth motion active with no audio activity (silent mouth movement or non-speech)"
    elif mouth_active_s <= 0 and audio_active_s > 0:
        alignment = "audio_only"
        reason = "audio activity with no measured mouth motion"
    elif jacc >= float(together_jaccard_min):
        alignment = "together"
        reason = "mouth motion and audio activity co-occur (jaccard=%.3f >= %.2f)" % (jacc, float(together_jaccard_min))
    else:
        alignment = "uncertain"
        reason = ("both active but overlap low (jaccard=%.3f < %.2f); temporal coincidence only"
                  % (jacc, float(together_jaccard_min)))

    conf_reasons = []
    if roi_mode == "auto_face":
        conf_reasons.append("ROI auto_face heuristic")
    if not audio_available:
        conf_reasons.append("no audio envelope")
    if n < 10:
        conf_reasons.append("few frames (%d)" % n)
    if fps_eff is not None and fps_eff < 14.0:
        conf_reasons.append("low effective fps %.1f" % fps_eff)
    if alignment == "uncertain":
        conf_reasons.append("alignment uncertain")
    if conf_reasons:
        confidence = "low"
        confidence_reason = "; ".join(conf_reasons) + "; thresholds default-uncalibrated"
    else:
        confidence = "medium"
        confidence_reason = "manual ROI + audio envelope + enough frames; thresholds default-uncalibrated"

    thresholds = {
        "mode": "default-uncalibrated",
        "dark_k": float(dark_k),
        "openness_motion_threshold": float(motion_threshold),
        "activity_window_ms": float(activity_window_ms),
        "merge_gap_ms": float(merge_gap_ms),
        "together_jaccard_min": float(together_jaccard_min),
        "hop_ms": hop_s * 1000.0,
        "fps_requested": float(fps) if fps is not None else None,
        "fps_effective": round(fps_eff, 4) if fps_eff else None,
        "min_frames": LIP_MIN_FRAMES,
        "roi_resize": [rw, rh],
        "audio_threshold_norm": audio_threshold,
        "openness_method": "mean over columns of longest dark-run length in resized ROI gray / ROI height",
        "activity_method": "max-min of per-frame openness within +/-activity_window_ms/2",
    }

    return {
        "ok": True,
        "mode": "lip_motion",
        "evidence_kind": "measured",
        "alignment_evidence_kind": "derived_geometry",
        "not_speech_recognition": True,
        "roi": roi,
        "roi_mode": roi_mode,
        "roi_local": local,
        "roi_offset": [ox, oy],
        "face_box": face_full,
        "t0": round(t0, 6),
        "t1": round(t1, 6),
        "frame_count": n,
        "fps_requested": float(fps) if fps is not None else None,
        "fps_effective": round(fps_eff, 4) if fps_eff else None,
        "t": [round(float(v), 6) for v in times],
        "openness": [round(float(v), 6) for v in openness],
        "activity": [round(float(v), 6) for v in act],
        "mouth_active": [bool(v) for v in active],
        "openness_mean": round(float(openness.mean()), 6),
        "mouth_active_frames": int(active.sum()),
        "mouth_active_frame_ratio": round(float(active.sum()) / float(n), 6),
        "mouth_active_intervals": [[round(a, 6), round(b, 6)] for a, b in intervals],
        "mouth_active_s": round(mouth_active_s, 6),
        "mouth_active_ratio": round(mouth_active_s / total_s, 6),
        "audio_available": bool(audio_available),
        "audio_active_s": round(audio_active_s, 6),
        "audio_active_ratio": round(audio_active_s / total_s, 6),
        "overlap_s": round(overlap_s, 6),
        "mouth_without_audio_s": round(mouth_wo_s, 6),
        "audio_without_mouth_s": round(audio_wo_s, 6),
        "overlap_jaccard": round(jacc, 6),
        "alignment": alignment,
        "reason": reason,
        "confidence": confidence,
        "confidence_reason": confidence_reason,
        "thresholds": thresholds,
        "warnings": warnings,
        "note": LIP_NOTE,
    }


# ---------------------------------------------------------------- 4b) pen_long（可选：整杆长基线 + 高频声学门控）

PEN_LONG_NOTE = ("物理量测线索，不识字、不做转写；贴桌仰拍时抬笔与竖画同向，"
                 "未标定纸面/笔尖，不能把轨迹直接当纸面笔迹。")
PEN_LONG_CALIBRATION = "uncalibrated"
PEN_LONG_COLOR_L = (150.0, 207.0)
PEN_LONG_COLOR_A = (131.0, 140.0)
PEN_LONG_COLOR_B = (146.0, 161.0)
PEN_LONG_B_MINUS_A_MIN = 9.0
PEN_LONG_MIN_AREA = 600
PEN_LONG_LEN_RANGE = (110.0, 260.0)
PEN_LONG_MIN_ELONG = 2.0
PEN_LONG_AUDIO_SR = 48000
PEN_LONG_WIN = 512
PEN_LONG_HOP = 240
PEN_LONG_HIGH_BAND = (4500.0, 14000.0)
PEN_LONG_VOICE_BAND = (200.0, 2500.0)
PEN_LONG_HIGH_ON = 0.110
PEN_LONG_HIGH_OFF = 0.060
PEN_LONG_VAD_ON = 0.25
PEN_LONG_VAD_OFF = 0.15
PEN_LONG_VAD_DILATE = 12
PEN_LONG_MERGE_GAP_S = 0.020
PEN_LONG_FLUX_PCT = 90.0
PEN_LONG_FLUX_DISTANCE = 3
PEN_LONG_SMOOTH_WIN = 15
PEN_LONG_SMOOTH_ORDER = 3


def _pen_long_error(code, message, warnings=None):
    ws = list(warnings or [])
    return {
        "ok": False, "mode": "pen_long", "error": code, "message": message,
        "evidence_kind": "measured", "calibration_state": PEN_LONG_CALIBRATION,
        "not_text_recognition": True, "warnings": ws, "note": PEN_LONG_NOTE,
    }


def _pen_long_validate_roi(roi):
    """pen_roi / pen_long_roi: [x, y, w, h] full-frame px -> [x, y, w, h] int or raise."""
    if not isinstance(roi, (list, tuple)) or len(roi) != 4:
        raise MicroProbeError("ERR_BAD_PEN_ROI", "pen_roi must be [x, y, w, h] (full-frame px)")
    try:
        vals = [float(v) for v in roi]
    except (TypeError, ValueError):
        raise MicroProbeError("ERR_BAD_PEN_ROI", "pen_roi must be four finite numbers [x, y, w, h]")
    if any(not math.isfinite(v) for v in vals) or any(v != int(v) for v in vals):
        raise MicroProbeError("ERR_BAD_PEN_ROI", "pen_roi needs four integer pixel values [x, y, w, h]")
    if vals[0] < 0 or vals[1] < 0 or vals[2] <= 0 or vals[3] <= 0:
        raise MicroProbeError("ERR_BAD_PEN_ROI", "pen_roi needs x,y >= 0 and w,h > 0")
    return [int(v) for v in vals]


def _load_color(path):
    import cv2
    buf = np.fromfile(str(path), dtype=np.uint8)
    img = cv2.imdecode(buf, cv2.IMREAD_COLOR)
    if img is None:
        raise MicroProbeError("ERR_READ_FRAME", "cannot read color frame: %s" % path)
    return img


def _pen_long_smooth(a, w=PEN_LONG_SMOOTH_WIN, order=PEN_LONG_SMOOTH_ORDER):
    """Savitzky-Golay-like local polynomial smoothing (numpy only, edge-safe)."""
    a = np.asarray(a, dtype=np.float64)
    n = len(a)
    out = np.empty(n, dtype=np.float64)
    h = max(1, int(w) // 2)
    for i in range(n):
        lo = max(0, i - h); hi = min(n, i + h + 1)
        xs = np.arange(lo, hi) - i
        p = min(int(order), len(xs) - 1)
        out[i] = float(np.polyval(np.polyfit(xs, a[lo:hi], p), 0.0))
    return out


def _pen_long_stats(a):
    a = np.asarray([v for v in a if v is not None], dtype=np.float64)
    if a.size == 0:
        return {"n": 0, "med": None, "p90": None, "max": None, "mean": None}
    return {"n": int(a.size), "med": round(float(np.median(a)), 3),
            "p90": round(float(np.percentile(a, 90)), 3), "max": round(float(a.max()), 3),
            "mean": round(float(a.mean()), 3)}


def _pen_long_color_mask(roi_bgr):
    """Lab beige-pen mask (uncalibrated defaults) + small morphological cleanup."""
    import cv2
    lab = cv2.cvtColor(roi_bgr, cv2.COLOR_BGR2LAB)
    L = lab[:, :, 0].astype(np.int16)
    a = lab[:, :, 1].astype(np.int16)
    b = lab[:, :, 2].astype(np.int16)
    mask = ((L > PEN_LONG_COLOR_L[0]) & (L < PEN_LONG_COLOR_L[1]) &
            (a > PEN_LONG_COLOR_A[0]) & (a < PEN_LONG_COLOR_A[1]) &
            (b > PEN_LONG_COLOR_B[0]) & (b < PEN_LONG_COLOR_B[1]) &
            ((b - a) > PEN_LONG_B_MINUS_A_MIN)).astype(np.uint8) * 255
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    return mask


def _pen_long_frame_candidates(fr, region):
    """Connected-component candidates in region (frame px), PCA axis + end points.

    axis points toward the near-hand (lower in a y-down image) end;
    p_low = near-hand end (99% projection), p_high = far/cap end (1% projection).
    """
    import cv2
    H, W = fr.shape[:2]
    x0 = max(0, min(int(region[0]), W - 1)); y0 = max(0, min(int(region[1]), H - 1))
    x1 = max(x0 + 1, min(int(region[2]), W)); y1 = max(y0 + 1, min(int(region[3]), H))
    if x1 - x0 < 10 or y1 - y0 < 10:
        return []
    m8 = _pen_long_color_mask(fr[y0:y1, x0:x1])
    n, labels, stats, _ = cv2.connectedComponentsWithStats(m8, connectivity=8)
    out = []
    for k in range(1, n):
        area = int(stats[k, cv2.CC_STAT_AREA])
        if area < PEN_LONG_MIN_AREA:
            continue
        ys, xs = np.where(labels == k)
        pts = np.stack([xs + x0, ys + y0], axis=1).astype(np.float64)
        c = pts.mean(axis=0)
        try:
            _u, _s, vt = np.linalg.svd(pts - c, full_matrices=False)
        except np.linalg.LinAlgError:
            continue
        axis = vt[0]
        if axis[1] < 0:
            axis = -axis
        proj = (pts - c) @ axis
        p_lo = float(np.percentile(proj, 1.0)); p_hi = float(np.percentile(proj, 99.0))
        Lvis = p_hi - p_lo
        perp = (pts - c) @ np.array([-axis[1], axis[0]])
        Wvis = float(np.percentile(perp, 97.5) - np.percentile(perp, 2.5))
        elong = Lvis / max(Wvis, 1.0)
        if not (PEN_LONG_LEN_RANGE[0] <= Lvis <= PEN_LONG_LEN_RANGE[1] and elong >= PEN_LONG_MIN_ELONG):
            continue
        # image-border fragments (ceiling strips, cables) are not a pen: drop candidates
        # whose centroid lies within 8% of the shorter image side from a frame border.
        edge = float(min(c[0], c[1], W - 1 - c[0], H - 1 - c[1]))
        if edge < 0.08 * float(min(H, W)):
            continue
        out.append({
            "area": area, "c": c, "axis": axis, "L_vis": Lvis, "W_vis": Wvis, "elong": elong,
            "p_low": c + p_hi * axis, "p_high": c + p_lo * axis,
            "theta": float(np.degrees(np.arctan2(axis[1], axis[0]))),
            "score": float(area * min(elong, 8.0)),
        })
    out.sort(key=lambda r: r["score"], reverse=True)
    return out


def pen_long_track(frames, pen_roi=None, seeds=None, roi_offset=(0, 0)):
    """Whole-pen long-baseline tracking: Lab beige mask + elongated components + PCA.

    frames: burst_frames dict / [{"t","path"}, ...] / [path, ...] (paths are color PNGs).
    pen_roi: optional [x,y,w,h] full-frame px (manual first-frame window).
    seeds: optional [[x,y], ...] in *input-frame* px (track_points coord space);
           used as a first-frame ROI hint when they cluster, else full-frame search.
    roi_offset: [ox, oy] crop offset of input frames -> outputs are full-frame px.
    Returns dict with per-frame {i,t,valid,p_low,p_high,theta_long,L_vis,...} + summary.
    """
    frs, warns = _normalize_frames(frames)
    ox = int(roi_offset[0]) if roi_offset else 0
    oy = int(roi_offset[1]) if roi_offset else 0
    first = _load_color(frs[0]["path"])
    H, W = first.shape[:2]
    n = len(frs)
    roi_mode = "full_frame"
    init_region = None
    if pen_roi is not None:
        x, y, w, h = _pen_long_validate_roi(pen_roi)
        lx, ly = x - ox, y - oy
        if lx < 0 or ly < 0 or lx + w > W or ly + h > H:
            raise MicroProbeError("ERR_PEN_ROI_OUT_OF_FRAME",
                                  "pen_roi=%s outside frame %sx%s" % (list(pen_roi), W + ox, H + oy))
        init_region = (lx, ly, lx + w, ly + h)
        roi_mode = "manual"
    elif seeds:
        sx = [float(p[0]) for p in seeds if p is not None and len(p) >= 2]
        sy = [float(p[1]) for p in seeds if p is not None and len(p) >= 2]
        if sx and (max(sx) - min(sx) <= 320.0) and (max(sy) - min(sy) <= 320.0):
            cx = sum(sx) / len(sx); cy = sum(sy) / len(sy)
            init_region = (max(0, int(cx - 55.0)), max(0, int(cy - 45.0)),
                           min(W, int(cx + 200.0)), min(H, int(cy + 300.0)))
            roi_mode = "seed_guided"
    first_cands = []
    if init_region is not None:
        first_cands = _pen_long_frame_candidates(first, init_region)
    if not first_cands:
        if init_region is not None and roi_mode != "manual":
            warns.append("pen_long: initial %s window found no elongated beige candidate; fell back to full-frame search" % roi_mode)
        first_cands = _pen_long_frame_candidates(first, (0, 0, W, H))
        if roi_mode != "manual":
            roi_mode = "full_frame"

    prev = None
    frames_out = []
    missing = []
    for i in range(n):
        if i == 0:
            fr = first; cands = first_cands
        else:
            fr = _load_color(frs[i]["path"])
            if fr.shape[:2] != (H, W):
                raise MicroProbeError("ERR_SHAPE_CHANGED", "pen_long: frame %d shape changed" % i)
            cands = []
            if prev is not None:
                pts0 = [prev["p_low"], prev["p_high"]]
                xl = min(p[0] for p in pts0); xr = max(p[0] for p in pts0)
                yt = min(p[1] for p in pts0); yb = max(p[1] for p in pts0)
                for pad in (90.0, 170.0):
                    cands = _pen_long_frame_candidates(
                        fr, (xl - pad, yt - pad, xr + pad, yb + pad))
                    if cands:
                        break
            if not cands:
                cands = _pen_long_frame_candidates(fr, (0, 0, W, H))
        rec = {"i": i, "t": round(float(frs[i]["t"]), 6), "valid": False,
               "p_low": None, "p_high": None, "theta_long": None, "L_vis": None,
               "area": None, "W_vis": None, "elong": None}
        best = None
        if cands and i == 0:
            best = cands[0]
        elif cands and prev is not None:
            # continuity gate: reject candidates that jump position or angle versus the previous
            # valid frame (prevents snapping onto another beige object when the pen leaves).
            for r in cands:
                dpos = float(np.hypot(r["c"][0] - prev["c"][0], r["c"][1] - prev["c"][1]))
                dth = abs((r["theta"] - prev["theta"] + 90.0) % 180.0 - 90.0)
                if dpos <= 130.0 and dth <= 45.0:
                    best = r
                    break
        elif cands:
            best = cands[0]
        if best is not None:
            rec.update({
                "valid": True,
                "p_low": [round(float(best["p_low"][0] + ox), 2), round(float(best["p_low"][1] + oy), 2)],
                "p_high": [round(float(best["p_high"][0] + ox), 2), round(float(best["p_high"][1] + oy), 2)],
                "theta_long": round(float(best["theta"]), 3),
                "L_vis": round(float(best["L_vis"]), 2),
                "area": int(best["area"]),
                "W_vis": round(float(best["W_vis"]), 2),
                "elong": round(float(best["elong"]), 2),
            })
            prev = best
        else:
            missing.append(i)
        frames_out.append(rec)

    valid = [f for f in frames_out if f["valid"]]
    nv = len(valid)
    t_arr = np.array([float(f["t"]) for f in frames_out])
    summary = {"total_frames": n, "tracked_frames": nv,
               "tracking_rate": round(nv / max(1, n), 4),
               "L_vis_px": None, "theta_long_deg": None,
               "dtheta_raw_deg": {"n": 0, "med": None, "p90": None, "max": None, "mean": None},
               "dtheta_smooth_deg": {"n": 0, "med": None, "p90": None, "max": None, "mean": None},
               "p_low_step_raw_px": {"n": 0, "med": None, "p90": None, "max": None, "mean": None},
               "p_low_step_smooth_px": {"n": 0, "med": None, "p90": None, "max": None, "mean": None},
               "p_low_speed_smooth_px_s": {"n": 0, "med": None, "p90": None, "max": None, "mean": None}}
    fps_eff = None
    if n >= 2 and t_arr[-1] > t_arr[0]:
        fps_eff = round(float((n - 1) / (t_arr[-1] - t_arr[0])), 4)
    if nv >= 2:
        vi = np.array([f["i"] for f in valid], dtype=np.float64)
        idx = np.arange(n, dtype=np.float64)
        xs = np.array([f["p_low"][0] for f in valid]); ys = np.array([f["p_low"][1] for f in valid])
        ths = np.array([f["theta_long"] for f in valid])
        Ls = np.array([f["L_vis"] for f in valid])
        xi = np.interp(idx, vi, xs); yi = np.interp(idx, vi, ys)
        thi = np.interp(idx, vi, ths)
        thr = np.degrees(np.unwrap(np.radians(thi)))
        dth_raw = np.abs((np.diff(thi) + 90.0) % 180.0 - 90.0)
        dth_s = np.abs(np.diff(_pen_long_smooth(thr)))
        sx = _pen_long_smooth(xi); sy = _pen_long_smooth(yi)
        step_raw = np.hypot(np.diff(xi), np.diff(yi))
        step_s = np.hypot(np.diff(sx), np.diff(sy))
        dt = np.diff(t_arr)
        dt_med = float(np.median(dt[dt > 0])) if np.any(dt > 0) else (1.0 / float(fps_eff or 30.0))
        spd_s = step_s / max(dt_med, 1e-9)
        for i in range(1, n):
            frames_out[i]["speed_px_per_s"] = round(float(spd_s[i - 1]), 2)
        frames_out[0]["speed_px_per_s"] = 0.0
        summary.update({
            "L_vis_px": {"median": round(float(np.median(Ls)), 1),
                         "p10": round(float(np.percentile(Ls, 10)), 1),
                         "p90": round(float(np.percentile(Ls, 90)), 1),
                         "min": round(float(Ls.min()), 1), "max": round(float(Ls.max()), 1)},
            "theta_long_deg": {"start": round(float(ths[0]), 1), "end": round(float(ths[-1]), 1),
                               "min": round(float(ths.min()), 1), "max": round(float(ths.max()), 1)},
            "dtheta_raw_deg": _pen_long_stats(dth_raw),
            "dtheta_smooth_deg": _pen_long_stats(dth_s),
            "p_low_step_raw_px": _pen_long_stats(step_raw),
            "p_low_step_smooth_px": _pen_long_stats(step_s),
            "p_low_speed_smooth_px_s": _pen_long_stats(spd_s),
        })
    else:
        for f in frames_out:
            if f["valid"]:
                f["speed_px_per_s"] = 0.0
    if missing:
        warns.append("pen_long: %d/%d frame(s) had no elongated pen-body candidate (first missing: %s)" % (
            len(missing), n, missing[:5]))
    thresholds = {
        "color_lab": {"L": list(PEN_LONG_COLOR_L), "a": list(PEN_LONG_COLOR_A), "b": list(PEN_LONG_COLOR_B),
                      "b_minus_a_min": PEN_LONG_B_MINUS_A_MIN},
        "min_area_px": PEN_LONG_MIN_AREA, "len_range_px": list(PEN_LONG_LEN_RANGE),
        "min_elongation": PEN_LONG_MIN_ELONG,
        "endpoint_percentiles": [1.0, 99.0],
        "smooth_savgol": [PEN_LONG_SMOOTH_WIN, PEN_LONG_SMOOTH_ORDER],
    }
    return {
        "ok": True, "mode": "pen_long_track", "evidence_kind": "measured",
        "calibration_state": PEN_LONG_CALIBRATION, "not_text_recognition": True,
        "roi_mode": roi_mode, "roi": list(pen_roi) if roi_mode == "manual" else None,
        "roi_offset": [ox, oy], "coord_space": "full_frame_px",
        "t0": round(float(t_arr[0]), 6), "t1": round(float(t_arr[-1]), 6),
        "frame_count": n, "fps_effective": fps_eff,
        "tracked_frames": nv, "tracking_rate": summary["tracking_rate"],
        "frames": frames_out, "summary": summary,
        "thresholds": thresholds, "warnings": warns, "note": PEN_LONG_NOTE,
    }


def _pen_long_hysteresis(env, on, off):
    g = np.zeros(len(env), dtype=bool); st = False
    for i, v in enumerate(env):
        if not st and v >= on:
            st = True
        elif st and v <= off:
            st = False
        g[i] = st
    return g


def _pen_long_dilate(mask, k):
    out = mask.copy()
    for sh in range(1, int(k) + 1):
        if sh >= len(out):
            break
        out[:-sh] |= mask[sh:]
        out[sh:] |= mask[:-sh]
    return out


def _pen_long_peaks(flux, height, distance):
    """Local maxima of flux >= height, enforcing min distance (keep higher). numpy only."""
    n = len(flux)
    cand = []
    for i in range(1, n - 1):
        if flux[i] >= height and flux[i] >= flux[i - 1] and flux[i] > flux[i + 1]:
            cand.append(i)
    picked = []
    for i in cand:
        if picked and i - picked[-1] < int(distance):
            if flux[i] > flux[picked[-1]]:
                picked[-1] = i
        else:
            picked.append(i)
    return picked


def pen_long_audio_samples(x, sr=PEN_LONG_AUDIO_SR, t0=0.0):
    """High-frequency friction gate + flux transients on mono float samples (48k default).

    STFT win=512 / hop=240 (10.67ms / 5ms at 48k), 4.5-14k hysteresis 0.110/0.060 (uncalibrated),
    0.2-2.5k low-band VAD 0.25/0.15 (+-60ms) as voice suppression, positive log-spectral flux peaks.
    The high-band envelope is normalized by its non-voice max inside this window (no hard-coded
    writing-window constants).
    """
    x = np.asarray(x, dtype=np.float64).reshape(-1)
    sr = int(sr); win = PEN_LONG_WIN; hop = PEN_LONG_HOP
    warns = []
    if x.size < 8:
        raise MicroProbeError("ERR_PEN_AUDIO_DECODE", "too few audio samples for pen_long audio")
    if x.size < win:
        xp = np.zeros(win, dtype=np.float64); xp[:x.size] = x; x = xp
        warns.append("pen_long audio shorter than win; zero-padded")
    nfr = 1 + (len(x) - win) // hop
    w = np.hanning(win)
    idx = np.arange(win)[None, :] + hop * np.arange(nfr)[:, None]
    X = np.fft.rfft(x[idx] * w[None, :], axis=1)
    freqs = np.fft.rfftfreq(win, 1.0 / sr)
    tc = float(t0) + (np.arange(nfr) * hop + win / 2.0) / float(sr)

    def _amp(lo, hi):
        sel = (freqs >= lo) & (freqs < hi)
        return np.sqrt(np.sum(np.abs(X[:, sel]) ** 2, axis=1)), sel

    a_hi, sel_hi = _amp(PEN_LONG_HIGH_BAND[0], PEN_LONG_HIGH_BAND[1])
    a_lo, _sel_lo = _amp(PEN_LONG_VOICE_BAND[0], PEN_LONG_VOICE_BAND[1])
    env_hi = a_hi / (np.percentile(a_hi, 99.0) + 1e-12)
    env_lo = a_lo / (np.percentile(a_lo, 99.0) + 1e-12)
    # low-band VAD (max-normalized amplitude), hysteresis + dilation -> voice mask
    l_norm = a_lo / (a_lo.max() + 1e-12)
    voice = _pen_long_hysteresis(l_norm, PEN_LONG_VAD_ON, PEN_LONG_VAD_OFF)
    voice_dil = _pen_long_dilate(voice, PEN_LONG_VAD_DILATE)
    non_voice = ~voice_dil
    ref = float(env_hi[non_voice].max()) if int(non_voice.sum()) >= 20 else float(env_hi.max())
    if not (ref > 0):
        ref = 1.0
    h_norm = env_hi / ref
    gate_raw = _pen_long_hysteresis(h_norm, PEN_LONG_HIGH_ON, PEN_LONG_HIGH_OFF)
    gate = gate_raw & non_voice
    # spans from gate mask (frame centres -> media time); merge tiny gaps, no min_dur
    raw_spans = []; st = False; s = 0
    for i, m in enumerate(gate):
        if m and not st:
            st = True; s = i
        elif not m and st:
            st = False; raw_spans.append([float(tc[s]), float(tc[i - 1])])
    if st:
        raw_spans.append([float(tc[s]), float(tc[-1])])
    spans = []
    for sp in raw_spans:
        if spans and sp[0] - spans[-1][1] < PEN_LONG_MERGE_GAP_S:
            spans[-1][1] = sp[1]
        else:
            spans.append([sp[0], sp[1]])
    spans = [[round(a, 3), round(b, 3)] for a, b in spans]
    # flux_hi: positive log-spectral flux in 4.5-14k
    mag_hi = np.abs(X[:, sel_hi])
    lm = np.log1p(mag_hi / (np.percentile(mag_hi, 99.0) + 1e-12))
    d = np.diff(lm, axis=0)
    flux_raw = np.concatenate([[0.0], np.sum(np.maximum(d, 0.0), axis=1)])
    flux_n = flux_raw / (np.percentile(flux_raw, 99.0) + 1e-12)
    flux_thr = float(np.percentile(flux_n, PEN_LONG_FLUX_PCT))
    pk = _pen_long_peaks(flux_n, flux_thr, PEN_LONG_FLUX_DISTANCE)
    peaks = []
    for i in pk:
        in_sp = any(a <= float(tc[i]) <= b for a, b in spans)
        peaks.append({"t": round(float(tc[i]), 4), "flux": round(float(flux_n[i]), 3),
                      "voice_suppressed": bool(voice_dil[i]), "in_pen_down": bool(in_sp)})
    eff = [p for p in peaks if not p["voice_suppressed"]]
    return {
        "ok": True, "mode": "pen_long_audio", "evidence_kind": "measured",
        "calibration_state": PEN_LONG_CALIBRATION, "not_text_recognition": True,
        "sample_rate": sr, "win": win, "hop": hop,
        "win_ms": round(1000.0 * win / sr, 2), "hop_ms": round(1000.0 * hop / sr, 2),
        "t0": round(float(tc[0]), 4), "t1": round(float(tc[-1]), 4), "frames": int(nfr),
        "pen_down_spans": spans,
        "pen_down_total_s": round(float(sum(b - a for a, b in spans)), 3),
        "onset_peaks": peaks,
        "onset_peaks_count": len(peaks),
        "onset_peaks_effective_count": len(eff),
        "flux_threshold": round(flux_thr, 3),
        "flux_params": {"band_hz": list(PEN_LONG_HIGH_BAND), "height_percentile": PEN_LONG_FLUX_PCT,
                        "min_distance_frames": PEN_LONG_FLUX_DISTANCE},
        "voice_frames": int(voice.sum()), "voice_dilated_frames": int(voice_dil.sum()),
        "gate_raw_frames": int(gate_raw.sum()), "gate_frames": int(gate.sum()),
        "thresholds": {
            "high_band_hz": list(PEN_LONG_HIGH_BAND), "voice_band_hz": list(PEN_LONG_VOICE_BAND),
            "high_hysteresis": [PEN_LONG_HIGH_ON, PEN_LONG_HIGH_OFF],
            "vad_hysteresis": [PEN_LONG_VAD_ON, PEN_LONG_VAD_OFF],
            "vad_dilate_frames": PEN_LONG_VAD_DILATE,
            "merge_gap_s": PEN_LONG_MERGE_GAP_S,
            "normalization": "env_hi by p99; gate reference = env_hi max over non-voice frames; env_lo by p99; VAD by max",
        },
        "warnings": warns,
    }


def pen_long_audio(src, t0, t1, max_window_s=MAX_WINDOW_S):
    """Decode 48k mono from src in [t0, t1) via ffmpeg and run pen_long_audio_samples."""
    t0 = float(t0); t1 = float(t1)
    if t1 <= t0:
        raise MicroProbeError("ERR_BAD_ARGS", "need t1 > t0, got t0=%s t1=%s" % (t0, t1))
    dur = min(t1 - t0, float(max_window_s))
    cmd = [
        _find_bin("ffmpeg"), "-hide_banner", "-loglevel", "error", "-nostats",
        "-ss", f"{t0:.6f}", "-t", f"{dur:.6f}", "-i", str(src),
        "-vn", "-map", "0:a:0?", "-ac", "1", "-ar", str(PEN_LONG_AUDIO_SR),
        "-f", "f32le", "pipe:1",
    ]
    rc, out, err = _run(cmd, timeout=300)
    err_txt = (err or b"").decode("utf-8", "replace")
    if rc != 0 and not out:
        raise MicroProbeError("ERR_PEN_AUDIO_DECODE", "ffmpeg audio decode failed: %s" % err_txt[:300])
    if not out:
        raise MicroProbeError("ERR_PEN_AUDIO_DECODE", "no audio samples decoded (no audio stream in window?)")
    x = np.frombuffer(out, dtype="<f4").astype(np.float64)
    if len(x) < 8:
        raise MicroProbeError("ERR_PEN_AUDIO_DECODE", "too few audio samples: %d" % len(x))
    res = pen_long_audio_samples(x, sr=PEN_LONG_AUDIO_SR, t0=t0)
    res["t1_req"] = round(t1, 6)
    return res


def pen_long_measure(frames, src, t0, t1, pen_roi=None, seeds=None, roi_offset=(0, 0)):
    """Aggregate visual tracking + audio gate; each part fails independently, never raises."""
    warnings = []
    visual = None; audio = None
    verr = None; aerr = None
    try:
        visual = pen_long_track(frames, pen_roi=pen_roi, seeds=seeds, roi_offset=roi_offset)
        warnings.extend(visual.get("warnings") or [])
    except Exception as e:  # noqa: BLE001
        if isinstance(e, MicroProbeError):
            vcode, vmsg = e.code, (e.message or str(e))
        else:
            vcode, vmsg = "ERR_PEN_LONG_TRACK_FAILED", "%s: %s" % (type(e).__name__, e)
        verr = {"error": vcode, "message": vmsg}
        warnings.append("pen_long visual tracking unavailable: %s (%s)" % (vcode, vmsg))
    try:
        audio = pen_long_audio(src, t0, t1)
        warnings.extend(audio.get("warnings") or [])
    except Exception as e:  # noqa: BLE001
        if isinstance(e, MicroProbeError):
            acode, amsg = e.code, (e.message or str(e))
        else:
            acode, amsg = "ERR_PEN_LONG_AUDIO_FAILED", "%s: %s" % (type(e).__name__, e)
        aerr = {"error": acode, "message": amsg}
        warnings.append("pen_long audio gate unavailable: %s (%s)" % (acode, amsg))
    ok = bool(visual is not None or audio is not None)
    out = {
        "ok": ok, "mode": "pen_long",
        "error": None if ok else (verr["error"] if verr else (aerr["error"] if aerr else None)),
        "message": None if ok else (verr["message"] if verr else (aerr["message"] if aerr else None)),
        "visual_error": verr, "audio_error": aerr,
        "evidence_kind": "measured", "calibration_state": PEN_LONG_CALIBRATION,
        "not_text_recognition": True, "note": PEN_LONG_NOTE,
        "t0": round(float(t0), 6), "t1": round(float(t1), 6),
        "coord_space": "full_frame_px",
        "roi_mode": None, "roi": None, "roi_offset": None,
        "frame_count": 0, "fps_effective": None, "tracked_frames": 0, "tracking_rate": 0.0,
        "frames": [], "summary": None,
        "audio_available": audio is not None,
        "pen_down_spans": [], "pen_down_total_s": 0.0,
        "onset_peaks": [], "onset_peaks_count": 0, "onset_peaks_effective_count": 0,
        "onset_peaks_voice_suppressed": 0, "flux_threshold": None,
        "audio_warnings": [],
        "thresholds": {"vision": None, "audio": None},
        "warnings": warnings,
    }
    if visual is not None:
        for k in ("roi_mode", "roi", "roi_offset", "frame_count", "fps_effective",
                  "tracked_frames", "tracking_rate", "frames", "summary"):
            out[k] = visual.get(k)
        out["thresholds"]["vision"] = visual.get("thresholds")
    if audio is not None:
        for k in ("pen_down_spans", "pen_down_total_s", "onset_peaks", "onset_peaks_count",
                  "onset_peaks_effective_count", "flux_threshold"):
            out[k] = audio.get(k)
        out["onset_peaks_voice_suppressed"] = int(sum(1 for p in out["onset_peaks"] if p.get("voice_suppressed")))
        out["thresholds"]["audio"] = audio.get("thresholds")
        out["audio_warnings"] = audio.get("warnings") or []
        for k in ("sample_rate", "win", "hop", "win_ms", "hop_ms", "flux_params",
                  "voice_frames", "voice_dilated_frames", "gate_raw_frames", "gate_frames"):
            if k in audio:
                out[k] = audio.get(k)
    return out


# ---------------------------------------------------------------- 5) 聚合入口

def micro_probe(src_or_media, t0, t1, mode="burst_frames", fps=30, roi=None, band_hz=None,
                seed_points=None, rigid_ratio=1.0, active_intervals=None, out_dir=None,
                hop_ms=DEFAULT_HOP_MS, win_ms=DEFAULT_WIN_MS, sample_rate=DEFAULT_SR,
                max_frames=MAX_FRAMES, max_window_s=MAX_WINDOW_S, data_dir=None,
                lip=False, lip_roi=None, pen_long=False, pen_roi=None, **kw):
    """聚合入口。

    src_or_media: 本地文件路径，或 media_id（从 <data>/media/<id>/ 的
                  media_meta.json / meta.json / timeline.json 里解析源路径；找不到抛 ERR_SRC_NOT_FOUND）。
    mode:
      "burst_frames"    -> burst_frames 的结果（+ limits / warnings / evidence_kind）
      "audio_envelope"  -> audio_envelope 的结果（band_hz=None 时用默认 [2000, 8000]）
      "track_project"   -> {frames(摘要+帧列表), track, audio, projection, align} 的聚合结果
    out_dir: 不给时，media_id -> <data>/media/<id>/micro_tmp/，否则 tmp/micro_<stem>_<t0>-<t1>_<ts>/。
    lip: 默认 False。为 True 时（仅 track_project 模式）在结果里加 "lip"（唇动量测档，
         不识字、不做转写）；量测失败也只在 lip 里带 ok:false/error/warnings，不让探针失败。
         lip 不传或 False 时结果字段与旧版完全一致（没有 "lip" 键）。
    lip_roi: 可选 [x,y,w,h]（全帧坐标；与 roi 裁剪无关，内部按 burst roi_offset 换算）。
         缺省时尝试 cv2 Haar 正脸→下半部嘴区（roi_mode=auto_face），找不到就报错要求提供。
    pen_long: 默认 False。为 True 时（仅 track_project 模式）在结果里加 "pen_long"：
          整杆长基线追踪（Lab 笔杆颜色 + 连通域细长筛选 + PCA，p_low=近手端/p_high=远帽端/
          theta_long/L_vis）+ 48k 高频声学门控（4.5-14k 滞回 + 0.2-2.5k 低带 VAD 抑制 +
          flux_hi 瞬态峰，pen_down_spans / onset_peaks）。全部阈值未标定
          （calibration_state="uncalibrated"）；子任务失败只在 pen_long 里带
          ok:false / error / warnings，不让探针失败。pen_long 不传或 False 时结果字段与旧版一致。
    pen_roi: 可选 [x,y,w,h]（全帧坐标）为整杆追踪提供首帧搜索窗口；缺省时用 seeds 位置
          （集中时）或全帧搜索；后续帧自适应跟随上一帧笔杆位置。
    结果只含物理量测与几何投影，不含身份/情绪/文字判断。
    """
    if mode not in ("burst_frames", "audio_envelope", "track_project"):
        raise MicroProbeError("ERR_BAD_MODE", f"unknown mode: {mode}")
    src, media_id = resolve_source(src_or_media, data_dir=data_dir)

    root = Path(data_dir) if data_dir else _default_data_dir()
    if out_dir is not None:
        od = Path(out_dir)
    elif media_id is not None:
        od = root / "media" / media_id / "micro_tmp"
    else:
        od = Path(_default_tmp_dir(src, float(t0), float(t1)))
    od.mkdir(parents=True, exist_ok=True)
    out_dir = od

    limits = {"max_window_s": float(min(float(max_window_s), MAX_WINDOW_S)),
              "max_frames": int(min(int(max_frames), MAX_FRAMES))}
    warnings = []

    if mode == "burst_frames":
        res = burst_frames(src, t0, t1, fps=fps, roi=roi, out_dir=out_dir,
                           max_frames=limits["max_frames"], max_window_s=limits["max_window_s"])
        res.update({"media_id": media_id, "out_dir": str(out_dir), "limits": limits})
        return res

    if mode == "audio_envelope":
        band = DEFAULT_BAND_HZ if band_hz is None else band_hz
        res = audio_envelope(src, t0, t1, band_hz=band, hop_ms=hop_ms, win_ms=win_ms,
                             sample_rate=sample_rate, max_window_s=limits["max_window_s"])
        res.update({"media_id": media_id, "out_dir": str(out_dir), "limits": limits})
        return res

    # ---- track_project
    burst = burst_frames(src, t0, t1, fps=fps, roi=roi, out_dir=out_dir,
                         max_frames=limits["max_frames"], max_window_s=limits["max_window_s"])
    warnings.extend(burst.get("warnings", []))
    track = track_points(burst["frames"], seed_points, **{k: v for k, v in kw.items()
                                                          if k in ("fb_thresh", "win_size", "max_level",
                                                                   "max_corners", "quality", "min_distance")})
    warnings.extend(track.get("warnings", []))
    if track["seed_mode"] == "auto_corners":
        if len(track["seeds"]) < 2:
            raise MicroProbeError("ERR_NEED_TWO_SEEDS",
                                  f"auto corners found {len(track['seeds'])} seed(s); need >= 2")
        warnings.append("auto seeds used as A=seeds[0], B=seeds[1]; heuristic only - "
                        "pass explicit seed_points (tail=A, body=B) for a physical projection")
    band = DEFAULT_BAND_HZ if band_hz is None else band_hz
    audio_unavailable = None
    try:
        audio = audio_envelope(src, t0, t1, band_hz=band, hop_ms=hop_ms, win_ms=win_ms,
                               sample_rate=sample_rate, max_window_s=limits["max_window_s"])
    except MicroProbeError as e:
        if e.code != "ERR_AUDIO_DECODE":
            raise
        msg = e.message or str(e)
        aw = ("audio unavailable: %s (%s); visual track/projection continues without "
              "acoustic measurements" % (e.code, msg))
        audio_unavailable = (e.code, msg)
        audio = _audio_unavailable(e.code, msg, t0=burst.get("t0"), t1=burst.get("t1"),
                                   t0_req=burst.get("t0_req"), t1_req=burst.get("t1_req"),
                                   warnings=[aw])
        warnings.append(aw)
    intervals = active_intervals if active_intervals is not None else audio["active_intervals"]
    proj = render_projection(track, audio, out_png=out_dir / "projection.png",
                             rigid_ratio=rigid_ratio, active_intervals=intervals)
    if audio_unavailable is not None:
        code, msg = audio_unavailable
        align = {
            "ok": False,
            "available": False,
            "lag_ms": None,
            "peak_corr": None,
            "reliable": False,
            "hop_ms": None,
            "reason": "audio unavailable (%s): %s" % (code, msg),
            "warnings": ["cross-modal lag not computed: audio unavailable"],
        }
    else:
        align = align_lag(audio, track)

    lip_res = None
    if lip:
        try:
            lip_res = lip_motion(
                burst["frames"], audio, lip_roi=lip_roi, fps=fps,
                t0=float(audio.get("t0", burst["t0"])),
                t1=float(audio.get("t1", burst["t1"])),
                roi_offset=burst.get("roi_offset") or (0, 0),
            )
            for w in (lip_res.get("warnings") or []):
                if w not in warnings:
                    warnings.append(w)
        except Exception as e:  # noqa: BLE001 - 唇动档失败不让整个探针失败
            if isinstance(e, MicroProbeError):
                code, msg = e.code, (e.message or str(e))
            else:
                code, msg = "ERR_LIP_MOTION_FAILED", "%s: %s" % (type(e).__name__, e)
            lw = ["lip measurement unavailable: %s (%s)" % (code, msg)]
            lip_res = _lip_error(code, msg, warnings=lw)
            warnings.extend(lw)

    pen_res = None
    if pen_long:
        seeds_hint = []
        for s in (track.get("seeds") or []):
            try:
                seeds_hint.append([float(s["x0"]), float(s["y0"])])
            except (KeyError, TypeError, ValueError):
                pass
        try:
            pen_res = pen_long_measure(
                burst["frames"], src, float(burst["t0"]), float(burst["t1"]),
                pen_roi=pen_roi, seeds=(seeds_hint or None),
                roi_offset=burst.get("roi_offset") or (0, 0))
            for w in (pen_res.get("warnings") or []):
                if w not in warnings:
                    warnings.append(w)
        except Exception as e:  # noqa: BLE001 - pen_long 档失败不让整个探针失败
            if isinstance(e, MicroProbeError):
                code, msg = e.code, (e.message or str(e))
            else:
                code, msg = "ERR_PEN_LONG_FAILED", "%s: %s" % (type(e).__name__, e)
            lw = ["pen_long measurement unavailable: %s (%s)" % (code, msg)]
            pen_res = _pen_long_error(code, msg, warnings=lw)
            warnings.extend(lw)

    frames_summary = {k: v for k, v in burst.items()}
    # 大列表保留（路径/时间），其余字段保留
    out = {
        "ok": True,
        "mode": "track_project",
        "evidence_kind": "measured",
        "src": src,
        "media_id": media_id,
        "t0": burst["t0"],
        "t1": burst["t1"],
        "t0_req": burst["t0_req"],
        "t1_req": burst["t1_req"],
        "truncated": bool(burst["truncated"] or audio["truncated"]),
        "out_dir": str(out_dir),
        "fps_requested": float(fps),
        "roi": burst["roi"],
        "rigid_ratio": float(rigid_ratio),
        "frames": frames_summary,
        "track": track,
        "audio": audio,
        "projection": proj,
        "align": align,
        "limits": limits,
        "warnings": warnings,
    }
    if lip:
        out["lip"] = lip_res
    if pen_long:
        out["pen_long"] = pen_res
    return out


# ---------------------------------------------------------------- CLI

def _parse_roi(s):
    if s is None:
        return None
    parts = [p.strip() for p in str(s).split(",")]
    if len(parts) != 4:
        raise MicroProbeError("ERR_BAD_ARGS", "roi must be x,y,w,h")
    try:
        return [int(float(p)) for p in parts]
    except ValueError:
        raise MicroProbeError("ERR_BAD_ARGS", "roi must be numeric x,y,w,h")


def _parse_pts(s):
    if s is None:
        return None
    pts = []
    for part in str(s).split(";"):
        part = part.strip()
        if not part:
            continue
        xy = [p.strip() for p in part.split(",")]
        if len(xy) != 2:
            raise MicroProbeError("ERR_BAD_ARGS", "seeds must be 'x,y;x,y'")
        pts.append([float(xy[0]), float(xy[1])])
    return pts or None


def _parse_intervals(s):
    if s is None:
        return None
    ivs = []
    for part in str(s).split(";"):
        part = part.strip()
        if not part:
            continue
        ab = [p.strip() for p in part.split(",")]
        if len(ab) != 2:
            raise MicroProbeError("ERR_BAD_ARGS", "active intervals must be 'a,b;c,d'")
        ivs.append([float(ab[0]), float(ab[1])])
    return ivs or None


def _parse_band(s):
    if s is None:
        return None
    s = str(s).strip()
    if s == "" or s.lower() == "none":
        return None
    parts = [p.strip() for p in s.split(",")]
    if len(parts) != 2:
        raise MicroProbeError("ERR_BAD_ARGS", "band must be low,high")
    return [float(parts[0]), float(parts[1])]


def _add_common(p):
    p.add_argument("--src", required=True, help="video/audio file path, or media_id in <data>/media/<id>/")
    p.add_argument("--t0", type=float, required=True)
    p.add_argument("--t1", type=float, required=True)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="micro_probe.py", description="观听·见微 v0.6 micro_probe 原型")
    sub = ap.add_subparsers(dest="cmd", required=True)

    pb = sub.add_parser("burst", help="局部高帧率解帧（真实 PTS）")
    _add_common(pb)
    pb.add_argument("--fps", type=float, default=30)
    pb.add_argument("--roi", default=None)
    pb.add_argument("--out-dir", default=None)
    pb.add_argument("--max-frames", type=int, default=MAX_FRAMES)
    pb.add_argument("--max-window", type=float, default=MAX_WINDOW_S)

    pa = sub.add_parser("audio", help="毫秒级声学包络")
    _add_common(pa)
    pa.add_argument("--band", default="2000,8000")
    pa.add_argument("--hop-ms", type=float, default=DEFAULT_HOP_MS)
    pa.add_argument("--win-ms", type=float, default=DEFAULT_WIN_MS)
    pa.add_argument("--sr", type=int, default=DEFAULT_SR)
    pa.add_argument("--rel-threshold", type=float, default=0.15)
    pa.add_argument("--out-dir", default=None)

    pt = sub.add_parser("track", help="LK 点追踪 + 刚体投影渲染")
    _add_common(pt)
    pt.add_argument("--fps", type=float, default=30)
    pt.add_argument("--roi", default=None)
    pt.add_argument("--seeds", default=None, help="'x,y;x,y' (A=tail, B=body); omit for auto corners")
    pt.add_argument("--rigid", type=float, default=1.0)
    pt.add_argument("--active", default=None, help="'ts,te;ts,te'")
    pt.add_argument("--band", default="2000,8000")
    pt.add_argument("--hop-ms", type=float, default=DEFAULT_HOP_MS)
    pt.add_argument("--out-dir", default=None)
    pt.add_argument("--max-frames", type=int, default=MAX_FRAMES)
    pt.add_argument("--max-window", type=float, default=MAX_WINDOW_S)

    pr = sub.add_parser("run", help="聚合入口 micro_probe()")
    _add_common(pr)
    pr.add_argument("--mode", default="burst_frames",
                    choices=["burst_frames", "audio_envelope", "track_project"])
    pr.add_argument("--fps", type=float, default=30)
    pr.add_argument("--roi", default=None)
    pr.add_argument("--band", default=None)
    pr.add_argument("--seeds", default=None)
    pr.add_argument("--rigid", type=float, default=1.0)
    pr.add_argument("--active", default=None)
    pr.add_argument("--hop-ms", type=float, default=DEFAULT_HOP_MS)
    pr.add_argument("--out-dir", default=None)
    pr.add_argument("--data-dir", default=None)
    pr.add_argument("--max-frames", type=int, default=MAX_FRAMES)
    pr.add_argument("--max-window", type=float, default=MAX_WINDOW_S)
    pr.add_argument("--lip", action="store_true", help="可选唇动量测档（不识字，默认关）")
    pr.add_argument("--lip-roi", default=None, help="嘴部 ROI x,y,w,h（全帧坐标；缺省自动找脸）")
    pr.add_argument("--pen-long", action="store_true", help="可选整杆长基线 + 高频声学门控（不识字，默认关）")
    pr.add_argument("--pen-roi", default=None, help="整杆追踪首帧 ROI x,y,w,h（全帧坐标；缺省由 seeds 或全帧搜索）")
    pr.add_argument("--compact", action="store_true", help="omit large arrays from stdout")

    args = ap.parse_args(argv)
    try:
        if args.cmd == "burst":
            res = burst_frames(args.src, args.t0, args.t1, fps=args.fps, roi=_parse_roi(args.roi),
                               out_dir=args.out_dir, max_frames=args.max_frames,
                               max_window_s=args.max_window)
        elif args.cmd == "audio":
            res = audio_envelope(args.src, args.t0, args.t1, band_hz=_parse_band(args.band),
                                 hop_ms=args.hop_ms, win_ms=args.win_ms, sample_rate=args.sr,
                                 rel_threshold=args.rel_threshold)
        elif args.cmd == "track":
            res = micro_probe(args.src, args.t0, args.t1, mode="track_project", fps=args.fps,
                              roi=_parse_roi(args.roi), seed_points=_parse_pts(args.seeds),
                              rigid_ratio=args.rigid, active_intervals=_parse_intervals(args.active),
                              out_dir=args.out_dir, hop_ms=args.hop_ms,
                              band_hz=_parse_band(args.band), max_frames=args.max_frames,
                              max_window_s=args.max_window)
        else:
            res = micro_probe(args.src, args.t0, args.t1, mode=args.mode, fps=args.fps,
                              roi=_parse_roi(args.roi), band_hz=_parse_band(args.band),
                              seed_points=_parse_pts(args.seeds), rigid_ratio=args.rigid,
                              active_intervals=_parse_intervals(args.active),
                              out_dir=args.out_dir, hop_ms=args.hop_ms, data_dir=args.data_dir,
                              max_frames=args.max_frames, max_window_s=args.max_window,
                              lip=bool(args.lip), lip_roi=_parse_roi(args.lip_roi),
                              pen_long=bool(args.pen_long), pen_roi=_parse_roi(args.pen_roi))
            if args.compact:
                res = _compact(res)
        print(json.dumps(res, ensure_ascii=False))
        return 0
    except MicroProbeError as e:
        print(json.dumps({"ok": False, "error": e.code, "message": e.message}, ensure_ascii=False))
        return 2
    except Exception as e:  # noqa: BLE001 - CLI 兜底
        print(json.dumps({"ok": False, "error": "ERR_UNEXPECTED",
                          "message": f"{type(e).__name__}: {e}"}, ensure_ascii=False))
        return 3


def _compact(res):
    """CLI 简版输出：去掉大数组，保留摘要与路径。"""
    import copy
    r = copy.deepcopy(res)
    if r.get("mode") == "audio_envelope":
        for k in ("t", "rms", "norm", "onset_strength"):
            if k in r:
                r[f"{k}_len"] = len(r[k])
                del r[k]
    if r.get("mode") == "track_project":
        if isinstance(r.get("audio"), dict):
            for k in ("t", "rms", "norm", "onset_strength"):
                if k in r["audio"]:
                    r["audio"][f"{k}_len"] = len(r["audio"][k])
                    del r["audio"][k]
        if isinstance(r.get("track"), dict):
            for s in r["track"].get("seeds", []):
                s["samples_len"] = len(s["samples"])
                del s["samples"]
        if isinstance(r.get("pen_long"), dict):
            pl = r["pen_long"]
            if isinstance(pl.get("frames"), list):
                pl["frames_len"] = len(pl["frames"])
                del pl["frames"]
    return r


if __name__ == "__main__":
    sys.exit(main())
