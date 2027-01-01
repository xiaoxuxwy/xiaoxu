# -*- coding: utf-8 -*-
"""live_notes.py — 「观听·见微」流式字幕整形 + 抽取式实时纪要（纯函数、只读输入）。

公开契约（前端/集成端）：
  subtitle_from_snapshot(snap) -> dict
  notes_from_timeline(timeline, *, window=(None, None), max_points=12, max_keywords=8) -> dict
  notes_from_snapshot(snap, *, max_points=12) -> dict

约定：
  * 不修改传入的 snap / timeline，不发起采集、网络或模型调用（纯标准库 + sense_layer.extract_terms）。
  * 纪要全部是抽取式的：points 的 text 只取真实转写句子的前缀（≤120 字），
    t0/t1 原样来自对应条目，不补句子、不改时间码；extractive=True, generated=False。
  * 输入不是 dict 等参数错误 → {"ok": False, "code": "ERR_BAD_ARGS", "error": ...}，不抛异常。
  * 字段容错：LiveSession.snapshot() 用 active/state/source(dict)/segments/window；
    ear_live.snapshot() 用 active/source(str)/segments/partial；timeline 用
    tracks.audio.{speech,events,speakers}（events 标签认 label/top，speakers 轨用 id）。
"""
from __future__ import annotations

import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)
try:
    import sense_layer  # noqa: E402  (同目录，纯标准库)
except Exception:  # pragma: no cover - 仅在 sense_layer 不可用时回退内置实现
    sense_layer = None

_MAX_TEXT = 120          # points 每条 text 的截断上限（字）
_RECENT_MAX = 5          # subtitle.recent 最多条数
_TERMS_LIMIT = 64        # 每句抽词的宽上限（用于词频统计，避免长句被 limit 截掉）
_NOTE = "抽取式纪要：来自转写与声学事件，非生成式总结"

# 简单停用词（中文虚词/代词 + 常见英文虚词）；只滤明显无信息量的词，宁少勿多
_STOPWORDS = frozenset("""
我们 你们 他们 她们 它们 这个 那个 这里 那里 然后 就是 因为 所以 但是 如果 可以
什么 怎么 还是 已经 不是 没有 一个 一些 这样 那样 自己 大家 可能 应该 需要 知道
觉得 其实 确实 真的 而且 或者 不过 只是 有个 一下 的时候 时候 这些 那些 咱们
因为 虽然 然而 并且 以及 还有 的话 起来 出来 下来 过来 回去 进去 关于 对于
the and for with that this from have has are was were will would can could not but
you they we it is to of in on at as be by or an so if then than too very just about
into over after before there their what when where which who how why all any some
more most other such only also do does did done being been am my me your our us its
his her them
""".split())


# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------

def _err(msg):
    return {"ok": False, "code": "ERR_BAD_ARGS", "error": str(msg)}


def _num(v):
    """数值化；bool / NaN / inf / 非数字字符串 → None。"""
    if isinstance(v, bool) or v is None:
        return None
    if isinstance(v, (int, float)):
        f = float(v)
    elif isinstance(v, str):
        try:
            f = float(v.strip())
        except ValueError:
            return None
    else:
        return None
    if f != f or f in (float("inf"), float("-inf")):
        return None
    return f


def _text(v):
    """取可显示的文本：str → strip；数值 → str；其他 → ""。"""
    if v is None:
        return ""
    if isinstance(v, str):
        return v.strip()
    if isinstance(v, bool):
        return ""
    if isinstance(v, (int, float)):
        return str(v)
    return ""


def _limit_arg(v):
    """非负整数参数；不合法 → None。"""
    if isinstance(v, bool) or v is None:
        return None
    try:
        iv = int(v)
    except (TypeError, ValueError):
        return None
    return iv if iv >= 0 else None


# ---------------------------------------------------------------------------
# 流式字幕
# ---------------------------------------------------------------------------

def _is_running(snap):
    if isinstance(snap.get("running"), bool):
        return snap["running"]
    if isinstance(snap.get("active"), bool):
        return snap["active"]
    return snap.get("state") == "running"


def _source_str(snap):
    """把 source 归一成 str|None：dict 取 path/type/name（screen → 'screen'）。"""
    src = snap.get("source")
    if isinstance(src, str):
        return src.strip() or None
    if isinstance(src, dict):
        for k in ("path", "type", "name"):
            v = src.get(k)
            if isinstance(v, str) and v.strip():
                return v.strip()
    return None


def _pick_list(snap, keys):
    """依次尝试多个候选键，返回第一个非空 list；都没有 → []。"""
    for k in keys:
        raw = snap.get(k)
        if isinstance(raw, list) and raw:
            return raw
    return []


def _parse_seg(it):
    """单条转写 → {t0,t1,text,speaker}；无效返回 None。时间缺失保留 None（不编造）。"""
    if not isinstance(it, dict):
        return None
    text = _text(it.get("text"))
    if not text:
        return None
    t0 = _num(it.get("t0"))
    t1 = _num(it.get("t1"))
    t = _num(it.get("t"))
    if t0 is None and t is not None:
        t0 = t
    if t1 is None and t is not None:
        t1 = t
    if t0 is not None and t1 is not None and t1 < t0:
        t1 = t0
    sp = it.get("speaker")
    if not (isinstance(sp, str) and sp.strip()):
        sp = it.get("speaker_id")
    speaker = sp.strip() if isinstance(sp, str) and sp.strip() else None
    return {"t0": t0, "t1": t1, "text": text, "speaker": speaker}


def _seg_sort_key(s):
    """按时间升序；无时间的句子排最后（稳定排序保持原序）。"""
    t = s["t0"] if s["t0"] is not None else s["t1"]
    return (0, t) if t is not None else (1, 0.0)


def subtitle_from_snapshot(snap):
    """从实时会话快照 / 耳实时状态整形「在途文本 + 最近 ≤5 条已完成句子」。

    输入快照可以是 LiveSession.snapshot()（segments/window/source dict）或
    ear_live.snapshot()（segments/partial/source str），字段缺失都容错。
    """
    if not isinstance(snap, dict):
        return _err("snapshot must be a dict")
    partial = _text(snap.get("partial"))
    raw = _pick_list(snap, ("segments", "recent", "speech"))
    segs = []
    for it in raw:
        s = _parse_seg(it)
        if s is not None:
            segs.append(s)
    segs.sort(key=_seg_sort_key)
    recent = segs[-_RECENT_MAX:]
    updated_at = snap.get("updated_at")
    if updated_at is None:
        updated_at = snap.get("ts")
    return {
        "ok": True,
        "running": _is_running(snap),
        "source": _source_str(snap),
        "partial": partial,
        "recent": recent,
        "updated_at": updated_at,
    }


# ---------------------------------------------------------------------------
# 抽取式纪要（timeline / snapshot 共用）
# ---------------------------------------------------------------------------

def _range_of(it):
    """条目时间范围 → (t0, t1)；缺时间返 None（与 sense_layer.item_range 同思路）。"""
    if not isinstance(it, dict):
        return None
    t0 = _num(it.get("t0"))
    t1 = _num(it.get("t1"))
    t = _num(it.get("t"))
    if t0 is None:
        t0 = t
    if t1 is None:
        t1 = t if t is not None else t0
    if t0 is None:
        return None
    if t1 is None or t1 < t0:
        t1 = t0
    return t0, t1


def _window_arg(window):
    """校验 window 参数 → (ok, None | [t0|None, t1|None] | 错误消息)。"""
    if window is None:
        return True, None
    if not isinstance(window, (tuple, list)) or len(window) != 2:
        return False, "window must be [t0, t1] or None"
    vals = []
    for v in window:
        if v is None:
            vals.append(None)
            continue
        n = _num(v)
        if n is None:
            return False, "window bounds must be numbers or None"
        vals.append(n)
    if vals[0] is None and vals[1] is None:
        return True, None
    return True, [vals[0], vals[1]]


def _snap_window(snap):
    """snapshot 的 window 字段（dict {t0,t1} 或 len-2 列表）→ None | [a, b]。"""
    w = snap.get("window")
    if isinstance(w, dict):
        a = _num(w.get("t0"))
        b = _num(w.get("t1"))
        if a is None and b is None:
            return None
        return [a, b]
    if isinstance(w, (list, tuple)) and len(w) == 2:
        a = _num(w[0])
        b = _num(w[1])
        if a is None and b is None:
            return None
        return [a, b]
    return None


def _bounds(window_out):
    a, b = window_out[0], window_out[1]
    return (a if a is not None else 0.0, b if b is not None else float("inf"))


def _in_window(t0, t1, lo, hi):
    """转写/事件与窗口有重叠（闭区间）。"""
    return t1 >= lo and t0 <= hi


def _speaker_of(it):
    for k in ("speaker", "speaker_id", "id", "label"):
        v = it.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return None


def _event_label(it):
    if sense_layer is not None and hasattr(sense_layer, "event_label"):
        try:
            lab = sense_layer.event_label(it)
        except Exception:
            lab = ""
        if isinstance(lab, str) and lab.strip():
            return lab.strip()
    # 回退：label / top[0][0] / labels[0] / event|class
    for k in ("label", "event", "class"):
        v = it.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    top = it.get("top")
    if isinstance(top, list) and top:
        first = top[0]
        if isinstance(first, (list, tuple)) and first:
            return str(first[0]).strip()
    labels = it.get("labels")
    if isinstance(labels, list) and labels:
        return str(labels[0]).strip()
    return ""


def _extract_terms(text, limit):
    if sense_layer is not None and hasattr(sense_layer, "extract_terms"):
        try:
            out = sense_layer.extract_terms(text, limit=limit)
            if isinstance(out, list):
                return out
        except Exception:
            pass
    # 回退：极简规则（英文/数字词 + 中文二元组）
    import re
    terms = []
    seen = set()

    def add(t):
        tl = str(t).strip().lower()
        if len(tl) >= 2 and tl not in seen:
            seen.add(tl)
            terms.append(tl)

    s = str(text or "")
    for m in re.finditer(r"[A-Za-z][A-Za-z0-9_'-]{1,}", s):
        add(m.group(0))
    for m in re.finditer(r"[\u4e00-\u9fff]+", s):
        run = m.group(0)
        if len(run) <= 6:
            add(run)
        else:
            for i in range(0, len(run) - 1, 2):
                add(run[i:i + 2])
    return terms[:limit]


def _keywords_from_texts(texts, max_keywords):
    """简单词频：extract_terms 逐句抽词 → 去停用词 → 按 (词频降序, 首次出现序) 取 top。"""
    if max_keywords <= 0 or not texts:
        return []
    counts = {}
    order = {}
    for tx in texts:
        for raw in _extract_terms(tx, _TERMS_LIMIT):
            t = str(raw).strip().lower()
            if not t or t in _STOPWORDS:
                continue
            counts[t] = counts.get(t, 0) + 1
            if t not in order:
                order[t] = len(order)
    ranked = sorted(counts, key=lambda t: (-counts[t], order[t]))
    return ranked[:max_keywords]


def _score_point(seg, kw_set, ev_ranges):
    """可解释的句子评分：长度(≤40 字归一) + 全局关键词命中数 + 与声学事件重叠。"""
    text = seg["text"]
    tl = text.lower()
    score = 0.3 * min(len(text), 40) / 40.0
    if kw_set:
        hits = 0
        for kw in kw_set:
            if kw and kw in tl:
                hits += 1
        score += 0.5 * min(hits, 3) / 3.0
    if ev_ranges:
        t0, t1 = seg["t0"], seg["t1"]
        for e0, e1 in ev_ranges:
            if e0 <= t1 and e1 >= t0:
                score += 0.2
                break
    return score


def _select_points(cands, max_points, kw_set, ev_ranges):
    """按评分选 top-N，再按时间升序输出；cands 已按时间排序。"""
    if max_points <= 0 or not cands:
        return []
    ranked = sorted(
        enumerate(cands),
        key=lambda pair: (-_score_point(pair[1], kw_set, ev_ranges), pair[0]),
    )
    chosen = sorted(i for i, _ in ranked[:max_points])
    out = []
    for i in chosen:
        s = cands[i]
        out.append({
            "t0": float(s["t0"]),
            "t1": float(s["t1"]),
            "text": s["text"][:_MAX_TEXT],
        })
    return out


def _build_notes(speech_raw, events_raw, speakers_raw, window_out, max_points, max_keywords):
    speech_list = speech_raw if isinstance(speech_raw, list) else []
    events_list = events_raw if isinstance(events_raw, list) else []
    speakers_list = speakers_raw if isinstance(speakers_raw, list) else []
    if window_out is not None:
        lo, hi = _bounds(window_out)
    else:
        lo, hi = 0.0, float("inf")

    # ---- speech：窗口过滤 + 时间容错 + 排序 ----
    segs = []
    for it in speech_list:
        if not isinstance(it, dict):
            continue
        r = _range_of(it)
        if r is None:
            continue
        t0, t1 = r
        if not _in_window(t0, t1, lo, hi):
            continue
        text = _text(it.get("text"))
        if not text:
            continue
        segs.append({"t0": t0, "t1": t1, "text": text, "speaker": _speaker_of(it)})
    segs.sort(key=lambda s: (s["t0"], s["t1"]))

    # ---- events：窗口过滤 + 标签计数 + 重叠评分用范围 ----
    ev_ranges = []
    label_counts = {}
    for it in events_list:
        if not isinstance(it, dict):
            continue
        r = _range_of(it)
        if r is None or not _in_window(r[0], r[1], lo, hi):
            continue
        ev_ranges.append(r)
        lab = _event_label(it)
        if lab:
            label_counts[lab] = label_counts.get(lab, 0) + 1

    # ---- 说话人：speech.speaker ∪ speakers 轨 id（窗口内，非空去重）----
    names = set()
    for s in segs:
        if s["speaker"]:
            names.add(s["speaker"])
    for it in speakers_list:
        if not isinstance(it, dict):
            continue
        r = _range_of(it)
        if r is None or not _in_window(r[0], r[1], lo, hi):
            continue
        nm = _speaker_of(it)
        if nm:
            names.add(nm)

    texts = [s["text"] for s in segs]
    keywords = _keywords_from_texts(texts, max_keywords)
    kw_set = set(keywords)
    points = _select_points(segs, max_points, kw_set, ev_ranges)

    event_labels = [
        {"label": lab, "count": cnt}
        for lab, cnt in sorted(label_counts.items(), key=lambda kv: (-kv[1], kv[0]))
    ]
    return {
        "ok": True,
        "extractive": True,
        "generated": False,
        "window": list(window_out) if window_out is not None else None,
        "points": points,
        "keywords": keywords,
        "speaker_count": len(names),
        "event_labels": event_labels,
        "note": _NOTE,
    }


def notes_from_timeline(timeline, *, window=(None, None), max_points=12, max_keywords=8):
    """从已落盘/实时 timeline 的 tracks.audio.{speech,events,speakers} 抽结构化纪要。

    window 给 [t0,t1] 限定时段（与条目时间范围有重叠即纳入）；None 用全片。
    points 按「长度 + 关键词密度 + 含事件」评分选 ≤ max_points，再按时间升序输出。
    """
    if not isinstance(timeline, dict):
        return _err("timeline must be a dict")
    ok_w, win = _window_arg(window)
    if not ok_w:
        return _err(win)
    mp = _limit_arg(max_points)
    if mp is None:
        return _err("max_points must be a non-negative integer")
    mk = _limit_arg(max_keywords)
    if mk is None:
        return _err("max_keywords must be a non-negative integer")

    tracks = timeline.get("tracks")
    if tracks is None:
        return _build_notes([], [], [], win, mp, mk)
    if not isinstance(tracks, dict):
        return _err("tracks must be a dict")
    audio = tracks.get("audio")
    if audio is None:
        return _build_notes([], [], [], win, mp, mk)
    if not isinstance(audio, dict):
        return _err("tracks.audio must be a dict")
    return _build_notes(
        audio.get("speech"), audio.get("events"), audio.get("speakers"),
        win, mp, mk,
    )


def notes_from_snapshot(snap, *, max_points=12):
    """直接从实时会话 snapshot 的已转写句子生成同结构纪要（用于实时轮询）。

    读 snap.segments / recent / speech 与 snap.events、snap.speakers（可选）、
    snap.window；无 window（如 ear 快照）则不过滤、window 字段为 None。
    """
    if not isinstance(snap, dict):
        return _err("snapshot must be a dict")
    mp = _limit_arg(max_points)
    if mp is None:
        return _err("max_points must be a non-negative integer")
    win = _snap_window(snap)
    speech = _pick_list(snap, ("segments", "recent", "speech"))
    events = snap.get("events")
    speakers = snap.get("speakers")
    return _build_notes(speech, events, speakers, win, mp, 8)
