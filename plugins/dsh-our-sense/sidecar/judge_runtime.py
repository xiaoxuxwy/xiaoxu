# -*- coding: utf-8 -*-
"""观听·见微 离线判断 / 因果运行时原型（P3 前置，纯模块）。

依据 docs/av-sense-design.md v0.9 §3.3 / §5 / §6（6.1/6.3/6.5）。
仅使用标准库，可 import 同目录 schema_gate（不改它）。不写盘、不联网、不改入参。

公开接口
--------
build_events(timeline: dict, objects: list | None = None) -> list[dict]
    从 tracks.audio（speech / vad / acoustics / events / speakers）与
    tracks.visual（shots / ocr / scenes / objects）抽事件节点；keyframes 不作事件。
    objects 显式给出（list）时覆盖 timeline 里的 objects；None 则用 timeline 的。
    事件字段：id / kind / t0 / t1 / subject / content / evidence / confidence /
    evidence_kind，另附 meta（标签、原始数值、文本等，供模板取用）。
    kind 取值：speech | vad | silence | acoustics | sound_event | speaker_segment |
    shot | ocr_change | scene_label | action。subject 保留上游 speaker id /
    track_id，缺省 null。silence 仅由 VAD 相邻段间隙 ≥ 0.8s 推导，VAD 为空不编造。
    事件 confidence 只给 low / medium（不宣称 high）；evidence_kind ∈
    measured / detector / model_inference。时间码统一取有限数值。

build_relations(events: list[dict]) -> dict
    生成候选边 {"links": [...], "downgraded_count": int, "gate_ok": bool}：
      - precedes：时间上相邻且间隔 ≤ 5s（只表先后，不表因果）；
      - co-occurs：时间重叠/同窗（容差 0.25s），不同 kind 之间；
      - responds：相邻 speech 轮次且 speaker 不同、间隔 ≤ 3s（保守规则）；
      - supports / contradicts：同窗（容差 ≤ 0.25s）OCR 文本与 speech 转写比对，
        相似 → supports（低置信）；明显不一致（相似度 < 0.35 且两段均 ≥ 4 字）
        → contradicts 候选（低置信，注明可能是不同来源/识别误差）；其余不建边；
      - likely_contributes：仅当 objects 动作轨迹与 sound_event / acoustics
        同窗（容差 0.25s）时产出，必带 ≥1 条 alternatives 与带数值时间码的
        evidence，confidence=low，evidence_kind=causal_hypothesis；整体过
        schema_gate.validate_relations（不满足即被降级为 co-occurs）。
    没有证据的边不建；events 中缺数值时间码或缺 id 的条目被跳过。

judge(question, timeline, *, template=None, t0=None, t1=None) -> dict
    生成离线判断卡（§6.1）并过 schema_gate.validate_judgment：
    {question, window, answer, claims, unsure, missing_evidence,
     reviewed_by_agent=False, caveat}。claims 每项含 claim / kind / modalities /
    evidence / confidence（只 low|medium）/ review，可选 alternatives。
    template 显式给 T1..T7（大小写不敏感，取前缀）优先；否则按问题关键词选模板：
      T1 摘要/时间线、T2 谁在何时说什么、T3 气氛/场面线索、T4 冲突/异常定位、
      T5 音画一致性、T6 因果假设、T7 自定义（沿用 T1 证据卡风格）。
    窗口默认全片 [0, duration_s]；t1 缺省取片长，t0 缺省取 0；t1 < t0 抛 ValueError。
    所有模板只写可观测线索（转写文本、OCR 文字、时间码、dB/读数、速度），
    不写真实情绪/说谎断言；没线索时 answer 以「证据不足」开头；unsure 非空时
    answer 以「拿不准」/「证据不足」开头。最后调 validate_judgment，若
    needs_rewrite 则套用 suggested_answer / 去禁用词 / 降级后复验；返回最终卡。

judge_with_gate(question, timeline, *, template=None, t0=None, t1=None) -> dict
    与 judge 同参同规则，返回 {"card": 最终卡, "gate": 最后一次 gate 报告,
    "template": 实际使用的模板编号}。
"""
from __future__ import annotations

import difflib
import math
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from schema_gate import validate_judgment, validate_relations  # noqa: E402

__all__ = ["build_events", "build_relations", "judge", "judge_with_gate"]

CAVEAT = ("离线规则判断（未经 Agent 复核）：只列可观测线索，非语义模型结论；"
          "相关不等于因果，请回看原声原画核对。")

PRECEDES_WINDOW_S = 5.0
CO_OCCUR_TOLERANCE_S = 0.25
SILENCE_MIN_GAP_S = 0.8
RESPOND_MAX_GAP_S = 3.0
TEXT_PAIR_GAP_S = 0.25

_ALLOWED_EK = ("measured", "detector", "model_inference",
               "cross_modal_inference", "causal_hypothesis")
_BANNED = ("说谎", "一定生气", "确诊", "必然导致", "绝对是")

_START_KEYS = ("t0", "start", "start_s", "begin", "begin_s", "t_start", "start_time")
_END_KEYS = ("t1", "end", "end_s", "finish", "end_time", "t_end")
_POINT_KEYS = ("t", "time", "timestamp", "ts")

SPEECH_KEYS = ("speech", "asr", "utterances", "transcript")
VAD_KEYS = ("vad", "speech_activity", "speech_segments")
ACOUSTIC_KEYS = ("acoustics", "acoustic")
EVENT_KEYS = ("events", "sound_events")
SPEAKER_KEYS = ("speakers", "speaker_segments")

ACOUSTIC_VALUE_KEYS = ("peak_db", "db_peak", "rms_db", "rms_dbfs", "lufs",
                       "loudness", "db", "rms", "peak", "energy")

_ABNORMAL_SOUND_HINTS = ("尖叫", "争吵", "吵架", "冲突", "拍桌", "打断",
                         "scream", "shout", "bang", "crash", "gunshot",
                         "explosion", "alarm")


# --------------------------------------------------------------------------- #
# 小工具
# --------------------------------------------------------------------------- #
def _num(value):
    """有限数值 -> float；bool / None / 非数字字符串 / 非有限 -> None。"""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        f = float(value)
    elif isinstance(value, str):
        s = value.strip()
        if not s:
            return None
        try:
            f = float(s)
        except ValueError:
            return None
    else:
        return None
    return f if math.isfinite(f) else None


def _r3(value):
    return round(float(value), 3)


def _norm_conf(value, default="low"):
    """置信离散化：high -> medium（离线封顶），unsure -> low；只吐 low|medium。"""
    if isinstance(value, str):
        s = value.strip().lower()
        if s == "high":
            return "medium"
        if s in ("medium", "low"):
            return s
        if s == "unsure":
            return "low"
    return default


def _conf_from_score(score):
    """数值置信 -> medium / low（不因高分数升 high）。"""
    v = _num(score)
    if v is None:
        return None
    return "medium" if v >= 0.6 else "low"


def _norm_ek(value, default="detector"):
    if isinstance(value, str) and value.strip() in _ALLOWED_EK:
        return value.strip()
    return default


def _first_num(item, keys):
    if not isinstance(item, dict):
        return None
    for k in keys:
        v = _num(item.get(k))
        if v is not None:
            return v
    return None


def _first_str(item, keys):
    if not isinstance(item, dict):
        return None
    for k in keys:
        v = item.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return None


def _first_label(item, keys):
    """取非空 str 或数字（转 str）当 subject / 标签。"""
    if not isinstance(item, dict):
        return None
    for k in keys:
        v = item.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return str(v)
    return None


def _span(item):
    """容错取 [t0, t1]（秒，3 位小数）。

    尝试 t0/t1、start/end、begin 等键；只有点 t 时 t0=t1；缺一端用另一端；
    t1 < t0 或无任何可用时间字段 -> None（跳过，不抛错）。
    """
    if not isinstance(item, dict):
        return None
    t0 = _first_num(item, _START_KEYS)
    t1 = _first_num(item, _END_KEYS)
    if t0 is None and t1 is None:
        t = _first_num(item, _POINT_KEYS)
        if t is None:
            return None
        return (_r3(t), _r3(t))
    if t0 is None:
        t0 = t1
    if t1 is None:
        t1 = t0
    if t1 < t0:
        return None
    return (_r3(t0), _r3(t1))


def _tracks(timeline):
    tl = timeline if isinstance(timeline, dict) else {}
    tr = tl.get("tracks")
    tr = tr if isinstance(tr, dict) else {}
    audio = tr.get("audio")
    audio = audio if isinstance(audio, dict) else {}
    visual = tr.get("visual")
    visual = visual if isinstance(visual, dict) else {}
    return audio, visual


def _list_in(d, keys):
    if not isinstance(d, dict):
        return []
    for k in keys:
        v = d.get(k)
        if isinstance(v, list):
            return v
    return []


def _short(text, n=48):
    s = "" if text is None else str(text)
    return s if len(s) <= n else s[:n] + "…"


def _norm_text(text):
    """文本归一化：小写，去掉空白/标点（只留字母数字与中文）。"""
    out = []
    for ch in str(text or "").lower():
        if ch.isalnum():
            out.append(ch)
    return "".join(out)


def _event_times(ev):
    """事件的 (t0, t1) 或 None。"""
    t0 = _num(ev.get("t0"))
    if t0 is None:
        return None
    t1 = _num(ev.get("t1"))
    if t1 is None or t1 < t0:
        t1 = t0
    return t0, t1


def _event_gap(a, b):
    """两个事件的区间间隙（0 = 重叠/相接）。"""
    ta = _event_times(a)
    tb = _event_times(b)
    if ta is None or tb is None:
        return None
    return max(0.0, max(ta[0], tb[0]) - min(ta[1], tb[1]))


# --------------------------------------------------------------------------- #
# 1. 事件抽取
# --------------------------------------------------------------------------- #
def _add_event(out, kind, t0, t1, subject, content, evidence, confidence,
               evidence_kind, meta=None):
    subject_out = subject if subject is None else str(subject)
    ev = {
        "id": "",
        "kind": kind,
        "t0": _r3(t0),
        "t1": _r3(t1),
        "subject": subject_out,
        "content": content if isinstance(content, str) else str(content),
        "evidence": evidence,
        "confidence": _norm_conf(confidence, "low"),
        "evidence_kind": _norm_ek(evidence_kind, "detector"),
    }
    if isinstance(meta, dict):
        ev["meta"] = meta
    out.append(ev)


def _bbox_center(bbox):
    if isinstance(bbox, dict):
        x = _num(bbox.get("x"))
        y = _num(bbox.get("y"))
        w = _num(bbox.get("w"))
        h = _num(bbox.get("h"))
    elif isinstance(bbox, (list, tuple)) and len(bbox) >= 4:
        x = _num(bbox[0])
        y = _num(bbox[1])
        w = _num(bbox[2])
        h = _num(bbox[3])
    else:
        return None
    if x is None or y is None or w is None or h is None:
        return None
    return (x + w / 2.0, y + h / 2.0)


def _speed_value(v):
    """从数值 / 字符串 / dict(vx,vy,speed_px_s) / list 里取速度（px/s）的最大值。"""
    if isinstance(v, bool) or v is None:
        return None
    if isinstance(v, (int, float)):
        f = float(v)
        return f if math.isfinite(f) else None
    if isinstance(v, str):
        return _num(v)
    if isinstance(v, dict):
        for k in ("speed_px_s", "speed", "max_speed_px_s", "speed_px"):
            n = _num(v.get(k))
            if n is not None:
                return n
        vx = _num(v.get("vx"))
        vy = _num(v.get("vy"))
        if vx is not None and vy is not None:
            return math.hypot(vx, vy)
        for k in ("velocity", "velocities"):
            s = _speed_value(v.get(k))
            if s is not None:
                return s
        return None
    if isinstance(v, (list, tuple)):
        best = None
        for it in v:
            s = _speed_value(it)
            if s is not None:
                best = s if best is None else max(best, s)
        return best
    return None


def _object_speed(obj, states):
    """物体最大速度：优先条目自带的 speed_px_s / velocity；否则由 states bbox 中心差算。"""
    best = None
    for k in ("speed_px_s", "max_speed_px_s", "speed", "velocity", "velocities"):
        s = _speed_value(obj.get(k))
        if s is not None:
            best = s if best is None else max(best, s)
    pts = []
    for st in states:
        if not isinstance(st, dict):
            continue
        t = _num(st.get("t"))
        c = _bbox_center(st.get("bbox"))
        if t is not None and c is not None:
            pts.append((t, c[0], c[1]))
    pts.sort()
    for (t1, x1, y1), (t2, x2, y2) in zip(pts, pts[1:]):
        dt = t2 - t1
        if dt <= 1e-6:
            continue
        v = math.hypot(x2 - x1, y2 - y1) / dt
        best = v if best is None else max(best, v)
    return best


def build_events(timeline: dict, objects: list | None = None) -> list[dict]:
    """抽事件节点；见模块 docstring。入参不被修改。"""
    audio, visual = _tracks(timeline)
    out: list[dict] = []

    # ---- speech：转写 ----
    for i, it in enumerate(_list_in(audio, SPEECH_KEYS)):
        if not isinstance(it, dict):
            continue
        sp = _span(it)
        if sp is None:
            continue
        text = _first_str(it, ("text", "transcript", "content", "sentence")) or ""
        subject = _first_label(it, ("speaker", "speaker_id", "spk", "speaker_label", "role"))
        conf = _norm_conf(it.get("confidence"), None)
        if conf is None:
            conf = _conf_from_score(_first_num(it, ("conf", "score"))) or ("medium" if text else "low")
        _add_event(
            out, "speech", sp[0], sp[1], subject,
            text if text else "（转写文本缺失）",
            [{"track": "audio.speech", "t0": sp[0], "t1": sp[1], "ref": i}],
            conf, it.get("evidence_kind") or "detector",
            meta={"text": text, "speaker": subject},
        )

    # ---- vad：语音活动段（另由间隙推导 silence）----
    vad_spans = []
    for i, it in enumerate(_list_in(audio, VAD_KEYS)):
        if not isinstance(it, dict):
            continue
        sp = _span(it)
        if sp is None:
            continue
        vad_spans.append((sp, i))
        _add_event(
            out, "vad", sp[0], sp[1], None,
            "语音活动（约 %.2fs）" % (sp[1] - sp[0]),
            [{"track": "audio.vad", "t0": sp[0], "t1": sp[1], "ref": i}],
            "medium", "detector",
        )
    vad_spans.sort(key=lambda x: (x[0][0], x[0][1]))
    for (a, _ia), (b, _ib) in zip(vad_spans, vad_spans[1:]):
        gap = b[0] - a[1]
        if gap >= SILENCE_MIN_GAP_S:
            _add_event(
                out, "silence", _r3(a[1]), _r3(b[0]), None,
                "VAD 间隙：约 %.2fs 无语音活动" % gap,
                [{"track": "audio.vad", "t0": _r3(a[1]), "t1": _r3(b[0]), "ref": "vad_gap"}],
                "low", "detector", meta={"gap_s": round(gap, 3)},
            )

    # ---- acoustics：声学读数 ----
    for i, it in enumerate(_list_in(audio, ACOUSTIC_KEYS)):
        if not isinstance(it, dict):
            continue
        sp = _span(it)
        if sp is None:
            continue
        vals = {}
        for k in ACOUSTIC_VALUE_KEYS:
            v = _num(it.get(k))
            if v is not None:
                vals[k] = v
        if vals:
            content = "声学读数 " + ", ".join("%s=%g" % (k, v) for k, v in vals.items())
            conf = _norm_conf(it.get("confidence"), "medium")
        else:
            content = "声学读数（无标量数值）"
            conf = "low"
        _add_event(
            out, "acoustics", sp[0], sp[1], None, content,
            [{"track": "audio.acoustics", "t0": sp[0], "t1": sp[1], "ref": i}],
            conf, it.get("evidence_kind") or "measured",
            meta={"values": vals},
        )

    # ---- sound events ----
    for i, it in enumerate(_list_in(audio, EVENT_KEYS)):
        if not isinstance(it, dict):
            continue
        sp = _span(it)
        if sp is None:
            continue
        label = _first_str(it, ("label", "type", "name", "cls", "class", "event", "kind"))
        if label is None:
            v = it.get("label")
            label = str(v) if v is not None else "未标注声音事件"
        conf = _norm_conf(it.get("confidence"), None)
        if conf is None:
            conf = _conf_from_score(_first_num(it, ("conf", "score"))) or "low"
        _add_event(
            out, "sound_event", sp[0], sp[1], None, "声音事件「%s」" % label,
            [{"track": "audio.events", "t0": sp[0], "t1": sp[1], "ref": i}],
            conf, it.get("evidence_kind") or "detector",
            meta={"label": label},
        )

    # ---- speakers：说话人区间 ----
    for i, it in enumerate(_list_in(audio, SPEAKER_KEYS)):
        if not isinstance(it, dict):
            continue
        sp = _span(it)
        if sp is None:
            continue
        label = _first_label(it, ("speaker", "speaker_id", "name", "label", "id")) or "未标注说话人"
        _add_event(
            out, "speaker_segment", sp[0], sp[1], label,
            "说话人区间：%s" % label,
            [{"track": "audio.speakers", "t0": sp[0], "t1": sp[1], "ref": i}],
            "medium", "detector", meta={"speaker": label},
        )

    # ---- shots：镜头区间 ----
    for i, it in enumerate(_list_in(visual, ("shots",))):
        if not isinstance(it, dict):
            continue
        sp = _span(it)
        if sp is None:
            continue
        score = _num(it.get("score"))
        content = "镜头 %d：%.2f–%.2fs" % (i + 1, sp[0], sp[1])
        meta = {"shot_index": i}
        if score is not None:
            content += "（score=%g）" % score
            meta["score"] = score
        _add_event(
            out, "shot", sp[0], sp[1], None, content,
            [{"track": "visual.shots", "t0": sp[0], "t1": sp[1], "ref": i}],
            "low", "detector", meta=meta,
        )

    # ---- ocr：画面文字 ----
    for i, it in enumerate(_list_in(visual, ("ocr",))):
        if not isinstance(it, dict):
            continue
        sp = _span(it)
        if sp is None:
            continue
        text = _first_str(it, ("text", "content", "value")) or ""
        conf = _norm_conf(it.get("confidence"), None)
        if conf is None:
            conf = _conf_from_score(_first_num(it, ("conf", "confidence_raw", "score"))) or ("medium" if text else "low")
        conf_raw = _num(it.get("conf"))
        _add_event(
            out, "ocr_change", sp[0], sp[1], None,
            "OCR 文字「%s」" % (_short(text, 120) if text else "（空）"),
            [{"track": "visual.ocr", "t0": sp[0], "t1": sp[1], "ref": i}],
            conf, it.get("evidence_kind") or "detector",
            meta={"text": text, "conf": conf_raw},
        )

    # ---- scenes：场景标签（可选，VLM 回填）----
    for i, it in enumerate(_list_in(visual, ("scenes",))):
        if not isinstance(it, dict):
            continue
        sp = _span(it)
        if sp is None:
            continue
        labels = it.get("labels")
        if isinstance(labels, list):
            lab = "、".join(str(x) for x in labels if x is not None)
        elif isinstance(labels, str):
            lab = labels.strip()
        else:
            lab = ""
        if not lab:
            lab = _first_str(it, ("text", "label", "name")) or "未标注标签"
        _add_event(
            out, "scene_label", sp[0], sp[1], None, "场景标签：%s" % lab,
            [{"track": "visual.scenes", "t0": sp[0], "t1": sp[1], "ref": i}],
            "low", "model_inference", meta={"labels": labels},
        )

    # ---- objects：通用物体轨迹 -> action 事件 ----
    if isinstance(objects, list):
        objs = objects
    else:
        objs = _list_in(visual, ("objects",))
    for i, obj in enumerate(objs):
        if not isinstance(obj, dict):
            continue
        states = obj.get("states") if isinstance(obj.get("states"), list) else []
        sp = _span(obj)
        if sp is None:
            ts = []
            for st in states:
                if not isinstance(st, dict):
                    continue
                t = _num(st.get("t"))
                if t is not None:
                    ts.append(t)
            if not ts:
                continue
            sp = (_r3(min(ts)), _r3(max(ts)))
        track_id = _first_label(obj, ("track_id", "id"))
        cls = _first_str(obj, ("cls", "class", "label", "name")) or "物体"
        state = _first_str(obj, ("state",))
        if state is None:
            for st in states:
                if isinstance(st, dict) and _first_str(st, ("state",)):
                    state = _first_str(st, ("state",))
                    break
        state = state or "未标注"
        speed = _object_speed(obj, states)
        content = "物体轨迹 %s（%s）出现，状态 %s" % (cls, track_id or "无id", state)
        if speed is not None:
            content += "；最大位移速度约 %.0f px/s" % speed
        conf = "low" if state in ("unclear", "weak") else "medium"
        _add_event(
            out, "action", sp[0], sp[1], track_id, content,
            [{"track": "visual.objects", "t0": sp[0], "t1": sp[1], "ref": track_id if track_id is not None else i}],
            conf, obj.get("evidence_kind") or "detector",
            meta={"cls": cls, "track_id": track_id, "state": state,
                  "speed_px_s": speed, "states_count": len(states)},
        )

    out.sort(key=lambda e: (e["t0"], e["t1"], e["kind"], str(e.get("subject"))))
    for idx, e in enumerate(out, start=1):
        e["id"] = "e%d" % idx
    return out


# --------------------------------------------------------------------------- #
# 2. 候选关系
# --------------------------------------------------------------------------- #
def _claim_evidence(ev):
    """事件 -> claim 证据（[{t0,t1,track,ref}]，ref=事件 id，必带数值时间码）。"""
    et = _event_times(ev) or (0.0, 0.0)
    out = []
    evd = ev.get("evidence")
    if isinstance(evd, list):
        for it in evd:
            if not isinstance(it, dict):
                continue
            t0 = _num(it.get("t0"))
            t1 = _num(it.get("t1"))
            if t0 is None and t1 is None:
                t = _num(it.get("t"))
                if t is not None:
                    t0 = t1 = t
            if t0 is None:
                t0 = et[0]
            if t1 is None:
                t1 = t0
            track = it.get("track")
            out.append({
                "t0": _r3(t0), "t1": _r3(t1),
                "track": track if isinstance(track, str) and track.strip() else "unknown",
                "ref": ev.get("id"),
            })
    if not out:
        out.append({"t0": _r3(et[0]), "t1": _r3(et[1]), "track": "unknown", "ref": ev.get("id")})
    return out


def _pair_evidence(a, b):
    """两个事件合并成一条关系的证据（带数值时间码，ref=事件 id）。"""
    out = []
    for e in (a, b):
        evd = e.get("evidence")
        et = _event_times(e) or (0.0, 0.0)
        got = False
        if isinstance(evd, list):
            for it in evd:
                if not isinstance(it, dict):
                    continue
                t0 = _num(it.get("t0"))
                t1 = _num(it.get("t1"))
                if t0 is None and t1 is None:
                    t = _num(it.get("t"))
                    if t is not None:
                        t0 = t1 = t
                if t0 is None:
                    t0 = et[0]
                if t1 is None:
                    t1 = t0
                track = it.get("track")
                out.append({"t0": _r3(t0), "t1": _r3(t1),
                            "track": track if isinstance(track, str) and track.strip() else "unknown",
                            "ref": e.get("id")})
                got = True
        if not got:
            out.append({"t0": _r3(et[0]), "t1": _r3(et[1]), "track": "unknown", "ref": e.get("id")})
    return out


def _kind_modality(kind):
    return "audio" if kind in ("speech", "vad", "acoustics", "sound_event",
                               "silence", "speaker_segment") else "visual"


def build_relations(events: list[dict]) -> dict:
    """由事件节点生成候选边并经 validate_relations；见模块 docstring。入参不被修改。"""
    evs = []
    for e in (events or []):
        if not isinstance(e, dict):
            continue
        eid = e.get("id")
        if eid is None or isinstance(eid, bool):
            continue
        if isinstance(eid, str) and not eid.strip():
            continue
        if _event_times(e) is None:
            continue
        evs.append(e)
    evs.sort(key=lambda e: (_event_times(e)[0], _event_times(e)[1]))

    links = []
    seen = set()

    def add_link(a, b, relation, rationale, evidence, confidence, evidence_kind, alternatives=None):
        key = (str(a.get("id")), str(b.get("id")), relation)
        if key in seen:
            return
        seen.add(key)
        link = {
            "from": a.get("id"),
            "to": b.get("id"),
            "relation": relation,
            "rationale": rationale,
            "evidence": evidence,
            "confidence": _norm_conf(confidence, "low"),
            "evidence_kind": _norm_ek(evidence_kind, "detector"),
        }
        if alternatives:
            link["alternatives"] = list(alternatives)
        links.append(link)

    # ---- precedes：每个事件之后最近的至多 2 个事件，间隔 ≤ 5s ----
    for i, a in enumerate(evs):
        a0, a1 = _event_times(a)
        later = []
        for b in evs[i + 1:]:
            b0, b1 = _event_times(b)
            if b0 < a1:
                continue
            later.append(b)
        later.sort(key=lambda e: _event_times(e)[0])
        for b in later[:2]:
            b0, b1 = _event_times(b)
            gap = b0 - a1
            if gap > PRECEDES_WINDOW_S:
                continue
            if a.get("kind") == "acoustics" and b.get("kind") == "acoustics":
                continue
            add_link(
                a, b, "precedes",
                "%s 结束于 %.2fs，%s 开始于 %.2fs，间隔 %.2fs（仅时间先后，不代表因果）"
                % (a.get("id"), a1, b.get("id"), b0, gap),
                _pair_evidence(a, b), "low", "detector",
            )

    # ---- co-occurs：不同 kind 且时间重叠/同窗（容差 0.25s）；每个事件最多 4 条 ----
    for i, a in enumerate(evs):
        cnt = 0
        for b in evs:
            if b is a:
                continue
            if a.get("kind") == b.get("kind"):
                continue
            gap = _event_gap(a, b)
            if gap is None or gap > CO_OCCUR_TOLERANCE_S:
                continue
            a_mod, b_mod = _kind_modality(a.get("kind")), _kind_modality(b.get("kind"))
            ek = "cross_modal_inference" if a_mod != b_mod else "detector"
            add_link(
                a, b, "co-occurs",
                "%s（%s）与 %s（%s）时间重叠/同窗（gap %.2fs）"
                % (a.get("id"), a.get("kind"), b.get("id"), b.get("kind"), gap),
                _pair_evidence(a, b), "low", ek,
            )
            cnt += 1
            if cnt >= 4:
                break

    # ---- responds：相邻 speech 且 speaker 不同、间隔 ≤ 3s ----
    speeches = [e for e in evs if e.get("kind") == "speech"]
    for i, a in enumerate(speeches):
        a_sub = a.get("subject")
        if not a_sub:
            continue
        a0, a1 = _event_times(a)
        for b in speeches[i + 1:]:
            b_sub = b.get("subject")
            if not b_sub or b_sub == a_sub:
                continue
            b0, b1 = _event_times(b)
            if b0 < a0:
                continue
            gap = b0 - a1
            if gap <= RESPOND_MAX_GAP_S and gap >= -0.5:
                add_link(
                    a, b, "responds",
                    "%s（%s）结束于 %.2fs，%s（%s）在 %.2fs 开始，间隔 %.2fs（可能为回应轮次，规则启发式）"
                    % (a.get("id"), a_sub, a1, b.get("id"), b_sub, b0, gap),
                    _pair_evidence(a, b), "low", "detector",
                )
            break

    # ---- supports / contradicts：同窗 OCR 文本与转写比对（低置信）----
    ocrs = [e for e in evs if e.get("kind") == "ocr_change"]
    text_links = 0
    for s in speeches:
        if text_links >= 8:
            break
        st = _norm_text((s.get("meta") or {}).get("text") or s.get("content"))
        if len(st) < 2:
            continue
        for o in ocrs:
            if text_links >= 8:
                break
            gap = _event_gap(s, o)
            if gap is None or gap > TEXT_PAIR_GAP_S:
                continue
            ot = _norm_text((o.get("meta") or {}).get("text") or o.get("content"))
            if len(ot) < 2:
                continue
            sim = difflib.SequenceMatcher(None, st, ot).ratio()
            contained = (len(st) >= 4 and st in ot) or (len(ot) >= 4 and ot in st)
            if sim >= 0.6 or contained:
                add_link(
                    s, o, "supports",
                    "同窗 OCR 文字与转写相似（相似度 %.2f）；可作互证线索，但两者都受检测/识别误差影响" % sim,
                    _pair_evidence(s, o), "low", "cross_modal_inference",
                )
                text_links += 1
            elif sim < 0.35 and len(st) >= 4 and len(ot) >= 4:
                add_link(
                    s, o, "contradicts",
                    "同窗 OCR 文字与转写内容差异较大（相似度 %.2f）；可能是不同来源文字或识别误差，仅作低置信并存提示，不能据此判定矛盾" % sim,
                    _pair_evidence(s, o), "low", "cross_modal_inference",
                    alternatives=[
                        "OCR 识别误差或断行导致文本不全",
                        "转写错字/漏字",
                        "画面文字与语音本就是不同内容（如屏幕标题 vs 讲解）",
                    ],
                )
                text_links += 1

    # ---- likely_contributes：物体动作轨迹 与 声音事件/声学读数 同窗 ----
    actions = [e for e in evs if e.get("kind") == "action"]
    sounds = [e for e in evs if e.get("kind") in ("sound_event", "acoustics")]
    for act in actions:
        cands = []
        for snd in sounds:
            gap = _event_gap(act, snd)
            if gap is None or gap > CO_OCCUR_TOLERANCE_S:
                continue
            t0a, t1a = _event_times(act)
            t0s, t1s = _event_times(snd)
            pr = 0 if snd.get("kind") == "sound_event" else 1
            cands.append((pr, gap, t0s, t1s, snd))
        if not cands:
            continue
        cands.sort(key=lambda x: (x[0], x[1], x[2]))
        _pr, gap, t0s, t1s, snd = cands[0]
        t0a, t1a = _event_times(act)
        ov0 = max(t0a, t0s)
        ov1 = min(t1a, t1s)
        sound_word = "声音事件" if snd.get("kind") == "sound_event" else "声学读数"
        add_link(
            act, snd, "likely_contributes",
            "物体轨迹「%s」（%s）与%s在 %.2fs–%.2fs 同窗（gap %.2fs），线索指向可能相关（相关不等于因果）"
            % ((act.get("meta") or {}).get("cls") or "物体",
               (act.get("meta") or {}).get("track_id") or act.get("subject") or "无id",
               sound_word, ov0, max(ov0, ov1), gap),
            _pair_evidence(act, snd), "low", "causal_hypothesis",
            alternatives=[
                "同窗只是时间上重合，也可能由共同环境或其他未观测因素引起",
                "物体轨迹或声音检测本身可能有误（检测/跟踪误差）",
            ],
        )

    res = validate_relations({"links": links})
    return {
        "links": res["relations"]["links"],
        "downgraded_count": res["downgraded_count"],
        "gate_ok": res["ok"],
    }


# --------------------------------------------------------------------------- #
# 3. 判断卡模板（离线规则）
# --------------------------------------------------------------------------- #
def _describe_event(ev):
    """把事件写成一句可观测线索（不含情绪/动机断言）。"""
    et = _event_times(ev) or (0.0, 0.0)
    prefix = "%.2fs" % et[0] if et[0] == et[1] else "%.2f–%.2fs" % et
    kind = ev.get("kind")
    content = ev.get("content") or ""
    if kind == "speech":
        subj = ev.get("subject") or "说话人未标注"
        return "%s %s 说「%s」" % (prefix, subj, _short(content, 60))
    if kind == "ocr_change":
        return "%s %s" % (prefix, _short(content, 80))
    return "%s %s" % (prefix, _short(content, 80))


def _event_claim(ev, *, claim=None, confidence=None, kind=None,
                 modalities=None, alternatives=None):
    """由一个事件生成 claim（confidence 只 low|medium）。"""
    text = claim if isinstance(claim, str) and claim.strip() else _describe_event(ev)
    conf = _norm_conf(confidence if confidence is not None else ev.get("confidence"), "low")
    ek = kind if isinstance(kind, str) and kind in _ALLOWED_EK else _norm_ek(ev.get("evidence_kind"), "detector")
    mods = modalities if isinstance(modalities, list) and modalities else [_kind_modality(ev.get("kind"))]
    c = {
        "claim": text,
        "kind": ek,
        "modalities": list(mods),
        "evidence": _claim_evidence(ev),
        "confidence": conf,
    }
    if isinstance(alternatives, list) and alternatives:
        c["alternatives"] = list(alternatives)
    return c


def _event_strength(ev):
    """声学事件强度代表值（优先 dB 类键；无则线性类；无则 None）。"""
    meta = ev.get("meta") if isinstance(ev.get("meta"), dict) else {}
    vals = meta.get("values") if isinstance(meta.get("values"), dict) else {}
    for group in (("peak_db", "db_peak", "rms_db", "rms_dbfs", "lufs", "loudness", "db"),
                  ("peak", "rms", "energy")):
        for k in group:
            v = _num(vals.get(k))
            if v is not None:
                return v
    return None


def _sorted_by_strength(evs):
    return sorted(
        evs,
        key=lambda e: (_event_strength(e) is not None,
                       _event_strength(e) if _event_strength(e) is not None else 0.0),
        reverse=True,
    )


def _template_t1(question, window, events, keyframes):
    """T1 摘要/时间线：每个关键事件一条 claim，最多 8 条。"""
    key_kinds = ("speech", "sound_event", "action", "ocr_change",
                 "silence", "speaker_segment", "scene_label")
    picked = [e for e in events if e.get("kind") in key_kinds][:8]
    if not picked:
        picked = _sorted_by_strength([e for e in events if e.get("kind") == "acoustics"])[:3]
    if not picked:
        shots = [e for e in events if e.get("kind") == "shot"]
        if shots:
            return (
                "证据不足：窗口内只检出 %d 个镜头区间，没有语音、声音事件或文字线索，无法概述内容。" % len(shots),
                [], ["窗口内缺少可用于概述的事件线索"],
                ["缺少 speech / 声音事件 / OCR / 物体轨迹等事件线索"],
            )
        return (
            "证据不足：窗口内没有可用的事件线索。",
            [], ["窗口内没有可用的事件线索"],
            ["窗口内缺少 speech / vad / 声学 / OCR / objects 等条目"],
        )
    claims = [_event_claim(e) for e in picked]
    ans = "窗口 %.2f–%.2fs 内可观测线索：" % (window[0], window[1])
    ans += "；".join(c["claim"] for c in claims[:5])
    if len(picked) > 5:
        ans += "（另有 %d 条，共 %d 条）" % (len(picked) - 5, len(picked))
    ans += "。离线规则摘要，仅供参考。"
    missing = []
    if not any(e.get("kind") == "speech" for e in events):
        missing.append("窗口内没有语音转写条目")
    if not any(e.get("kind") == "ocr_change" for e in events):
        missing.append("窗口内没有 OCR 文字条目")
    return ans, claims, [], missing


def _template_t2(question, window, events, keyframes):
    """T2 谁在何时说什么：列出 speech 条目（问题里提到某 speaker 时只答该 speaker）。"""
    speeches = sorted([e for e in events if e.get("kind") == "speech"],
                      key=lambda e: (_event_times(e) or (0.0, 0.0))[0])
    if not speeches:
        return (
            "证据不足：窗口内没有语音转写条目，无法回答谁在何时说什么。",
            [], ["窗口内没有语音转写"],
            ["缺少 speech 条目（转写 + 说话人标注）"],
        )
    q = question if isinstance(question, str) else ""
    hit = []
    for e in speeches:
        sub = e.get("subject")
        if not sub or not isinstance(sub, str):
            continue
        tail = sub.split("_")[-1]
        if sub in q or (tail and len(tail) >= 1 and tail in q):
            hit.append(e)
    picked = (hit or speeches)[:8]
    claims = [_event_claim(e) for e in picked]
    ans = "转写记录：" + "；".join(c["claim"] for c in claims[:6]) + "。"
    if len(picked) > 6:
        ans += "（另有 %d 条）" % (len(picked) - 6)
    ans += "检测器转写，离线未经复核。"
    missing = []
    if any(not e.get("subject") for e in picked):
        missing.append("部分语音条目未标注说话人")
    return ans, claims, [], missing


def _template_t3(question, window, events, keyframes):
    """T3 气氛/场面线索：只列声学读数、声音事件标签、沉默间隙、物体速度；不判真实情绪。"""
    claims = []
    for e in _sorted_by_strength([e for e in events if e.get("kind") == "acoustics"])[:2]:
        claims.append(_event_claim(e))
    for e in [e for e in events if e.get("kind") == "sound_event"][:2]:
        claims.append(_event_claim(e))
    for e in [e for e in events if e.get("kind") == "silence"][:2]:
        claims.append(_event_claim(e))
    acts = sorted(
        [e for e in events if e.get("kind") == "action"],
        key=lambda e: ((e.get("meta") or {}).get("speed_px_s") is not None,
                       (e.get("meta") or {}).get("speed_px_s") or 0.0),
        reverse=True,
    )[:1]
    for e in acts:
        claims.append(_event_claim(e))
    if not claims:
        return (
            "证据不足：窗口内没有声学读数、声音事件、沉默间隙或物体速度等可观测线索。",
            [], ["窗口内没有可用于气氛线索的观测"],
            ["缺少 acoustics / sound_event / silence / objects 条目"],
        )
    ans = "可观测线索：" + "；".join(c["claim"] for c in claims[:4])
    ans += "。未据此判断真实情绪，仅供参考。"
    missing = []
    if not any(e.get("kind") == "speech" for e in events):
        missing.append("窗口内没有语音转写，语气线索不全")
    return ans, claims, [], missing


def _template_t4(question, window, events, keyframes):
    """T4 冲突/异常定位：发言交接、声学峰值、异常声音标签、沉默间隙。"""
    claims = []
    speeches = sorted([e for e in events if e.get("kind") == "speech"],
                      key=lambda e: (_event_times(e) or (0.0, 0.0))[0])
    # 1) 不同说话人快速交接
    turn_claims = []
    for a, b in zip(speeches, speeches[1:]):
        sa, sb = a.get("subject"), b.get("subject")
        if not sa or not sb or sa == sb:
            continue
        ta = _event_times(a)
        tb = _event_times(b)
        gap = tb[0] - ta[1]
        if -0.5 <= gap <= 1.5:
            turn_claims.append({
                "claim": "%.2f–%.2fs 两位说话人 %s 与 %s 先后/交叠发言（间隔 %.2fs）"
                         % (ta[0], tb[0], sa, sb, max(gap, 0.0)),
                "kind": "detector",
                "modalities": ["audio"],
                "evidence": _claim_evidence(a) + _claim_evidence(b),
                "confidence": "medium",
            })
            if len(turn_claims) >= 3:
                break
    claims.extend(turn_claims)
    # 2) 声学峰值（取最强一条）
    ac = _sorted_by_strength([e for e in events if e.get("kind") == "acoustics"])
    for e in ac[:1]:
        if _event_strength(e) is None:
            continue
        claims.append(_event_claim(e, kind="measured", modalities=["audio"], confidence="medium"))
    # 3) 异常声音标签（规则关键词）
    se_claims = []
    for e in [e for e in events if e.get("kind") == "sound_event"]:
        label = str((e.get("meta") or {}).get("label") or e.get("content") or "")
        lab_low = label.lower()
        if any(h in label or h in lab_low for h in _ABNORMAL_SOUND_HINTS):
            se_claims.append(_event_claim(e, confidence="low"))
            if len(se_claims) >= 2:
                break
    claims.extend(se_claims)
    # 4) 沉默间隙
    for e in [e for e in events if e.get("kind") == "silence"][:2]:
        claims.append(_event_claim(e, confidence="low"))
    if not claims:
        return (
            "证据不足：未检出明确的冲突/异常线索（没有不同说话人快速交接、没有异常声音标签、"
            "没有突变声学读数或 VAD 沉默间隙）。",
            [], ["窗口内没有可定位的冲突/异常线索"],
            ["缺少可定位的发言交接 / 声学突变 / 异常声音标签 / 沉默间隙"],
        )
    claims.sort(key=lambda c: ((c.get("evidence") or [{}])[0].get("t0") or 0.0))
    ans = "可观测线索（可能相关的冲突/异常候选，仅供参考，是否冲突需回看原声原画）："
    ans += "；".join(c["claim"] for c in claims[:4]) + "。"
    missing = []
    if not speeches:
        missing.append("窗口内没有语音转写，无法核对发言内容")
    if not any(e.get("kind") == "acoustics" for e in events):
        missing.append("窗口内没有声学读数，能量突变未测")
    return ans, claims, [], missing


def _template_t5(question, window, events, keyframes):
    """T5 音画一致性（文字层）：同窗 OCR 文字与语音转写比对，只给相似度线索。"""
    ocrs = [e for e in events if e.get("kind") == "ocr_change"]
    speeches = [e for e in events if e.get("kind") == "speech"]
    if not ocrs or not speeches:
        missing = []
        if not ocrs:
            missing.append("窗口内没有 OCR 文字条目")
        if not speeches:
            missing.append("窗口内没有语音转写条目")
        return (
            "证据不足：音画一致性需要同时有画面文字（OCR）与语音转写可对照，本窗口缺少其一。",
            [], ["缺少可对照的 OCR 与转写"],
            missing or ["缺少可对照的文本"],
        )
    pairs = []
    for o in ocrs:
        for s in speeches:
            gap = _event_gap(o, s)
            if gap is not None and gap <= TEXT_PAIR_GAP_S:
                pairs.append((gap, o, s))
    pairs.sort(key=lambda x: (x[0], _event_times(x[1])[0]))
    if not pairs:
        return (
            "证据不足：OCR 与语音转写在本窗口内没有时间邻近的条目，无法对照。",
            [], ["OCR 与转写没有时间邻近的条目"],
            ["缺少时间重叠（容差 ≤ %.2fs）的 OCR 与转写对" % TEXT_PAIR_GAP_S],
        )
    claims = []
    unsure = []
    n_sim = n_diff = n_mid = 0
    for _gap, o, s in pairs[:5]:
        so = str((o.get("meta") or {}).get("text") or o.get("content") or "")
        ss = str((s.get("meta") or {}).get("text") or s.get("content") or "")
        no, ns = _norm_text(so), _norm_text(ss)
        if len(no) < 2 or len(ns) < 2:
            continue
        sim = difflib.SequenceMatcher(None, no, ns).ratio()
        contained = (len(no) >= 4 and no in ns) or (len(ns) >= 4 and ns in no)
        to = _event_times(o)
        ts = _event_times(s)
        span0, span1 = min(to[0], ts[0]), max(to[1], ts[1])
        evd = _claim_evidence(o) + _claim_evidence(s)
        if contained or sim >= 0.6:
            n_sim += 1
            claims.append({
                "claim": "%.2f–%.2fs OCR 文字与转写相似（相似度 %.2f）：OCR「%s」 / 转写「%s」"
                         % (span0, span1, sim, _short(so), _short(ss)),
                "kind": "cross_modal_inference",
                "modalities": ["visual", "audio"],
                "evidence": evd,
                "confidence": "low",
            })
        elif sim < 0.35 and len(no) >= 4 and len(ns) >= 4:
            n_diff += 1
            claims.append({
                "claim": "%.2f–%.2fs OCR 文字与转写内容差异较大（相似度 %.2f）：OCR「%s」 / 转写「%s」"
                         % (span0, span1, sim, _short(so), _short(ss)),
                "kind": "cross_modal_inference",
                "modalities": ["visual", "audio"],
                "evidence": evd,
                "confidence": "low",
                "alternatives": ["OCR 识别误差或断行导致文本不全",
                                 "转写错字/漏字",
                                 "画面文字与语音本就是不同内容"],
            })
            unsure.append("约 %.2fs 处 OCR 与转写不一致，可能不是同一段文字" % span0)
        else:
            n_mid += 1
            claims.append({
                "claim": "%.2f–%.2fs OCR 文字与转写仅部分相似（相似度 %.2f），无法确认是否对应"
                         % (span0, span1, sim),
                "kind": "cross_modal_inference",
                "modalities": ["visual", "audio"],
                "evidence": evd,
                "confidence": "low",
            })
            unsure.append("约 %.2fs 处 OCR 与转写仅部分相似" % span0)
    if not claims:
        return (
            "证据不足：可对照的文本都过短，无法比较。",
            [], ["可对照文本过短"], ["可对照的 OCR/转写文本过短"],
        )
    if unsure:
        parts = []
        if n_sim:
            parts.append("%d 对相似" % n_sim)
        if n_diff:
            parts.append("%d 对内容差异较大" % n_diff)
        if n_mid:
            parts.append("%d 对仅部分相似" % n_mid)
        ans = "证据不足：OCR 与转写对照结果=%s；存在差异或无法对应的文本，需回看原画原声确认。" % "、".join(parts)
    else:
        ans = ("在 %d 对可对照窗口中，OCR 文字与转写内容相似（相似度 ≥ 0.6 或互相包含）；"
               "可作互证线索，但均为检测器输出、离线未经复核。" % n_sim)
    return ans, claims, unsure, []


def _template_t6(question, window, events, keyframes):
    """T6 因果假设：只给 likely_contributes 候选 + 替代解释；无线索时证据不足。"""
    rel = build_relations(events)
    links = rel.get("links") or []
    lc = [l for l in links if l.get("relation") == "likely_contributes"]
    by_id = {e.get("id"): e for e in events if isinstance(e.get("id"), str)}
    if not lc:
        n_prec = sum(1 for l in links if l.get("relation") == "precedes")
        return (
            "证据不足：离线规则未找到多模态因果候选（仅有 %d 条时间先后线索，先后不等于因果）。" % n_prec,
            [], ["缺少跨模态同窗线索，无法给出因果候选"],
            ["需要物体动作轨迹与声音事件/声学读数在同一窗口出现"],
        )
    claims = []
    for l in lc[:3]:
        a = by_id.get(l.get("from"))
        b = by_id.get(l.get("to"))
        if not a or not b:
            continue
        ta = _event_times(a)
        tb = _event_times(b)
        ov0 = max(ta[0], tb[0])
        ov1 = min(ta[1], tb[1])
        if ov1 < ov0:
            ov0, ov1 = min(ta[0], tb[0]), max(ta[0], tb[0])
        alts = l.get("alternatives") or ["同窗只是时间重合，可能由共同环境或其他未观测因素引起"]
        claims.append({
            "claim": "候选关联：%s 与 %s 在 %.2f–%.2fs 同窗；线索指向两者可能相关，相关不等于因果。"
                     % (_short(_describe_event(a), 60), _short(_describe_event(b), 60), ov0, ov1),
            "kind": "causal_hypothesis",
            "modalities": ["visual", "audio"],
            "evidence": _claim_evidence(a) + _claim_evidence(b),
            "confidence": "low",
            "alternatives": list(alts),
        })
    if not claims:
        return (
            "证据不足：离线规则未找到可用的多模态因果候选。",
            [], ["缺少可用的因果候选"], ["需要物体动作轨迹与声音事件/声学读数同窗"],
        )
    ans = "线索指向以下候选关联（因果假设，仅供参考）：" + "；".join(c["claim"] for c in claims)
    if claims[0].get("alternatives"):
        ans += "替代解释：" + "；".join(str(x) for x in claims[0]["alternatives"]) + "。"
    ans += "相关不等于因果，请回看原声原画。"
    return ans, claims, [], []


_TEMPLATES = {
    "T1": _template_t1,
    "T2": _template_t2,
    "T3": _template_t3,
    "T4": _template_t4,
    "T5": _template_t5,
    "T6": _template_t6,
    "T7": _template_t1,  # 自定义问题走通用证据卡（T1 风格）
}


def _select_template(question, template):
    """显式 template 优先（T1..T7 前缀）；否则按问题关键词；都不命中 -> T7。"""
    if isinstance(template, str):
        t = template.strip().upper()
        for k in ("T1", "T2", "T3", "T4", "T5", "T6", "T7"):
            if t.startswith(k):
                return k
    q = question if isinstance(question, str) else ""
    ql = q.lower()

    def has(*words):
        return any(w in q for w in words) or any(w in ql for w in words)

    if has("为什么", "导致", "原因", "因果", "引起", "造成", "引发"):
        return "T6"
    if has("字幕", "一致", "对得上", "对不上", "同步", "对得"):
        return "T5"
    if has("冲突", "争吵", "吵架", "打断", "突然沉默", "异常", "沉默", "争斗", "口角"):
        return "T4"
    if has("气氛", "氛围", "紧张", "情绪"):
        return "T3"
    if has("谁", "什么时候说", "何时说", "说了什么", "说的什么", "哪句"):
        return "T2"
    if has("时间线", "发生了什么", "讲了什么", "讲讲", "摘要", "概述", "总结", "概括"):
        return "T1"
    return "T7"


# --------------------------------------------------------------------------- #
# 4. 窗口 / 收尾 / gate 处置
# --------------------------------------------------------------------------- #
def _resolve_window(timeline, events, t0, t1):
    tl = timeline if isinstance(timeline, dict) else {}
    dur = _num(tl.get("duration_s"))
    if dur is None:
        mx = None
        for e in events:
            et = _event_times(e)
            if et is not None:
                mx = et[1] if mx is None else max(mx, et[1])
        dur = mx if mx is not None else 0.0
    qt0 = _num(t0)
    qt1 = _num(t1)
    if qt0 is None:
        qt0 = 0.0
    if qt1 is None:
        qt1 = max(dur, qt0)
    if qt1 < qt0:
        raise ValueError("t1 must be >= t0")
    return (_r3(qt0), _r3(qt1))


def _in_window(events, window):
    out = []
    w0, w1 = window
    for e in events:
        et = _event_times(e)
        if et is None:
            continue
        if et[0] <= w1 and et[1] >= w0:
            out.append(e)
    return out


def _attach_review(claims, keyframes):
    """给 claim 附 review（时间码 + 邻近 keyframe 路径，若有）。"""
    kfs = []
    if isinstance(keyframes, list):
        for kf in keyframes:
            if not isinstance(kf, dict):
                continue
            kt = _num(kf.get("t"))
            p = kf.get("path")
            if kt is not None and isinstance(p, str) and p.strip():
                kfs.append((kt, p))
    for c in claims:
        evd = c.get("evidence")
        if not isinstance(evd, list) or not evd:
            continue
        t = _num(evd[0].get("t0")) if isinstance(evd[0], dict) else None
        if t is None:
            continue
        review = {"t": _r3(t)}
        best = None
        for kt, p in kfs:
            d = abs(kt - t)
            if d <= 2.0 and (best is None or d < best[0]):
                best = (d, p)
        if best is not None:
            review["frames"] = [best[1]]
        c["review"] = review


def _finalize_card(question, window, answer, claims, unsure, missing):
    """组装判断卡；保证 unsure 非空时 answer 带前缀、claim 置信只 low|medium。"""
    ans = answer if isinstance(answer, str) and answer.strip() else "证据不足：离线规则未生成有效内容。"
    if unsure and not ans.strip().startswith(("拿不准", "证据不足")):
        ans = "拿不准。" + ans
    claims_out = []
    for c in (claims or []):
        if not isinstance(c, dict):
            continue
        c = dict(c)
        c["claim"] = "" if c.get("claim") is None else str(c.get("claim"))
        c["confidence"] = _norm_conf(c.get("confidence"), "low")
        if not isinstance(c.get("kind"), str) or not c.get("kind"):
            c["kind"] = "detector"
        mods = c.get("modalities")
        if not isinstance(mods, list) or not mods:
            c["modalities"] = ["unknown"]
        if not isinstance(c.get("evidence"), list):
            c["evidence"] = []
        claims_out.append(c)
    q = question if isinstance(question, str) else ("" if question is None else str(question))
    return {
        "question": q,
        "window": [window[0], window[1]],
        "answer": ans,
        "claims": claims_out,
        "unsure": list(unsure or []),
        "missing_evidence": list(missing or []),
        "reviewed_by_agent": False,
        "caveat": CAVEAT,
    }


def _strip_banned(text):
    out = str(text or "")
    for w in _BANNED:
        out = out.replace(w, "（未核实）")
    return out


def _apply_gate(card):
    """调 validate_judgment；needs_rewrite 时按 gate 建议修正并复验（最多 4 轮）。"""
    report = validate_judgment(card)
    final = report["card"]
    attempts = 0
    while report.get("needs_rewrite") and attempts < 4:
        if report.get("suggested_answer"):
            final["answer"] = report["suggested_answer"]
        for v in (report.get("violations") or []):
            vtype = v.get("type")
            if vtype == "banned_phrase":
                if v.get("scope") == "answer":
                    final["answer"] = _strip_banned(final.get("answer"))
                elif v.get("scope") == "claim":
                    i = v.get("claim_index")
                    cl = final.get("claims")
                    if isinstance(cl, list) and isinstance(i, int) and 0 <= i < len(cl) and isinstance(cl[i], dict):
                        cl[i]["claim"] = _strip_banned(cl[i].get("claim"))
            elif vtype == "missing_evidence_not_list":
                final["missing_evidence"] = []
            elif vtype == "claims_not_list":
                final["claims"] = []
            elif vtype == "unsure_prefix_missing":
                ans = str(final.get("answer") or "").strip()
                final["answer"] = "拿不准。" + ans if ans else "拿不准。"
        report = validate_judgment(final)
        final = report["card"]
        attempts += 1
    return final, report


def judge_with_gate(question: str, timeline: dict, *, template: str | None = None,
                    t0: float | None = None, t1: float | None = None) -> dict:
    """与 judge 同参同规则；返回 {"card", "gate", "template"}，见模块 docstring。"""
    tl = timeline if isinstance(timeline, dict) else {}
    events_all = build_events(tl)
    window = _resolve_window(tl, events_all, t0, t1)
    events = _in_window(events_all, window)
    _audio, visual = _tracks(tl)
    keyframes = _list_in(visual, ("keyframes",))
    tt = _select_template(question, template)
    answer, claims, unsure, missing = _TEMPLATES[tt](question, window, events, keyframes)
    claims = [c for c in claims if isinstance(c, dict)]
    _attach_review(claims, keyframes)
    card = _finalize_card(question, window, answer, claims, unsure, missing)
    final, report = _apply_gate(card)
    return {"card": final, "gate": report, "template": tt}


def judge(question: str, timeline: dict, *, template: str | None = None,
          t0: float | None = None, t1: float | None = None) -> dict:
    """生成离线判断卡（§6.1）并过 Schema Gate；返回最终卡，见模块 docstring。"""
    return judge_with_gate(question, timeline, template=template, t0=t0, t1=t1)["card"]
