r"""our-sense-private camera backend (private add-on only, local only).

A small localhost HTTP service that owns an on-demand camera session for the
private "实时观听窗". Design rules (see docs/av-sense-design.md §1.2 / §2.2 /
§4.3 / §7):

  * camera belongs to the private add-on only; this package is never part of the
    public release;
  * DEFAULT CLOSED: the service never opens a camera at startup and never
    restores a "was open" state from disk;
  * only the panel (holder "panel" or "panel:*") can call POST /open — there is
    no agent-facing camera_open tool here;
  * lease heartbeat 15 s, TTL 45 s: a watchdog force-stops capture and releases
    the device when the lease expires (opening without a later /lease also
    expires);
  * POST /panic = full stop: stop capture, release device, clear ring buffer and
    session state, immediately;
  * the ring buffer holds JPEG bytes in memory only (deque, bounded); no
    per-frame JPEG is ever written to disk. The only file written here is the
    auth token <data_root>\.cam-token. 双闸清理（2027-01 增加）：暂存帧带自增
    id；未收藏帧在入队/读取/策略变更时自动清理（时间闸默认 24h，数量闸默认
    100 张，均可配）。收藏固定（POST /stash/pin）的帧不参与自动清理，也不被
    单独清空暂存（POST /stash/clear）删除；清空暂存不碰录像/收藏；
  * 回看录像（2027-01 增加）：摄像头开着时默认把采集帧分段录成带麦克风音轨的
    mp4（默认 60s 一段，H.264/AAC），滚动保留最近 <= 3600s 视频（超了删最旧段
    的 mp4/wav 与公开 media 登记）。数据在 <data_root>\recordings\<rec_id>\，
    清单 <data_root>\recordings\index.json，每段登记为公开 data\media\<mid>\；
  * 音频只走默认麦克风（soundcard），不是 loopback；麦克风不可用时 warning 并
    退化为无音轨视频，不中断采集；
  * binds 127.0.0.1 only; the token is never printed or logged.

Run directly (defaults: port 18780, data root <package>/data/camera):

    python -X utf8 camera/camera_server.py

Environment overrides:
    OUR_SENSE_CAM_PORT       listen port (default 18780)
    OUR_SENSE_PRIVATE_DATA   data root (default <package>/data/camera)
    OUR_SENSE_CAM_BUFFER     ring buffer capacity in frames (default 100; max unpinned stash frames)
    OUR_SENSE_CAM_STASH_TTL_S  stash auto-clean max age in seconds (default 86400 = 24h; 0 = no time gate)
    OUR_SENSE_CAM_RECORD     "0" disables replay recording (default 1 = record on camera open)
    OUR_SENSE_CAM_SEG_S      replay segment length in seconds (default 60; capped at max total)
    OUR_SENSE_CAM_MAX_TOTAL_S  replay video hard cap in seconds (default 3600 = 1 hour)
    OUR_SENSE_PUBLIC_DATA    public our-sense data root for media registration
                             (default SENSE_DATA_DIR, else <public package>/data; segment -> media/<mid>/)
    SENSE_DATA_DIR           fallback public data root (same as the public plugin/sidecar)
    OUR_SENSE_MODELS_DIR     unified models root (vision/objects/yolox_nano.onnx)
    OUR_SENSE_PUBLIC_DIR     public package (dsh-our-sense) directory override
    FFMPEG / FFPROBE / SENSE_FFMPEG / SENSE_FFPROBE  override ffmpeg/ffprobe binaries
                             (default <workspace>/tools/bin/*.exe if present, else PATH)
"""
from __future__ import annotations

import argparse
import atexit
import datetime as _dt
import gc
import hmac
import json
import math
import os
import queue
import re
import secrets
import signal
import shutil
import subprocess
import sys
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import cv2
import numpy as np

NAME = "our-sense-private-camera"
VERSION = "0.1.0"
DEFAULT_PORT = 18780
DEFAULT_TTL_S = 45.0
HEARTBEAT_S = 15.0
DEFAULT_BUFFER_CAPACITY = 100
DEFAULT_STASH_TTL_S = 24 * 3600.0   # 暂存自动清理时间闸：默认 24h（0 = 关闭时间闸）
TARGET_FPS = 10.0
JPEG_QUALITY = 70
MAX_BODY_BYTES = 64 * 1024
MAX_WARNINGS = 20
WATCHDOG_INTERVAL_S = 1.0

# ---- 回看录像（replay）默认参数 ----
DEFAULT_SEG_S = 60.0
DEFAULT_MAX_TOTAL_S = 3600.0          # 视频本体硬上限：1 小时（线索记录上限 2h 是另一条）
RECORDING_AUDIO_SR = 16000
RECORDING_AUDIO_BLOCK = 1600          # 100ms
PUBLIC_MEDIA_LABEL = "camera_replay"
RECORDING_FFMPEG_TIMEOUT_S = 180.0
RECORDING_WAV_WAIT_S = 1.5

HERE = Path(__file__).resolve().parent
_PRIV_ROOT = HERE.parent
if str(_PRIV_ROOT) not in sys.path:
    sys.path.insert(0, str(_PRIV_ROOT))
from our_sense_private_paths import models_root, public_package_dir, workspace_root  # noqa: E402

DEFAULT_DATA_ROOT = HERE.parent / "data" / "camera"
TOOLS_DIR = workspace_root() / "tools"           # 旧布局 <workspace>/tools（本机兼容；新布局无则回退 PATH）
PUBLIC_PACKAGE_DIR = public_package_dir()        # OUR_SENSE_PUBLIC_DIR / 同级 / 旧布局
OBJECTS_DIR = PUBLIC_PACKAGE_DIR / "p0" / "objects"
DEFAULT_PUBLIC_DATA_ROOT = PUBLIC_PACKAGE_DIR / "data"
AUDIO_SITE = TOOLS_DIR / "audio"


class CameraError(Exception):
    """An HTTP-facing error with a stable code."""

    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        return int(str(raw).strip())
    except ValueError:
        return default


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return float(default)
    try:
        v = float(str(raw).strip())
    except ValueError:
        return float(default)
    return v if math.isfinite(v) and v > 0 else float(default)


def _env_flag(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return bool(default)
    s = str(raw).strip().lower()
    if s in ("0", "false", "off", "no"):
        return False
    if s in ("1", "true", "on", "yes"):
        return True
    return bool(default)


def _iso(ts: float | None) -> str | None:
    if ts is None:
        return None
    try:
        return _dt.datetime.fromtimestamp(float(ts)).astimezone().isoformat(timespec="seconds")
    except Exception:
        return None


def _find_tool(name: str) -> str | None:
    """ffmpeg / ffprobe：SENSE_<NAME>/<NAME> 环境变量 -> tools\\bin -> PATH。"""
    env = os.environ.get("SENSE_" + name.upper()) or os.environ.get(name.upper())
    if env and Path(env).is_file():
        return env
    cand = TOOLS_DIR / "bin" / (name + ".exe")
    if cand.is_file():
        return str(cand)
    try:
        return shutil.which(name)
    except Exception:
        return None


def make_media_id(rec_id: str, index: int) -> str:
    """回看段 -> 公开 media id（SAFE_ID: 字母数字开头，只含 [A-Za-z0-9._-]，<=128）。"""
    base = rec_id[4:] if rec_id.startswith("rec-") else rec_id
    return f"cam-{base}-s{int(index):03d}"


def _atomic_write_json(path: Path, obj) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + "." + secrets.token_hex(3) + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def register_media(public_data_root, media_id: str, mp4_path, rec_id: str, index: int,
                   duration_s: float, has_audio: bool, started_ts: float) -> dict:
    """在公开 data\\media\\<media_id>\\ 写 media_meta.json + 最小 sense_timeline.json。

    micro_probe 侧：_handle_micro_probe 先读 <data>/media/<mid>/sense_timeline.json
    （缺 -> 404 ERR_MEDIA_NOT_FOUND），再 resolve_source 从 media_meta.json 的
    source_path 找源 mp4。两件都写。
    """
    mdir = Path(public_data_root) / "media" / media_id
    mdir.mkdir(parents=True, exist_ok=True)
    src = str(Path(mp4_path).resolve())
    title = f"摄像头回看 {rec_id} 段 {index}"
    meta = {
        "media_id": media_id,
        "source_path": src,
        "video_path": src,
        "kind": PUBLIC_MEDIA_LABEL,
        "probe_only": True,
        "rec_id": rec_id,
        "segment_index": int(index),
        "duration_s": round(float(duration_s), 3),
        "has_audio": bool(has_audio),
        "started_ts": float(started_ts),
        "title": title,
        "created_at": _iso(time.time()),
    }
    timeline = {
        "media_kind": "video",
        "media_id": media_id,
        "title": title,
        "source": PUBLIC_MEDIA_LABEL,
        "probe_only": True,
        "duration_s": round(float(duration_s), 3),
        "created_at": meta["created_at"],
        "audio_track": "ok" if has_audio else "missing",
        "tracks": {"audio": {}, "visual": {}},
        "warnings": [],
    }
    _atomic_write_json(mdir / "media_meta.json", meta)
    _atomic_write_json(mdir / "sense_timeline.json", timeline)
    return meta


def unregister_media(public_data_root, media_id: str, rec_id: str, index: int) -> bool:
    """撤销本服务登记的 media 目录；只认 camera_replay 标记，别的 media 一律不碰。"""
    if not media_id:
        return False
    mdir = Path(public_data_root) / "media" / media_id
    meta_path = mdir / "media_meta.json"
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except Exception:
        return False
    if not isinstance(meta, dict):
        return False
    if (meta.get("kind") != PUBLIC_MEDIA_LABEL or meta.get("rec_id") != rec_id
            or meta.get("segment_index") != int(index)):
        return False
    try:
        shutil.rmtree(mdir, ignore_errors=True)
        return True
    except Exception:
        return False


def _co_init() -> None:
    if os.name == "nt":
        try:
            import ctypes
            ctypes.windll.ole32.CoInitialize(None)
        except Exception:
            pass


def _import_soundcard():
    if AUDIO_SITE.is_dir() and str(AUDIO_SITE) not in sys.path:
        sys.path.insert(0, str(AUDIO_SITE))
    import soundcard as sc
    return sc


class MicAudioRecorder:
    """默认麦克风（sc.default_microphone，不是 loopback）：16k mono s16 WAV，按段切。

    音频线程独立于视频采集；段号与视频段一致（都按 seg_s 切）。每个段写完先写
    .part，完成后原子改名为 seg-XXXXXX.wav。
    """

    def __init__(self, rec_dir: str | Path, seg_s: float,
                 sample_rate: int = RECORDING_AUDIO_SR, block: int = RECORDING_AUDIO_BLOCK,
                 on_chunk=None):
        # on_chunk: 可选回调 (pcm_int16_1d) —— 同一路麦克风数据分给实时识别引擎，不再开第二路麦
        self._on_chunk = on_chunk
        self.rec_dir = Path(rec_dir)
        self.seg_s = float(seg_s)
        self.sr = int(sample_rate)
        self.block = int(block)
        self.error: str | None = None
        self._stop: threading.Event | None = None
        self._on_error = None
        self._thread: threading.Thread | None = None

    def wav_path(self, index: int) -> Path:
        return self.rec_dir / f"seg-{int(index):06d}.wav"

    def start(self, stop_evt: threading.Event, on_error=None) -> None:
        self._stop = stop_evt
        self._on_error = on_error
        self._thread = threading.Thread(target=self._run, name="cam-audio", daemon=True)
        self._thread.start()

    def join(self, timeout: float = 2.5) -> None:
        t = self._thread
        if t is not None and t is not threading.current_thread():
            t.join(timeout=timeout)

    def _report(self, msg: str) -> None:
        self.error = msg
        if self._on_error is not None:
            try:
                self._on_error(msg)
            except Exception:
                pass

    def _run(self) -> None:
        import wave
        try:
            _co_init()
            sc = _import_soundcard()
            mic = sc.default_microphone()
            if mic is None:
                raise RuntimeError("no default microphone")
            stop = self._stop
            seg_samples = max(1, int(round(self.sr * self.seg_s)))
            idx = 0
            in_seg = 0
            wf = None
            part: Path | None = None
            final: Path | None = None

            def close_seg() -> None:
                nonlocal wf, part, final, idx, in_seg
                if wf is not None:
                    try:
                        wf.close()
                    except Exception:
                        pass
                    wf = None
                if part is not None and final is not None and part.exists():
                    try:
                        os.replace(part, final)
                    except OSError:
                        pass
                part = None
                final = None
                idx += 1
                in_seg = 0

            self.rec_dir.mkdir(parents=True, exist_ok=True)
            with mic.recorder(samplerate=self.sr, blocksize=self.block) as rec:
                while stop is not None and not stop.is_set():
                    data = rec.record(numframes=self.block)
                    x = np.asarray(data, dtype=np.float32)
                    if x.ndim == 2:
                        x = x.mean(axis=1)
                    x = np.ascontiguousarray(x.reshape(-1), dtype=np.float32)
                    if x.size == 0:
                        continue
                    if wf is None:
                        final = self.wav_path(idx)
                        part = final.with_name(final.name + ".part")
                        wf = wave.open(str(part), "wb")
                        wf.setnchannels(1)
                        wf.setsampwidth(2)
                        wf.setframerate(self.sr)
                    pcm = np.clip(x * 32768.0, -32768.0, 32767.0).astype(np.int16)
                    wf.writeframes(pcm.tobytes())
                    if self._on_chunk is not None:
                        try:
                            self._on_chunk(pcm)
                        except Exception:  # noqa: BLE001 - 引擎喂音失败不影响录音
                            pass
                    in_seg += int(x.size)
                    if in_seg >= seg_samples:
                        close_seg()
                close_seg()
        except Exception as exc:  # noqa: BLE001 - 退化无音轨，不中断视频录制
            self._report(f"audio_unavailable: {type(exc).__name__}: {exc}")


def _run_quiet(cmd: list[str], timeout: float) -> bool:
    try:
        p = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           timeout=timeout)
        return p.returncode == 0
    except Exception:
        return False


def _probe_duration_seconds(path: Path) -> float | None:
    ffprobe = _find_tool("ffprobe")
    if not ffprobe:
        return None
    try:
        p = subprocess.run(
            [ffprobe, "-v", "error", "-show_entries", "format=duration",
             "-of", "default=nw=1:nk=1", str(path)],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
        if p.returncode != 0:
            return None
        v = float(p.stdout.decode("utf-8", "replace").strip().splitlines()[0])
        return v if math.isfinite(v) and v > 0 else None
    except Exception:
        return None


def _wait_file(path: Path, timeout: float) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            if path.is_file() and path.stat().st_size > 44:
                return True
        except OSError:
            pass
        time.sleep(0.05)
    return False


def _default_engine_factory(**kw):
    """构造真实 LiveSenseEngine（延迟 import：私有包根加入 sys.path）。"""
    priv_root = str(HERE.parent)
    if priv_root not in sys.path:
        sys.path.insert(0, priv_root)
    from live import LiveSenseEngine
    return LiveSenseEngine(**kw)


def _summarize_record(rec: dict) -> dict:
    """从引擎 stop() 的记录里抽一份小摘要（给 /recordings 与 /cues 的 analysis 用）。"""
    try:
        tracks = rec.get("tracks") if isinstance(rec, dict) else {}
        tracks = tracks if isinstance(tracks, dict) else {}

        def _count(key: str) -> int:
            v = tracks.get(key)
            return len(v) if isinstance(v, list) else 0

        speech = []
        for sp in list(tracks.get("speech") or [])[:50]:
            if not isinstance(sp, dict):
                continue
            speech.append({
                "t0": sp.get("t0"), "t1": sp.get("t1"),
                "text": str(sp.get("text", "") or "")[:300], "lang": sp.get("lang"),
            })
        events = []
        for ev in list(tracks.get("events") or [])[:50]:
            if not isinstance(ev, dict):
                continue
            events.append({"t0": ev.get("t0"), "t1": ev.get("t1"), "top": ev.get("top")})
        cues = rec.get("cues") if isinstance(rec.get("cues"), list) else []
        warnings = rec.get("warnings") if isinstance(rec.get("warnings"), list) else []
        return {
            "record_id": rec.get("record_id"),
            "started_at": rec.get("started_at"),
            "duration_s": rec.get("duration_s"),
            "source": rec.get("source"),
            "counts": {
                "faces": _count("faces"),
                "identities": _count("identities"),
                "expressions": _count("expressions"),
                "objects": _count("objects"),
                "speech": _count("speech"),
                "acoustics": _count("acoustics"),
                "events": _count("events"),
                "cues": len(cues),
                "warnings": len(warnings),
            },
            "speech": speech,
            "events": events,
            "speech_count": _count("speech"),
            "events_count": _count("events"),
        }
    except Exception:
        return {"counts": {}, "speech": [], "events": []}


class ReplayStore:
    """回看录像库存 + 清单 + 公开 media 登记 + 滚动淘汰。

    目录：<root>/<rec_id>/seg-000000.mp4（带音轨时 H.264 + AAC）。
    清单：<root>/index.json（不含绝对路径；path 由 API 层按 root 重算）。
    滚动：已完成段 duration_s 累计 + 正在录的段已耗秒数(reserve) <= max_total_s，
    超了从最旧段开始整段淘汰（物理删 mp4/wav/raw、撤公开 media 目录、标记 truncated）。
    """

    def __init__(self, root: str | Path, public_data_root: str | Path | None,
                 seg_s: float, max_total_s: float):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.public_data_root = Path(public_data_root) if public_data_root else None
        max_total_s = float(max_total_s) if max_total_s and max_total_s > 0 else DEFAULT_MAX_TOTAL_S
        seg_s = float(seg_s) if seg_s and seg_s > 0 else DEFAULT_SEG_S
        self.max_total_s = max_total_s
        self.seg_s = min(seg_s, max_total_s)
        self.active_elapsed = 0.0
        self._lock = threading.RLock()
        self._idle_cv = threading.Condition(self._lock)
        self._pending = 0
        self._index_path = self.root / "index.json"
        self._state = self._load_index()
        self._queue: "queue.Queue[tuple | None]" = queue.Queue()
        self._closed = False
        self._worker = threading.Thread(target=self._worker_loop, name="cam-replay-worker", daemon=True)
        self._worker.start()

    # ---------------- index ----------------
    def _load_index(self) -> dict:
        state = None
        try:
            raw = json.loads(self._index_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and isinstance(raw.get("records"), list):
                state = raw
        except Exception:
            state = None
        if state is None:
            state = {"version": 1, "records": []}
        state["seg_s"] = self.seg_s
        state["max_total_s"] = self.max_total_s
        changed = False
        now = time.time()
        for rec in state["records"]:
            if isinstance(rec, dict) and rec.get("status") == "recording":
                rec["status"] = "ended"
                rec["stop_reason"] = "interrupted"
                rec["ended_ts"] = rec.get("ended_ts") or now
                rec["ended_at"] = rec.get("ended_at") or _iso(rec["ended_ts"])
                changed = True
        if changed:
            try:
                _atomic_write_json(self._index_path, state)
            except OSError:
                pass
        return state

    def _save_locked(self) -> None:
        self._state["seg_s"] = self.seg_s
        self._state["max_total_s"] = self.max_total_s
        try:
            _atomic_write_json(self._index_path, self._state)
        except OSError:
            pass

    def _find_locked(self, rec_id: str) -> dict | None:
        for rec in self._state["records"]:
            if isinstance(rec, dict) and rec.get("rec_id") == rec_id:
                return rec
        return None

    def rec_dir(self, rec_id: str) -> Path:
        return self.root / rec_id

    # ---------------- 采集线程入口 ----------------
    def start_session(self, gen: int) -> dict:
        with self._lock:
            now = time.time()
            rid = "rec-" + time.strftime("%Y%m%d-%H%M%S", time.localtime(now)) + "-" + secrets.token_hex(3)
            rec = {
                "rec_id": rid,
                "started_ts": now,
                "started_at": _iso(now),
                "ended_ts": None,
                "ended_at": None,
                "status": "recording",
                "stop_reason": None,
                "has_audio": False,
                "audio_note": None,
                "warnings": [],
                "segments": [],
                "duration_s": 0.0,
                "size": 0,
                "truncated": False,
                "evicted_segments": 0,
                "evicted_s": 0.0,
            }
            self._state["records"].append(rec)
            self._save_locked()
        try:
            self.rec_dir(rid).mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
        self.set_active_elapsed(0.0)
        return rec

    def set_active_elapsed(self, seconds: float) -> None:
        try:
            v = float(seconds)
        except Exception:
            v = 0.0
        self.active_elapsed = v if (math.isfinite(v) and v > 0) else 0.0

    def enforce_live(self, reserve_s: float) -> bool:
        """采集线程实时检查：已完成段累计 + 正在录的段已耗秒数 > max_total_s 时立刻淘汰最旧段。

        返回是否发生了淘汰。锁内只做求和/删除/写清单（缓存几十段，毫秒级）。
        """
        try:
            reserve = max(0.0, float(reserve_s))
        except Exception:
            reserve = 0.0
        with self._lock:
            total = 0.0
            for rec in self._state["records"]:
                for seg in rec.get("segments") or []:
                    total += float(seg.get("duration_s") or 0.0)
            if total + reserve <= self.max_total_s + 1e-6:
                return False
            self.set_active_elapsed(reserve)
            self._enforce_locked(reserve_s=reserve)
            self._save_locked()
            return True

    def mark_audio(self, rec_id: str, ok: bool, note: str | None = None) -> None:
        with self._lock:
            rec = self._find_locked(rec_id)
            if rec is None:
                return
            if ok:
                rec["has_audio"] = True
                rec["audio_note"] = None
            elif note:
                rec["audio_note"] = note
                w = rec.setdefault("warnings", [])
                if note not in w:
                    w.append(note)
            self._save_locked()

    def submit_segment(self, rec_id: str, index: int, frames: int, fps: float,
                       started_ts: float, ended_ts: float) -> None:
        """采集线程：raw mp4 已关好，排队等 worker 合音轨/登记/淘汰。"""
        self._enqueue(("segment", rec_id, int(index), int(frames), float(fps),
                       float(started_ts), float(ended_ts)))

    def end_record(self, rec_id: str, status: str, stop_reason: str, ended_ts: float) -> None:
        """采集线程 finally：排到队尾，保证在所有段之后收尾。"""
        self._enqueue(("end", rec_id, status, stop_reason, float(ended_ts)))

    def _enqueue(self, item) -> None:
        with self._lock:
            self._pending += 1
        self._queue.put(item)

    def wait_idle(self, timeout: float = 8.0) -> bool:
        deadline = time.time() + max(0.0, float(timeout))
        with self._lock:
            while self._pending > 0:
                left = deadline - time.time()
                if left <= 0:
                    return False
                self._idle_cv.wait(left)
            return True

    def shutdown(self, timeout: float = 6.0) -> None:
        self.wait_idle(timeout=timeout)
        with self._lock:
            if self._closed:
                return
            self._closed = True
            self._queue.put(None)
        try:
            self._worker.join(timeout=timeout)
        except Exception:
            pass

    # ---------------- worker ----------------
    def _worker_loop(self) -> None:
        while True:
            item = self._queue.get()
            try:
                if item is None:
                    return
                kind = item[0]
                if kind == "segment":
                    self._complete_segment(*item[1:])
                elif kind == "end":
                    self._finish_record(*item[1:])
            except Exception as exc:  # noqa: BLE001 - worker 不能死
                try:
                    sys.stderr.write(f"[camera] replay worker error: {type(exc).__name__}\n")
                    sys.stderr.flush()
                except Exception:
                    pass
            finally:
                with self._lock:
                    self._pending = max(0, self._pending - 1)
                    self._idle_cv.notify_all()

    def _complete_segment(self, rec_id: str, index: int, frames: int, fps: float,
                          started_ts: float, ended_ts: float) -> None:
        rdir = self.rec_dir(rec_id)
        raw = rdir / f"seg-{index:06d}.raw.mp4"
        final = rdir / f"seg-{index:06d}.mp4"
        wav = rdir / f"seg-{index:06d}.wav"
        has_audio = False
        notes: list[str] = []
        if _wait_file(wav, RECORDING_WAV_WAIT_S):
            ffmpeg = _find_tool("ffmpeg")
            ok = False
            if ffmpeg:
                cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", str(raw),
                       "-i", str(wav),
                       "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28",
                       "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k", "-ar", "48000",
                       "-ac", "1", "-shortest", "-movflags", "+faststart", str(final)]
                ok = _run_quiet(cmd, RECORDING_FFMPEG_TIMEOUT_S)
            if ok and final.is_file() and final.stat().st_size > 0:
                has_audio = True
            else:
                notes.append("ffmpeg mux failed; kept video-only segment")
        else:
            notes.append("no microphone wav for this segment")
        if not final.is_file() or final.stat().st_size == 0:
            ffmpeg = _find_tool("ffmpeg")
            ok = False
            if ffmpeg and raw.is_file():
                cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", str(raw),
                       "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28",
                       "-pix_fmt", "yuv420p", "-an", "-movflags", "+faststart", str(final)]
                ok = _run_quiet(cmd, RECORDING_FFMPEG_TIMEOUT_S)
                has_audio = False
            if not ok and raw.is_file():
                try:
                    os.replace(raw, final)
                    notes.append("ffmpeg unavailable; kept mp4v raw segment (no audio)")
                    has_audio = False
                except OSError:
                    pass
        for tmp in (raw, wav, wav.with_name(wav.name + ".part")):
            try:
                if tmp.exists():
                    tmp.unlink()
            except OSError:
                pass
        if not final.is_file():
            with self._lock:
                rec = self._find_locked(rec_id)
                if rec is not None:
                    rec.setdefault("warnings", []).append(f"segment {index} failed to finalize")
                    self._save_locked()
            return
        dur = _probe_duration_seconds(final) or (float(frames) / fps if fps > 0 else 0.0)
        mid = make_media_id(rec_id, index)
        registered = False
        media_note = None
        if self.public_data_root is not None:
            try:
                register_media(self.public_data_root, mid, final, rec_id, index, dur, has_audio, started_ts)
                registered = True
            except Exception as exc:  # noqa: BLE001
                media_note = f"media register failed: {type(exc).__name__}"
        seg = {
            "index": int(index),
            "file": final.name,
            "rel_path": f"{rec_id}/{final.name}",
            "started_ts": started_ts,
            "ended_ts": ended_ts or started_ts,
            "duration_s": round(float(dur), 3),
            "frames": int(frames),
            "fps": round(float(fps), 3),
            "size": final.stat().st_size,
            "has_audio": bool(has_audio),
            "media_id": mid if registered else None,
            "media_note": media_note,
            "warnings": notes,
        }
        with self._lock:
            rec = self._find_locked(rec_id)
            if rec is None:
                return
            rec["segments"].append(seg)
            rec["duration_s"] = round(sum(float(s.get("duration_s") or 0.0) for s in rec["segments"]), 3)
            rec["size"] = sum(int(s.get("size") or 0) for s in rec["segments"])
            if has_audio:
                rec["has_audio"] = True
            rec.setdefault("warnings", []).extend(notes)
            self._enforce_locked()
            self._save_locked()

    def _finish_record(self, rec_id: str, status: str, stop_reason: str, ended_ts: float) -> None:
        with self._lock:
            rec = self._find_locked(rec_id)
            if rec is None:
                return
            rec["status"] = status
            rec["stop_reason"] = stop_reason
            rec["ended_ts"] = ended_ts
            rec["ended_at"] = _iso(ended_ts)
            self.set_active_elapsed(0.0)
            self._enforce_locked(reserve_s=0.0)
            self._save_locked()

    def _enforce_locked(self, reserve_s: float | None = None) -> list[str]:
        """总时长（已完成段 + reserve）<= max_total_s；整段淘汰最旧，直到满足。"""
        reserve = self.active_elapsed if reserve_s is None else max(0.0, float(reserve_s))
        evicted: list[str] = []
        pairs = []
        for rec in self._state["records"]:
            for seg in rec.get("segments") or []:
                pairs.append((float(seg.get("started_ts") or 0.0), rec, seg))
        pairs.sort(key=lambda it: it[0])
        total = sum(float(seg.get("duration_s") or 0.0) for _, _, seg in pairs)
        while pairs and total + reserve > self.max_total_s + 1e-6:
            _, rec, seg = pairs.pop(0)
            self._evict_segment(rec, seg)
            total -= float(seg.get("duration_s") or 0.0)
            evicted.append(str(seg.get("media_id") or seg.get("file")))
            rec["truncated"] = True
            rec["evicted_segments"] = int(rec.get("evicted_segments") or 0) + 1
            rec["evicted_s"] = round(float(rec.get("evicted_s") or 0.0) + float(seg.get("duration_s") or 0.0), 3)
        # 全空的已结束记录只保留最近 MAX_EMPTY_RECORDS 条
        return evicted

    def _evict_segment(self, rec: dict, seg: dict) -> None:
        rec_dir = self.rec_dir(str(rec.get("rec_id")))
        for name in (seg.get("file"),):
            if not name:
                continue
            p = rec_dir / str(name)
            try:
                if p.exists():
                    p.unlink()
            except OSError:
                pass
        idx = int(seg.get("index") or 0)
        for extra in (rec_dir / f"seg-{idx:06d}.wav", rec_dir / f"seg-{idx:06d}.raw.mp4"):
            try:
                if extra.exists():
                    extra.unlink()
            except OSError:
                pass
        mid = seg.get("media_id")
        if mid and self.public_data_root is not None:
            unregister_media(self.public_data_root, str(mid), str(rec.get("rec_id")), idx)
        try:
            rec["segments"].remove(seg)
        except ValueError:
            pass
        rec["duration_s"] = round(sum(float(s.get("duration_s") or 0.0) for s in rec["segments"]), 3)
        rec["size"] = sum(int(s.get("size") or 0) for s in rec["segments"])

    # ---------------- 查询 / 删除（HTTP 层用） ----------------
    def _public_seg(self, rec_id: str, seg: dict) -> dict:
        out = dict(seg)
        full = self.rec_dir(rec_id) / str(seg.get("file") or "")
        out["path"] = str(full)
        out["play_url"] = f"/api/our-sense-private/camera/recordings/{rec_id}/{int(seg.get('index') or 0)}.mp4"
        return out

    def _public_rec(self, rec: dict) -> dict:
        out = {k: v for k, v in rec.items() if k != "segments"}
        rid = str(rec.get("rec_id") or "")
        out["segments"] = [self._public_seg(rid, s) for s in (rec.get("segments") or [])]
        out["size"] = sum(int(s.get("size") or 0) for s in out["segments"])
        out["duration_s"] = round(sum(float(s.get("duration_s") or 0.0) for s in out["segments"]), 3)
        out["segment_count"] = len(out["segments"])
        return out

    def list_records(self) -> dict:
        with self._lock:
            recs = [self._public_rec(r) for r in self._state["records"] if isinstance(r, dict)]
        recs.sort(key=lambda r: float(r.get("started_ts") or 0.0), reverse=True)
        total = sum(float(r.get("duration_s") or 0.0) for r in recs)
        return {
            "ok": True,
            "max_total_s": self.max_total_s,
            "seg_s": self.seg_s,
            "total_duration_s": round(total, 3),
            "records": recs,
        }

    def get_record(self, rec_id: str) -> dict | None:
        with self._lock:
            rec = self._find_locked(rec_id)
            if rec is None:
                return None
            return self._public_rec(rec)

    def segment_file(self, rec_id: str, index: int) -> Path:
        with self._lock:
            rec = self._find_locked(rec_id)
            if rec is None:
                raise CameraError(404, "ERR_RECORDING_NOT_FOUND", "recording not found")
            for seg in rec.get("segments") or []:
                if int(seg.get("index") or -1) == int(index):
                    p = self.rec_dir(rec_id) / str(seg.get("file") or "")
                    if p.is_file():
                        return p
                    raise CameraError(404, "ERR_SEGMENT_GONE", "segment file no longer exists")
        raise CameraError(404, "ERR_SEGMENT_NOT_FOUND", "segment not found")

    def delete_record(self, rec_id: str) -> bool:
        if not isinstance(rec_id, str) or not rec_id:
            raise CameraError(400, "ERR_BAD_REQUEST", "rec_id is required")
        with self._lock:
            rec = self._find_locked(rec_id)
            if rec is None:
                return False
            if rec.get("status") == "recording":
                raise CameraError(409, "ERR_RECORDING_ACTIVE", "cannot delete a recording in progress")
            for seg in list(rec.get("segments") or []):
                self._evict_segment(rec, seg)
            self._state["records"].remove(rec)
            self._save_locked()
            try:
                rd = self.rec_dir(rec_id)
                if rd.is_dir() and not any(rd.iterdir()):
                    rd.rmdir()
            except OSError:
                pass
            return True


def _is_panel_holder(holder) -> bool:
    if not isinstance(holder, str):
        return False
    if holder == "panel":
        return True
    if holder.startswith("panel:") and len(holder) > len("panel:"):
        return not any(ord(c) < 32 or c.isspace() for c in holder)
    return False


def _parse_ttl(raw, default: float) -> float:
    if raw is None:
        return float(default)
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise CameraError(400, "ERR_BAD_REQUEST", "ttl_s must be a number")
    v = float(raw)
    if not math.isfinite(v) or v < 0.5 or v > 3600:
        raise CameraError(400, "ERR_BAD_REQUEST", "ttl_s out of range (0.5..3600)")
    return v


def _parse_device(raw):
    """Return (dev_source, is_file). dev_source is int device id or file path."""
    if raw is None:
        return 0, False
    if isinstance(raw, bool):
        raise CameraError(400, "ERR_BAD_REQUEST", "invalid device")
    if isinstance(raw, int):
        if raw < 0:
            raise CameraError(400, "ERR_BAD_REQUEST", "invalid device")
        return raw, False
    if isinstance(raw, str):
        s = raw.strip()
        if not s:
            raise CameraError(400, "ERR_BAD_REQUEST", "invalid device")
        p = Path(s)
        try:
            is_file = p.is_file()
        except OSError:
            is_file = False
        if is_file:
            return str(p), True
        if s.isdigit():
            return int(s), False
        raise CameraError(409, "ERR_CAMERA_OPEN", "video file not found")
    raise CameraError(400, "ERR_BAD_REQUEST", "invalid device")


class CameraService:
    """Camera session state + capture thread + watchdog. Thread-safe."""

    def __init__(self, data_root: str | Path | None = None,
                 buffer_capacity: int | None = None,
                 default_ttl_s: float = DEFAULT_TTL_S,
                 recording_enabled: bool | None = None,
                 seg_s: float | None = None,
                 max_total_s: float | None = None,
                 public_data_root: str | Path | None = None,
                 audio_factory=None,
                 live_enabled: bool | None = None,
                 engine_factory=None,
                 stash_ttl_s: float | None = None):
        root = Path(data_root) if data_root else Path(
            os.environ.get("OUR_SENSE_PRIVATE_DATA") or DEFAULT_DATA_ROOT)
        self._data_root = root
        self._data_root.mkdir(parents=True, exist_ok=True)
        # ---- 实时识别引擎（LiveSenseEngine）接线 ----
        self._live_enabled = (bool(live_enabled) if live_enabled is not None
                              else _env_flag("OUR_SENSE_CAM_LIVE", True))
        self._engine_factory = engine_factory
        self._records_dir = self._data_root / "records"
        self._analysis: dict[str, dict] = {}
        self._analysis_lock = threading.Lock()
        self._live_cond = threading.Condition()
        self._last_live_key: str | None = None
        self._mark_stale_analysis()
        self._token_path = self._data_root / ".cam-token"
        self._token = self._load_or_create_token()
        cap = (int(buffer_capacity) if buffer_capacity is not None
               else _env_int("OUR_SENSE_CAM_BUFFER", DEFAULT_BUFFER_CAPACITY))
        if cap < 1:
            cap = 1
        self._buffer_cap = cap
        self._default_stash_ttl_s = (
            max(0.0, float(stash_ttl_s)) if stash_ttl_s is not None
            else max(0.0, _env_float("OUR_SENSE_CAM_STASH_TTL_S", DEFAULT_STASH_TTL_S)))
        self._stash_ttl_s = self._default_stash_ttl_s
        self._default_ttl_s = float(default_ttl_s)
        self._recording_enabled = (bool(recording_enabled) if recording_enabled is not None
                                   else _env_flag("OUR_SENSE_CAM_RECORD", True))
        max_total = (float(max_total_s) if max_total_s is not None
                     else _env_float("OUR_SENSE_CAM_MAX_TOTAL_S", DEFAULT_MAX_TOTAL_S))
        max_total = max(0.2, max_total)
        seg = (float(seg_s) if seg_s is not None
               else _env_float("OUR_SENSE_CAM_SEG_S", DEFAULT_SEG_S))
        self._max_total_s = max_total
        self._seg_s = max(0.2, min(seg, max_total))
        if public_data_root is not None:
            pub_root = Path(public_data_root)
        elif os.environ.get("OUR_SENSE_PUBLIC_DATA"):
            pub_root = Path(os.environ["OUR_SENSE_PUBLIC_DATA"])
        elif os.environ.get("SENSE_DATA_DIR", "").strip():
            pub_root = Path(os.environ["SENSE_DATA_DIR"].strip())
        else:
            pub_root = DEFAULT_PUBLIC_DATA_ROOT
        self._public_data_root = pub_root
        self._replay = ReplayStore(self._data_root / "recordings",
                                   pub_root if self._recording_enabled else None,
                                   self._seg_s, self._max_total_s)
        self._audio_factory = audio_factory if audio_factory is not None else MicAudioRecorder
        self._buf: deque[tuple[float, bytes, int]] = deque()
        self._pinned: set[int] = set()
        self._frame_seq = 0
        self._lock = threading.RLock()
        self._op_lock = threading.Lock()
        self._detect_lock = threading.Lock()
        self._cap_lock = threading.Lock()
        self._reset_state_locked()
        self._wd_stop = threading.Event()
        self._watchdog = threading.Thread(target=self._watchdog_loop,
                                          name="cam-watchdog", daemon=True)
        self._watchdog.start()

    # ---------------- token / auth ----------------
    def _load_or_create_token(self) -> str:
        try:
            if self._token_path.exists():
                t = self._token_path.read_text(encoding="utf-8").strip()
                if t:
                    return t
            t = secrets.token_urlsafe(32)
            tmp = self._token_path.with_name(".cam-token.tmp")
            tmp.write_text(t + "\n", encoding="utf-8")
            os.replace(tmp, self._token_path)
            return t
        except OSError:
            # never echo token material or file contents
            raise RuntimeError("cannot initialize camera token file") from None

    def check_token(self, provided) -> bool:
        return isinstance(provided, str) and hmac.compare_digest(provided, self._token)

    # ---------------- state helpers ----------------
    def _reset_state_locked(self) -> None:
        self._camera_open = False
        self._device: str | None = None
        self._simulated = False
        self._since: float | None = None
        self._fps: float | None = None
        self._resolution: tuple[int, int] | None = None
        self._frames = 0
        self._last_frame_ts: float | None = None
        self._warnings: list[str] = []
        self._last_error: str | None = None
        self._lease_holder: str | None = None
        self._ttl_s = self._default_ttl_s
        self._last_heartbeat: float | None = None
        self._gen = 0
        self._cap = None
        self._stop_evt: threading.Event | None = None
        self._thread: threading.Thread | None = None
        self._buf.clear()
        self._pinned.clear()
        self._frame_seq = 0
        self._rec: dict | None = None
        self._stop_reason: str | None = None
        self._engine = None
        self._engine_gen: int | None = None
        self._live_worker: threading.Thread | None = None
        self._live_wake: threading.Event | None = None
        self._live_frame = None

    def _warn_locked(self, msg: str) -> None:
        self._warnings.append(msg)
        if len(self._warnings) > MAX_WARNINGS:
            del self._warnings[: len(self._warnings) - MAX_WARNINGS]

    def _lease_locked(self, now: float) -> dict:
        expires = None
        if self._camera_open and self._last_heartbeat is not None:
            expires = round(max(0.0, self._last_heartbeat + self._ttl_s - now), 3)
        return {
            "holder": self._lease_holder,
            "ttl_s": self._ttl_s if self._camera_open else self._default_ttl_s,
            "expires_in_s": expires,
            "heartbeat_s": HEARTBEAT_S,
        }

    # ---------------- 暂存 / 双闸清理 ----------------
    def _stash_evict_locked(self, now: float) -> int:
        """双闸清理未收藏暂存帧：时间闸（age > ttl_s）+ 数量闸（未收藏帧 > buffer_cap）。

        收藏固定（_pinned）的帧不参与任何一闸，也不计入数量闸上限。返回删掉的帧数。
        """
        removed = 0
        ttl = self._stash_ttl_s
        kept = deque()
        for f in self._buf:
            if f[2] in self._pinned:
                kept.append(f)
                continue
            if ttl > 0 and (now - f[0]) > ttl:
                removed += 1
                continue
            kept.append(f)
        unpinned_ids = [f[2] for f in kept if f[2] not in self._pinned]
        excess = len(unpinned_ids) - self._buffer_cap
        if excess > 0:
            drop = set(unpinned_ids[:excess])
            kept = deque(f for f in kept if f[2] not in drop)
            removed += len(drop)
        self._buf = kept
        return removed

    def _stash_append_locked(self, ts: float, jpg: bytes, now: float | None = None) -> int:
        """入队一帧并跑一次双闸清理；返回帧 id。"""
        self._frame_seq += 1
        fid = self._frame_seq
        self._buf.append((ts, jpg, fid))
        self._stash_evict_locked(time.time() if now is None else now)
        return fid

    def _stash_buffer_locked(self) -> dict:
        n = len(self._buf)
        span = 0.0
        if n >= 2:
            span = self._buf[-1][0] - self._buf[0][0]
        return {
            "capacity": self._buffer_cap,
            "frames": n,
            "span_s": round(span, 3),
            "bytes": sum(len(f[1]) for f in self._buf),
            "pinned": sum(1 for f in self._buf if f[2] in self._pinned),
            "ttl_s": self._stash_ttl_s,
            "latest_id": self._buf[-1][2] if self._buf else None,
        }

    def stash(self) -> dict:
        """GET /stash：暂存明细（id/ts/bytes/pinned，不含图像字节）+ 策略摘要。"""
        with self._lock:
            self._stash_evict_locked(time.time())
            frames = [{
                "id": f[2],
                "ts": round(float(f[0]), 3),
                "bytes": len(f[1]),
                "pinned": f[2] in self._pinned,
            } for f in self._buf]
            buf = self._stash_buffer_locked()
        return {
            "ok": True,
            "frames": frames,
            "buffer": buf,
            "policy": {"ttl_s": buf["ttl_s"], "max_frames": buf["capacity"]},
        }

    def clear_stash(self) -> dict:
        """POST /stash/clear：只清未收藏的暂存帧；收藏帧、录像、摄像头状态都不动。"""
        with self._lock:
            kept = [f for f in self._buf if f[2] in self._pinned]
            removed = len(self._buf) - len(kept)
            removed_bytes = sum(len(f[1]) for f in self._buf if f[2] not in self._pinned)
            self._buf = deque(kept)
            buf = self._stash_buffer_locked()
        return {"ok": True, "removed": removed, "removed_bytes": removed_bytes, "buffer": buf}

    def set_stash_pin(self, frame_id, pinned=True) -> dict:
        """POST /stash/pin：收藏固定（pinned=true）或取消收藏（false）。收藏帧不参与自动清理与清空暂存。"""
        if isinstance(frame_id, bool) or not isinstance(frame_id, int) or frame_id < 1:
            raise CameraError(400, "ERR_BAD_REQUEST", "id must be a positive integer")
        if not isinstance(pinned, bool):
            raise CameraError(400, "ERR_BAD_REQUEST", "pinned must be a boolean")
        with self._lock:
            if not any(f[2] == frame_id for f in self._buf):
                raise CameraError(404, "ERR_STASH_FRAME_NOT_FOUND", "stash frame not found")
            if pinned:
                self._pinned.add(frame_id)
            else:
                self._pinned.discard(frame_id)
                self._stash_evict_locked(time.time())
            buf = self._stash_buffer_locked()
        return {"ok": True, "id": frame_id, "pinned": pinned, "buffer": buf}

    def set_stash_policy(self, ttl_s=None, max_frames=None) -> dict:
        """POST /stash/policy：运行时调整双闸策略（可只给一个字段），立即按新策略清理未收藏帧。"""
        new_ttl = self._stash_ttl_s
        new_cap = self._buffer_cap
        if ttl_s is not None:
            if (isinstance(ttl_s, bool) or not isinstance(ttl_s, (int, float))
                    or not math.isfinite(float(ttl_s)) or float(ttl_s) < 0):
                raise CameraError(400, "ERR_BAD_REQUEST", "ttl_s must be a non-negative finite number")
            new_ttl = float(ttl_s)
        if max_frames is not None:
            if isinstance(max_frames, bool) or not isinstance(max_frames, int) or max_frames < 1:
                raise CameraError(400, "ERR_BAD_REQUEST", "max_frames must be a positive integer")
            new_cap = int(max_frames)
        with self._lock:
            self._stash_ttl_s = new_ttl
            self._buffer_cap = new_cap
            self._stash_evict_locked(time.time())
            buf = self._stash_buffer_locked()
        return {"ok": True, "policy": {"ttl_s": buf["ttl_s"], "max_frames": buf["capacity"]}, "buffer": buf}

    def status(self) -> dict:
        with self._lock:
            now = time.time()
            self._stash_evict_locked(now)
            running = bool(self._camera_open and self._thread is not None
                           and self._thread.is_alive())
            age = None
            if self._camera_open and self._last_frame_ts is not None:
                age = round(max(0.0, now - self._last_frame_ts), 3)
            return {
                "ok": True,
                "running": running,
                "camera_open": self._camera_open,
                "device": self._device,
                "simulated": self._simulated,
                "since": round(self._since, 3) if self._since is not None else None,
                "fps": self._fps,
                "resolution": list(self._resolution) if self._resolution else None,
                "frames": self._frames,
                "last_frame_age_s": age,
                "lease": self._lease_locked(now),
                "buffer": self._stash_buffer_locked(),
                "warnings": list(self._warnings),
                "last_error": self._last_error,
                "replay": {
                    "enabled": bool(self._recording_enabled),
                    "active": bool(self._camera_open and self._rec is not None),
                    "rec_id": self._rec.get("rec_id") if isinstance(self._rec, dict) else None,
                    "seg_s": self._seg_s,
                    "max_total_s": self._max_total_s,
                },
                "live": self._live_status_locked(),
            }

    def _live_status_locked(self) -> dict:
        eng = self._engine
        rid = None
        rec_id = self._rec.get("rec_id") if isinstance(self._rec, dict) else None
        if eng is not None:
            try:
                rid = getattr(eng, "record_id", None)
            except Exception:
                rid = None
            if not rid:
                rid = rec_id
        return {
            "enabled": bool(self._live_enabled),
            "active": bool(self._camera_open and eng is not None),
            "record_id": rid,
            "last_record": self._last_live_key,
        }

    # ---------------- session control ----------------
    def open(self, body: dict) -> dict:
        holder = body.get("holder")
        if not _is_panel_holder(holder):
            raise CameraError(403, "ERR_OPEN_FORBIDDEN",
                              "camera can only be opened by the panel")
        ttl = _parse_ttl(body.get("ttl_s"), self._default_ttl_s)
        dev, is_file = _parse_device(body.get("device"))
        with self._op_lock:
            with self._lock:
                if self._camera_open:
                    if self._lease_holder == holder:
                        now = time.time()
                        self._last_heartbeat = now
                        if body.get("ttl_s") is not None:
                            self._ttl_s = ttl
                        return self.status()
                    raise CameraError(409, "ERR_LEASE_HELD",
                                      "camera is held by another holder")
            label = f"file:{dev}" if is_file else str(dev)
            cap = cv2.VideoCapture(dev)
            opened = bool(cap.isOpened())
            frame = None
            if opened:
                try:
                    ok, frame = cap.read()
                except Exception:
                    ok, frame = False, None
                if not ok or frame is None:
                    opened = False
            if not opened:
                try:
                    cap.release()
                except Exception:
                    pass
                raise CameraError(409, "ERR_CAMERA_OPEN",
                                  "cannot open " + ("video file" if is_file else "camera device"))
            if not is_file:
                try:
                    cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
                except Exception:
                    pass
            native_fps = 0.0
            try:
                native_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
            except Exception:
                native_fps = 0.0
            h, w = frame.shape[:2]
            okj, jpg = False, None
            try:
                okj, jpg = cv2.imencode(".jpg", frame,
                                        [int(cv2.IMWRITE_JPEG_QUALITY), JPEG_QUALITY])
            except Exception:
                okj = False
            now = time.time()
            with self._lock:
                self._gen += 1
                gen = self._gen
                stop = threading.Event()
                self._buf.clear()
                self._pinned.clear()
                self._frame_seq = 0
                self._warnings = []
                self._camera_open = True
                self._device = label
                self._simulated = is_file
                if is_file:
                    self._warn_locked("simulated: video file source (test mode)")
                self._since = now
                self._fps = None
                self._resolution = (int(w), int(h))
                self._frames = 0
                self._last_frame_ts = None
                self._last_error = None
                self._lease_holder = holder
                self._ttl_s = ttl
                self._last_heartbeat = now
                self._stop_reason = None
                if okj and jpg is not None:
                    self._stash_append_locked(round(now, 6), jpg.tobytes(), now)
                    self._frames = 1
                    self._last_frame_ts = now
                self._cap = cap
                self._stop_evt = stop
                rec = None
                audio = None
                if self._recording_enabled:
                    try:
                        rec = self._replay.start_session(gen)
                    except Exception as exc:  # noqa: BLE001 - 录制失败不挡采集
                        rec = None
                        self._warn_locked(f"recording unavailable: {type(exc).__name__}")
                rec_id = rec.get("rec_id") if isinstance(rec, dict) else None
                # 实时识别引擎：use_mic=False（麦克风只开一路：MicAudioRecorder，它的 16k chunk
                # 通过 on_chunk 回调喂给 engine.feed_audio）
                engine = None
                t0_mono = None
                wake = None
                if self._live_enabled:
                    try:
                        engine = self._make_engine(record_id=rec_id)
                        started = engine.start()
                        if started is False:
                            raise RuntimeError("engine.start() returned False")
                        t0_mono = time.monotonic()
                        wake = threading.Event()
                        self._live_frame = None
                        worker = threading.Thread(
                            target=self._live_worker_loop,
                            args=(gen, engine, wake, stop),
                            name=f"cam-live-{gen}", daemon=True)
                        worker.start()
                        self._live_wake = wake
                        self._live_worker = worker
                    except Exception as exc:  # noqa: BLE001 - 引擎不可用不挡摄像头
                        self._warn_locked(f"live engine unavailable: {type(exc).__name__}: {exc}")
                        engine = None
                        t0_mono = None
                        wake = None
                if rec is not None:
                    try:
                        on_chunk = None
                        if engine is not None and t0_mono is not None:
                            def on_chunk(pcm, _e=engine, _t0=t0_mono, _gen=gen):
                                try:
                                    _e.feed_audio(pcm, RECORDING_AUDIO_SR, max(0.0, time.monotonic() - _t0))
                                except Exception as exc:  # noqa: BLE001
                                    with self._lock:
                                        if self._gen == _gen:
                                            self._warn_locked(f"live: feed_audio failed: {type(exc).__name__}")
                        try:
                            audio = self._audio_factory(
                                self._replay.rec_dir(rec["rec_id"]), self._seg_s, on_chunk=on_chunk)
                        except TypeError:
                            # 旧/自定义 audio_factory 不接受 on_chunk：退回双参构造（这路录音不进引擎）
                            audio = self._audio_factory(self._replay.rec_dir(rec["rec_id"]), self._seg_s)
                        audio.start(stop, lambda msg, _rid=rec["rec_id"]: self._on_audio_error(gen, _rid, msg))
                    except Exception as exc:  # noqa: BLE001 - 退化无音轨
                        audio = None
                        msg = f"audio_unavailable: {type(exc).__name__}: {exc}"
                        self._warn_locked(msg)
                        self._replay.mark_audio(rec["rec_id"], False, msg)
                self._rec = rec
                self._engine = engine
                self._engine_gen = gen if engine is not None else None
                thread = threading.Thread(
                    target=self._capture_loop,
                    args=(gen, cap, stop, is_file, native_fps, rec, audio, engine, t0_mono, wake),
                    name=f"cam-capture-{gen}", daemon=True)
                self._thread = thread
                thread.start()
                return self.status()

    def lease(self, holder) -> dict:
        if not isinstance(holder, str) or not holder.strip():
            raise CameraError(400, "ERR_BAD_REQUEST", "holder is required")
        with self._lock:
            if not self._camera_open:
                raise CameraError(409, "ERR_CAMERA_CLOSED", "camera is not open")
            if self._lease_holder != holder:
                raise CameraError(409, "ERR_LEASE_HELD", "lease is held by another holder")
            now = time.time()
            self._last_heartbeat = now
            return {"ok": True, "lease": self._lease_locked(now)}

    def close(self, holder=None) -> dict:
        with self._op_lock:
            return self._stop_and_status(holder=holder, expired=False, reason="close")

    def panic(self) -> dict:
        with self._op_lock:
            return self._stop_and_status(holder=None, expired=False, reason="panic")

    def shutdown(self) -> None:
        self._wd_stop.set()
        try:
            self.panic()
        except Exception:
            pass
        try:
            self._replay.shutdown(timeout=5.0)
        except Exception:
            pass

    def _on_audio_error(self, gen: int, rec_id: str, msg: str) -> None:
        with self._lock:
            if self._gen == gen:
                self._warn_locked(msg)
        try:
            self._replay.mark_audio(rec_id, False, msg)
        except Exception:
            pass

    def _stop_and_status(self, holder=None, expired: bool = False, reason: str | None = None) -> dict:
        engine = None
        rec_id = None
        with self._lock:
            if (holder is not None and self._lease_holder is not None
                    and holder != self._lease_holder):
                raise CameraError(409, "ERR_LEASE_HELD", "lease is held by another holder")
            self._gen += 1
            stop = self._stop_evt
            thread = self._thread
            cap = self._cap
            if stop is not None:
                stop.set()
            self._stop_reason = reason or ("lease_expired" if expired else "close")
            keep_frames = self._frames if expired else 0
            keep_ts = self._last_frame_ts if expired else None
            self._camera_open = False
            self._device = None
            self._simulated = False
            self._since = None
            self._fps = None
            self._resolution = None
            self._lease_holder = None
            self._last_heartbeat = None
            self._ttl_s = self._default_ttl_s
            self._buf.clear()
            self._pinned.clear()
            self._frame_seq = 0
            self._frames = keep_frames
            self._last_frame_ts = keep_ts
            self._thread = None
            self._cap = None
            self._stop_evt = None
            engine = self._engine
            rec_id = self._rec.get("rec_id") if isinstance(self._rec, dict) else None
            self._engine = None
            self._engine_gen = None
            self._live_wake = None
            self._live_worker = None
            with self._live_cond:
                self._live_frame = None
            self._rec = None
            if expired:
                self._last_error = "lease_expired"
                self._warn_locked("lease expired: camera auto-closed after TTL")
            else:
                self._last_error = None
                self._warnings = []
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=4.0)
        if cap is not None:
            try:
                with self._cap_lock:
                    cap.release()
            except Exception:
                pass
        try:
            # 等 worker 把最后一段合完/登记/收尾，/close 返回时最后段已落盘
            self._replay.wait_idle(timeout=8.0)
        except Exception:
            pass
        # 停引擎（含整段音频转写）放后台线程，别卡 /close /status
        self._finish_live(engine, rec_id)
        return self.status()

    # ---------------- capture ----------------
    def _capture_loop(self, gen: int, cap, stop: threading.Event,
                      is_file: bool, native_fps: float,
                      rec: dict | None = None, audio=None,
                      engine=None, t0_mono: float | None = None, wake=None) -> None:
        if native_fps and native_fps > 0:
            interval = 1.0 / min(max(float(native_fps), 1.0), TARGET_FPS)
            write_fps = min(max(float(native_fps), 1.0), TARGET_FPS)
        else:
            interval = 1.0 / TARGET_FPS
            write_fps = TARGET_FPS
        next_t = time.time() + interval
        fails = 0
        crashed = False
        rec_writer = None
        seg_index = 0
        seg_frames = 0
        seg_start_ts: float | None = None
        seg_w = seg_h = 0
        last_frame_ts: float | None = None
        rec_id = rec.get("rec_id") if isinstance(rec, dict) else None
        try:
            while not stop.is_set():
                with self._cap_lock:
                    if stop.is_set():
                        break
                    ok, frame = cap.read()
                if not ok or frame is None:
                    if is_file:
                        with self._cap_lock:
                            try:
                                cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                            except Exception:
                                pass
                            ok, frame = cap.read()
                        if ok and frame is not None:
                            fails = 0
                        else:
                            fails += 1
                    else:
                        fails += 1
                    if fails:
                        if fails >= 40:
                            with self._lock:
                                if self._gen == gen:
                                    self._last_error = "capture_error: read_failed"
                                    self._warn_locked("capture read failed repeatedly; camera closed")
                            crashed = True
                            break
                        stop.wait(0.05)
                        continue
                else:
                    fails = 0
                okj, jpg = cv2.imencode(".jpg", frame,
                                        [int(cv2.IMWRITE_JPEG_QUALITY), JPEG_QUALITY])
                if not okj:
                    continue
                now = time.time()
                h, w = frame.shape[:2]
                with self._lock:
                    if self._gen != gen or stop.is_set():
                        break
                    self._stash_append_locked(round(now, 6), jpg.tobytes(), now)
                    self._frames += 1
                    self._last_frame_ts = now
                    self._resolution = (int(w), int(h))
                    elapsed = now - self._since
                    if elapsed > 0.1 and self._frames > 1:
                        self._fps = round((self._frames - 1) / elapsed, 2)
                last_frame_ts = now
                # 喂实时引擎：只留最新一帧（旧帧直接丢），由独立 worker 线程消费
                if engine is not None and wake is not None and t0_mono is not None:
                    try:
                        with self._live_cond:
                            self._live_frame = (frame, max(0.0, time.monotonic() - t0_mono))
                        wake.set()
                    except Exception:  # noqa: BLE001 - 喂帧失败不影响采集
                        pass
                if rec is not None and rec_id is not None:
                    try:
                        if rec_writer is None:
                            try:
                                self._replay.rec_dir(rec_id).mkdir(parents=True, exist_ok=True)
                            except OSError:
                                pass
                            seg_start_ts = now
                            seg_w, seg_h = int(w), int(h)
                            raw_path = self._replay.rec_dir(rec_id) / f"seg-{seg_index:06d}.raw.mp4"
                            rec_writer = cv2.VideoWriter(
                                str(raw_path), cv2.VideoWriter_fourcc(*"mp4v"),
                                float(write_fps), (seg_w, seg_h))
                            if not rec_writer.isOpened():
                                rec_writer = None
                                raise RuntimeError("VideoWriter open failed")
                            seg_frames = 0
                        elif (int(w), int(h)) != (seg_w, seg_h):
                            rec_writer.release()
                            rec_writer = None
                            if seg_frames > 0 and seg_start_ts is not None:
                                self._replay.submit_segment(rec_id, seg_index, seg_frames,
                                                            write_fps, seg_start_ts, now)
                            seg_index += 1
                            seg_frames = 0
                            seg_start_ts = now
                            seg_w, seg_h = int(w), int(h)
                            raw_path = self._replay.rec_dir(rec_id) / f"seg-{seg_index:06d}.raw.mp4"
                            rec_writer = cv2.VideoWriter(
                                str(raw_path), cv2.VideoWriter_fourcc(*"mp4v"),
                                float(write_fps), (seg_w, seg_h))
                            if not rec_writer.isOpened():
                                rec_writer = None
                                raise RuntimeError("VideoWriter open failed")
                        rec_writer.write(frame)
                        seg_frames += 1
                        if seg_start_ts is not None:
                            self._replay.set_active_elapsed(max(0.0, now - seg_start_ts))
                            try:
                                self._replay.enforce_live(now - seg_start_ts)
                            except Exception:
                                pass
                            if now - seg_start_ts >= self._seg_s - 1e-6:
                                rec_writer.release()
                                rec_writer = None
                                self._replay.submit_segment(rec_id, seg_index, seg_frames,
                                                            write_fps, seg_start_ts, now)
                                self._replay.set_active_elapsed(0.0)
                                seg_index += 1
                                seg_frames = 0
                                seg_start_ts = None
                    except Exception as exc:  # noqa: BLE001 - 录制出错不中断采集
                        with self._lock:
                            if self._gen == gen:
                                self._warn_locked(f"recording error: {type(exc).__name__}")
                        try:
                            if rec_writer is not None:
                                rec_writer.release()
                        except Exception:
                            pass
                        rec_writer = None
                        rec = None
                next_t += interval
                delay = next_t - time.time()
                if delay > 0:
                    stop.wait(delay)
                else:
                    next_t = time.time()
        except Exception as exc:  # noqa: BLE001 - capture thread must never die silently
            crashed = True
            with self._lock:
                if self._gen == gen:
                    self._last_error = f"capture_error: {type(exc).__name__}"
                    self._warn_locked("capture thread error; camera closed")
        finally:
            if crashed:
                self._stop_reason = "capture_error"
            if rec_id is not None:
                try:
                    if rec_writer is not None:
                        try:
                            rec_writer.release()
                        except Exception:
                            pass
                        if seg_frames > 0 and seg_start_ts is not None:
                            self._replay.submit_segment(rec_id, seg_index, seg_frames, write_fps,
                                                        seg_start_ts, last_frame_ts or time.time())
                        seg_frames = 0
                    if audio is not None:
                        try:
                            audio.join(timeout=2.5)
                        except Exception:
                            pass
                    self._replay.end_record(rec_id, "ended",
                                            self._stop_reason or "close", time.time())
                    self._replay.set_active_elapsed(0.0)
                except Exception:
                    pass
            if crashed:
                self._capture_failed(gen, cap)

    def _capture_failed(self, gen: int, cap) -> None:
        try:
            with self._cap_lock:
                cap.release()
        except Exception:
            pass
        engine = None
        rec_id = None
        with self._lock:
            if self._gen != gen:
                return
            if self._stop_evt is not None:
                self._stop_evt.set()
            self._camera_open = False
            self._device = None
            self._simulated = False
            self._since = None
            self._fps = None
            self._resolution = None
            self._lease_holder = None
            self._last_heartbeat = None
            self._ttl_s = self._default_ttl_s
            self._buf.clear()
            self._pinned.clear()
            self._frame_seq = 0
            self._thread = None
            self._cap = None
            engine = self._engine
            rec_id = self._rec.get("rec_id") if isinstance(self._rec, dict) else None
            self._engine = None
            self._engine_gen = None
            self._live_wake = None
            self._live_worker = None
            with self._live_cond:
                self._live_frame = None
            self._stop_evt = None
            self._rec = None
        self._finish_live(engine, rec_id)

    # ---------------- 实时识别引擎接线（LiveSenseEngine） ----------------
    def _make_engine(self, record_id=None):
        kw = dict(face_every=3, object_every=3, cue_every=1,
                  use_mic=False, enable_audio=True,
                  record_max_s=7200.0, video_max_s=3600.0,
                  source="camera+mic")
        if record_id:
            kw["record_id"] = record_id
        if self._engine_factory is not None:
            return self._engine_factory(**kw)
        return _default_engine_factory(**kw)

    def _live_worker_loop(self, gen: int, engine, wake: threading.Event,
                          stop: threading.Event) -> None:
        """独立线程消费最新帧（只留最新，旧帧直接丢），不拖慢 10fps 采集线程。"""
        while not stop.is_set():
            wake.wait(timeout=0.2)
            wake.clear()
            if stop.is_set():
                break
            with self._live_cond:
                item = self._live_frame
                self._live_frame = None
            if item is None:
                continue
            try:
                frame, t_rel = item
                engine.feed_frame(frame, t_rel)
            except Exception as exc:  # noqa: BLE001 - 引擎异常只 warning
                with self._lock:
                    if self._gen == gen:
                        self._warn_locked(f"live: feed_frame failed: {type(exc).__name__}")

    def _safe_key(self, key) -> bool:
        return (isinstance(key, str) and 0 < len(key) <= 80
                and re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]*$", key) is not None
                and ".." not in key)

    def _set_analysis(self, key: str | None, state: dict) -> None:
        if not self._safe_key(key):
            return
        try:
            with self._analysis_lock:
                self._analysis[key] = dict(state)
            with self._lock:
                self._last_live_key = key
        except Exception:
            pass
        try:
            self._records_dir.mkdir(parents=True, exist_ok=True)
            _atomic_write_json(self._records_dir / f"{key}.analysis.json", state)
        except Exception:
            pass

    def _read_analysis_file(self, key: str) -> dict | None:
        if not self._safe_key(key):
            return None
        try:
            p = self._records_dir / f"{key}.analysis.json"
            if not p.is_file():
                return None
            data = json.loads(p.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else None
        except Exception:
            return None

    def _mark_stale_analysis(self) -> None:
        """启动时把上次进程遗留的 analyzing 态改成 error（进程重启后它永远不会完成）。"""
        try:
            if not self._records_dir.is_dir():
                return
            for p in self._records_dir.glob("*.analysis.json"):
                try:
                    data = json.loads(p.read_text(encoding="utf-8"))
                except Exception:
                    continue
                if isinstance(data, dict) and data.get("state") == "analyzing":
                    data["state"] = "error"
                    data["error"] = data.get("error") or "interrupted: service restarted before analysis finished"
                    data["done_at"] = data.get("done_at") or _iso(time.time())
                    try:
                        _atomic_write_json(p, data)
                    except Exception:
                        pass
        except Exception:
            pass

    def _analysis_public(self, key: str | None) -> dict | None:
        if not self._safe_key(key):
            return None
        with self._analysis_lock:
            st = self._analysis.get(key)
            if st is not None:
                return dict(st)
        data = self._read_analysis_file(key)
        if data is not None:
            with self._analysis_lock:
                self._analysis[key] = dict(data)
            return dict(data)
        return None

    def _finish_live(self, engine, rec_id: str | None) -> None:
        """统一收尾：close/panic/lease_expired/capture_error 都到这里（engine.stop 放后台线程）。"""
        if engine is None:
            return
        key = rec_id
        if not key:
            try:
                rid = getattr(engine, "record_id", None)
            except Exception:
                rid = None
            key = rid if isinstance(rid, str) and rid else (
                "live-" + time.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(2))
        if not self._safe_key(key):
            key = "live-" + time.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(2)
        state = {
            "state": "analyzing",
            "record_id": key,
            "rec_id": rec_id,
            "record_path": None,
            "summary": None,
            "error": None,
            "started_at": _iso(time.time()),
            "done_at": None,
        }
        self._set_analysis(key, state)
        try:
            t = threading.Thread(target=self._analyze_live, args=(engine, rec_id, key),
                                 name=f"cam-live-analysis-{key}", daemon=True)
            t.start()
        except Exception as exc:  # noqa: BLE001
            bad = dict(state)
            bad.update(state="error", error=f"cannot start analysis thread: {type(exc).__name__}: {exc}",
                       done_at=_iso(time.time()))
            self._set_analysis(key, bad)

    def _analyze_live(self, engine, rec_id: str | None, key: str) -> None:
        try:
            rec = engine.stop()
        except Exception as exc:  # noqa: BLE001
            self._set_analysis(key, {
                "state": "error", "record_id": key, "rec_id": rec_id,
                "record_path": None, "summary": None,
                "error": f"{type(exc).__name__}: {exc}", "done_at": _iso(time.time()),
            })
            return
        path = None
        try:
            if isinstance(rec, dict):
                self._records_dir.mkdir(parents=True, exist_ok=True)
                p = self._records_dir / f"{key}.json"
                _atomic_write_json(p, rec)
                path = str(p)
            summary = _summarize_record(rec if isinstance(rec, dict) else {})
            self._set_analysis(key, {
                "state": "done", "record_id": key, "rec_id": rec_id,
                "record_path": path, "summary": summary, "error": None,
                "done_at": _iso(time.time()),
            })
        except Exception as exc:  # noqa: BLE001
            self._set_analysis(key, {
                "state": "error", "record_id": key, "rec_id": rec_id,
                "record_path": path, "summary": None,
                "error": f"{type(exc).__name__}: {exc}", "done_at": _iso(time.time()),
            })

    def cues(self) -> dict:
        """GET /cues：实时线索快照（空/未开始安全返回）。"""
        with self._lock:
            engine = self._engine
            active = bool(self._camera_open and engine is not None)
            rec_id = self._rec.get("rec_id") if isinstance(self._rec, dict) else None
            last_key = self._last_live_key
            base = {"ok": True, "active": active, "t_rel": 0.0, "record_id": None, "rec_id": rec_id,
                    "faces": [], "objects": [], "expressions": [], "cues": [], "speech": [],
                    "events": [], "warnings": [], "stats": None, "analysis": None}
            if active and engine is not None:
                # 在 self._lock 内取快照：与 _stop_and_status 的 lock 段互斥（快照只拷贝列表，微秒级），
                # 避免 close 之后又去碰正在后台 stop()（长锁）里的引擎。
                snap = {}
                try:
                    fn = getattr(engine, "snapshot", None)
                    if callable(fn):
                        snap = fn() or {}
                except Exception as exc:  # noqa: BLE001 - 引擎异常只 warning
                    self._warn_locked(f"live: snapshot failed: {type(exc).__name__}")
                    snap = {}
                if isinstance(snap, dict):
                    for k in ("t_rel", "record_id", "faces", "objects", "expressions", "cues",
                              "speech", "events", "acoustics", "warnings", "stats"):
                        if k in snap:
                            base[k] = snap[k]
                try:
                    rid = getattr(engine, "record_id", None)
                    if rid:
                        base["record_id"] = rid
                except Exception:
                    pass
                if not base.get("record_id"):
                    base["record_id"] = rec_id
                return base
        # 未运行：返回最近一次分析状态（若有），线索为空
        key = last_key
        if not key and rec_id:
            key = rec_id
        if key:
            an = self._analysis_public(key)
            if an is not None:
                base["analysis"] = an
                base["record_id"] = an.get("record_id") or key
                base["rec_id"] = an.get("rec_id")
                summary = an.get("summary") if isinstance(an.get("summary"), dict) else {}
                dur = summary.get("duration_s")
                if isinstance(dur, (int, float)) and math.isfinite(float(dur)):
                    base["t_rel"] = float(dur)
        return base

    # ---------------- watchdog: lease expiry ----------------
    def _watchdog_loop(self) -> None:
        while not self._wd_stop.wait(WATCHDOG_INTERVAL_S):
            try:
                with self._lock:
                    due = bool(self._camera_open and self._last_heartbeat is not None
                               and time.time() - self._last_heartbeat > self._ttl_s)
                if due:
                    self._expire_if_due()
            except Exception:
                pass

    def _expire_if_due(self) -> None:
        with self._op_lock:
            with self._lock:
                due = bool(self._camera_open and self._last_heartbeat is not None
                           and time.time() - self._last_heartbeat > self._ttl_s)
                if not due:
                    return
            self._stop_and_status(holder=None, expired=True)

    # ---------------- snapshot / detect ----------------
    def snapshot(self) -> bytes:
        with self._lock:
            if not self._camera_open or not self._buf:
                raise CameraError(409, "ERR_CAMERA_CLOSED",
                                  "camera is closed or has no frame")
            return self._buf[-1][1]

    def detect(self, t0=None, t1=None) -> dict:
        for name, v in (("t0", t0), ("t1", t1)):
            if v is not None and (isinstance(v, bool)
                                  or not isinstance(v, (int, float))
                                  or not math.isfinite(float(v))):
                raise CameraError(400, "ERR_BAD_REQUEST", f"{name} must be a finite number")
        if t0 is not None and t1 is not None and float(t1) < float(t0):
            raise CameraError(400, "ERR_BAD_REQUEST", "t1 must be >= t0")
        with self._lock:
            if not self._camera_open or not self._buf:
                raise CameraError(409, "ERR_CAMERA_CLOSED",
                                  "camera is closed or has no frame")
            frames = list(self._buf)
        if t0 is not None:
            frames = [f for f in frames if f[0] >= float(t0)]
        if t1 is not None:
            frames = [f for f in frames if f[0] <= float(t1)]
        if not frames:
            return {"ok": True, "model": "yolox_nano", "frames": [],
                    "elapsed_ms": 0.0, "note": "no frames in window"}
        picked = [frames[0], frames[-1]] if len(frames) > 1 else [frames[0]]
        t_start = time.time()
        det = None
        try:
            with self._detect_lock:
                obj_dir = str(OBJECTS_DIR)
                if obj_dir not in sys.path:
                    sys.path.insert(0, obj_dir)
                import importlib
                objects_proto = importlib.import_module("objects_proto")
                obj_model = models_root() / "vision" / "objects" / "yolox_nano.onnx"
                det = objects_proto.Detector(
                    "yolox_nano",
                    model_path=obj_model if obj_model.is_file() else None,
                )
                results = []
                for ts, jpg, _fid in picked:
                    img = cv2.imdecode(np.frombuffer(jpg, dtype=np.uint8), cv2.IMREAD_COLOR)
                    if img is None:
                        continue
                    boxes = det.detect(img)
                    results.append({"ts": round(float(ts), 3), "boxes": boxes})
                return {"ok": True, "model": "yolox_nano", "frames": results,
                        "elapsed_ms": round((time.time() - t_start) * 1000.0, 1)}
        except Exception as exc:  # degrade instead of crashing the service
            return {"ok": False, "degraded": True, "code": "ERR_DETECT_DEGRADED",
                    "error": f"object detection unavailable: {type(exc).__name__}",
                    "model": "yolox_nano", "frames": [],
                    "elapsed_ms": round((time.time() - t_start) * 1000.0, 1)}
        finally:
            det = None
            try:
                gc.collect()
            except Exception:
                pass

    # ---------------- replay（回看） ----------------
    def recordings(self) -> dict:
        out = self._replay.list_records()
        out["recording_enabled"] = bool(self._recording_enabled)
        for r in out.get("records") or []:
            if isinstance(r, dict):
                an = self._analysis_public(r.get("rec_id"))
                if an is not None:
                    r["analysis"] = an
        return out

    def recording(self, rec_id: str) -> dict:
        rec = self._replay.get_record(rec_id)
        if rec is None:
            raise CameraError(404, "ERR_RECORDING_NOT_FOUND", "recording not found")
        an = self._analysis_public(rec_id)
        if an is not None:
            rec["analysis"] = an
        return rec

    def segment_file(self, rec_id: str, index: int) -> Path:
        return self._replay.segment_file(rec_id, index)

    def delete_recording(self, rec_id: str) -> dict:
        deleted = self._replay.delete_record(rec_id)
        # 级联清掉本次的识别记录与状态（都在 <data_root>/records/ 下）
        if deleted and self._safe_key(rec_id):
            with self._analysis_lock:
                an = self._analysis.pop(rec_id, None)
            for suffix in (".json", ".analysis.json"):
                try:
                    p = self._records_dir / f"{rec_id}{suffix}"
                    if p.is_file():
                        p.unlink()
                except OSError:
                    pass
            try:
                with self._lock:
                    if self._last_live_key == rec_id:
                        self._last_live_key = None
            except Exception:
                pass
        return {"ok": True, "deleted": bool(deleted), "rec_id": rec_id}


# ============================================================================
# HTTP layer
# ============================================================================

_GET_ONLY_PATHS = frozenset({"/status", "/snapshot", "/frame.jpg", "/cues", "/stash"})
_POST_ONLY_PATHS = frozenset({"/open", "/lease", "/close", "/panic", "/detect",
                              "/recordings/delete",
                              "/stash/clear", "/stash/pin", "/stash/policy"})
_REC_LIST_RE = re.compile(r"^/recordings(?:/([A-Za-z0-9][A-Za-z0-9._-]{0,63}))?$")
_REC_SEG_RE = re.compile(r"^/recordings/([A-Za-z0-9][A-Za-z0-9._-]{0,63})/(\d{1,6})\.mp4$")


def _parse_range(value, size: int):
    """单段 Range：返回 (start, end) / None（忽略，发全量）/ False（不可满足 416）。"""
    if not value or not isinstance(value, str):
        return None
    s = value.strip()
    if not s.lower().startswith("bytes=") or "," in s:
        return None
    spec = s[6:].strip()
    if "-" not in spec:
        return None
    a, b = spec.split("-", 1)
    a, b = a.strip(), b.strip()
    try:
        if not a:
            if not b:
                return None
            suffix = int(b)
            if suffix <= 0 or size <= 0:
                return False
            start = max(0, size - suffix)
            end = size - 1
        else:
            start = int(a)
            if start < 0 or size <= 0 or start >= size:
                return False
            if b:
                end = int(b)
                if end < start:
                    return False
                end = min(end, size - 1)
            else:
                end = size - 1
        if start > end:
            return False
        return (start, end)
    except ValueError:
        return None


class CamHTTPRequestHandler(BaseHTTPRequestHandler):
    server_version = NAME + "/" + VERSION
    sys_version = ""
    protocol_version = "HTTP/1.1"

    # --- logging: never record query strings, headers, bodies or tokens ---
    def log_message(self, format, *args):
        return

    def log_request(self, code="-", size="-"):
        try:
            path = urlsplit(getattr(self, "path", "") or "").path
            sys.stderr.write(f"[camera] {getattr(self, 'command', '?')} {path} -> {code}\n")
            sys.stderr.flush()
        except Exception:
            pass

    def log_error(self, format, *args):
        try:
            sys.stderr.write("[camera] bad request\n")
            sys.stderr.flush()
        except Exception:
            pass

    @property
    def svc(self) -> CameraService:
        return self.server.service  # type: ignore[attr-defined]

    # --- response helpers ---
    def _send_json(self, status: int, obj: dict) -> None:
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass
        self.close_connection = True

    def _send_bytes(self, status: int, ctype: str, data: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass
        self.close_connection = True

    def _send_video(self, path: Path) -> None:
        """流式发 mp4，支持单段 Range（206 / 416）。"""
        try:
            size = path.stat().st_size
        except OSError:
            raise CameraError(404, "ERR_SEGMENT_GONE", "segment file no longer exists")
        if size <= 0:
            raise CameraError(404, "ERR_SEGMENT_GONE", "segment file is empty")
        rng = _parse_range(self.headers.get("Range"), size)
        if rng is False:
            self.send_response(416)
            self.send_header("Content-Range", f"bytes */{size}")
            self.send_header("Content-Length", "0")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            return
        if rng is None:
            start, end, status = 0, size - 1, 200
        else:
            start, end = rng
            status = 206
        length = end - start + 1
        self.send_response(status)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            with open(path, "rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        self.close_connection = True

    def _require_auth(self) -> None:
        if not self.svc.check_token(self.headers.get("X-Cam-Token")):
            raise CameraError(401, "ERR_AUTH", "unauthorized")

    def _read_body(self) -> dict:
        raw_len = self.headers.get("Content-Length")
        try:
            length = int(raw_len) if raw_len else 0
        except ValueError:
            raise CameraError(400, "ERR_BAD_REQUEST", "invalid Content-Length")
        if length < 0 or length > MAX_BODY_BYTES:
            raise CameraError(413, "ERR_BAD_REQUEST", "body too large")
        raw = self.rfile.read(length) if length > 0 else b""
        if not raw:
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise CameraError(400, "ERR_BAD_REQUEST", "invalid JSON body")
        if not isinstance(data, dict):
            raise CameraError(400, "ERR_BAD_REQUEST", "JSON body must be an object")
        return data

    def _fail(self, exc: CameraError) -> None:
        self._send_json(exc.status, {"ok": False, "error": exc.message, "code": exc.code})

    def _internal_error(self, exc: Exception) -> None:
        # log the exception type only; never the request or token
        try:
            sys.stderr.write(f"[camera] internal error: {type(exc).__name__}\n")
            sys.stderr.flush()
        except Exception:
            pass
        try:
            self._send_json(500, {"ok": False, "error": "internal error",
                                  "code": "ERR_INTERNAL"})
        except Exception:
            pass

    # --- verbs ---
    def do_GET(self) -> None:
        try:
            path = urlsplit(self.path or "").path
            if path == "/health":
                self._send_json(200, {"ok": True, "name": NAME, "version": VERSION})
                return
            self._require_auth()
            if path == "/status":
                self._send_json(200, self.svc.status())
                return
            if path == "/cues":
                self._send_json(200, self.svc.cues())
                return
            if path == "/stash":
                self._send_json(200, self.svc.stash())
                return
            if path in ("/snapshot", "/frame.jpg"):
                try:
                    frame = self.svc.snapshot()
                except CameraError as exc:
                    self._fail(exc)
                    return
                self._send_bytes(200, "image/jpeg", frame)
                return
            seg_m = _REC_SEG_RE.match(path)
            if seg_m:
                try:
                    fp = self.svc.segment_file(seg_m.group(1), int(seg_m.group(2)))
                except CameraError as exc:
                    self._fail(exc)
                    return
                self._send_video(fp)
                return
            if path == "/recordings":
                self._send_json(200, self.svc.recordings())
                return
            rec_m = _REC_LIST_RE.match(path)
            if rec_m and rec_m.group(1) and rec_m.group(1) != "delete":
                self._send_json(200, {"ok": True, "record": self.svc.recording(rec_m.group(1))})
                return
            if path in _POST_ONLY_PATHS:
                raise CameraError(405, "ERR_METHOD_NOT_ALLOWED", "method not allowed")
            raise CameraError(404, "ERR_NOT_FOUND", "not found")
        except CameraError as exc:
            self._fail(exc)
        except Exception as exc:  # noqa: BLE001
            self._internal_error(exc)

    def do_POST(self) -> None:
        try:
            path = urlsplit(self.path or "").path
            self._require_auth()
            if path == "/open":
                self._send_json(200, self.svc.open(self._read_body()))
                return
            if path == "/lease":
                body = self._read_body()
                self._send_json(200, self.svc.lease(body.get("holder")))
                return
            if path == "/close":
                body = self._read_body()
                holder = body.get("holder")
                if holder is not None and not isinstance(holder, str):
                    raise CameraError(400, "ERR_BAD_REQUEST", "holder must be a string")
                self._send_json(200, self.svc.close(holder=holder))
                return
            if path == "/panic":
                self._read_body()  # body is ignored on purpose
                self._send_json(200, self.svc.panic())
                return
            if path == "/detect":
                body = self._read_body()
                self._send_json(200, self.svc.detect(body.get("t0"), body.get("t1")))
                return
            if path == "/recordings/delete":
                body = self._read_body()
                rid = body.get("rec_id")
                if not isinstance(rid, str) or not rid.strip():
                    raise CameraError(400, "ERR_BAD_REQUEST", "rec_id is required")
                self._send_json(200, self.svc.delete_recording(rid.strip()))
                return
            if path == "/stash/clear":
                self._read_body()
                self._send_json(200, self.svc.clear_stash())
                return
            if path == "/stash/pin":
                body = self._read_body()
                self._send_json(200, self.svc.set_stash_pin(
                    body.get("id"), body.get("pinned", True)))
                return
            if path == "/stash/policy":
                body = self._read_body()
                self._send_json(200, self.svc.set_stash_policy(
                    body.get("ttl_s"), body.get("max_frames")))
                return
            if path in _GET_ONLY_PATHS:
                raise CameraError(405, "ERR_METHOD_NOT_ALLOWED", "method not allowed")
            raise CameraError(404, "ERR_NOT_FOUND", "not found")
        except CameraError as exc:
            self._fail(exc)
        except Exception as exc:  # noqa: BLE001
            self._internal_error(exc)

    def _method_not_allowed(self) -> None:
        try:
            self._send_json(405, {"ok": False, "error": "method not allowed",
                                  "code": "ERR_METHOD_NOT_ALLOWED"})
        except Exception:
            pass

    do_PUT = _method_not_allowed
    do_DELETE = _method_not_allowed
    do_PATCH = _method_not_allowed
    do_OPTIONS = _method_not_allowed


class CameraHTTPServer(ThreadingHTTPServer):
    """Loopback-only threaded HTTP server; exclusive port binding (single instance)."""

    allow_reuse_address = False
    daemon_threads = True

    def __init__(self, service: CameraService,
                 server_address: tuple[str, int] = ("127.0.0.1", DEFAULT_PORT)):
        self.service = service
        super().__init__(server_address, CamHTTPRequestHandler)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="our-sense-private camera backend (local only)")
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--data-root", default=None)
    parser.add_argument("--buffer", type=int, default=None)
    parser.add_argument("--stash-ttl", type=float, default=None)
    args = parser.parse_args(argv if argv is not None else [])
    port = args.port if args.port is not None else _env_int("OUR_SENSE_CAM_PORT", DEFAULT_PORT)
    if port < 0 or port > 65535:
        sys.stderr.write("invalid port\n")
        return 2
    try:
        service = CameraService(
            data_root=args.data_root or (os.environ.get("OUR_SENSE_PRIVATE_DATA") or None),
            buffer_capacity=args.buffer,
            stash_ttl_s=args.stash_ttl)
    except RuntimeError as exc:
        sys.stderr.write(f"cannot initialize camera service: {exc}\n")
        return 2
    try:
        server = CameraHTTPServer(service, ("127.0.0.1", port))
    except OSError as exc:
        sys.stderr.write(
            f"camera server cannot bind 127.0.0.1:{port}: {exc.strerror or exc}\n")
        try:
            service.shutdown()
        except Exception:
            pass
        return 1
    atexit.register(service.shutdown)
    actual_port = server.server_address[1]
    sys.stdout.write(f"our-sense-private-camera listening on http://127.0.0.1:{actual_port}\n")
    sys.stdout.flush()
    if hasattr(signal, "SIGTERM"):
        def _on_term(signum, frame):  # noqa: ANN001
            threading.Thread(target=server.shutdown, daemon=True).start()
        try:
            signal.signal(signal.SIGTERM, _on_term)
        except (ValueError, OSError):
            pass
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        try:
            server.server_close()
        except Exception:
            pass
        try:
            service.shutdown()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
