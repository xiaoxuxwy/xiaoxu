# -*- coding: utf-8 -*-
"""live_engine.py — 「观听·见微」实时轻型会话引擎。

不做第二套流水线：实时 = 同一条流水线的另一种输入与档位。
  * 默认关：只有显式 start() 才采集；不自动开麦/开屏幕。
  * 极轻：采集（屏幕每 1s 一帧缩到 256x144 算 luma/帧差）+ 侧耳实时转写
    （复用 sidecar/ear/ear_live.py：start/stop/snapshot）+ 画面变化点；
    只有触发（画面变化 / 新语音段）时才轻检（RapidOCR + YOLOX-Nano 单帧），且限流
    （两次轻检开始间隔 >= min_light_interval_s；同一帧不重复）。
  * 时间：所有对外时间 = 相对会话开始 t0 = time.monotonic() 的秒数
    （音频与画面同一个 t0；语音段按侧耳 elapsed 偏移换算）。
    文件源（src 给了）：时间 = 文件内时间（真实 PTS：ffprobe 逐帧 best_effort_timestamp_time，
    归一化到文件起点；读不出 PTS 时回退帧号/fps 近似并记 warning），window.t1 = 当前文件时间；
    speed 只改变播放节奏（真实抽帧间隔 = sample_interval_s / speed），不改时间码。
  * 第三种输入源=本地视频文件：同一套采样/变化检测/轻检/落盘，只是
    画面来自 cv2.VideoCapture（按文件内时间每 sample_interval_s 取一帧），
    声音来自该文件音轨（ffmpeg → 16k mono wav → 侧耳离线 SenseVoice 转写），
    不碰 soundcard / ear_live。文件读完自动 stop(reason="eof")。
  * 落盘：stop() 汇总成与 /api/sense/analyze 同 schema 的
    <data>/media/<media_id>/sense_timeline.json，派生 L0/L1/L2/L2.5（sense_layer）
    与 media_index.json（vision_proto.update_media_index），供 outline / search / window / timeline 读取。
"""
from __future__ import annotations

import bisect
import copy
import importlib.util
import inspect
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
PKG_ROOT = os.path.dirname(HERE)

import sense_layer  # noqa: E402  (sidecar 同目录)
import sense_paths  # noqa: E402  (sidecar 同目录)

# 与公开 sense_timeline schema 对齐（同 p0/vision/vision_proto.py 的常量）
SCHEMA_VERSION = "0.7"
SENSE_VERSION = "0.7"
ADDON_API_VERSION = "1"
AUDIO_SIDECAR = "dsh-our-ear 0.2.4"

# 默认采样与触发阈值（可在 LiveSession 参数里覆盖）
SAMPLE_INTERVAL_S = 1.0
SMALL_W = 256
SMALL_H = 144
CHANGE_DIFF_THR = 6.0       # 0..255 灰度图 mean abs diff 阈值
CHANGE_LUMA_THR = 15.0      # 平均亮度突变阈值
MIN_LIGHT_INTERVAL_S = 2.0  # 两次轻检最小间隔（秒）
MAX_CUES = 64               # 内存里保留最近多少条线索
MAX_WARNINGS = 200
MAX_OCR_PER_CUE = 40
MAX_OBJECTS_PER_CUE = 30
FILE_SPEED_MIN = 0.5
FILE_SPEED_MAX = 16.0
TRANSCRIBE_JOIN_TIMEOUT_S = 20.0   # stop 时等待文件音轨转写线程的上限（首次加载 SenseVoice 也要算进去）
_CAP_PROP_FPS = 5            # cv2.CAP_PROP_FPS（cv2 的 propId 必须是 int）
_CAP_PROP_FRAME_COUNT = 7    # cv2.CAP_PROP_FRAME_COUNT

_VISION_PROTO = None


def _load_vision_proto():
    """按包根相对路径加载 p0/vision/vision_proto.py（与 sense_server.load_vision_proto 同一个模块名）。"""
    global _VISION_PROTO
    if _VISION_PROTO is not None:
        return _VISION_PROTO
    name = "our_sense_vision_proto"
    mod = sys.modules.get(name)
    if mod is None:
        p = os.path.join(PKG_ROOT, "p0", "vision", "vision_proto.py")
        if not os.path.isfile(p):
            raise RuntimeError("视觉原型不存在：%s" % p)
        spec = importlib.util.spec_from_file_location(name, p)
        if spec is None or spec.loader is None:
            raise RuntimeError("无法加载视觉原型：%s" % p)
        mod = importlib.util.module_from_spec(spec)
        sys.modules[name] = mod
        try:
            spec.loader.exec_module(mod)
        except Exception:
            sys.modules.pop(name, None)
            raise
    _VISION_PROTO = mod
    return mod


def _load_ear_live():
    """懒加载内嵌侧耳实时模块（sidecar/ear/ear_live.py）。"""
    ear_pkg = os.path.join(HERE, "ear")
    if ear_pkg not in sys.path:
        sys.path.insert(0, ear_pkg)
    import ear_live  # noqa: E402
    return ear_live


def _import_cv2():
    import cv2  # noqa: E402
    return cv2


def _default_make_video_capture(src):
    """默认文件源画面采集：cv2.VideoCapture(src)。"""
    return _import_cv2().VideoCapture(src)


def _find_bin(name):
    """ffmpeg/ffprobe：环境变量 SENSE_<NAME>/<NAME> 优先，其次 tools/bin，再 PATH。"""
    env = os.environ.get("SENSE_" + name.upper()) or os.environ.get(name.upper())
    if env and os.path.isfile(env):
        return env
    cand = os.path.join(os.path.dirname(PKG_ROOT), "bin",
                        name + (".exe" if os.name == "nt" else ""))
    if os.path.isfile(cand):
        return cand
    w = shutil.which(name)
    if w:
        return w
    raise RuntimeError("cannot find %s (tools/bin or PATH)" % name)


def _parse_rate(s):
    try:
        s = str(s or "")
        if "/" in s:
            a, b = s.split("/", 1)
            b = float(b)
            return float(a) / b if b else 0.0
        return float(s)
    except (TypeError, ValueError, ZeroDivisionError):
        return 0.0


def _default_probe_video_pts(src):
    """ffprobe 读第一条视频流逐帧真实 PTS（按解码输出顺序，媒体内秒 = pts - format.start_time）。

    返回 {"pts": [float...], "duration": float|None, "fmt_start": float, "fps": float|None}。
    读不出 / 无视频帧 / 无 PTS / 非单调 → 抛 RuntimeError，由调用方回退帧号/fps 近似。
    PTS 优先 best_effort_timestamp_time，缺则 pts_time；顺序与 cv2 顺序读帧（显示顺序）一致。
    """
    ffprobe = _find_bin("ffprobe")
    cmd = [
        ffprobe, "-v", "error", "-select_streams", "v:0",
        "-show_entries",
        "format=start_time,duration:stream=avg_frame_rate:frame=best_effort_timestamp_time,pts_time",
        "-print_format", "json", src,
    ]
    try:
        p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120)
    except Exception as e:  # noqa: BLE001
        raise RuntimeError("ffprobe failed: %s: %s" % (type(e).__name__, e))
    if p.returncode != 0:
        raise RuntimeError("ffprobe rc=%d: %s" % (
            p.returncode, (p.stderr or b"").decode("utf-8", "replace")[:200]))
    try:
        d = json.loads((p.stdout or b"{}").decode("utf-8", "replace"))
    except Exception as e:  # noqa: BLE001
        raise RuntimeError("bad ffprobe json: %s" % e)
    fmt = d.get("format") or {}
    try:
        fmt_start = float(fmt.get("start_time"))
    except (TypeError, ValueError):
        fmt_start = 0.0
    try:
        duration = float(fmt.get("duration"))
    except (TypeError, ValueError):
        duration = None
    fps = None
    for s in (d.get("streams") or []):
        if isinstance(s, dict) and s.get("codec_type") == "video":
            fps = _parse_rate(s.get("avg_frame_rate")) or None
            break
    pts = []
    for fr in (d.get("frames") or []):
        if not isinstance(fr, dict):
            continue
        raw = fr.get("best_effort_timestamp_time")
        if raw in (None, "", "N/A"):
            raw = fr.get("pts_time")
        try:
            v = float(raw)
        except (TypeError, ValueError):
            raise RuntimeError("frame without PTS at index %d" % len(pts))
        pts.append(v - fmt_start)
    if not pts:
        raise RuntimeError("no frames/PTS from ffprobe")
    for i in range(1, len(pts)):
        if pts[i] < pts[i - 1] - 1e-6:
            raise RuntimeError("PTS non-monotonic at frame %d" % i)
    if pts[0] < -1e-6:
        raise RuntimeError("first PTS negative: %.6f" % pts[0])
    return {"pts": pts, "duration": duration, "fmt_start": fmt_start, "fps": fps}


def _load_ear_core():
    """懒加载内嵌侧耳离线模块（sidecar/ear/ear_core.py），只复用其 SenseVoice 转写入口。

    与 sense_server 一致：先让解释器自己的 onnxruntime 进 sys.modules，再让 ear 模块插 site-clean，
    避免 ear 的旧 CPU onnxruntime 抢在 DirectML 版前面。
    若调用方没跑过 sense_server 的 _prepare_ear_env（独立进程/单测），按同一规则补齐 EAR_* 路径。
    """
    try:
        import onnxruntime  # noqa: F401
    except Exception:
        pass
    try:
        root = sense_paths.workspace_root()
        mr = sense_paths.models_root()
        if not os.environ.get("EAR_MODELS_DIR", "").strip() and (
                os.environ.get("OUR_SENSE_MODELS_DIR", "").strip() or os.path.isdir(mr)):
            os.environ["EAR_MODELS_DIR"] = mr
        for k, v in (("EAR_SITE", os.path.join(root, "tools", "asr", "site-clean")),
                     ("EAR_AUDIO_SITE", os.path.join(root, "tools", "audio"))):
            if not os.environ.get(k, "").strip() and os.path.isdir(v):
                os.environ[k] = v
        for k, name, sname in (("EAR_FFMPEG", "ffmpeg", "SENSE_FFMPEG"), ("EAR_FFPROBE", "ffprobe", "SENSE_FFPROBE")):
            if not os.environ.get(k, "").strip():
                p = sense_paths.find_bin(name, (sname,))
                if p:
                    os.environ[k] = p
    except Exception:
        pass
    ear_pkg = os.path.join(HERE, "ear")
    if ear_pkg not in sys.path:
        sys.path.insert(0, ear_pkg)
    import ear_core  # noqa: E402
    return ear_core


class _FileAudioResult(list):
    """文件音轨转写结果（segs list），附带在临时 wav 删除前算好的 DSP/events。

    仍是一个普通 list（键/下标记法不变），_default_transcribe_file 返回它；
    注入的 transcribe（测试 mock）可以照旧只返回 list，此时 *_error/acoustics/events 为 None，
    由调用方跳过（保持空数组，不告警）。"""

    acoustics = None
    events = None
    dsp_error = None
    events_error = None
    wav_seconds = None


def _default_transcribe_file(src):
    """文件音轨 → [[{t0,t1,text}]]（文件内秒）。临时 wav 用完即删。

    ffmpeg 解 16k mono（ear_core.convert_to_wav）→ ear_core.decode_all（SenseVoice int8，24s 分块）。
    无音轨 / ffmpeg 失败 / 转写失败都抛异常，由调用方记 warning（不中断画面采集）。
    转写成功后、临时 wav 删除前，直接对同一份 wav 算 DSP（acoustics）与 CED-mini（events）：
    与离线 tracks.audio.acoustics / events 同公式同字段；单独失败只记 *_error，不连累转写。
    """
    ear_core = _load_ear_core()
    # 临时 wav 放工作区 tmp（不塞 C 盘；%TEMP% 下 ffmpeg 写文件可能被拒），用完即删
    tmp_root = sense_paths.tmp_root()
    if not os.path.isdir(tmp_root):
        tmp_root = tempfile.gettempdir()
    tmp_dir = tempfile.mkdtemp(prefix="live-file-audio-", dir=tmp_root)
    try:
        wav = os.path.join(tmp_dir, "audio16k.wav")
        ear_core.convert_to_wav(src, wav)
        rate, data = ear_core.read_wav(wav)
        segs = ear_core.decode_all(rate, data)
        segs = segs if isinstance(segs, list) else []
        out = _FileAudioResult(segs)
        audio_dur = (len(data) / float(rate)) if (rate and len(data)) else 0.0
        out.wav_seconds = round(audio_dur, 3)
        # DSP 声学特征：speech 段规范化到与 _ingest_segments_locked 完全相同的时间码
        try:
            norm = []
            for s in segs:
                if not isinstance(s, dict):
                    continue
                try:
                    t0 = round(max(0.0, float(s.get("t0"))), 3)
                    t1 = round(max(t0, float(s.get("t1"))), 3)
                except (TypeError, ValueError):
                    continue
                text = str(s.get("text") or "").strip()
                if not text:
                    continue
                norm.append({"t0": t0, "t1": t1, "text": text})
            out.acoustics = ear_core.dsp_for_segments(norm, data, rate, 0.0)
        except Exception as e:  # noqa: BLE001
            out.dsp_error = "%s: %s" % (type(e).__name__, e)
        # CED-mini 声音事件：对整段音频跑一遍，时间码=文件起点（offset=0）
        try:
            m1 = getattr(ear_core, "m1", None)
            if m1 is None:
                import ear_m1 as m1  # noqa: E402
            out.events = m1.tag_events(data, rate, audio_dur, 0.0)
        except Exception as e:  # noqa: BLE001
            out.events_error = "%s: %s" % (type(e).__name__, e)
        return out
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _default_capture():
    """默认抓屏：PIL.ImageGrab.grab()（本机 2880x1800）。"""
    from PIL import ImageGrab
    return ImageGrab.grab()


def _default_make_ocr():
    return _load_vision_proto().get_ocr_engine()


def _default_make_detector():
    vp = _load_vision_proto()
    objs = vp.load_objects_proto()
    return objs.Detector("yolox_nano")


def _atomic_write_json(path, obj):
    d = os.path.dirname(path)
    if d:
        os.makedirs(d, exist_ok=True)
    tmp = "%s.%s.tmp" % (path, secrets.token_hex(4))
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    finally:
        try:
            if os.path.exists(tmp):
                os.unlink(tmp)
        except Exception:
            pass


def _iso(ts=None):
    try:
        return time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(ts if ts is not None else time.time()))
    except Exception:
        return None


def _conf_label(conf):
    if conf >= 0.85:
        return "high"
    if conf >= 0.60:
        return "medium"
    if conf >= 0.40:
        return "low"
    return "unsure"


class LiveError(Exception):
    """实时会话启动/运行错误（带 code）。"""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


class LiveSession:
    """一次实时会话（调用方保证同一时刻只有一个 running 会话）。

    依赖可注入（便于无设备单测）：capture / ear / make_ocr / make_detector。
    """

    def __init__(self, *, task_id, media_id, data_dir, audio="loopback",
                 capture=None, ear=None, make_ocr=None, make_detector=None,
                 on_phase=None, on_step=None, on_finished=None,
                 sample_interval_s=SAMPLE_INTERVAL_S,
                 change_diff_thr=CHANGE_DIFF_THR, change_luma_thr=CHANGE_LUMA_THR,
                 min_light_interval_s=MIN_LIGHT_INTERVAL_S,
                 max_cues=MAX_CUES, small_w=SMALL_W, small_h=SMALL_H,
                 created_at=None, src=None, speed=1.0, transcribe=None,
                 make_video_capture=None, transcribe_join_timeout_s=TRANSCRIBE_JOIN_TIMEOUT_S,
                 probe_pts=None):
        self.task_id = str(task_id)
        self.media_id = str(media_id)
        self.data_dir = data_dir
        self.audio = audio
        self.src = None if (src is None or str(src).strip() == "") else str(src).strip()
        try:
            self.speed = float(speed)
        except (TypeError, ValueError):
            raise LiveError("ERR_BAD_SPEED", "speed must be a number in [%.1f, %.1f]" % (
                FILE_SPEED_MIN, FILE_SPEED_MAX))
        if not (FILE_SPEED_MIN <= self.speed <= FILE_SPEED_MAX):
            raise LiveError("ERR_BAD_SPEED", "speed must be in [%.1f, %.1f], got %r" % (
                FILE_SPEED_MIN, FILE_SPEED_MAX, speed))
        self._is_file = self.src is not None
        self._transcribe = transcribe or _default_transcribe_file
        self._make_video_capture = make_video_capture or _default_make_video_capture
        self._transcribe_join_timeout_s = float(transcribe_join_timeout_s)
        self._capture = capture or _default_capture
        self._ear = ear
        self._make_ocr = make_ocr or _default_make_ocr
        self._make_detector = make_detector or _default_make_detector
        self._on_phase = on_phase
        self._on_step = on_step
        self._on_finished = on_finished
        self.sample_interval_s = float(sample_interval_s)
        self.change_diff_thr = float(change_diff_thr)
        self.change_luma_thr = float(change_luma_thr)
        self.min_light_interval_s = float(min_light_interval_s)
        self.max_cues = int(max_cues)
        self.small_w = int(small_w)
        self.small_h = int(small_h)
        self.created_at = created_at or _iso()

        self._lock = threading.RLock()
        self._stop_lock = threading.Lock()
        self._light_lock = threading.Lock()
        self._stop_evt = threading.Event()
        self._light_evt = threading.Event()

        self._t0 = None
        self._state = "idle"         # idle|running|stopping|done|error
        self._duration = None
        self._error_msg = None
        self._last_result = None
        self._threads = []
        self._sample_thread = None
        self._light_thread = None
        self._audio_thread = None
        self._file_time = 0.0
        self._file_duration = None
        self._file_fps = None
        self._file_pts_source = None    # "pts"（真实 PTS）| "frame_fps"（回退近似）
        self._probe_pts = probe_pts or _default_probe_video_pts
        self._file_audio_state = "pending"   # pending|ok|error（文件音轨转写）
        self._acoustics = []          # DSP 声学特征（与离线条目同字段；stop/转写完成后补齐）
        self._events = []             # CED-mini 声音事件（与离线条目同字段）
        self._audio_dsp_state = "pending"     # pending|ok|error
        self._audio_events_state = "pending"  # pending|ok|error
        self._record_path = None      # 屏幕/麦克风源旁路录音临时 wav（停后删）

        self._frame_count = 0
        self._last_luma = None
        self._last_diff = None
        self._changes = []           # [{t,luma,diff}]
        self._cues = []              # [{t,kind,note,ocr,objects}]
        self._segments = []          # [{seq,status,t0,t1,text}] 相对会话 t0
        self._seg_seq = 0            # 最后一条 final 段的单调递增序号（从 1 开始）
        self._partial = ""           # 在途文本（侧耳实时 snapshot 的 partial 透传）
        self._seen_seg = set()
        self._warnings = []
        self._warned = set()
        self._light_checks = 0
        self._ocr_ok = False
        self._objects_status = "disabled"   # disabled|ok|error
        self._ear_started = False
        self._ear_was_active = False
        self._ear_offset = 0.0
        self._ear_offset_locked = False
        self._auto_stop_reason = None
        self._ocr_engine = None
        self._detector = None
        self._last_light_ts = -1e9
        self._last_light_seq = -1
        self._pending = None
        self._light_busy = False

    # ---- 基本属性 ----
    @property
    def state(self):
        with self._lock:
            s = self._state
        return "running" if s in ("running", "stopping") else s

    def _elapsed(self):
        if self._is_file:
            with self._lock:
                return max(0.0, float(self._file_time))
        t0 = self._t0
        if t0 is None:
            return 0.0
        return max(0.0, time.monotonic() - t0)

    def _warn(self, msg):
        try:
            msg = str(msg)
        except Exception:
            msg = repr(msg)
        with self._lock:
            if msg in self._warned:
                return
            self._warned.add(msg)
            if len(self._warnings) < MAX_WARNINGS:
                self._warnings.append(msg)

    def _call_phase(self, pid, state, error=None, warnings=None):
        if self._on_phase is None:
            return
        try:
            self._on_phase(pid, state, error=error, warnings=warnings)
        except Exception:
            traceback.print_exc()

    def _call_step(self, stage, done, total, detail=""):
        if self._on_step is None:
            return
        try:
            self._on_step(stage, done, total, detail)
        except Exception:
            traceback.print_exc()

    # ---- 启动 ----
    def start(self):
        with self._lock:
            if self._state in ("running", "stopping"):
                raise LiveError("LIVE_ALREADY_RUNNING", "live session already running")
            if self._state in ("done", "error"):
                raise LiveError("LIVE_ALREADY_ENDED", "live session already ended; start a new one")
        if self._is_file:
            return self._start_file()
        if self.audio not in ("mic", "loopback"):
            raise LiveError("ERR_BAD_AUDIO", "audio must be 'mic' or 'loopback'")
        self._t0 = time.monotonic()
        if self._ear is None:
            try:
                self._ear = _load_ear_live()
            except Exception as e:  # noqa: BLE001
                raise LiveError("ERR_EAR_UNAVAILABLE",
                                "侧耳实时模块不可用（%s: %s）" % (type(e).__name__, e))
        record_path = None
        try:
            record_path = self._new_record_path()
        except Exception as e:  # noqa: BLE001
            self._warn("live: 实时旁路录音路径准备失败（%s: %s）" % (type(e).__name__, e))
        self._record_path = record_path
        try:
            res = self._call_ear_start(record_path)
        except Exception as e:  # noqa: BLE001
            self._cleanup_record_file()
            raise LiveError("ERR_EAR_LIVE_START",
                            "侧耳实时启动异常（%s: %s）" % (type(e).__name__, e))
        if not isinstance(res, dict) or not res.get("ok"):
            self._cleanup_record_file()
            code = res.get("code") if isinstance(res, dict) else None
            err = res.get("error") if isinstance(res, dict) else None
            raise LiveError(code or "ERR_EAR_LIVE_START", err or "侧耳实时启动失败")
        self._ear_started = True
        with self._lock:
            self._state = "running"
            self._ear_offset = round(self._elapsed(), 3)
            self._ear_offset_locked = True
        self._call_phase("A+C", "running")
        self._call_phase("B", "running")
        self._call_step("demux", 0, 1, "屏幕轻采样（每 %.1fs 一帧）" % self.sample_interval_s)
        self._call_step("shots", 0, 1,
                        "画面变化点（diff>=%.1f 或 luma 突变>=%.1f）" % (self.change_diff_thr, self.change_luma_thr))
        self._call_step("vad", 0, 1, "实时输入电平（侧耳）")
        self._call_step("asr", 0, 1, "流式转写（侧耳）")
        self._call_step("dsp", 0, 1, "声学特征（停止后补算）")
        self._call_step("events", 0, 1, "声音事件 CED-mini（停止后补算）")
        ts = threading.Thread(target=self._sample_loop, name="live-sample-" + self.task_id, daemon=True)
        tl = threading.Thread(target=self._light_loop, name="live-light-" + self.task_id, daemon=True)
        self._threads = [ts, tl]
        self._sample_thread, self._light_thread = ts, tl
        ts.start()
        tl.start()
        return self.snapshot()

    def _start_file(self):
        """文件源启动：不加载/不启动 ear_live（不碰 soundcard），画面 + 音频转写两条独立线程。"""
        self._t0 = time.monotonic()
        with self._lock:
            self._state = "running"
            self._ear_offset = 0.0
            self._ear_offset_locked = True
        self._call_phase("A+C", "running")
        self._call_phase("B", "running")
        self._call_step("demux", 0, 1, "文件轻采样（每 %.2fs 文件时间一帧，speed=%.2fx）" % (
            self.sample_interval_s, self.speed))
        self._call_step("shots", 0, 1,
                        "画面变化点（diff>=%.1f 或 luma 突变>=%.1f）" % (self.change_diff_thr, self.change_luma_thr))
        self._call_step("vad", 0, 1, "文件音轨（离线转写，不占麦/loopback）")
        self._call_step("asr", 0, 1, "文件音轨转写（SenseVoice）")
        self._call_step("dsp", 0, 1, "声学特征（转写完成后补算）")
        self._call_step("events", 0, 1, "声音事件 CED-mini（转写完成后补算）")
        ts = threading.Thread(target=self._file_loop, name="live-file-" + self.task_id, daemon=True)
        ta = threading.Thread(target=self._file_audio_loop, name="live-audio-" + self.task_id, daemon=True)
        tl = threading.Thread(target=self._light_loop, name="live-light-" + self.task_id, daemon=True)
        self._sample_thread, self._audio_thread, self._light_thread = ts, ta, tl
        self._threads = [ts, tl, ta]
        ts.start()
        ta.start()
        tl.start()
        return self.snapshot()

    def _new_record_path(self):
        """实时源旁路录音临时 wav 路径：工作区 tmp（不污染 data 目录）。"""
        tmp_root = sense_paths.tmp_root()
        try:
            os.makedirs(tmp_root, exist_ok=True)
        except Exception:  # noqa: BLE001
            tmp_root = tempfile.gettempdir()
        return os.path.join(tmp_root, "live-audio-%s-%s.wav" % (self.task_id, secrets.token_hex(4)))

    def _call_ear_start(self, record_path=None):
        """调用 ear.start：仅当实现接受 record_path 关键字时才传（向后兼容只收 source 的替身）。"""
        fn = self._ear.start
        if record_path is not None:
            try:
                params = inspect.signature(fn).parameters
                accepts = ("record_path" in params) or any(
                    p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
            except (TypeError, ValueError):
                accepts = False
            if accepts:
                return fn(self.audio, record_path=record_path)
        return fn(self.audio)

    @staticmethod
    def _cap_is_open(cap):
        try:
            if cap is None:
                return False
            fn = getattr(cap, "isOpened", None)
            if callable(fn):
                return bool(fn())
            fn = getattr(cap, "is_open", None)
            if callable(fn):
                return bool(fn())
        except Exception:
            return False
        return True

    # ---- 轻采样公共部分（每 1s 一帧，256x144 灰度，算 luma 与相邻帧 diff）----
    def _frame_luma_arr(self, frame):
        g = frame.convert("L").resize((self.small_w, self.small_h))
        return np.asarray(g, dtype=np.float32)

    def _observe_frame(self, frame, t, prev_arr, prev_luma):
        """公共单帧处理：luma/帧差 → 变化检测 → change 线索。返回 (seq, new_cues, arr, luma)。
        屏幕源与文件源共用同一套阈值与线索形状。"""
        arr = self._frame_luma_arr(frame)
        luma = round(float(arr.mean()), 2)
        if prev_arr is not None:
            diff = round(float(np.abs(arr - prev_arr).mean()), 2)
        else:
            diff = 0.0
        is_change = (prev_arr is not None and
                     (diff >= self.change_diff_thr or abs(luma - prev_luma) >= self.change_luma_thr))
        new_cues = []
        with self._lock:
            self._frame_count += 1
            seq = self._frame_count
            self._last_luma = luma
            self._last_diff = diff
            if is_change:
                self._changes.append({"t": round(t, 3), "luma": luma, "diff": diff})
                cue = {"t": round(t, 3), "kind": "change",
                       "note": "画面变化：frame_diff=%.2f，luma=%.2f→%.2f" % (
                           diff, prev_luma if prev_luma is not None else 0.0, luma),
                       "ocr": [], "objects": []}
                self._cues.append(cue)
                new_cues.append(cue)
                self._trim_cues_locked()
        return seq, new_cues, arr, luma

    def _read_ear(self):
        ear = self._ear
        if ear is None:
            return None
        try:
            snap = ear.snapshot()
        except Exception as e:  # noqa: BLE001
            self._warn("侧耳状态读取失败（%s: %s）" % (type(e).__name__, e))
            return None
        return snap if isinstance(snap, dict) else None

    def _ingest_ear(self, snap):
        """把侧耳 snapshot 里的 segments 换算到会话 t0 并生成 speech 线索；返回新线索列表。"""
        if not isinstance(snap, dict):
            return []
        with self._lock:
            if snap.get("active"):
                self._ear_was_active = True
                # 只在首次或偏差明显（>0.5s）时校准 offset：ear_live 的 elapsed/segments 用
                # time.time()（Windows ~15ms 量化），每轮重算会把抖动带进语音时间。
                try:
                    cand = self._elapsed() - float(snap.get("elapsed_s") or 0.0)
                    if (not self._ear_offset_locked) or abs(cand - self._ear_offset) > 0.5:
                        self._ear_offset = round(max(0.0, cand), 3)
                        self._ear_offset_locked = True
                except (TypeError, ValueError):
                    pass
            off = self._ear_offset
            new_cues = self._ingest_segments_locked(snap.get("segments"), off)
            # 在途文本：透传 sidecar/ear/ear_live.py snapshot 的 partial。
            # 空、非 active、或已被最后一条 final 段覆盖（文本相同）→ 置空。
            partial = snap.get("partial")
            partial = str(partial).strip() if partial is not None else ""
            if not snap.get("active", True):
                partial = ""
            if partial:
                last_final = next((s for s in reversed(self._segments)
                                   if s.get("status") == "final"), None)
                if last_final is not None and last_final.get("text") == partial:
                    partial = ""
            self._partial = partial
            return new_cues

    def _ingest_segments_locked(self, segs, off):
        if not isinstance(segs, list):
            return []
        new_cues = []
        for s in segs:
            if not isinstance(s, dict):
                continue
            try:
                raw_t0 = float(s.get("t0"))
                raw_t1 = float(s.get("t1"))
            except (TypeError, ValueError):
                continue
            text = str(s.get("text") or "").strip()
            if not text:
                continue
            key = (round(raw_t0, 2), round(raw_t1, 2), text)
            if key in self._seen_seg:
                continue
            self._seen_seg.add(key)
            t0 = round(max(0.0, off + raw_t0), 3)
            t1 = round(max(t0, off + raw_t1), 3)
            self._seg_seq += 1
            self._segments.append({"seq": self._seg_seq, "status": "final",
                                   "t0": t0, "t1": t1, "text": text})
            cue = {"t": t1, "kind": "speech", "note": text, "ocr": [], "objects": []}
            self._cues.append(cue)
            new_cues.append(cue)
        if new_cues:
            self._trim_cues_locked()
        return new_cues

    def _trim_cues_locked(self):
        if len(self._cues) > self.max_cues:
            del self._cues[:len(self._cues) - self.max_cues]

    def _sample_loop(self):
        prev_arr = None
        prev_luma = None
        while not self._stop_evt.is_set():
            try:
                t = self._elapsed()
                frame = self._capture()
                seq, new_cues, arr, luma = self._observe_frame(frame, t, prev_arr, prev_luma)
                new_cues = list(new_cues)
                prev_arr = arr
                prev_luma = luma
                snap = self._read_ear()
                speech_cues = self._ingest_ear(snap)
                if speech_cues:
                    new_cues.extend(speech_cues)
                if new_cues:
                    self._offer_light(frame, seq, new_cues)
                self._update_steps(snap)
                if self._ear_was_active and isinstance(snap, dict) and not snap.get("active"):
                    reason = snap.get("stop_reason") or "ear_stopped"
                    self._warn("侧耳实时已停止（%s），会话随之结束" % reason)
                    self._auto_stop_reason = reason
                    break
            except Exception as e:  # noqa: BLE001
                self._warn("live 采样异常（%s: %s）" % (type(e).__name__, e))
            self._stop_evt.wait(self.sample_interval_s)
        self._schedule_autostop()

    def _schedule_autostop(self):
        if self._auto_stop_reason and not self._stop_evt.is_set():
            # 自动停：交给独立线程走与 API stop 相同的收尾（不 join 自己）
            th = threading.Thread(target=self.stop, kwargs={"reason": self._auto_stop_reason},
                                  name="live-autostop-" + self.task_id, daemon=True)
            th.start()

    def _file_loop(self):
        """文件源画面采样：按文件内时间每 sample_interval_s 取一帧，时间码=真实 PTS。

        真实节奏 = 文件时间 / speed（speed=2 → 每 0.5s 真实时间取 1 文件秒处的帧）。
        每帧真实 PTS 由 ffprobe 逐帧给出（_default_probe_video_pts，媒体内秒）；采样时刻
        target_t 取"该时刻正在显示的帧"（PTS <= target_t 的最后一帧，floor），时间码=该帧
        真实 PTS → VFR 不再用帧号/fps 近似。读不出 PTS 时回退旧的帧号/fps 近似并记 warning。
        顺序 grab 到目标帧再 retrieve（grab 不解码，丢弃的帧便宜）。
        文件读完 → _auto_stop_reason="eof"，交给独立线程走 stop 同一收尾。
        """
        from PIL import Image
        cap = None
        prev_arr = None
        prev_luma = None
        eof = False
        pts = None
        try:
            probe = None
            try:
                probe = self._probe_pts(self.src)
            except Exception as e:  # noqa: BLE001
                self._warn("live: 读取真实 PTS 失败（%s: %s），回退帧号/fps 近似" % (
                    type(e).__name__, e))
            if isinstance(probe, dict):
                raw = probe.get("pts")
                if isinstance(raw, (list, tuple)) and len(raw) > 0:
                    try:
                        pts = [float(x) for x in raw]
                    except (TypeError, ValueError):
                        pts = None
            if pts is not None:
                mono = all(pts[i] <= pts[i + 1] + 1e-6 for i in range(len(pts) - 1))
                if not mono or pts[0] < -1e-6:
                    self._warn("live: 帧 PTS 非单调/为负，回退帧号/fps 近似")
                    pts = None
            cap = self._make_video_capture(self.src)
            if not self._cap_is_open(cap):
                raise RuntimeError("无法打开视频文件：%s" % self.src)
            try:
                fps = float(cap.get(_CAP_PROP_FPS) or 0.0)
            except Exception:
                fps = 0.0
            if not (fps > 0.0) and isinstance(probe, dict):
                try:
                    fps = float(probe.get("fps") or 0.0)
                except (TypeError, ValueError):
                    fps = 0.0
            if not (fps > 0.0):
                fps = 25.0
                self._warn("live: 文件 fps 不可用，按 25 fps 估算时间戳")
            try:
                frame_count = float(cap.get(_CAP_PROP_FRAME_COUNT) or 0.0)
            except Exception:
                frame_count = 0.0
            if pts is not None:
                duration = None
                if isinstance(probe, dict):
                    try:
                        duration = float(probe.get("duration") or 0.0)
                    except (TypeError, ValueError):
                        duration = 0.0
                if not (duration and duration > 0.0):
                    frame_dur = (1.0 / fps) if fps > 0.0 else 0.0
                    duration = pts[-1] + frame_dur
                source_tag = "pts"
            else:
                duration = (frame_count / fps) if frame_count > 1.0 else 0.0
                source_tag = "frame_fps"
            with self._lock:
                self._file_fps = round(fps, 3)
                self._file_duration = round(duration, 3) if duration > 0.0 else None
                self._file_pts_source = source_tag
            start_mono = time.monotonic()
            step = max(0.001, float(self.sample_interval_s))
            idx = -1
            k = 0
            eps = 5e-4
            while not self._stop_evt.is_set():
                target_t = k * step
                if duration > 0.0 and target_t >= duration - 1e-6:
                    eof = True
                    break
                if pts is not None:
                    j = bisect.bisect_right(pts, target_t + eps) - 1
                    if j < 0:
                        j = 0
                    if j >= len(pts):
                        eof = True
                        break
                    frame_t = pts[j]
                else:
                    j = int(round(target_t * fps))
                    frame_t = target_t
                wait_s = (start_mono + target_t / self.speed) - time.monotonic()
                if wait_s > 0.0 and self._stop_evt.wait(wait_s):
                    break
                if self._stop_evt.is_set():
                    break
                while idx < j:
                    if not cap.grab():
                        eof = True
                        break
                    idx += 1
                if eof:
                    break
                okf, bgr = cap.retrieve()
                if not okf or bgr is None:
                    eof = True
                    break
                with self._lock:
                    self._file_time = round(frame_t, 3)
                frame = Image.fromarray(np.ascontiguousarray(bgr[:, :, ::-1]))
                seq, new_cues, arr, luma = self._observe_frame(frame, frame_t, prev_arr, prev_luma)
                prev_arr = arr
                prev_luma = luma
                if new_cues:
                    self._offer_light(frame, seq, new_cues)
                self._update_steps(None)
                k += 1
        except Exception as e:  # noqa: BLE001
            eof = True
            self._warn("live: 文件采样异常（%s: %s）" % (type(e).__name__, e))
        finally:
            if cap is not None:
                try:
                    cap.release()
                except Exception:
                    pass
        if eof and not self._stop_evt.is_set():
            with self._lock:
                if self._file_duration is not None:
                    self._file_time = max(self._file_time, round(float(self._file_duration), 3))
                self._auto_stop_reason = "eof"
        self._schedule_autostop()

    def _file_audio_loop(self):
        """文件音轨后台转写：失败只记 warning、不中断画面采集；段的时间码=文件内秒（t0=0）。

        默认转写器返回的 _FileAudioResult 还带着在临时 wav 删除前算好的 acoustics/events，
        这里一并存进会话状态，等 stop() 落盘进 timeline。"""
        segs = None
        err = None
        try:
            segs = self._transcribe(self.src)
        except Exception as e:  # noqa: BLE001
            err = e
        if err is not None:
            self._warn("live: 文件音轨转写失败（%s: %s）" % (type(err).__name__, err))
            with self._lock:
                if self._state not in ("done", "error"):
                    self._file_audio_state = "error"
                    self._audio_dsp_state = "error"
                    self._audio_events_state = "error"
            return
        acoustics = getattr(segs, "acoustics", None)
        events = getattr(segs, "events", None)
        dsp_err = getattr(segs, "dsp_error", None)
        events_err = getattr(segs, "events_error", None)
        if dsp_err:
            self._warn("live: 文件音轨声学特征计算失败（%s）" % dsp_err)
        if events_err:
            self._warn("live: 文件音轨声音事件计算失败（%s）" % events_err)
        with self._lock:
            if self._state in ("done", "error"):
                return
            self._ingest_segments_locked(segs if isinstance(segs, list) else [], 0.0)
            self._file_audio_state = "ok"
            if acoustics is not None:
                self._acoustics = [dict(a) for a in acoustics if isinstance(a, dict)]
                self._audio_dsp_state = "ok"
            elif dsp_err is None:
                # 默认转写器没有产出性能数据（如测试注入的 mock）：保持空数组、不告警
                self._audio_dsp_state = "pending"
            else:
                self._audio_dsp_state = "error"
            if events is not None:
                self._events = [dict(e) for e in events if isinstance(e, dict)]
                self._audio_events_state = "ok"
            elif events_err is None:
                self._audio_events_state = "pending"
            else:
                self._audio_events_state = "error"

    def _update_steps(self, snap):
        if self._is_file:
            with self._lock:
                nf = self._frame_count
                nc = len(self._changes)
                ns = len(self._segments)
                ft = self._file_time
                fd = self._file_duration
                astate = self._file_audio_state
            step = max(0.001, float(self.sample_interval_s))
            est = (int(fd / step) + 1) if fd else (nf + 1)
            total = max(nf + 1, est)
            self._call_step("demux", nf, total,
                            "文件轻采样 frames=%d file_t=%.2fs/%.2fs speed=%.2fx" % (
                                nf, ft, fd or 0.0, self.speed))
            self._call_step("shots", nc, nc + 1, "画面变化点 changes=%d" % nc)
            self._call_step("vad", 1 if astate == "ok" else 0, 1,
                            "文件音轨（离线转写，不占麦/loopback）state=%s" % astate)
            self._call_step("asr", 1 if astate == "ok" else 0, 1,
                            "文件音轨转写 segments=%d 已转写 %.2fs/%.2fs" % (ns, ft, fd or 0.0))
            self._call_step("dsp", 0, 1, "声学特征（转写完成后补算）")
            self._call_step("events", 0, 1, "声音事件 CED-mini（转写完成后补算）")
            return
        with self._lock:
            nf = self._frame_count
            nc = len(self._changes)
            ns = len(self._segments)
            partial = self._partial
        level = snap.get("level_db") if isinstance(snap, dict) else None
        self._call_step("demux", nf, nf + 1, "屏幕轻采样 frames=%d" % nf)
        self._call_step("shots", nc, nc + 1, "画面变化点 changes=%d" % nc)
        self._call_step("vad", 0, 1, "实时输入 level_db=%s segments=%d" % (level, ns))
        self._call_step("asr", 0, 1, "流式转写 segments=%d partial=%s" % (ns, str(partial)[:40]))
        self._call_step("dsp", 0, 1, "声学特征（停止后补算）")
        self._call_step("events", 0, 1, "声音事件 CED-mini（停止后补算）")

    # ---- 轻检（触发式、限流）----
    def _offer_light(self, frame, seq, cue_objs):
        """尝试一次轻检：同一帧不重复；两次开始间隔 >= min_light_interval_s；worker 忙则丢弃。"""
        now = time.monotonic()
        with self._light_lock:
            if self._light_busy or self._pending is not None:
                return False
            if seq == self._last_light_seq:
                return False
            if (now - self._last_light_ts) < self.min_light_interval_s:
                return False
            self._last_light_ts = now
            self._last_light_seq = seq
            self._pending = (frame, seq, list(cue_objs))
            self._light_evt.set()
            return True

    def _light_loop(self):
        while True:
            if not self._light_evt.wait(0.2):
                if self._stop_evt.is_set():
                    break
                continue
            self._light_evt.clear()
            with self._light_lock:
                item = self._pending
                self._pending = None
                if item is None:
                    if self._stop_evt.is_set():
                        break
                    continue
                self._light_busy = True
            frame, _seq, cue_objs = item
            try:
                ocr, objs, warns, ocr_ok, obj_status = self._run_light(frame)
                with self._lock:
                    for c in cue_objs:
                        c["ocr"] = [dict(x) for x in ocr]
                        c["objects"] = [dict(x) for x in objs]
                    for w in warns:
                        if w not in self._warned:
                            self._warned.add(w)
                            if len(self._warnings) < MAX_WARNINGS:
                                self._warnings.append(w)
                    self._light_checks += 1
                    if ocr_ok:
                        self._ocr_ok = True
                    if obj_status is not None:
                        self._objects_status = obj_status
            except Exception as e:  # noqa: BLE001
                self._warn("live 轻检异常（%s: %s）" % (type(e).__name__, e))
            finally:
                with self._light_lock:
                    self._light_busy = False
            if self._stop_evt.is_set():
                break

    def _run_light(self, frame):
        """当前帧跑 RapidOCR + YOLOX-Nano 单帧；失败只记 warning，不中断会话。"""
        ocr_out = []
        obj_out = []
        warns = []
        ocr_ok = False
        obj_status = None
        # ---- OCR ----
        try:
            if self._ocr_engine is None:
                self._ocr_engine = self._make_ocr()
            out = self._ocr_engine(frame)
            res = out[0] if isinstance(out, tuple) and len(out) >= 2 else out
            if res:
                for item in res:
                    try:
                        text = str(item[1]).strip()
                        conf = float(item[2])
                    except Exception:
                        continue
                    if not text:
                        continue
                    ocr_out.append({"text": text, "conf": round(max(0.0, min(1.0, conf)), 4)})
                    if len(ocr_out) >= MAX_OCR_PER_CUE:
                        break
            ocr_ok = True
        except Exception as e:  # noqa: BLE001
            warns.append("live OCR 失败（%s: %s）" % (type(e).__name__, e))
        # OCR runtime warnings（DML 失败回退 CPU 等）
        try:
            vp = sys.modules.get("our_sense_vision_proto")
            rt = getattr(vp, "_OCR_RUNTIME", None) if vp is not None else None
            if isinstance(rt, dict):
                for w in rt.get("warnings") or []:
                    if isinstance(w, str) and w.strip():
                        warns.append("live OCR runtime: " + w.strip())
        except Exception:
            pass
        # ---- YOLOX-Nano 单帧 ----
        try:
            if self._detector is None:
                self._detector = self._make_detector()
            bgr = np.asarray(frame.convert("RGB"), dtype=np.uint8)[:, :, ::-1].copy()
            dets = self._detector.detect(bgr) or []
            for d in dets:
                if not isinstance(d, dict):
                    continue
                label = d.get("cls") or d.get("label") or "unknown"
                try:
                    conf = float(d.get("conf") or 0.0)
                except (TypeError, ValueError):
                    conf = 0.0
                bbox = d.get("bbox")
                try:
                    bbox = [round(float(x), 1) for x in (bbox or [])]
                except (TypeError, ValueError):
                    bbox = []
                if len(bbox) != 4:
                    bbox = [0.0, 0.0, 0.0, 0.0]
                obj_out.append({"label": str(label),
                                "conf": round(max(0.0, min(1.0, conf)), 4),
                                "bbox": bbox})
                if len(obj_out) >= MAX_OBJECTS_PER_CUE:
                    break
            obj_status = "ok"
        except Exception as e:  # noqa: BLE001
            obj_status = "error"
            warns.append("live 物体检测失败（%s: %s）" % (type(e).__name__, e))
        return ocr_out, obj_out, warns, ocr_ok, obj_status

    # ---- 快照 ----
    def snapshot(self):
        with self._lock:
            st = self._state
            if st in ("running", "stopping"):
                dur = self._elapsed()
                state = "running"
            elif st in ("done", "error"):
                dur = self._duration if self._duration is not None else self._elapsed()
                state = st
            else:
                dur = 0.0
                state = "idle"
            out = {
                "active": state == "running",
                "task_id": self.task_id,
                "media_id": self.media_id,
                "state": state,
                "elapsed_ms": round(dur * 1000.0, 1),
                "window": {"t0": 0.0, "t1": round(max(0.0, dur), 3)},
                "source": ({"type": "file", "path": self.src, "speed": self.speed}
                           if self._is_file else {"type": "screen"}),
                "segments": [dict(s) for s in self._segments],
                "seq": self._seg_seq,
                "partial": self._partial,
                "cues": copy.deepcopy(self._cues),
                "frames": self._frame_count,
                "changes": len(self._changes),
                "light_checks": self._light_checks,
                "warnings": list(self._warnings),
            }
            return out

    def last_result(self):
        with self._lock:
            return copy.deepcopy(self._last_result) if self._last_result is not None else None

    # ---- 停止与落盘 ----
    def stop(self, reason="manual"):
        """停采样 + 停侧耳 + 汇总落盘；幂等（重复 stop 返回同一结果）。"""
        with self._stop_lock:
            with self._lock:
                st = self._state
            if st != "running":
                last = self._last_result
                if last is not None:
                    return last
                if st == "idle":
                    return {"ok": False, "code": "LIVE_NOT_RUNNING",
                            "error": "live session not started",
                            "task_id": self.task_id, "media_id": self.media_id, "state": "idle"}
                return {"ok": st == "done", "task_id": self.task_id, "media_id": self.media_id,
                        "state": st}
            with self._lock:
                self._state = "stopping"
            self._stop_evt.set()
            self._light_evt.set()
            cur = threading.current_thread()
            ts = self._sample_thread or (self._threads[0] if len(self._threads) > 0 else None)
            tl = self._light_thread or (self._threads[1] if len(self._threads) > 1 else None)
            if ts is not None and ts is not cur and ts.is_alive():
                ts.join(timeout=3.0)
            if not self._is_file:
                # 落盘前最后刷新一次侧耳（连同停止时返回的 segments 去重合并）
                self._ingest_ear(self._read_ear())
            if tl is not None and tl is not cur and tl.is_alive():
                tl.join(timeout=10.0)
            if self._is_file:
                ta = self._audio_thread
                if ta is not None and ta is not cur and ta.is_alive():
                    ta.join(timeout=self._transcribe_join_timeout_s)
                with self._lock:
                    astate = self._file_audio_state
                if astate == "pending":
                    self._warn("live: 文件音轨转写未完成，已落盘已完成部分")
            if self._ear_started and self._ear is not None:
                try:
                    res = self._ear.stop()
                    segs = res.get("segments") if isinstance(res, dict) else None
                    with self._lock:
                        self._ingest_segments_locked(segs, self._ear_offset)
                except Exception as e:  # noqa: BLE001
                    self._warn("侧耳实时停止失败（%s: %s）" % (type(e).__name__, e))
            if not self._is_file:
                with self._lock:
                    self._partial = ""
            if not self._is_file:
                # 屏幕/麦克风源：ear 停、旁路 wav 写完整之后，对整段录音补算 DSP + CED，再落盘
                self._compute_live_audio()
            return self._finalize(reason)

    def _cleanup_record_file(self):
        """删旁路录音临时 wav（幂等）。"""
        path = self._record_path
        self._record_path = None
        if path:
            try:
                if os.path.isfile(path):
                    os.unlink(path)
            except Exception as e:  # noqa: BLE001
                self._warn("live: 实时旁路录音清理失败（%s: %s）" % (type(e).__name__, e))

    def _compute_live_audio(self):
        """停止后补算：旁路录音整段跑 DSP（逐 speech 段）+ CED-mini（整段）；失败只 warning。

        时间码：录音起点 = 会话 t0 + ear_offset，speech 段已是会话时间；
        acoustics 直接沿用 speech 的 t0/t1（会话时间），events 用 offset=ear_offset
        + 足够大的 duration（会话时长与录音终点取大）保证不被截断。"""
        path = self._record_path
        try:
            with self._lock:
                segs = [dict(s) for s in self._segments]
                offset = float(self._ear_offset or 0.0)
                dur = round(max(0.0, float(self._elapsed())), 3)
        except Exception as e:  # noqa: BLE001
            self._warn("live: 实时音频补算准备失败（%s: %s）" % (type(e).__name__, e))
            with self._lock:
                self._audio_dsp_state = "error"
                self._audio_events_state = "error"
            self._cleanup_record_file()
            return
        if not path or not os.path.isfile(path):
            self._warn("live: 实时旁路录音文件不可用，跳过声学/声音事件补算")
            with self._lock:
                self._audio_dsp_state = "error"
                self._audio_events_state = "error"
            self._cleanup_record_file()
            return
        try:
            ear_core = _load_ear_core()
            rate, data = ear_core.read_wav(path)
        except Exception as e:  # noqa: BLE001
            self._warn("live: 实时旁路录音读取失败（%s: %s），跳过声学/声音事件补算" % (
                type(e).__name__, e))
            with self._lock:
                self._audio_dsp_state = "error"
                self._audio_events_state = "error"
            self._cleanup_record_file()
            return
        if data is None or len(data) == 0:
            self._warn("live: 实时旁路录音为空（0 样本），跳过声学/声音事件补算")
            with self._lock:
                self._audio_dsp_state = "error"
                self._audio_events_state = "error"
            self._cleanup_record_file()
            return
        audio_dur = (len(data) / float(rate)) if rate else 0.0
        ev_dur = max(dur, offset + audio_dur)
        try:
            ac = ear_core.dsp_for_segments(segs, data, rate, offset)
            with self._lock:
                self._acoustics = [dict(a) for a in (ac or []) if isinstance(a, dict)]
                self._audio_dsp_state = "ok"
        except Exception as e:  # noqa: BLE001
            self._warn("live: 声学特征计算失败（%s: %s）" % (type(e).__name__, e))
            with self._lock:
                self._audio_dsp_state = "error"
        try:
            m1 = getattr(ear_core, "m1", None)
            if m1 is None:
                import ear_m1 as m1  # noqa: E402
            ev = m1.tag_events(data, rate, ev_dur, offset)
            with self._lock:
                self._events = [dict(x) for x in (ev or []) if isinstance(x, dict)]
                self._audio_events_state = "ok"
        except Exception as e:  # noqa: BLE001
            self._warn("live: 声音事件计算失败（%s: %s）" % (type(e).__name__, e))
            with self._lock:
                self._audio_events_state = "error"
        self._cleanup_record_file()

    def _finalize(self, reason="manual"):
        with self._lock:
            self._duration = round(self._elapsed(), 3)
            nf = self._frame_count
            nc = len(self._changes)
            ns = len(self._segments)
            nac = len(self._acoustics)
            nev = len(self._events)
            is_file = self._is_file
        self._call_step("demux", max(nf, 1), max(nf, 1),
                        ("文件轻采样结束 frames=%d" % nf) if is_file else ("屏幕轻采样结束 frames=%d" % nf))
        self._call_step("shots", max(nc, 1), max(nc, 1), "画面变化点结束 changes=%d" % nc)
        self._call_step("vad", 1, 1,
                        ("文件音轨结束 segments=%d" % ns) if is_file else ("实时输入结束 segments=%d" % ns))
        self._call_step("asr", 1, 1,
                        ("文件音轨转写结束 segments=%d" % ns) if is_file else ("流式转写结束 segments=%d" % ns))
        self._call_step("dsp", 1, 1, "声学特征 acoustics=%d" % nac)
        self._call_step("events", 1, 1, "声音事件 events=%d" % nev)
        self._call_phase("A+C", "done")
        self._call_phase("B", "done")
        self._call_phase("E", "running")
        try:
            timeline = self.build_timeline()
            tl_path = self._persist(timeline)
            with self._lock:
                self._state = "done"
                self._last_result = {
                    "ok": True, "task_id": self.task_id, "media_id": self.media_id,
                    "state": "done", "reason": reason,
                    "elapsed_ms": round(self._duration * 1000.0, 1),
                    "summary": timeline.get("summary"),
                    "timeline_path": tl_path,
                    "warnings": list(self._warnings),
                }
                result = self._last_result
            self._call_phase("E", "done")
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            msg = "live 落盘失败（%s: %s）" % (type(e).__name__, e)
            with self._lock:
                self._state = "error"
                self._error_msg = msg
                self._last_result = {
                    "ok": False, "task_id": self.task_id, "media_id": self.media_id,
                    "state": "error", "code": "ERR_LIVE_PERSIST", "error": msg,
                    "warnings": list(self._warnings),
                }
                result = self._last_result
            self._call_phase("E", "error", error=msg)
        try:
            if self._on_finished is not None:
                self._on_finished(result)
        except Exception:
            traceback.print_exc()
        return result

    # ---- 时间轴（同一条流水线的 schema）----
    def build_timeline(self):
        with self._lock:
            dur = self._duration
            if dur is None:
                dur = round(self._elapsed(), 3)
            dur = round(max(0.0, float(dur)), 3)
            segments = [dict(s) for s in self._segments]
            cues = [copy.deepcopy(c) for c in self._cues]
            changes = [dict(c) for c in self._changes]
            warnings = list(self._warnings)
            light_checks = self._light_checks
            frames = self._frame_count
            objects_status = self._objects_status
            ocr_ok = self._ocr_ok
            ear_started = self._ear_started
            is_file = self._is_file
            file_audio_state = self._file_audio_state
            acoustics = copy.deepcopy(self._acoustics)
            events = copy.deepcopy(self._events)
            speed = self.speed
            pts_source = self._file_pts_source

        speech = []
        for s in segments:
            try:
                t0 = round(max(0.0, float(s.get("t0") or 0.0)), 3)
                t1 = round(max(t0, float(s.get("t1") or 0.0)), 3)
            except (TypeError, ValueError):
                continue
            speech.append({"t0": t0, "t1": t1, "text": str(s.get("text") or ""),
                           "source": "live_file" if is_file else "ear_live", "evidence_kind": "asr"})

        # 画面变化点 → 镜头切段（shots）；score 取该段起点的帧差
        changes_sorted = sorted([c for c in changes if isinstance(c.get("t"), (int, float))],
                                key=lambda c: c["t"])
        cut_scores = {}
        for c in changes_sorted:
            try:
                cut_scores[round(float(c["t"]), 3)] = round(float(c.get("diff") or 0.0), 2)
            except (TypeError, ValueError):
                pass
        shots = []
        if dur > 0.0:
            cuts = sorted(set(round(float(c["t"]), 3) for c in changes_sorted
                              if 0.0 < float(c["t"]) < dur))
            bounds = [0.0] + cuts + [dur]
            for i in range(len(bounds) - 1):
                t0, t1 = bounds[i], bounds[i + 1]
                if t1 < t0:
                    continue
                score = cut_scores.get(t0, 0.0) if i > 0 else 0.0
                shots.append({"t0": round(t0, 3), "t1": round(t1, 3), "score": round(score, 4),
                              "type": "live_change" if score > 0 else "live_static"})

        ocr_entries = []
        object_entries = []
        cue_entries = []
        for ci, c in enumerate(cues):
            try:
                t = round(float(c.get("t") or 0.0), 3)
            except (TypeError, ValueError):
                t = 0.0
            t = max(0.0, t)
            kind = c.get("kind")
            cue_in = {"t": t, "kind": kind, "note": c.get("note") or "",
                      "ocr": [], "objects": []}
            for o in (c.get("ocr") or []):
                if not isinstance(o, dict):
                    continue
                text = str(o.get("text") or "").strip()
                if not text:
                    continue
                try:
                    conf = round(max(0.0, min(1.0, float(o.get("conf") or 0.0))), 4)
                except (TypeError, ValueError):
                    conf = 0.0
                cue_in["ocr"].append({"text": text, "conf": conf})
                ocr_entries.append({"t0": t, "t1": t, "text": text, "conf": conf,
                                    "evidence_kind": "detector",
                                    "confidence": _conf_label(conf), "cue_kind": kind})
            for oi, o in enumerate(c.get("objects") or []):
                if not isinstance(o, dict):
                    continue
                label = str(o.get("label") or "unknown")
                try:
                    conf = round(max(0.0, min(1.0, float(o.get("conf") or 0.0))), 4)
                except (TypeError, ValueError):
                    conf = 0.0
                bbox = o.get("bbox")
                try:
                    bbox = [float(x) for x in (bbox or [])]
                except (TypeError, ValueError):
                    bbox = []
                if len(bbox) != 4:
                    bbox = [0.0, 0.0, 0.0, 0.0]
                cue_in["objects"].append({"label": label, "conf": conf, "bbox": bbox})
                object_entries.append({
                    "track_id": "live-%d-%d" % (ci, oi),
                    "cls": label, "t0": t, "t1": t,
                    "states": [{"t": t, "bbox": bbox, "conf": conf}],
                    "state": "clear", "evidence_kind": "detector", "conf": conf,
                })
            cue_entries.append(cue_in)

        if is_file:
            audio_track = "ok" if file_audio_state == "ok" else "missing"
        else:
            audio_track = "ok" if ear_started else "missing"
        tl_warnings = list(warnings)
        if frames == 0:
            tl_warnings.append("live: 文件采样未取到任何帧" if is_file else "live: 屏幕采样未取到任何帧")
        if not segments:
            tl_warnings.append("live: 文件音轨未产生任何语音段" if is_file else "live: 侧耳实时未产生任何语音段")

        summary = {
            "duration_s": dur,
            "shots": len(shots),
            "ocr": len(ocr_entries),
            "objects": len(object_entries),
            "audio_track": audio_track,
            "live": True,
            "frames": frames,
            "changes": len(changes),
            "segments": len(speech),
            "acoustics": len(acoustics),
            "events": len(events),
            "cues": len(cue_entries),
            "light_checks": light_checks,
            "ocr_ok": ocr_ok,
            "objects_status": objects_status,
        }
        timeline = {
            "schema_version": SCHEMA_VERSION,
            "media_id": self.media_id,
            "title": "实时会话 %s（%s）" % (self.created_at or "", "file" if is_file else self.audio),
            "media_kind": "live",
            "created_at": self.created_at,
            "duration_s": dur,
            "has_video": True,
            "visual_track": ("ok" if frames > 0 else "missing"),
            "audio_track": audio_track,
            "live": True,
            "summary": summary,
            "stream_meta": {"fmt_start_s": 0.0, "a_start_s": 0.0, "v_start_s": 0.0},
            "audio_offset_s": 0.0,
            "tracks": {
                "audio": {"speech": speech, "vad": [], "acoustics": acoustics,
                          "events": events, "speakers": []},
                "visual": {"shots": shots, "keyframes": [], "ocr": ocr_entries,
                           "objects": object_entries, "scenes": [],
                           "cues": cue_entries, "objects_status": objects_status},
            },
            "cues": cue_entries,
            "quality": {"visual": "ok", "audio": "ok"},
            "quality_note": {
                "visual": "live: 采样帧亮度/帧差只用于变化触发；OCR/YOLOX 按触发运行",
                "audio": ("live: 文件音轨离线转写（SenseVoice 16k mono；时间码=文件内秒，按真实 PTS）"
                          if (is_file and pts_source == "pts") else
                          ("live: 文件音轨离线转写（SenseVoice 16k mono；时间码=文件内秒，按帧号/fps 近似）"
                           if is_file else "live: 侧耳实时流式转写（16k mono）")),
            },
            "alignment_check": {
                "state": "ok", "offset_estimate": 0.0, "residual_ms": 0.0,
                "clock_drift_ms": 0.0, "event_lag_ms": 0.0,
                "source": (("live_file_pts" if pts_source == "pts" else "live_file_frame_fps")
                           if is_file else "live_monotonic_t0"), "measured": False,
            },
            "warnings": tl_warnings,
            "provenance": {
                "audio_sidecar": AUDIO_SIDECAR, "sense_version": SENSE_VERSION,
                "addon_api_version": ADDON_API_VERSION, "live": True, "source": "live",
                "models": {"visual": "RapidOCR + YOLOX-Nano (on-demand)",
                           "audio": {"name": "dsh-our-ear",
                                     "mode": "file" if is_file else "live"}},
            },
        }
        return timeline

    def _persist(self, timeline):
        media_dir = os.path.join(self.data_dir, "media", self.media_id)
        os.makedirs(media_dir, exist_ok=True)
        tl_path = os.path.join(media_dir, "sense_timeline.json")
        _atomic_write_json(tl_path, timeline)
        try:
            res = sense_layer.write_layers(media_dir, timeline)
            for w in (res.get("warnings") or []):
                self._warn("live 分层产物: %s" % w)
        except Exception as e:  # noqa: BLE001
            self._warn("live 分层产物写入失败（%s: %s）" % (type(e).__name__, e))
        try:
            vp = _load_vision_proto()
            vp.update_media_index(media_dir, timeline, tl_path)
        except Exception as e:  # noqa: BLE001
            self._warn("live media_index 更新失败（%s: %s）" % (type(e).__name__, e))
        return tl_path
