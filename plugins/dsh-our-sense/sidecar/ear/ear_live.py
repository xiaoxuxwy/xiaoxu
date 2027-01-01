# -*- coding: utf-8 -*-
"""ear_live.py - "侧耳" M3 实时听 (ear-sidecar)

POST /live/start {"source":"mic"|"loopback"} / GET /live / POST /live/stop
  - 默认关；显式 start 才开；单一实例（已在跑 → LIVE_ALREADY_RUNNING）；空闲自动停
  - 流式中文 ASR: sherpa_onnx.OnlineRecognizer.from_transducer (streaming zipformer zh-int8)
  - 录音: soundcard (tools\\audio): mic = default_microphone(); loopback = default_speaker + include_loopback
    16 kHz mono；WASAPI 共享模式，soundcard 负责重采样
  - 时间相对 start（秒）；segments 保留最近 90s；endpoint 断句落段，或在途文本停滞 >=1.2s 也落段
  - 空闲自动停: 无新识别内容且输入电平 <= IDLE_SOUND_DB 超过 EAR_LIVE_IDLE_S（默认 120s）
  - stop / 空闲停 / 出错后释放 recognizer 与录音设备；segments 保留到下次 start
"""
import math
import os
import sys
import threading
import time
import wave

import numpy as np

import ear_pipeline as pipeline

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import ear_paths as P  # noqa: E402
import ear_limits  # noqa: E402

# M6: 统一路径来自 ear_paths（旧布局 fallback：tools\audio、tools\asr\site-clean、models\hearing\streaming\...）
AUDIO_SITE = P.audio_site()
ASR_SITE = P.site_dir()
STREAM_DIR = P.streaming_dir()
_sf = P.streaming_files()
ENCODER = _sf["encoder"]
DECODER = _sf["decoder"]
JOINER = _sf["joiner"]
TOKENS = _sf["tokens"]

SAMPLE_RATE = 16000
BLOCK_SAMPLES = 1600       # 100ms
SEG_KEEP_SEC = 90.0        # 保留最近 90s segments
SEG_MAX_GAP_SEC = 1.2      # 在途文本停滞 >=1.2s 也落段
IDLE_SOUND_DB = -50.0      # 低于此电平视为「无输入」
DEFAULT_IDLE_S = 120.0

if ASR_SITE and os.path.isdir(ASR_SITE) and ASR_SITE not in sys.path:
    sys.path.insert(0, ASR_SITE)
import sherpa_onnx  # noqa: E402

_lock = threading.Lock()
_state = {
    "active": False,
    "source": None,
    "start_wall": None,
    "end_wall": None,
    "segments": [],
    "partial": "",
    "level_db": None,
    "stop_reason": None,
    "error": None,
    "_thread": None,
    "_stop_evt": None,
    "_recognizer": None,
    "_ptoken": None,
    "_record_path": None,
    "_record_error": None,
    "_recorded_samples": 0,
}


def model_ready():
    return all(os.path.isfile(p) for p in (ENCODER, DECODER, JOINER, TOKENS))


def idle_stop_s():
    raw = os.environ.get("EAR_LIVE_IDLE_S")
    try:
        v = float(raw) if raw not in (None, "") else DEFAULT_IDLE_S
    except Exception:
        v = DEFAULT_IDLE_S
    if v <= 0:
        v = DEFAULT_IDLE_S
    return v


def make_recognizer(num_threads=1):
    missing = [p for p in (ENCODER, DECODER, JOINER, TOKENS) if not os.path.isfile(p)]
    if missing:
        raise RuntimeError("streaming ASR model missing: %s" % ", ".join(missing))
    return sherpa_onnx.OnlineRecognizer.from_transducer(
        encoder=ENCODER, decoder=DECODER, joiner=JOINER, tokens=TOKENS,
        num_threads=num_threads, sample_rate=SAMPLE_RATE, feature_dim=80,
        decoding_method="greedy_search", provider="cpu",
        enable_endpoint_detection=True,
        rule1_min_trailing_silence=2.4,
        rule2_min_trailing_silence=0.8,
        rule3_min_utterance_length=15.0,
    )


def _import_soundcard():
    if AUDIO_SITE and os.path.isdir(AUDIO_SITE) and AUDIO_SITE not in sys.path:
        sys.path.insert(0, AUDIO_SITE)
    import soundcard as sc
    return sc


def _co_init():
    """soundcard 只在 import 它的线程里做过 CoInitialize；HTTP 请求线程 / 录音线程要各自初始化 COM。
    这里用 CoInitialize(None)（STA）：soundcard 自己的 _COMLibrary 在 import 时会 CoInitializeEx(MTA)，
    返回 RPC_E_CHANGED_MODE 时它容忍并继续（若先 MTA 初始化过，它拿到 S_FALSE 反而会抛 0x1）。"""
    if os.name == "nt":
        try:
            import ctypes
            ctypes.windll.ole32.CoInitialize(None)
        except Exception:
            pass


def _open_mic(source):
    _co_init()
    sc = _import_soundcard()
    if source == "mic":
        mic = sc.default_microphone()
        if mic is None:
            raise RuntimeError("no default microphone")
        return mic
    spk = sc.default_speaker()
    if spk is None:
        raise RuntimeError("no default speaker (loopback needs a default speaker)")
    mic = sc.get_microphone(id=str(spk.name), include_loopback=True)
    if mic is None:
        raise RuntimeError("no loopback device for default speaker %r" % (spk.name,))
    return mic


def _append_segment(t0, t1, text, now_rel=None):
    text = (text or "").strip()
    if not text:
        return
    try:
        t0 = round(max(0.0, float(t0)), 2)
        t1 = round(float(t1), 2)
    except Exception:
        return
    if t1 <= t0:
        t1 = round(t0 + 0.05, 2)
    with _lock:
        segs = _state["segments"]
        segs.append({"t0": t0, "t1": t1, "text": text})
        cutoff = float(now_rel if now_rel is not None else t1) - SEG_KEEP_SEC
        _state["segments"] = [s for s in segs if s["t1"] >= cutoff]


def _open_record_writer(path):
    """打开旁路录音 wav（16k mono s16）；失败抛异常，由 _run_loop 记 _record_error（不影响转写）。"""
    d = os.path.dirname(os.path.abspath(path))
    if d and not os.path.isdir(d):
        os.makedirs(d, exist_ok=True)
    # 先用裸 open 探测可写（失败就不创建 Wave_write，避免其 __del__ 在部分 Python 打印 _file 缺失）
    probe = open(path, "wb")
    probe.close()
    w = wave.open(path, "wb")
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(SAMPLE_RATE)
    return w


def start(source, record_path=None):
    """返回 /live/start 响应体（成功 ok:true；已在跑/模型缺/设备错 -> ok:false+code）。

    record_path: 可选；给了就把采集到的 16k mono 音频整段写成 wav（不受 90s segments 截断影响），
    供停止后做 DSP/声音事件分析。默认 None = 行为与原来完全一致（不写任何音频）。
    """
    if source not in ("mic", "loopback"):
        raise ValueError("source must be 'mic' or 'loopback'")
    with _lock:
        if _state["active"]:
            return {"ok": False, "code": "LIVE_ALREADY_RUNNING",
                    "error": "live session already running (source=%s); POST /live/stop first" % _state["source"]}
        _ptoken = pipeline.begin("live", src=source, stages=pipeline.LIVE_STAGES)
        _state["_ptoken"] = _ptoken
        pipeline.enter("capture", detail="source=%s" % source)
        if not model_ready():
            pipeline.error("streaming ASR model missing under %s" % STREAM_DIR)
            return {"ok": False, "code": "MODEL_NOT_CONFIGURED",
                    "error": "streaming ASR model missing under %s" % STREAM_DIR}
        # M6 预算闸门（加载 zipformer 前，现测剩余预算）
        left = ear_limits.budget_left_mb()
        if left is not None and left < ear_limits.LIVE_PEAK_MB:
            msg = ("超出你设置的内存预算：实时听预计需要 ≈%d MB，剩余预算 %.0f MB（后台设置→资源限制 可调）"
                   % (ear_limits.LIVE_PEAK_MB, left))
            pipeline.error(msg)
            return {"ok": False, "code": "BUDGET_EXCEEDED", "error": msg}
        try:
            mic = _open_mic(source)
        except Exception as e:
            pipeline.error("%s: %s" % (type(e).__name__, e))
            return {"ok": False, "code": "AUDIO_DEVICE_UNAVAILABLE",
                    "error": "%s: %s" % (type(e).__name__, e)}
        try:
            rec = make_recognizer()
        except Exception as e:
            pipeline.error("%s: %s" % (type(e).__name__, e))
            return {"ok": False, "code": "MODEL_LOAD_FAILED", "error": "%s: %s" % (type(e).__name__, e)}
        idle = idle_stop_s()
        ev = threading.Event()
        now = time.time()
        _state.update({
            "active": True, "source": source, "start_wall": now, "end_wall": None,
            "segments": [], "partial": "", "level_db": None, "stop_reason": None, "error": None,
            "_stop_evt": ev, "_recognizer": rec,
            "_record_path": record_path or None, "_record_error": None, "_recorded_samples": 0,
        })
        t = threading.Thread(target=_run_loop, args=(rec, mic, ev, idle, _ptoken, record_path or None),
                             daemon=True, name="ear-live")
        _state["_thread"] = t
        t.start()
        pipeline.enter("stream-asr", detail="source=%s; recognition until stop/idle" % source)
        return {"ok": True, "source": source, "sample_rate": SAMPLE_RATE, "idle_stop_s": idle}


def _run_loop(rec, mic, stop_evt, idle_s, ptoken, record_path=None):
    pipeline.bind(ptoken)  # 识别线程续写同一个 live 任务的进度；别的线程开了新任务也不会被误改
    _co_init()
    start_wall = _state["start_wall"]
    stream = None
    seg_start = 0.0
    first_seen = None
    last_text = ""
    partial = ""
    last_change = time.time()
    last_activity = time.time()
    stop_reason = "manual"
    err = None
    writer = None
    rec_samples = 0
    rec_err = None
    try:
        stream = rec.create_stream()
        with mic.recorder(samplerate=SAMPLE_RATE, blocksize=BLOCK_SAMPLES) as recorder:
            if record_path:
                try:
                    writer = _open_record_writer(record_path)
                except Exception as e:
                    rec_err = "%s: %s" % (type(e).__name__, e)
                    writer = None
                    with _lock:
                        _state["_record_error"] = rec_err
            while not stop_evt.is_set():
                data = recorder.record(numframes=BLOCK_SAMPLES)
                x = np.asarray(data, dtype=np.float32)
                if x.ndim == 2:
                    x = x.mean(axis=1)
                x = np.ascontiguousarray(x.reshape(-1), dtype=np.float32)
                now_wall = time.time()
                now_rel = round(now_wall - start_wall, 2)
                if x.size:
                    rms = float(np.sqrt(np.mean(np.square(x))))
                    lvl = round(max(-120.0, 20.0 * math.log10(rms + 1e-12)), 1)
                    if writer is not None:
                        try:
                            pcm = np.clip(x * 32768.0, -32768.0, 32767.0).astype(np.int16)
                            writer.writeframes(pcm.tobytes())
                            rec_samples += int(x.size)
                        except Exception as e:
                            rec_err = "%s: %s" % (type(e).__name__, e)
                            try:
                                writer.close()
                            except Exception:
                                pass
                            writer = None
                else:
                    lvl = -120.0
                changed = False
                if x.size >= 160:
                    stream.accept_waveform(SAMPLE_RATE, x)
                    while rec.is_ready(stream):
                        rec.decode_stream(stream)
                    cur = (rec.get_result(stream) or "").strip()
                    if cur != last_text:
                        last_text = cur
                        if cur:
                            changed = True
                try:
                    is_ep = bool(rec.is_endpoint(stream))
                except Exception:
                    is_ep = False
                if changed:
                    if first_seen is None:
                        first_seen = max(0.0, now_rel - 0.2)  # 近似句首（文本首次出现前 0.2s）
                    last_change = now_wall
                gap = now_wall - last_change
                # endpoint 断句，但只有「空流」或「距上次文本变化 >= SEG_MAX_GAP_SEC」才 commit：
                # 避免模型的早期 endpoint（如 rule2 0.8s）把一句话切碎；停滞 >=1.2s 的 gap flush 同理。
                do_commit = False
                if is_ep and ((not last_text) or gap >= SEG_MAX_GAP_SEC):
                    do_commit = True
                elif last_text and gap >= SEG_MAX_GAP_SEC:
                    do_commit = True
                if do_commit:
                    if last_text:
                        _append_segment(first_seen if first_seen is not None else seg_start, now_rel, last_text)
                    try:
                        rec.reset(stream)
                    except Exception:
                        pass
                    seg_start = now_rel
                    first_seen = None
                    last_text = ""
                    partial = ""
                    last_change = now_wall
                else:
                    partial = last_text
                if changed or lvl > IDLE_SOUND_DB:
                    last_activity = now_wall
                with _lock:
                    _state["partial"] = partial
                    _state["level_db"] = lvl
                if (now_wall - last_activity) > idle_s:
                    stop_reason = "idle"
                    break
    except Exception as e:
        stop_reason = "error"
        err = "%s: %s" % (type(e).__name__, e)
    finally:
        # 旁路录音：先关 wav（写完整 RIFF 头），再置 active=False —— stop() join 返回后文件可读
        if writer is not None:
            try:
                writer.close()
            except Exception as e:
                if rec_err is None:
                    rec_err = "%s: %s" % (type(e).__name__, e)
            writer = None
        # 停止/出错时把在途文本落为最后一段（不丢）
        try:
            if last_text:
                _append_segment(first_seen if first_seen is not None else seg_start,
                                round(time.time() - start_wall, 2), last_text)
        except Exception:
            pass
        with _lock:
            _state["active"] = False
            _state["end_wall"] = time.time()
            _state["partial"] = ""
            _state["stop_reason"] = stop_reason
            if err:
                _state["error"] = err
            if record_path:
                _state["_record_error"] = rec_err
                _state["_recorded_samples"] = rec_samples
            _state["_recognizer"] = None
            _state["_stop_evt"] = None
            _state["_thread"] = None
        try:
            if pipeline.current_op() == "live":
                if err:
                    pipeline.error("live %s: %s" % (stop_reason, err))
                else:
                    pipeline.finish()
        except Exception:
            pass
        try:
            del stream
        except Exception:
            pass
        try:
            del rec
        except Exception:
            pass


def stop():
    """返回 /live/stop 响应体。没有在跑 -> {"ok":true,"segments":[]}（幂等）。"""
    with _lock:
        active = bool(_state["active"])
        ev = _state["_stop_evt"]
        t = _state["_thread"]
        start_wall = _state["start_wall"]
        tok = _state.get("_ptoken")
    if not active:
        return {"ok": True, "segments": [], "duration_s": 0.0}
    if ev is not None:
        ev.set()
    if t is not None and t is not threading.current_thread():
        t.join(timeout=5.0)
    with _lock:
        end_wall = _state["end_wall"] or time.time()
        dur = round(max(0.0, end_wall - (start_wall or end_wall)), 2)
        segs = list(_state["segments"])
        _state["active"] = False
        _state["end_wall"] = end_wall
        _state["_thread"] = None
        _state["_stop_evt"] = None
        _state["_recognizer"] = None
    pipeline.bind(tok)
    try:
        if pipeline.current_op() == "live":
            pipeline.finish()
    except Exception:
        pass
    return {"ok": True, "segments": segs, "duration_s": dur}


def snapshot():
    """GET /live 响应体（active:false 时保留最后一段/上次 source/冻结 elapsed）。"""
    with _lock:
        active = bool(_state["active"])
        source = _state["source"]
        sw = _state["start_wall"]
        ew = _state["end_wall"]
        segs = list(_state["segments"])
        partial = _state["partial"] if active else ""
        lvl = _state["level_db"]
        reason = _state["stop_reason"]
        err = _state["error"]
    now = time.time()
    if sw is None:
        elapsed = 0.0
    elif active:
        elapsed = max(0.0, now - sw)
    else:
        elapsed = max(0.0, (ew or now) - sw)
    if segs:
        cutoff = elapsed - SEG_KEEP_SEC
        segs = [s for s in segs if s["t1"] >= cutoff]
    out = {"ok": True, "active": active, "source": source, "elapsed_s": round(elapsed, 2),
           "segments": segs, "partial": partial or "", "level_db": lvl}
    if reason:
        out["stop_reason"] = reason
    if err:
        out["error"] = err
    return out
