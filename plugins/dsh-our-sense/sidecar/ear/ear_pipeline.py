# -*- coding: utf-8 -*-
"""ear_pipeline.py - "侧耳" M4 处理阶段状态 (ear-sidecar)

GET /pipeline <- snapshot()
  StageTracker：线程安全的单例状态。analyze / ask / fetch / live 在真实执行点调用
  begin() / enter(key) / done(key) / error(msg) / finish()，snapshot() 返回：
  {ok, active, op, media_id, src, started_at, elapsed_s, percent, stages:[{key,label,model,state,elapsed_ms,detail}],
   error, finished_at}
  percent = (done 数 + 0.5 * running 数) / 阶段总数 * 100（阶段级进度，不是数据量进度）；
  完成后 active=false、percent=100（有 error 时停在该处：done/total*100）。
  无任务时：op=null, stages=[], percent=0。
"""
import threading
import time

# 真实执行顺序（ear_core.analyze 当前：probe -> decode -> vad -> asr -> dsp -> speaker -> events -> anchors -> merge）
ANALYZE_STAGES = [
    ("probe", "探测与读取媒体信息", "ffprobe"),
    ("decode", "解码 16k 单声道", "ffmpeg"),
    ("vad", "语音活动检测", "Silero VAD v5"),
    ("asr", "语音转写", "SenseVoice int8"),
    ("dsp", "声学特征", "numpy DSP"),
    ("speaker", "说话人聚类", "CAM++ 192d"),
    ("events", "声音事件", "CED-mini int8"),
    ("anchors", "锚点帧", "ffmpeg"),
    ("merge", "融合时间轴", "timeline.json"),
]
# ask 真实执行顺序：ear_llm.ask 先做内存准入/后端选路（gate），再切音频（cut）
ASK_STAGES = [
    ("gate", "内存准入检查", "Windows 内存"),
    ("cut", "切取窗口音频", "ffmpeg"),
    ("llm", "音频理解", "MiDashengLM 0.6B Q4"),
    ("parse", "解析回答", "—"),
]
DOWNLOAD_STAGE = ("download", "下载媒体", "yt-dlp / HTTP")
FETCH_STAGES = [DOWNLOAD_STAGE] + ANALYZE_STAGES
LIVE_STAGES = [
    ("capture", "采集音频", "soundcard (麦克风/系统回环)"),
    ("stream-asr", "流式识别", "streaming zipformer zh-int8"),
]

_lock = threading.Lock()
_seq = 0
_tl = threading.local()
_state = {
    "active": False,
    "op": None,
    "media_id": None,
    "src": None,
    "started_at": None,
    "finished_at": None,
    "stages": [],
    "error": None,
    "_token": None,
}


def begin(op, src=None, media_id=None, stages=None):
    """开始一个新 op（重置状态），返回本次任务的 token。
    后续调用带 token= 时，只有仍是同一个任务才生效——并行任务不会互相覆盖进度。"""
    global _seq
    now = time.time()
    with _lock:
        _seq += 1
        tok = _seq
        _state.update({
            "active": True, "op": op, "media_id": media_id, "src": src,
            "started_at": now, "finished_at": None, "error": None,
            "_token": tok,
            "stages": [{"key": k, "label": l, "model": m, "state": "pending",
                        "elapsed_ms": 0, "detail": "", "_t0": None} for (k, l, m) in (stages or [])],
        })
    _tl.token = tok
    return tok


def _eff(token):
    """显式 token 优先；否则用本线程 begin()/bind() 留下的 token；都没有 -> None（兼容旧调用）。"""
    if token is not None:
        return token
    return getattr(_tl, "token", None)


def bind(token):
    """把本线程绑定到某个任务的 token（用于从别的线程续写任务状态，如实时听收尾）。"""
    _tl.token = token


def unbind():
    try:
        delattr(_tl, "token")
    except AttributeError:
        pass


def current_token():
    """当前 active 任务的 token（无任务 / 已结束 -> None）。"""
    with _lock:
        return _state.get("_token") if _state["active"] else None


def set_media(media_id, token=None):
    with _lock:
        token = _eff(token)
        if token is not None and _state.get("_token") != token:
            return False
        if _state["active"]:
            _state["media_id"] = media_id
            return True
        return False


def enter(key, detail=None, token=None):
    """把当前 running 阶段收尾，并把 key 阶段置为 running。"""
    now = time.time()
    with _lock:
        token = _eff(token)
        if token is not None and _state.get("_token") != token:
            return False
        if not _state["active"]:
            return False
        for st in _state["stages"]:
            if st["state"] == "running" and st["key"] != key:
                if st["_t0"] is not None:
                    st["elapsed_ms"] = int((now - st["_t0"]) * 1000)
                st["state"] = "done"
                st["_t0"] = None
        for st in _state["stages"]:
            if st["key"] == key:
                st["state"] = "running"
                st["_t0"] = now
                st["elapsed_ms"] = 0
                if detail is not None:
                    st["detail"] = detail
                return True
        return False


def detail(key, text, token=None):
    with _lock:
        token = _eff(token)
        if token is not None and _state.get("_token") != token:
            return False
        if not _state["active"]:
            return False
        for st in _state["stages"]:
            if st["key"] == key:
                st["detail"] = text
                return True
    return False


def done(key=None, detail=None, token=None):
    """结束阶段（默认当前 running 的阶段）。"""
    now = time.time()
    with _lock:
        token = _eff(token)
        if token is not None and _state.get("_token") != token:
            return False
        if not _state["active"]:
            return False
        target = None
        if key is not None:
            for st in _state["stages"]:
                if st["key"] == key:
                    target = st
                    break
        else:
            for st in _state["stages"]:
                if st["state"] == "running":
                    target = st
                    break
        if target is None:
            return False
        if target["state"] == "running" and target["_t0"] is not None:
            target["elapsed_ms"] = int((now - target["_t0"]) * 1000)
        target["state"] = "done"
        target["_t0"] = None
        if detail is not None:
            target["detail"] = detail
        return True


def error(message, key=None, token=None):
    """出错：当前 running 阶段（或 key）标 error，active=False，记录 error 与 finished_at。"""
    now = time.time()
    with _lock:
        token = _eff(token)
        if token is not None and _state.get("_token") != token:
            return False
        if not _state["stages"]:
            _state["active"] = False
            _state["finished_at"] = now
            _state["error"] = str(message) if message else "error"
            return False
        target = None
        if key is not None:
            for st in _state["stages"]:
                if st["key"] == key:
                    target = st
                    break
        else:
            for st in _state["stages"]:
                if st["state"] == "running":
                    target = st
                    break
        if target is not None:
            if target["_t0"] is not None:
                target["elapsed_ms"] = int((now - target["_t0"]) * 1000)
            target["state"] = "error"
            target["_t0"] = None
            if message:
                target["detail"] = str(message)[:500]
        _state["active"] = False
        _state["finished_at"] = now
        _state["error"] = str(message) if message else "error"
        return True


def finish(token=None):
    """正常完成：当前 running 阶段标 done；仍 pending 的标 skipped；active=False、finished_at。"""
    now = time.time()
    with _lock:
        token = _eff(token)
        if token is not None and _state.get("_token") != token:
            return False
        if not _state["active"]:
            return False
        for st in _state["stages"]:
            if st["state"] == "running":
                if st["_t0"] is not None:
                    st["elapsed_ms"] = int((now - st["_t0"]) * 1000)
                st["state"] = "done"
                st["_t0"] = None
            elif st["state"] == "pending":
                st["state"] = "skipped"
        _state["active"] = False
        _state["finished_at"] = now
        _state["error"] = None
        return True


def snapshot():
    now = time.time()
    with _lock:
        stages = []
        done_cnt = 0
        run_cnt = 0
        for s in _state["stages"]:
            elapsed = s["elapsed_ms"]
            if s["state"] == "running" and s["_t0"] is not None:
                elapsed = int((now - s["_t0"]) * 1000)
            if s["state"] == "done":
                done_cnt += 1
            if s["state"] == "running":
                run_cnt += 1
            stages.append({"key": s["key"], "label": s["label"], "model": s["model"],
                           "state": s["state"], "elapsed_ms": int(elapsed), "detail": s["detail"]})
        total = len(_state["stages"])
        active = bool(_state["active"])
        err = _state["error"]
        started_at = _state["started_at"]
        finished_at = _state["finished_at"]
        out = {"ok": True, "active": active, "op": _state["op"], "media_id": _state["media_id"],
               "src": _state["src"], "started_at": started_at,
               "percent": 0.0, "stages": stages, "error": err, "finished_at": finished_at}
    if total <= 0:
        percent = 0.0
    elif (not active) and (not err):
        percent = 100.0
    else:
        percent = round((done_cnt + 0.5 * run_cnt) / total * 100.0, 1)
    out["percent"] = percent
    if active:
        elapsed_s = max(0.0, now - started_at) if started_at else 0.0
    else:
        elapsed_s = max(0.0, (finished_at - started_at)) if (started_at and finished_at) else 0.0
    out["elapsed_s"] = round(elapsed_s, 2)
    return out


def current_op(token=None):
    """当前 active 的 op（无任务 / 已结束 -> None）。"""
    with _lock:
        token = _eff(token)
        if token is not None and _state.get("_token") != token:
            return None
        return _state["op"] if _state["active"] else None


def reset():
    """测试/调试用：清回初始空状态。"""
    with _lock:
        _state.update({"active": False, "op": None, "media_id": None, "src": None,
                       "started_at": None, "finished_at": None, "stages": [], "error": None,
                       "_token": None})
