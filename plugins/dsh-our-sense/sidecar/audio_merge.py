# -*- coding: utf-8 -*-
"""audio_merge.py - 侧耳(dsh-our-ear) 音频 timeline 合流进 sense_timeline.tracks.audio

契约（方案 §3.1 / §3.3 / §4.6 / §7.3）：
  * 侧耳 timeline 的 t0/t1/t 是媒体时间：wav_time + audio_offset（audio_offset = a_start - fmt_start）。
  * sense_timeline 的媒体时间：t_media = pts - fmt_start；audio_offset_s = a_start - fmt_start。
  * 合流时以 sense_timeline 的 stream_meta / audio_offset_s 为准：
        shift = sense.audio_offset_s - ear.media.audio_offset
        t_media = ear_t + shift        （shift 一般为 0；不等时换算并写进 warnings + provenance）
    两边 fmt_start 来自同一 ffprobe 口径（媒体时间 = stream_pts - fmt_start），audio_offset 一致即同一时钟。
  * 只映射 5 个公开键：speech / vad / acoustics / events / speakers；
    侧耳其它字段（media/anchors/semantic/notes）不搬，任何私有字段（private/faces/expressions/facial_cues）剔除。
  * 侧耳离线 / 版本过旧 / 鉴权失败 / /analyze ok:false / 超时 / timeline 形状不对 →
    不合流：audio_track="missing" + warnings，不抛错、不伪造音频。
  * 每个合流条目补 evidence_kind + confidence（若侧耳条目未自带）：
        speech    → model_inference（ASR 模型输出），confidence 由 conf 分档，无 conf 则 unsure
        vad       → detector（VAD 检测器），confidence unsure（侧耳无分数）
        acoustics → measured（DSP 实测），confidence high
        events    → model_inference（CED 标签，raw score 保留在 top），confidence 由 top[0].score 分档
        speakers  → model_inference（匿名聚类，非身份），confidence unsure

公开接口：
  attach_ear_audio(timeline, src, out_dir=None, port=None, data_dir=None, timeout_s=None, enabled=None,
                   duration_s=None, on_progress=None, cancel_event=None) -> dict
  apply_audio(timeline, ear_timeline, *, ear_version=None, ear_media_id=None, ear_source="analyze_response") -> dict
  map_audio(ear_timeline, shift) -> (mapped, info)
  compute_time_shift(timeline, ear_timeline) -> (shift_s, info)
  ear_analyze(src, port=None, data_dir=None, timeout_s=None, duration_s=None, on_progress=None, cancel_event=None) -> dict
  mark_missing(timeline, code, message) -> dict
  analyze_audio_file(src, out_dir=None, port=None, data_dir=None, timeout_s=None, ...) -> dict
  try_analyze_audio_file(src, out_dir=None, port=None, data_dir=None, timeout_s=None, ...) -> dict
  find_ear_timeline_for_src(src, data_dir=None, duration_s=None) -> dict|None  （复用侧耳已落盘的 timeline.json）
  wait_ear_pipeline_for(src, ...) -> (outcome, snap)  （等侧耳正在跑的同一片源 analyze 结束，只等不重跑）

异步/自适应超时（规格 §6.3）：ear_analyze 在后台线程发 POST /analyze，主线程轮询侧耳 /pipeline 做
进度活跃心跳。默认超时 max(180, duration_s * 0.8)，连续 STALL_TIMEOUT_S 无进度才判 ERR_EAR_TIMEOUT；
显式 timeout_s / env SENSE_EAR_TIMEOUT_MS 仍作为硬上限（旧语义保留）。
"""
from __future__ import annotations

import json
import os
import socket
import threading
import time
import urllib.error
import urllib.request

import ear_client

AUDIO_TRACK_OK = "ok"
AUDIO_TRACK_MISSING = "missing"
AUDIO_KEYS = ("speech", "vad", "acoustics", "events", "speakers")
# sense_timeline.tracks.audio 键 ← 侧耳 timeline 键
EAR_KEY_MAP = {
    "speech": "speech",
    "vad": "vad_segments",
    "acoustics": "acoustics",
    "events": "events",
    "speakers": "speakers",
}
FORBIDDEN_KEYS = {"private", "faces", "expressions", "facial_cues"}
DEFAULT_TIMEOUT_S = 180.0          # 旧 90s 同步硬切废弃（规格 §6.3）；实际见 _plan_timeouts
MIN_TIMEOUT_S = 180.0              # 自适应下限
DURATION_TIMEOUT_FACTOR = 0.8      # 自适应：max(180, duration_s * 0.8)
STALL_TIMEOUT_S = 60.0             # 连续无进度心跳才判超时
POLL_INTERVAL_S = 1.0              # /pipeline 轮询间隔


class EarAudioError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = str(code or "ERR_EAR_ANALYZE_FAILED")
        self.message = str(message or "")


class EarCancelled(Exception):
    """协作式取消（cancel_event 置位）：不写 missing，调用方自己处理取消语义。"""


def _conf_label(score):
    """raw score → 离散 confidence 档（与 vision_proto._conf_label 同一口径）。"""
    if isinstance(score, bool) or not isinstance(score, (int, float)):
        return "unsure"
    s = float(score)
    if s >= 0.85:
        return "high"
    if s >= 0.60:
        return "medium"
    if s >= 0.40:
        return "low"
    return "unsure"


def _conf_for(field, item):
    if field == "speech":
        return _conf_label(item.get("conf")) if item.get("conf") is not None else "unsure"
    if field == "acoustics":
        return "high"
    if field == "events":
        top = item.get("top")
        if isinstance(top, list) and top and isinstance(top[0], (list, tuple)) and len(top[0]) >= 2:
            return _conf_label(top[0][1])
        return "unsure"
    return "unsure"


def _evidence_for(field):
    return {
        "speech": "model_inference",
        "vad": "detector",
        "acoustics": "measured",
        "events": "model_inference",
        "speakers": "model_inference",
    }.get(field, "model_inference")


def _strip_forbidden(obj):
    """递归剔除禁止字段（深拷贝）；非 dict/list 原样返回。"""
    if isinstance(obj, dict):
        return {k: _strip_forbidden(v) for k, v in obj.items() if k not in FORBIDDEN_KEYS}
    if isinstance(obj, list):
        return [_strip_forbidden(v) for v in obj]
    if isinstance(obj, tuple):
        return [_strip_forbidden(v) for v in obj]
    return obj


def _shift_time(value, shift):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return value
    return round(float(value) + shift, 3)


def _shift_item(item, shift, field):
    if not isinstance(item, dict):
        return None
    out = _strip_forbidden(dict(item))
    for k in ("t0", "t1", "t"):
        if k in out:
            out[k] = _shift_time(out[k], shift)
    if "evidence_kind" not in out:
        out["evidence_kind"] = _evidence_for(field)
    if "confidence" not in out:
        out["confidence"] = _conf_for(field, item)
    return out


def compute_time_shift(timeline, ear_timeline):
    """shift = sense.audio_offset_s - ear.media.audio_offset（秒）；两边同口径时 0。"""
    sm = timeline.get("stream_meta") if isinstance(timeline, dict) else None
    sm = sm if isinstance(sm, dict) else {}
    sense_off = timeline.get("audio_offset_s") if isinstance(timeline, dict) else None
    if sense_off is None:
        try:
            sense_off = float(sm.get("a_start_s") or 0.0) - float(sm.get("fmt_start_s") or 0.0)
        except (TypeError, ValueError):
            sense_off = 0.0
    try:
        sense_off = float(sense_off)
    except (TypeError, ValueError):
        sense_off = 0.0
    ear_media = ear_timeline.get("media") if isinstance(ear_timeline, dict) else None
    ear_media = ear_media if isinstance(ear_media, dict) else {}
    ear_off = ear_media.get("audio_offset")
    ear_off_missing = ear_off is None
    try:
        ear_off = float(ear_off) if ear_off is not None else 0.0
    except (TypeError, ValueError):
        ear_off_missing = True
        ear_off = 0.0
    shift = round(sense_off - ear_off, 3)
    info = {
        "sense_audio_offset_s": round(sense_off, 3),
        "ear_audio_offset_s": round(ear_off, 3),
        "ear_audio_offset_missing": ear_off_missing,
        "time_shift_s": shift,
        "time_basis": "t_media = stream_pts - fmt_start; ear t = wav_t + audio_offset; "
                      "shift = sense.audio_offset_s - ear.media.audio_offset; t_merged = ear_t + shift",
    }
    return shift, info


def map_audio(ear_timeline, shift):
    """侧耳 timeline → 五键 audio 轨条目；返回 (mapped, info)。"""
    if not isinstance(ear_timeline, dict):
        raise ValueError("ear timeline 不是 dict")
    mapped = {k: [] for k in AUDIO_KEYS}
    missing = []
    counts = {}
    for key in AUDIO_KEYS:
        ear_key = EAR_KEY_MAP[key]
        raw = ear_timeline.get(ear_key)
        if not isinstance(raw, list):
            missing.append(ear_key)
            raw = []
        lst = []
        for item in raw:
            it = _shift_item(item, float(shift), key)
            if it is not None:
                lst.append(it)
        mapped[key] = lst
        counts[key] = len(lst)
    info = {"counts": counts, "missing_ear_fields": missing, "shift_s": round(float(shift), 3)}
    return mapped, info


def apply_audio(timeline, ear_timeline, *, ear_version=None, ear_media_id=None,
                ear_source="analyze_response"):
    """纯函数（不联网）：把 ear_timeline 合流进 timeline（原地改），返回结果 dict。"""
    if not isinstance(timeline, dict):
        raise ValueError("timeline 不是 dict")
    shift, sh_info = compute_time_shift(timeline, ear_timeline)
    mapped, m_info = map_audio(ear_timeline, shift)
    tracks = timeline.get("tracks")
    if not isinstance(tracks, dict):
        tracks = {}
        timeline["tracks"] = tracks
    tracks["audio"] = mapped
    timeline["audio_track"] = AUDIO_TRACK_OK
    warnings = timeline.get("warnings")
    if not isinstance(warnings, list):
        warnings = []
    # 合流成功：清掉此前「音频未合流」的陈旧告警（否则会出现 audio_track=ok 却仍带 missing 警告）
    warnings = [x for x in warnings if not (
        isinstance(x, str) and x.startswith("audio_track:missing"))]
    timeline["warnings"] = warnings
    if abs(shift) > 0.0005:
        warnings.append(
            "audio_time_shift: 侧耳音频 offset 与 sense 不一致（sense audio_offset_s=%s, ear audio_offset=%s），"
            "已换算 t_merged = ear_t + %s s" % (
                sh_info["sense_audio_offset_s"], sh_info["ear_audio_offset_s"], shift))
    if sh_info.get("ear_audio_offset_missing"):
        warnings.append("ear_media.audio_offset 缺失：按 0 处理（audio_time_shift=%s s）" % shift)
    if m_info["missing_ear_fields"]:
        warnings.append("ear timeline 缺少字段（按空轨处理）: " + ", ".join(m_info["missing_ear_fields"]))
    prov = timeline.get("provenance")
    if not isinstance(prov, dict):
        prov = {}
        timeline["provenance"] = prov
    if ear_version:
        prov["audio_sidecar"] = "dsh-our-ear %s" % ear_version
    merge_info = {
        "ear_media_id": ear_media_id,
        "ear_audio_offset_s": sh_info["ear_audio_offset_s"],
        "sense_audio_offset_s": sh_info["sense_audio_offset_s"],
        "time_shift_s": shift,
        "time_basis": sh_info["time_basis"],
        "source": ear_source,
        "mapped_fields": m_info["counts"],
        "missing_ear_fields": m_info["missing_ear_fields"],
    }
    prov["audio_merge"] = merge_info
    return {
        "status": AUDIO_TRACK_OK,
        "ear_media_id": ear_media_id,
        "time_shift_s": shift,
        "warnings": list(warnings),
        "counts": m_info["counts"],
        "source": ear_source,
    }


def mark_missing(timeline, code, message):
    """合流失败/未启用：audio_track="missing" + warning；tracks.audio 保持空五键，不伪造。"""
    warning = "audio_track:missing（%s: %s）" % (code, message)
    if isinstance(timeline, dict):
        timeline["audio_track"] = AUDIO_TRACK_MISSING
        w = timeline.get("warnings")
        if not isinstance(w, list):
            w = []
            timeline["warnings"] = w
        w.append(warning)
        tracks = timeline.get("tracks")
        if not isinstance(tracks, dict):
            tracks = {}
            timeline["tracks"] = tracks
        aud = tracks.get("audio")
        if not isinstance(aud, dict):
            tracks["audio"] = {k: [] for k in AUDIO_KEYS}
        else:
            for k in AUDIO_KEYS:
                aud[k] = []
    return {"status": AUDIO_TRACK_MISSING, "code": code, "error": message, "warnings": [warning]}


def _http_json(url, method, body, token, timeout_s):
    headers = {"Accept": "application/json"}
    if token:
        headers["X-Ear-Token"] = token
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        raw = resp.read()
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception as e:
        raise EarAudioError("ERR_EAR_BAD_RESPONSE", "侧耳返回的不是合法 JSON：%s" % e)


def _plan_timeouts(timeout_s=None, duration_s=None):
    """返回 (total_s, hard, stall_s)。

    - timeout_s / env SENSE_EAR_TIMEOUT_MS 显式给 → 硬上限（旧语义，测试依赖）；
    - 否则按片长自适应 max(180, duration_s * 0.8)；hard=False 时靠进度心跳续命，
      连续 stall_s 无进度才判超时。
    """
    if timeout_s is not None:
        try:
            v = float(timeout_s)
        except (TypeError, ValueError):
            v = 0.0
        if v > 0:
            return max(0.05, v), True, 0.0
    raw = os.environ.get("SENSE_EAR_TIMEOUT_MS", "").strip()
    if raw:
        try:
            v = float(raw) / 1000.0
            if v > 0:
                return v, True, 0.0
        except ValueError:
            pass
    dur = 0.0
    if duration_s is not None:
        try:
            dur = float(duration_s)
        except (TypeError, ValueError):
            dur = 0.0
    total = max(MIN_TIMEOUT_S, dur * DURATION_TIMEOUT_FACTOR) if dur > 0 else MIN_TIMEOUT_S
    return total, False, STALL_TIMEOUT_S


def _timeout_s(timeout_s=None, duration_s=None):
    """兼容旧调用：返回总预算秒数（自适应见 _plan_timeouts）。"""
    return _plan_timeouts(timeout_s, duration_s)[0]


def _poll_ear_pipeline(port, token, timeout=1.5):
    """GET 侧耳 /pipeline → dict；端点不存在/旧版/不可达 → None（静默）。"""
    url = "http://127.0.0.1:%d/pipeline" % port
    try:
        obj = _http_json(url, "GET", None, token, timeout)
    except Exception:
        return None
    return obj if isinstance(obj, dict) else None


def _pipeline_activity(snap):
    """pipeline snapshot → (sig, active, stages)。

    sig 含 active/percent/各阶段 state+elapsed_ms+detail：running 阶段 elapsed_ms 增长也算
    活跃心跳（内核在跑）；stage 变化 / percent 变化同样算。
    """
    if not isinstance(snap, dict):
        return None, False, []
    stages = snap.get("stages") if isinstance(snap.get("stages"), list) else []
    active = bool(snap.get("active"))
    parts = []
    for s in stages:
        if isinstance(s, dict):
            try:
                el = int(s.get("elapsed_ms") or 0)
            except (TypeError, ValueError):
                el = 0
            parts.append((str(s.get("key") or ""), str(s.get("state") or ""), el,
                          str(s.get("detail") or "")))
    try:
        pct = float(snap.get("percent"))
    except (TypeError, ValueError):
        pct = None
    return (active, pct, tuple(parts)), active, stages


def _raise_post_error(err, ts, port):
    """把后台线程带回的请求异常分类成 EarAudioError（与旧同步实现同码同文案）。"""
    if isinstance(err, EarAudioError):
        raise err
    if isinstance(err, urllib.error.HTTPError):
        detail = ""
        try:
            body = json.loads(err.read().decode("utf-8", "replace"))
            if isinstance(body, dict):
                detail = str(body.get("error") or body.get("code") or "")
        except Exception:
            detail = ""
        if err.code == 401:
            raise EarAudioError("ERR_EAR_AUTH", "侧耳鉴权失败（X-Ear-Token 无效）")
        raise EarAudioError("ERR_EAR_ANALYZE_HTTP_%d" % err.code,
                            "侧耳 /analyze 返回 HTTP %d%s" % (
                                err.code, ("（%s）" % detail) if detail else ""))
    if isinstance(err, urllib.error.URLError):
        reason = getattr(err, "reason", None)
        if isinstance(reason, (TimeoutError, socket.timeout)):
            raise EarAudioError("ERR_EAR_TIMEOUT", "侧耳分析超时（%.0f s）；视觉结果照常返回，音频轨未合流" % ts)
        raise EarAudioError("ERR_EAR_OFFLINE", "连不上侧耳（127.0.0.1:%d）：%s" % (port, reason))
    if isinstance(err, (TimeoutError, socket.timeout)):
        raise EarAudioError("ERR_EAR_TIMEOUT", "侧耳分析超时（%.0f s）；视觉结果照常返回，音频轨未合流" % ts)
    if isinstance(err, OSError):
        raise EarAudioError("ERR_EAR_OFFLINE", "连侧耳出错（127.0.0.1:%d）：%s" % (port, err))
    raise EarAudioError("ERR_EAR_OFFLINE", "连侧耳出错（127.0.0.1:%d）：%s" % (port, err))


def ear_analyze(src, port=None, data_dir=None, timeout_s=None, duration_s=None,
                on_progress=None, cancel_event=None):
    """POST 侧耳 /analyze → 读回 ear timeline。

    实现：后台线程发 POST（长阻塞），主线程每 POLL_INTERVAL_S 轮询侧耳 /pipeline 做进度心跳，
    有活跃心跳就续命；默认按片长自适应 max(180, duration_s * 0.8)，连续 STALL_TIMEOUT_S
    无进度才判 ERR_EAR_TIMEOUT。显式 timeout_s / env SENSE_EAR_TIMEOUT_MS → 硬上限。
    cancel_event 置位 → 抛 EarCancelled。失败一律抛 EarAudioError(code, message)，不打印 token。
    """
    port = port if port is not None else ear_client.ear_port()
    data_dir = data_dir if data_dir is not None else ear_client.ear_data_dir()
    ts, hard, stall = _plan_timeouts(timeout_s, duration_s)
    chk = ear_client.check_ear(port=port, data_dir=data_dir)
    if not chk.get("ok"):
        raise EarAudioError(chk.get("code") or "ERR_EAR_OFFLINE", chk.get("error") or "侧耳不可用")
    token = ear_client.read_ear_token(data_dir)
    url = "http://127.0.0.1:%d/analyze" % port
    t0 = time.perf_counter()
    box = {}
    done = threading.Event()
    socket_timeout = max(1800.0, ts * 2.0)

    def _post():
        try:
            box["resp"] = _http_json(url, "POST", {"src": os.path.abspath(src)}, token, socket_timeout)
        except BaseException as e:  # noqa: BLE001 — 原样带回主线程再分类（含 HTTPError/URLError/超时）
            box["err"] = e
        finally:
            done.set()

    th = threading.Thread(target=_post, name="ear-analyze-http", daemon=True)
    th.start()
    last_activity = t0
    prev_sig = None
    timed_out = False
    while not done.is_set():
        if cancel_event is not None and cancel_event.is_set():
            raise EarCancelled()
        now = time.perf_counter()
        snap = _poll_ear_pipeline(port, token)
        if snap is not None and snap.get("ok"):
            sig, active, stages = _pipeline_activity(snap)
            if sig != prev_sig:
                prev_sig = sig
                pct = snap.get("percent")
                try:
                    pct = float(pct) if pct is not None else 0.0
                except (TypeError, ValueError):
                    pct = 0.0
                if active or pct > 0:
                    last_activity = now
                if on_progress is not None:
                    try:
                        on_progress({"pipeline": snap, "stages": stages, "active": active})
                    except Exception:  # 进度回调失败不影响合流
                        pass
        if hard:
            if now - t0 > ts:
                timed_out = True
                break
            wait_for = ts - (now - t0)
        else:
            if (now - t0 > ts) and (now - last_activity > stall):
                timed_out = True
                break
            if now - t0 < ts:
                wait_for = ts - (now - t0)
            else:
                wait_for = stall - (now - last_activity)
        if wait_for <= 0:
            wait_for = 0.02
        done.wait(min(POLL_INTERVAL_S, max(0.02, wait_for)))
    if timed_out:
        raise EarAudioError("ERR_EAR_TIMEOUT", "侧耳分析超时（%.0f s）；视觉结果照常返回，音频轨未合流" % ts)
    if cancel_event is not None and cancel_event.is_set():
        raise EarCancelled()
    err = box.get("err")
    if err is not None:
        _raise_post_error(err, ts, port)
    resp = box.get("resp")
    ear_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    if not isinstance(resp, dict):
        raise EarAudioError("ERR_EAR_BAD_RESPONSE", "侧耳 /analyze 返回的不是对象")
    if not resp.get("ok"):
        raise EarAudioError(str(resp.get("code") or "ERR_EAR_ANALYZE_FAILED"),
                            str(resp.get("error") or "侧耳 /analyze 返回 ok:false"))
    ear_id = resp.get("id")
    ear_version = chk.get("version")
    ear_tl = resp.get("timeline")
    source = "analyze_response"
    # 优先读 ear 数据根里落盘的 timeline.json（与响应同一份；读不到则用响应内嵌的 timeline）
    if isinstance(ear_id, str) and ear_id and not any(c in ear_id for c in "/\\.."):
        path = os.path.join(data_dir, "media", ear_id, "timeline.json")
        if os.path.isfile(path):
            try:
                with open(path, "r", encoding="utf-8") as f:
                    file_tl = json.load(f)
                if isinstance(file_tl, dict):
                    ear_tl = file_tl
                    source = "timeline_file:" + path
                    ear_version = ear_version or ((file_tl.get("media") or {}).get("version"))
            except Exception:
                pass
    if not isinstance(ear_tl, dict):
        raise EarAudioError("ERR_EAR_BAD_RESPONSE", "侧耳分析完成但没有可用的 timeline")
    return {
        "timeline": ear_tl,
        "ear_media_id": ear_id if isinstance(ear_id, str) else None,
        "ear_version": ear_version,
        "ear_ms": ear_ms,
        "source": source,
    }


def _norm_src(p):
    try:
        return os.path.normcase(os.path.abspath(str(p)))
    except Exception:
        return ""


def _same_src(a, b):
    if not a or not b:
        return False
    if _norm_src(a) == _norm_src(b):
        return True
    return os.path.basename(str(a)).lower() == os.path.basename(str(b)).lower()


def find_ear_timeline_for_src(src, data_dir=None, duration_s=None):
    """在 <ear_data>/media/*/timeline.json 找与同一片源匹配的最新侧耳时间轴（只读盘，不联网）。

    匹配：media.source_path 绝对路径一致；否则同文件名且 duration 差 <= 1.0s。
    返回 {"timeline", "ear_media_id", "ear_version", "source", "path"} 或 None。
    """
    base = data_dir if data_dir is not None else ear_client.ear_data_dir()
    media_root = os.path.join(base, "media")
    if not os.path.isdir(media_root):
        return None
    want = _norm_src(src)
    want_name = os.path.basename(str(src or "")).lower()
    cands = []
    try:
        names = os.listdir(media_root)
    except OSError:
        return None
    for name in names:
        d = os.path.join(media_root, name)
        if not os.path.isdir(d):
            continue
        tl_path = os.path.join(d, "timeline.json")
        if not os.path.isfile(tl_path):
            continue
        try:
            with open(tl_path, "r", encoding="utf-8") as f:
                tl = json.load(f)
        except Exception:
            continue
        if not isinstance(tl, dict):
            continue
        media = tl.get("media") if isinstance(tl.get("media"), dict) else {}
        sp = media.get("source_path")
        match = bool(sp and want and _norm_src(sp) == want)
        if not match:
            sn = str(media.get("source_name") or "").lower()
            if sn and sn == want_name:
                md = media.get("duration")
                try:
                    md = float(md)
                except (TypeError, ValueError):
                    md = None
                if md is not None and duration_s is not None:
                    try:
                        match = abs(md - float(duration_s)) <= 1.0
                    except (TypeError, ValueError):
                        match = False
        if not match:
            continue
        try:
            mtime = os.path.getmtime(tl_path)
        except OSError:
            mtime = 0.0
        cands.append((mtime, name, tl_path, tl))
    if not cands:
        return None
    cands.sort(key=lambda x: x[0], reverse=True)
    mtime, name, tl_path, tl = cands[0]
    ver = (tl.get("media") or {}).get("version") if isinstance(tl.get("media"), dict) else None
    return {
        "timeline": tl,
        "ear_media_id": name,
        "ear_version": ver if isinstance(ver, str) else None,
        "source": "timeline_file:" + tl_path,
        "path": tl_path,
    }


def wait_ear_pipeline_for(src, port=None, data_dir=None, duration_s=None,
                          on_progress=None, cancel_event=None, timeout_s=None):
    """等侧耳正在跑的同一片源 analyze 结束（只等，不重复提交）。

    返回 (outcome, snap)：outcome ∈ {"done","error","not_running","idle"}。
    超时抛 EarAudioError("ERR_EAR_TIMEOUT", ...)；取消抛 EarCancelled。
    """
    port = port if port is not None else ear_client.ear_port()
    data_dir = data_dir if data_dir is not None else ear_client.ear_data_dir()
    token = ear_client.read_ear_token(data_dir)
    ts, _hard, stall = _plan_timeouts(timeout_s, duration_s)
    start = last_activity = time.perf_counter()
    prev_sig = None
    matched = False
    while True:
        if cancel_event is not None and cancel_event.is_set():
            raise EarCancelled()
        snap = _poll_ear_pipeline(port, token)
        now = time.perf_counter()
        if snap is None:
            return ("not_running", None)
        active = bool(snap.get("active"))
        if active:
            if snap.get("op") != "analyze" or not _same_src(snap.get("src"), src):
                return ("not_running", snap)
            matched = True
            sig, _a, stages = _pipeline_activity(snap)
            if sig != prev_sig:
                prev_sig = sig
                last_activity = now
                if on_progress is not None:
                    try:
                        on_progress({"pipeline": snap, "stages": stages, "active": True})
                    except Exception:
                        pass
        else:
            if matched:
                return ("done" if not snap.get("error") else "error", snap)
            return ("idle", snap)
        if (now - start > ts) and (now - last_activity > stall):
            raise EarAudioError("ERR_EAR_TIMEOUT",
                                "等待侧耳现有音频分析超时（%.0f s；连续无进度）；音频轨未合流" % ts)
        time.sleep(POLL_INTERVAL_S)


def _persist(timeline, out_dir, result):
    os.makedirs(out_dir, exist_ok=True)
    tl_path = os.path.join(out_dir, "sense_timeline.json")
    tmp_path = tl_path + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(timeline, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, tl_path)
    bench_path = os.path.join(out_dir, "bench.json")
    if os.path.isfile(bench_path):
        try:
            with open(bench_path, "r", encoding="utf-8") as f:
                bench = json.load(f)
            if isinstance(bench, dict):
                bench["audio_merge"] = result
                stages = bench.get("stages_ms")
                if isinstance(stages, dict) and result.get("elapsed_ms") is not None:
                    stages["audio_merge"] = result["elapsed_ms"]
                with open(bench_path, "w", encoding="utf-8") as f:
                    json.dump(bench, f, ensure_ascii=False, indent=2)
        except Exception:
            pass


def attach_ear_audio(timeline, src, out_dir=None, port=None, data_dir=None,
                     timeout_s=None, enabled=None, duration_s=None, on_progress=None,
                     cancel_event=None):
    """视觉完成后调用：试侧耳音频合流，成功则写 tracks.audio + audio_track="ok"，
    失败/离线/超时/禁用 → audio_track="missing" + warnings；永不抛错。
    cancel_event 置位 → 抛 EarCancelled（协作式取消，不算 missing）。"""
    t_all = time.perf_counter()
    if enabled is None:
        raw = os.environ.get("SENSE_AUDIO_MERGE", "1").strip().lower()
        enabled = raw not in ("0", "false", "off", "no")
    if duration_s is None and isinstance(timeline, dict):
        duration_s = timeline.get("duration_s")
    if not enabled:
        result = mark_missing(timeline, "AUDIO_MERGE_DISABLED", "SENSE_AUDIO_MERGE 关闭，音频轨未合流")
    else:
        try:
            ear = ear_analyze(src, port=port, data_dir=data_dir, timeout_s=timeout_s,
                              duration_s=duration_s, on_progress=on_progress,
                              cancel_event=cancel_event)
        except EarCancelled:
            raise
        except EarAudioError as e:
            result = mark_missing(timeline, e.code, e.message)
        except Exception as e:
            result = mark_missing(timeline, "ERR_EAR_MERGE_FAILED", "%s: %s" % (type(e).__name__, e))
        else:
            try:
                result = apply_audio(timeline, ear["timeline"], ear_version=ear.get("ear_version"),
                                     ear_media_id=ear.get("ear_media_id"), ear_source=ear.get("source"))
                result["ear_ms"] = ear.get("ear_ms")
                result["ear_media_id"] = ear.get("ear_media_id")
                result["ear_version"] = ear.get("ear_version")
            except Exception as e:
                result = mark_missing(timeline, "ERR_EAR_MERGE_FAILED", "%s: %s" % (type(e).__name__, e))
    result["elapsed_ms"] = round((time.perf_counter() - t_all) * 1000.0, 1)
    if out_dir:
        try:
            _persist(timeline, out_dir, result)
        except Exception as e:
            w = timeline.get("warnings")
            if not isinstance(w, list):
                w = []
                timeline["warnings"] = w
            w.append("audio_merge_persist_failed: %s: %s" % (type(e).__name__, e))
    return result


# --------------------------------------------------------------------------- #
# 纯音频 helper（无视频文件：wav/mp3/m4a 等 ffmpeg 可解格式）
# --------------------------------------------------------------------------- #
PURE_AUDIO_EXTENSIONS = (".wav", ".mp3", ".m4a", ".flac", ".ogg", ".opus", ".aac", ".wma",
                         ".aif", ".aiff")


def analyze_audio_file(src, out_dir=None, port=None, data_dir=None, timeout_s=None,
                       duration_s=None, on_progress=None, cancel_event=None):
    """纯音频文件（无视频）→ 侧耳 /analyze → 可直接并入 tracks.audio 的五键映射。

    - 口径：纯音频视为「音视频同起点」——媒体时间 = 文件时间（audio_offset_s = 0）；
      侧耳条目的 t_media = ear_t - ear.media.audio_offset（纯音频两者通常都为 0）。
    - 返回 dict：ok / status / audio（五键 speech, vad, acoustics, events, speakers）/
      audio_track="ok" / counts / missing_ear_fields / ear_media_id / ear_version / ear_ms /
      source / ear_audio_offset_s / time_shift_s / time_basis / elapsed_ms。
    - 失败抛 EarAudioError(code, message)；不想处理异常用 try_analyze_audio_file。
    - out_dir 给了则原子写 <out_dir>/audio_track.json（写失败只记 persist_error，不抛）。
    """
    path = os.path.abspath(str(src))
    if not os.path.isfile(path):
        raise EarAudioError("ERR_AUDIO_NOT_FOUND", "音频文件不存在：%s" % path)
    t0 = time.perf_counter()
    ear = ear_analyze(path, port=port, data_dir=data_dir, timeout_s=timeout_s,
                      duration_s=duration_s, on_progress=on_progress, cancel_event=cancel_event)
    ear_tl = ear["timeline"]
    ear_media = ear_tl.get("media")
    if not isinstance(ear_media, dict):
        ear_media = {}
    try:
        ear_off = float(ear_media.get("audio_offset") or 0.0)
    except (TypeError, ValueError):
        ear_off = 0.0
    shift = 0.0 if abs(ear_off) < 1e-9 else round(-ear_off, 3)
    mapped, m_info = map_audio(ear_tl, shift)
    result = {
        "ok": True,
        "status": AUDIO_TRACK_OK,
        "src": path,
        "audio": mapped,
        "audio_track": AUDIO_TRACK_OK,
        "counts": m_info["counts"],
        "missing_ear_fields": m_info["missing_ear_fields"],
        "ear_media_id": ear.get("ear_media_id"),
        "ear_version": ear.get("ear_version"),
        "ear_ms": ear.get("ear_ms"),
        "ear_audio_offset_s": round(ear_off, 3),
        "time_shift_s": shift,
        "source": ear.get("source"),
        "time_basis": "pure audio: t_media = ear_t - ear.media.audio_offset (file start = 0); "
                      "audio_offset_s = 0",
        "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 1),
    }
    if out_dir:
        try:
            os.makedirs(out_dir, exist_ok=True)
            out_path = os.path.join(out_dir, "audio_track.json")
            tmp_path = out_path + ".tmp"
            with open(tmp_path, "w", encoding="utf-8") as f:
                json.dump(result, f, ensure_ascii=False, indent=2)
            os.replace(tmp_path, out_path)
            result["path"] = out_path
        except Exception as e:
            result["persist_error"] = "%s: %s" % (type(e).__name__, e)
    return result


def try_analyze_audio_file(src, out_dir=None, port=None, data_dir=None, timeout_s=None,
                           duration_s=None, on_progress=None, cancel_event=None):
    """analyze_audio_file 的不抛错包装：失败返回 ok=False + code/error + 空五键 audio +
    audio_track="missing"（形状与成功时一致，方便调用方统一处理）。"""
    t0 = time.perf_counter()
    try:
        res = analyze_audio_file(src, out_dir=out_dir, port=port, data_dir=data_dir,
                                 timeout_s=timeout_s, duration_s=duration_s,
                                 on_progress=on_progress, cancel_event=cancel_event)
    except EarCancelled:
        raise
    except EarAudioError as e:
        return {"ok": False, "status": AUDIO_TRACK_MISSING, "audio_track": AUDIO_TRACK_MISSING,
                "code": e.code, "error": e.message, "audio": {k: [] for k in AUDIO_KEYS},
                "src": os.path.abspath(str(src)),
                "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 1)}
    except Exception as e:
        return {"ok": False, "status": AUDIO_TRACK_MISSING, "audio_track": AUDIO_TRACK_MISSING,
                "code": "ERR_AUDIO_ANALYZE_FAILED", "error": "%s: %s" % (type(e).__name__, e),
                "audio": {k: [] for k in AUDIO_KEYS},
                "src": os.path.abspath(str(src)),
                "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 1)}
    res["ok"] = True
    return res
