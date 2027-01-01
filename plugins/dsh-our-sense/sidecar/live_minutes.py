# -*- coding: utf-8 -*-
"""live_minutes.py — 「观听·见微」规则分节实时纪要 + 字幕/纪要导出（纯函数、只读输入）。

公开契约：
  build_minutes(source, *, max_section_s=30.0, silence_s=6.0) -> dict
  export_subtitles(source, fmt="srt"|"vtt", *, id=None) -> dict
  export_minutes(source, fmt="md"|"srt"|"vtt") -> dict

source 接受两种真实形状（字段缺失都容错）：
  * LiveSession.snapshot()：segments[{t0,t1,text}] / cues[{t,kind,note,ocr:[{text,conf}],objects}] / window
  * 已落盘 timeline：tracks.audio.{speech[{t0,t1,text,speaker?}], vad[{t0,t1}]}、
    tracks.visual.{ocr[{t0,t1,text}], shots[{t0,t1}]}

分节规则（确定性、可解释）：
  1) 静默：相邻转写段间隔 >= silence_s（默认 6s）→ 下一句起新节；
     若 timeline 带 tracks.audio.vad（语音活动段），相邻活动段间隔 >= silence_s 同样切。
  2) 画面切换：timeline 的 tracks.visual.shots[].t0，或 snapshot 的 cues[kind=="change"].t；
     或 OCR 画面文字发生变化（相邻 OCR 时间的文本不同）→ 落在该时间之后的第一句起新节。
  3) 单节时长上限：把下一句加入会让 (句 t1 - 节首 t0) > max_section_s（默认 30s）→ 下一句起新节。

要点（rule_extract）是节内句子的原文前缀（≤120 字），带原句真实 t0/t1；不做 LLM 润色、不补句子。
extractive=True, generated=False。
"""
from __future__ import annotations

import os
import re
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)
try:
    import sense_layer  # noqa: E402  (同目录，纯标准库；只用于 extract_terms)
except Exception:  # pragma: no cover - 仅在不可用时回退内置抽词
    sense_layer = None

_MAX_TEXT = 120            # rule_extract 每条 text 上限（字）
_MAX_POINTS_PER_SECTION = 3
_NOTE = "规则分节纪要：按静默间隔、OCR/镜头切换与单节时长上限切分；要点为原文抽取，非生成式总结"

_STOPWORDS = frozenset("""
我们 你们 他们 她们 它们 这个 那个 这里 那里 然后 就是 因为 所以 但是 如果 可以
什么 怎么 还是 已经 不是 没有 一个 一些 这样 那样 自己 大家 可能 应该 需要 知道
觉得 其实 确实 真的 而且 或者 不过 只是 有个 一下 的时候 时候 这些 那些 咱们
虽然 然而 并且 以及 还有 的话 起来 出来 下来 过来 回去 进去 关于 对于
the and for with that this from have has are was were will would can could not but
you they we it is to of in on at as be by or an so if then than too very just about
into over after before there their what when where which who how why all any some
more most other such only also do does did done being been am my me your our us its
his her them
""".split())

_ASCII_WORD = re.compile(r"[A-Za-z][A-Za-z0-9_'-]{1,}")
_CJK_RUN = re.compile(r"[\u4e00-\u9fff]+")


# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------

def _err(msg):
    return {"ok": False, "code": "ERR_BAD_ARGS", "error": str(msg)}


def _num(v):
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
    if v is None:
        return ""
    if isinstance(v, str):
        return v.strip()
    if isinstance(v, bool):
        return ""
    if isinstance(v, (int, float)):
        return str(v)
    return ""


def _range_of(it):
    """条目时间范围 → (t0, t1)；缺时间返 None。"""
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


def _speaker_of(it):
    for k in ("speaker", "speaker_id", "id", "label"):
        v = it.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return None


# ---------------------------------------------------------------------------
# source 适配：snapshot / timeline → 统一数据
# ---------------------------------------------------------------------------

def _norm_segments(raw):
    out = []
    for it in raw:
        if not isinstance(it, dict):
            continue
        r = _range_of(it)
        if r is None:
            continue
        text = _text(it.get("text"))
        if not text:
            continue
        out.append({"t0": float(r[0]), "t1": float(r[1]), "text": text,
                    "speaker": _speaker_of(it)})
    out.sort(key=lambda s: (s["t0"], s["t1"]))
    return out


def _norm_ocr(raw):
    out = []
    for it in raw:
        if not isinstance(it, dict):
            continue
        r = _range_of(it)
        if r is None:
            continue
        text = _text(it.get("text"))
        if not text:
            continue
        out.append({"t0": float(r[0]), "t1": float(r[1]), "text": text})
    out.sort(key=lambda o: (o["t0"], o["t1"]))
    dedup = []
    for o in out:
        if dedup and (o["t0"], o["t1"], o["text"]) == (
                dedup[-1]["t0"], dedup[-1]["t1"], dedup[-1]["text"]):
            continue
        dedup.append(o)
    return dedup


def _norm_vad(raw):
    out = []
    for it in raw:
        if not isinstance(it, dict):
            continue
        r = _range_of(it)
        if r is not None:
            out.append((float(r[0]), float(r[1])))
    out.sort(key=lambda r: (r[0], r[1]))
    return out


def _extract_source(source):
    """source → {"ok":True,"segments":[...],"ocr":[...],"shots":[...],"vad":[...]} 或 _err(...)。"""
    if not isinstance(source, dict):
        return _err("source must be a dict (snapshot or timeline)")

    ocr_raw = []
    shots = []
    vad_raw = []

    if "tracks" in source:
        # ---- timeline 形状 ----
        tracks = source.get("tracks")
        if not isinstance(tracks, dict):
            return _err("tracks must be a dict")
        audio = tracks.get("audio")
        if audio is not None and not isinstance(audio, dict):
            return _err("tracks.audio must be a dict")
        visual = tracks.get("visual")
        if visual is not None and not isinstance(visual, dict):
            return _err("tracks.visual must be a dict")
        audio = audio or {}
        visual = visual or {}
        segs_raw = audio.get("speech") if isinstance(audio.get("speech"), list) else []
        vad_raw = audio.get("vad") if isinstance(audio.get("vad"), list) else []
        ocr_raw = visual.get("ocr") if isinstance(visual.get("ocr"), list) else []
        if isinstance(visual.get("shots"), list):
            for sh in visual["shots"]:
                if not isinstance(sh, dict):
                    continue
                p = _num(sh.get("t0"))
                if p is None:
                    p = _num(sh.get("t"))
                if p is not None:
                    shots.append(p)
    else:
        # ---- LiveSession.snapshot() 形状（也接受 ear 快照：有 segments 就行）----
        segs_raw = source.get("segments") if isinstance(source.get("segments"), list) else []
        cues = source.get("cues") if isinstance(source.get("cues"), list) else []
        for c in cues:
            if not isinstance(c, dict):
                continue
            t = _num(c.get("t"))
            kind = _text(c.get("kind"))
            if kind == "change" and t is not None:
                shots.append(t)
            ocr_list = c.get("ocr")
            if isinstance(ocr_list, list) and t is not None:
                for o in ocr_list:
                    if not isinstance(o, dict):
                        continue
                    ot = _text(o.get("text"))
                    if ot:
                        ocr_raw.append({"t0": t, "t1": t, "text": ot})
        # 容错：snapshot 里若直接带 ocr 列表也读（真实 LiveSession.snapshot() 不带）
        if isinstance(source.get("ocr"), list):
            ocr_raw = list(source["ocr"]) + ocr_raw
        if isinstance(source.get("shots"), list):
            for sh in source["shots"]:
                if isinstance(sh, dict):
                    p = _num(sh.get("t0"))
                    if p is None:
                        p = _num(sh.get("t"))
                    if p is not None:
                        shots.append(p)
        if isinstance(source.get("vad"), list):
            vad_raw = source["vad"]

    return {
        "ok": True,
        "segments": _norm_segments(segs_raw),
        "ocr": _norm_ocr(ocr_raw),
        "shots": [float(x) for x in shots],
        "vad": _norm_vad(vad_raw),
    }


def _ocr_change_points(ocr):
    """OCR 画面文字发生变化的时刻（与上一组 OCR 文本不同 → 该组时间点）。"""
    groups = {}
    order = []
    for o in ocr:
        t = o["t0"]
        if t not in groups:
            groups[t] = []
            order.append(t)
        groups[t].append(o["text"])
    out = []
    prev = None
    for t in sorted(order):
        joined = " ".join(groups[t])
        if prev is not None and joined != prev:
            out.append(t)
        prev = joined
    return out


# ---------------------------------------------------------------------------
# 分节
# ---------------------------------------------------------------------------

def _sectionize(segs, breaks, max_section_s, silence_s):
    """把已排序的转写段切成节（每组是一串相邻句子）。"""
    sections = []
    cur = []
    cur_t0 = None
    for i, s in enumerate(segs):
        start_new = False
        if cur:
            prev = segs[i - 1]
            # 1) 静默：相邻转写段之间的空档 >= silence_s
            if s["t0"] - prev["t1"] >= silence_s:
                start_new = True
            # 2) 画面切换 / OCR 文字变化：切换点落在 (上一句开始, 本句开始]
            if not start_new:
                for p in breaks:
                    if prev["t0"] < p <= s["t0"]:
                        start_new = True
                        break
            # 3) 单节时长上限：本句结束距节首超过上限 → 本句开新节
            if not start_new and (s["t1"] - cur_t0) > max_section_s:
                start_new = True
        if start_new:
            sections.append(cur)
            cur = []
            cur_t0 = None
        if not cur:
            cur_t0 = s["t0"]
        cur.append(s)
    if cur:
        sections.append(cur)
    return sections


def _extract_terms(text, limit):
    if sense_layer is not None and hasattr(sense_layer, "extract_terms"):
        try:
            out = sense_layer.extract_terms(text, limit=limit)
            if isinstance(out, list):
                return out
        except Exception:
            pass
    terms = []
    seen = set()

    def add(t):
        tl = str(t).strip().lower()
        if len(tl) >= 2 and tl not in seen:
            seen.add(tl)
            terms.append(tl)

    s = str(text or "")
    for m in _ASCII_WORD.finditer(s):
        add(m.group(0))
    for m in _CJK_RUN.finditer(s):
        run = m.group(0)
        if len(run) <= 6:
            add(run)
        else:
            for i in range(0, len(run) - 1, 2):
                add(run[i:i + 2])
    return terms[:limit]


def _rule_extract(segs):
    """节内候选要点：词频关键词命中 + 长度评分，取 top ≤3，再按时间升序；text 是原句前缀。"""
    if not segs:
        return []
    counts = {}
    order = {}
    for s in segs:
        for raw in _extract_terms(s["text"], 64):
            t = str(raw).strip().lower()
            if not t or t in _STOPWORDS:
                continue
            counts[t] = counts.get(t, 0) + 1
            if t not in order:
                order[t] = len(order)
    kws = set(sorted(counts, key=lambda t: (-counts[t], order[t]))[:8])

    def score(seg):
        text = seg["text"]
        tl = text.lower()
        v = 0.3 * min(len(text), 40) / 40.0
        if kws:
            hits = sum(1 for k in kws if k and k in tl)
            v += 0.5 * min(hits, 3) / 3.0
        return v

    ranked = sorted(enumerate(segs), key=lambda pair: (-score(pair[1]), pair[0]))
    chosen = sorted(i for i, _ in ranked[:_MAX_POINTS_PER_SECTION])
    return [
        {"t0": float(segs[i]["t0"]), "t1": float(segs[i]["t1"]),
         "text": segs[i]["text"][:_MAX_TEXT]}
        for i in chosen
    ]


def _build_section(section_id, segs, ocr_all):
    t0 = float(segs[0]["t0"])
    t1 = float(max(s["t1"] for s in segs))
    changes = 0
    for a, b in zip(segs, segs[1:]):
        pa, pb = a.get("speaker"), b.get("speaker")
        if pa and pb and pa != pb:
            changes += 1
    ocr_pts = [
        {"t0": float(o["t0"]), "t1": float(o["t1"]), "text": o["text"]}
        for o in ocr_all
        if t0 <= o["t0"] <= t1
    ]
    return {
        "section_id": section_id,
        "t0": t0,
        "t1": t1,
        "speaker_changes": changes,
        "ocr_points": ocr_pts,
        "segments": [
            {"t0": float(s["t0"]), "t1": float(s["t1"]), "text": s["text"]}
            for s in segs
        ],
        "rule_extract": _rule_extract(segs),
    }


def build_minutes(source, *, max_section_s=30.0, silence_s=6.0):
    """规则分节实时纪要（snapshot 或 timeline 都可）。纯函数、确定性、不改输入。"""
    mx = _num(max_section_s)
    if mx is None or mx <= 0:
        return _err("max_section_s must be a positive number")
    sil = _num(silence_s)
    if sil is None or sil < 0:
        return _err("silence_s must be a non-negative number")

    ext = _extract_source(source)
    if not ext.get("ok"):
        return ext
    segs = ext["segments"]
    ocr = ext["ocr"]
    shots = ext["shots"]
    vad = ext["vad"]

    breaks = list(shots)
    breaks += _ocr_change_points(ocr)
    # VAD 语音活动段之间的间隙 >= silence_s → 下一活动段起点作为切换点
    vs = sorted(vad, key=lambda r: (r[0], r[1]))
    for (a0, a1), (b0, b1) in zip(vs, vs[1:]):
        if b0 - a1 >= sil:
            breaks.append(b0)

    groups = _sectionize(segs, breaks, mx, sil)
    sections = [
        _build_section("sec-%d" % i, grp, ocr)
        for i, grp in enumerate(groups, 1)
    ]
    return {
        "ok": True,
        "extractive": True,
        "generated": False,
        "sections": sections,
        "note": _NOTE,
    }


# ---------------------------------------------------------------------------
# 导出：SRT / VTT / Markdown
# ---------------------------------------------------------------------------

def _norm_fmt(fmt, allowed):
    if not isinstance(fmt, str):
        return None
    f = fmt.strip().lower()
    if f.startswith("."):
        f = f[1:]
    return f if f in allowed else None


def _clean_text(text):
    """字幕/列表用文本：去首尾空白，折叠空行（文本内空行会破坏 SRT/VTT 块）。"""
    lines = [ln.strip() for ln in str(text or "").splitlines()]
    lines = [ln for ln in lines if ln]
    return "\n".join(lines)


def _fmt_time(t, sep=","):
    """秒 → HH:MM:SS<sep>mmm（sep=',' 的 SRT 时间码 / sep='.' 的 VTT 与 MD 时间码）。"""
    f = _num(t)
    if f is None or f < 0:
        f = 0.0
    total = int(round(f * 1000.0))
    if total < 0:
        total = 0
    h = total // 3600000
    m = (total % 3600000) // 60000
    s = (total % 60000) // 1000
    ms = total % 1000
    return "%02d:%02d:%02d%s%03d" % (h, m, s, sep, ms)


def _render_cues(cues, fmt, note_id=None):
    """cues: [(t0, t1, text)] → 合法 SRT/VTT；空 cues：SRT 空串、VTT 仅 WEBVTT 头。"""
    sep = "," if fmt == "srt" else "."
    blocks = []
    for i, (t0, t1, text) in enumerate(cues, 1):
        blocks.append("%d\n%s --> %s\n%s" % (
            i, _fmt_time(t0, sep), _fmt_time(t1, sep), text))
    if fmt == "srt":
        return "\n\n".join(blocks) + ("\n" if blocks else "")
    out = ["WEBVTT"]
    if note_id:
        out.append("NOTE id: " + note_id)
    body = "\n\n".join(blocks)
    if body:
        out.append(body)
    return "\n\n".join(out) + "\n"


def export_subtitles(source, fmt="srt", *, id=None):
    """从 snapshot / timeline 的转写段导出 SRT/VTT 字幕。

    id：可选标识（仅用于 VTT 的 `NOTE id: ...` 注释块；SRT 忽略）。
    空数据：SRT 为空串；VTT 仅 "WEBVTT\\n"（都是合法空文件）。
    """
    f = _norm_fmt(fmt, ("srt", "vtt"))
    if f is None:
        return _err("fmt must be 'srt' or 'vtt'")
    ext = _extract_source(source)
    if not ext.get("ok"):
        return ext
    cues = []
    for s in ext["segments"]:
        tx = _clean_text(s["text"])
        if not tx:
            continue
        cues.append((s["t0"], s["t1"], tx))
    note_id = None
    if id is not None and not isinstance(id, bool):
        sid = " ".join(str(id).split())
        if sid:
            note_id = sid
    content = _render_cues(cues, f, note_id=note_id)
    return {"ok": True, "format": f, "filename": "subtitles." + f, "content": content}


def _render_md(sections, note):
    out = ["# 实时纪要（抽取式）", "", "> " + note, ""]
    if not sections:
        out.append("（无内容）")
        return "\n".join(out) + "\n"
    for idx, sec in enumerate(sections, 1):
        out.append("## 第 %d 节 · %s" % (idx, _fmt_time(sec["t0"], ".")))
        out.append("")
        out.append("- 时间：%s → %s" % (
            _fmt_time(sec["t0"], "."), _fmt_time(sec["t1"], ".")))
        out.append("- 说话人切换：%d 次" % int(sec.get("speaker_changes") or 0))
        out.append("")
        out.append("**要点**")
        out.append("")
        ex = sec.get("rule_extract") or []
        if ex:
            for p in ex:
                out.append("- [%s → %s] %s" % (
                    _fmt_time(p["t0"], "."), _fmt_time(p["t1"], "."),
                    _clean_text(p["text"]).replace("\n", " ")))
        else:
            out.append("-（无）")
        out.append("")
        out.append("**原始分段**")
        out.append("")
        segs = sec.get("segments") or []
        if segs:
            for s in segs:
                out.append("- [%s → %s] %s" % (
                    _fmt_time(s["t0"], "."), _fmt_time(s["t1"], "."),
                    _clean_text(s["text"]).replace("\n", " ")))
        else:
            out.append("-（无）")
        ocr = sec.get("ocr_points") or []
        if ocr:
            out.append("")
            out.append("**OCR 画面文字**")
            out.append("")
            for o in ocr:
                out.append("- [%s] %s" % (
                    _fmt_time(o["t0"], "."), _clean_text(o["text"]).replace("\n", " ")))
        out.append("")
    return "\n".join(out).rstrip("\n") + "\n"


def export_minutes(source, fmt="md"):
    """导出规则分节纪要：md（标题 + 各节 t0 + 要点 + 原始分段）或 srt/vtt（每节一条 cue）。

    字幕版每节一条 cue：时间码 = 节 t0→t1，文本 = rule_extract 要点逐行。
    空数据：md 仍含标题；srt 为空串；vtt 仅 "WEBVTT\\n"。
    """
    f = _norm_fmt(fmt, ("md", "srt", "vtt"))
    if f is None:
        return _err("fmt must be 'md', 'srt' or 'vtt'")
    mins = build_minutes(source)
    if not mins.get("ok"):
        return mins
    sections = mins["sections"]
    if f == "md":
        content = _render_md(sections, mins["note"])
    else:
        cues = []
        for sec in sections:
            items = sec.get("rule_extract") or sec.get("segments") or []
            lines = [_clean_text(p["text"]) for p in items]
            lines = [ln for ln in lines if ln]
            text = "\n".join(lines)
            if not text:
                continue
            cues.append((sec["t0"], sec["t1"], text))
        content = _render_cues(cues, f)
    return {"ok": True, "format": f, "filename": "minutes." + f, "content": content}
