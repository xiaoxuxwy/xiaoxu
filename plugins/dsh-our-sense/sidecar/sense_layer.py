# -*- coding: utf-8 -*-
"""sense_layer.py — 观听·见微 v3 分层产物（schema 0.8）纯函数模块。

L0 manifest.json / L1 index.json / L2 timeline/{audio,visual}/*.json（300s 分片）
/ L2.5 tracks/objects.json：全部从 canonical sense_timeline.json 派生；
旧素材（timeline 0.7）惰性补层。写盘原子（tmp + os.replace），单文件失败只记 warning。
outline / search / objects 响应也在这里构造，并按硬字符预算截断（附 truncated 与 note）。
"""
import json
import math
import os
import re
import secrets
import time

SCHEMA_VERSION = "0.8"
SECTION_S = 30.0
SHARD_S = 300.0
AUDIO_KEYS = ("speech", "vad", "acoustics", "events", "speakers")
VISUAL_KEYS = ("shots", "keyframes", "ocr", "objects", "scenes")
OUTLINE_MAX_CHARS = 2000
SEARCH_MAX_CHARS = 2500
OBJECTS_LIMIT_DEFAULT = 15
OBJECTS_LIMIT_MAX = 50
SEARCH_LIMIT_DEFAULT = 10
SEARCH_LIMIT_MAX = 50
# 搜索结果里允许的 track 名
SEARCH_TRACKS = ("speech", "events", "speakers", "ocr", "objects", "shots", "scenes", "summary")
TRACK_GROUPS = {"audio": ("speech", "events", "speakers"), "visual": ("ocr", "objects", "shots", "scenes")}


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
    return f if f == f and f not in (float("inf"), float("-inf")) else None


def _r3(v):
    return round(float(v), 3)


def item_range(it):
    """条目时间范围 → (t0, t1)；点条目取 t；缺时间/坏时间 → None。"""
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
    if t1 < t0:
        t1 = t0
    return t0, t1


def _tracks(timeline):
    tr = timeline.get("tracks") if isinstance(timeline, dict) else None
    tr = tr if isinstance(tr, dict) else {}
    a = tr.get("audio") if isinstance(tr.get("audio"), dict) else {}
    v = tr.get("visual") if isinstance(tr.get("visual"), dict) else {}
    return a, v


def _dur_of(timeline):
    dur = _num(timeline.get("duration_s")) if isinstance(timeline, dict) else None
    if dur is not None and dur >= 0:
        return float(dur)
    mx = 0.0
    a, v = _tracks(timeline)
    for grp in (a, v):
        for lst in grp.values():
            if not isinstance(lst, list):
                continue
            for it in lst:
                r = item_range(it)
                if r and r[1] > mx:
                    mx = r[1]
    return mx


def _iso(ts):
    try:
        return time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(float(ts)))
    except Exception:
        return None


def flat_counts(timeline):
    """扁平轨道计数：audio/visual 各字段条目数（缺字段=0）。"""
    a, v = _tracks(timeline)
    out = {}
    for k in AUDIO_KEYS:
        lst = a.get(k)
        out[k] = len(lst) if isinstance(lst, list) else 0
    for k in VISUAL_KEYS:
        lst = v.get(k)
        out[k] = len(lst) if isinstance(lst, list) else 0
    return out


def event_label(it):
    """事件条目的可读标签：label / top[0][0] / labels[0] / event|class。"""
    if not isinstance(it, dict):
        return ""
    lab = it.get("label")
    if isinstance(lab, str) and lab.strip():
        return lab.strip()
    top = it.get("top")
    if isinstance(top, list) and top:
        first = top[0]
        if isinstance(first, (list, tuple)) and first:
            return str(first[0])
        if isinstance(first, str):
            return first
        if isinstance(first, dict):
            return str(first.get("label") or first.get("name") or "")
    labs = it.get("labels")
    if isinstance(labs, list) and labs:
        return str(labs[0])
    for k in ("event", "class", "kind"):
        val = it.get(k)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


# ---------------------------------------------------------------------------
# L0 manifest
# ---------------------------------------------------------------------------

def shard_count(timeline, shard_s=SHARD_S):
    dur = _dur_of(timeline)
    n = int(math.ceil(dur / float(shard_s))) if dur > 0 else 0
    return max(1, n)


def make_manifest(timeline, now=None, extra_warnings=None):
    timeline = timeline if isinstance(timeline, dict) else {}
    a, v = _tracks(timeline)
    warns = timeline.get("warnings") if isinstance(timeline.get("warnings"), list) else []
    warns = [str(w) for w in warns]
    if isinstance(extra_warnings, list):
        warns += [str(w) for w in extra_warnings]
    n = shard_count(timeline)
    return {
        "schema_version": SCHEMA_VERSION,
        "media_id": timeline.get("media_id"),
        "duration_s": _r3(_dur_of(timeline)),
        "media_kind": timeline.get("media_kind") or ("video" if timeline.get("has_video") is not False else "audio"),
        "has_video": timeline.get("has_video") if isinstance(timeline.get("has_video"), bool) else None,
        "counts": flat_counts(timeline),
        "objects_status": v.get("objects_status"),
        "audio_track": timeline.get("audio_track") or "missing",
        "quality": timeline.get("quality"),
        "alignment_check": timeline.get("alignment_check"),
        "warnings": warns,
        "generated_at": _iso(time.time() if now is None else now),
        "layers": {
            "l0": "manifest.json",
            "l1": "index.json",
            "l2": {"audio": "timeline/audio", "visual": "timeline/visual", "shard_s": SHARD_S, "shards": n},
            "l2_5": "tracks/objects.json",
            "l3": "keyframes/",
            "l4": {"relations": "relations.json", "judgments": "judgments/"},
        },
        "source": "sense_timeline.json",
    }


# ---------------------------------------------------------------------------
# L1 index（30s 固定分段 + 关键词倒排 + L4 登记）
# ---------------------------------------------------------------------------

_ASCII_WORD = re.compile(r"[A-Za-z][A-Za-z0-9_'-]{1,}")
_CJK_RUN = re.compile(r"[\u4e00-\u9fff]+")


def extract_terms(text, limit=12):
    """关键词提取：英文/数字词 + 中文整串/二元组（无分词依赖，简单稳定）。"""
    terms = []
    seen = set()

    def add(t):
        tl = str(t).strip().lower()
        if len(tl) < 2 or tl in seen:
            return
        seen.add(tl)
        terms.append(tl)

    s = str(text or "")
    for m in _ASCII_WORD.finditer(s):
        add(m.group(0))
    for run in _CJK_RUN.findall(s):
        if len(run) <= 6:
            add(run)
        else:
            for i in range(0, len(run) - 1, 2):
                add(run[i:i + 2])
    return terms[:limit]


def _overlaps(it, t0, t1):
    r = item_range(it)
    if r is None:
        return False
    return r[0] <= t1 and r[1] >= t0


def _section_context(a, v, t0, t1):
    """收集分段内的文本/标签/计数（供 summary 与 keywords 共用）。"""
    speech, ocr, ev_labels, obj_cls, speakers = [], [], [], [], []
    for it in a.get("speech") or []:
        if not isinstance(it, dict) or not _overlaps(it, t0, t1):
            continue
        tx = str(it.get("text") or "").strip()
        if tx:
            speech.append(tx)
        sp = it.get("speaker")
        if isinstance(sp, str) and sp.strip() and sp.strip() not in speakers:
            speakers.append(sp.strip())
    for it in v.get("ocr") or []:
        if isinstance(it, dict) and _overlaps(it, t0, t1):
            tx = str(it.get("text") or "").strip()
            if tx:
                ocr.append(tx)
    ev_count = 0
    for it in a.get("events") or []:
        if isinstance(it, dict) and _overlaps(it, t0, t1):
            ev_count += 1
            lab = event_label(it)
            if lab and lab not in ev_labels:
                ev_labels.append(lab)
    for it in a.get("speakers") or []:
        if isinstance(it, dict) and _overlaps(it, t0, t1):
            sp = it.get("id")
            if isinstance(sp, str) and sp.strip() and sp.strip() not in speakers:
                speakers.append(sp.strip())
    obj_count = 0
    for it in v.get("objects") or []:
        if isinstance(it, dict) and _overlaps(it, t0, t1):
            obj_count += 1
            cls = str(it.get("cls") or it.get("label") or "unknown").strip() or "unknown"
            obj_cls.append(cls)
    shot_count = 0
    for it in v.get("shots") or []:
        if isinstance(it, dict) and _overlaps(it, t0, t1):
            shot_count += 1
    return {"speech": speech, "ocr": ocr, "ev_labels": ev_labels, "obj_cls": obj_cls,
            "speakers": speakers, "ev_count": ev_count, "obj_count": obj_count,
            "ocr_count": len(ocr), "shot_count": shot_count}


def _summary_of(ctx):
    parts = []
    if ctx["speech"]:
        parts.append("说：" + " / ".join(ctx["speech"]))
    if ctx["ocr"]:
        parts.append("字：" + " / ".join(ctx["ocr"]))
    if ctx["ev_labels"]:
        parts.append("声：" + "、".join(ctx["ev_labels"][:4]))
    if ctx["obj_cls"]:
        counts = {}
        for c in ctx["obj_cls"]:
            counts[c] = counts.get(c, 0) + 1
        top = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:5]
        parts.append("物：" + "、".join("%s×%d" % (k, n) for k, n in top))
    if not parts:
        parts.append("无可用摘要（音频轨可能缺失或未检测到内容）")
    return "；".join(parts)[:320]


def _keywords_of(ctx, limit=14):
    text = " ".join(ctx["speech"] + ctx["ocr"] + ctx["ev_labels"])
    terms = extract_terms(text, limit)
    seen = set(terms)
    # 物体类别 / 说话人也进倒排（作为标签词）
    for extra in ctx["obj_cls"] + ctx["speakers"]:
        tl = str(extra).strip().lower()
        if len(tl) >= 2 and tl not in seen:
            seen.add(tl)
            terms.append(tl)
    return terms[:limit]


def make_sections(timeline, section_s=SECTION_S):
    timeline = timeline if isinstance(timeline, dict) else {}
    dur = _dur_of(timeline)
    a, v = _tracks(timeline)
    if dur <= 0:
        return []
    sec_s = float(section_s) if section_s and float(section_s) > 0 else SECTION_S
    n = int(math.ceil(dur / sec_s))
    sections = []
    inv = {}
    for i in range(n):
        t0 = _r3(i * sec_s)
        t1 = _r3(min(dur, (i + 1) * sec_s))
        ctx = _section_context(a, v, t0, t1)
        kws = _keywords_of(ctx)
        sections.append({
            "t0": t0,
            "t1": t1,
            "summary": _summary_of(ctx),
            "keywords": kws,
            "speakers": ctx["speakers"][:6],
            "event_count": ctx["ev_count"],
            "object_count": ctx["obj_count"],
            "ocr_count": ctx["ocr_count"],
            "shot_count": ctx["shot_count"],
        })
        for term in kws:
            lst = inv.setdefault(term, [])
            if t0 not in lst and len(lst) < 500:
                lst.append(t0)
    keywords = [{"term": term, "t0s": t0s, "count": len(t0s)} for term, t0s in sorted(inv.items())]
    return sections, keywords


def normalize_l4(l4):
    out = {"relations": None, "judgments": []}
    if not isinstance(l4, dict):
        return out
    rel = l4.get("relations")
    if isinstance(rel, dict) and rel.get("exists"):
        out["relations"] = {
            "exists": True,
            "count": int(rel.get("count") or 0),
            "updated_at": rel.get("updated_at"),
        }
    js = l4.get("judgments")
    if isinstance(js, list):
        for j in js:
            if not isinstance(j, dict):
                continue
            out["judgments"].append({
                "id": j.get("id"),
                "template": j.get("template"),
                "t0": j.get("t0"),
                "t1": j.get("t1"),
                "reviewed_by_agent": bool(j.get("reviewed_by_agent", False)),
            })
    return out


def make_index(timeline, l4=None, now=None, section_s=SECTION_S):
    timeline = timeline if isinstance(timeline, dict) else {}
    sections, keywords = make_sections(timeline, section_s=section_s)
    return {
        "schema_version": SCHEMA_VERSION,
        "media_id": timeline.get("media_id"),
        "duration_s": _r3(_dur_of(timeline)),
        "section_s": float(section_s),
        "generated_at": _iso(time.time() if now is None else now),
        "sections": sections,
        "keywords": keywords,
        "l4": normalize_l4(l4),
    }


# ---------------------------------------------------------------------------
# L2 分片（固定 300s）
# ---------------------------------------------------------------------------

def _shard_of(it, shard_s, n):
    r = item_range(it)
    if r is None:
        return 0
    idx = int(r[0] // float(shard_s))
    if idx < 0:
        idx = 0
    if idx >= n:
        idx = n - 1
    return idx


def make_shards(timeline, shard_s=SHARD_S):
    """→ {"audio": [shard,...], "visual": [shard,...]}；每片与 tracks 同构（只含 list 轨道）。"""
    timeline = timeline if isinstance(timeline, dict) else {}
    a, v = _tracks(timeline)
    dur = _dur_of(timeline)
    shard_s = float(shard_s) if shard_s and float(shard_s) > 0 else SHARD_S
    n = max(1, int(math.ceil(dur / shard_s)) if dur > 0 else 0)
    out = {"audio": [], "visual": []}
    for kind, src in (("audio", a), ("visual", v)):
        keys = [k for k, val in src.items() if isinstance(val, list)]
        buckets = []
        for i in range(n):
            buckets.append({
                "schema_version": SCHEMA_VERSION,
                "kind": kind,
                "shard": i,
                "t0": _r3(i * shard_s),
                "t1": _r3(min(dur, (i + 1) * shard_s)) if dur > 0 else 0.0,
                "media_id": timeline.get("media_id"),
                "duration_s": _r3(dur),
                "tracks": {k: [] for k in keys},
            })
        for k in keys:
            for it in src.get(k) or []:
                buckets[_shard_of(it, shard_s, n)]["tracks"][k].append(it)
        out[kind] = buckets
    return out


# ---------------------------------------------------------------------------
# L2.5 物体轨迹聚合（按 track_id）
# ---------------------------------------------------------------------------

def make_object_tracks(timeline, now=None):
    timeline = timeline if isinstance(timeline, dict) else {}
    _, v = _tracks(timeline)
    objs = v.get("objects") if isinstance(v.get("objects"), list) else []
    agg = {}
    order = []
    for i, it in enumerate(objs):
        if not isinstance(it, dict):
            continue
        tid = it.get("track_id")
        tid = str(tid).strip() if tid not in (None, "") else ("obj#%d" % i)
        cls = str(it.get("cls") or it.get("label") or "unknown").strip() or "unknown"
        r = item_range(it) or (0.0, 0.0)
        rec = agg.get(tid)
        if rec is None:
            rec = {"cls_counts": {}, "t0": r[0], "t1": r[1], "confs": [], "states_n": 0, "samples": []}
            agg[tid] = rec
            order.append(tid)
        rec["cls_counts"][cls] = rec["cls_counts"].get(cls, 0) + 1
        rec["t0"] = min(rec["t0"], r[0])
        rec["t1"] = max(rec["t1"], r[1])
        c0 = _num(it.get("conf"))
        if c0 is not None:
            rec["confs"].append(c0)
        states = it.get("states") if isinstance(it.get("states"), list) else []
        rec["states_n"] += len(states)
        for st in states:
            if not isinstance(st, dict):
                continue
            t = _num(st.get("t"))
            c = _num(st.get("conf"))
            if c is not None:
                rec["confs"].append(c)
            if t is not None and len(rec["samples"]) < 64:
                rec["samples"].append({"t": _r3(t), "conf": round(c, 4) if c is not None else None})
    tracks = []
    for tid in order:
        rec = agg[tid]
        cls = max(rec["cls_counts"].items(), key=lambda kv: (kv[1], kv[0]))[0]
        samples = rec["samples"]
        if len(samples) > 8:
            step = (len(samples) - 1) / 7.0
            samples = [samples[int(round(i * step))] for i in range(8)]
        conf = round(sum(rec["confs"]) / len(rec["confs"]), 4) if rec["confs"] else None
        tracks.append({
            "track_id": tid,
            "cls": cls,
            "t0": _r3(rec["t0"]),
            "t1": _r3(rec["t1"]),
            "conf": conf,
            "n_states": rec["states_n"],
            "samples": samples,
        })
    tracks.sort(key=lambda t: (t["t0"], t["track_id"]))
    return {
        "schema_version": SCHEMA_VERSION,
        "media_id": timeline.get("media_id"),
        "generated_at": _iso(time.time() if now is None else now),
        "objects_status": v.get("objects_status"),
        "total": len(tracks),
        "tracks": tracks,
    }


# ---------------------------------------------------------------------------
# L4 登记（从磁盘读 relations.json / judgments/*.json）
# ---------------------------------------------------------------------------

def collect_l4(media_dir):
    """读已有 L4 派生层 → index.l4 登记（不生成新关系/判断卡）。"""
    rel = None
    p = os.path.join(media_dir, "relations.json")
    if os.path.isfile(p):
        try:
            with open(p, "r", encoding="utf-8") as f:
                rec = json.load(f)
            links = None
            if isinstance(rec, dict):
                r = rec.get("relations")
                if isinstance(r, dict) and isinstance(r.get("links"), list):
                    links = r["links"]
                elif isinstance(rec.get("links"), list):
                    links = rec["links"]
            updated = rec.get("generated_at") if isinstance(rec, dict) else None
            if not updated:
                updated = _iso(os.path.getmtime(p))
            rel = {"exists": True, "count": len(links) if isinstance(links, list) else 0,
                   "updated_at": updated}
        except Exception:
            rel = {"exists": False, "count": 0, "updated_at": None}
    judgments = []
    jdir = os.path.join(media_dir, "judgments")
    if os.path.isdir(jdir):
        for name in sorted(os.listdir(jdir)):
            if not name.endswith(".json"):
                continue
            try:
                with open(os.path.join(jdir, name), "r", encoding="utf-8") as f:
                    rec = json.load(f)
            except Exception:
                continue
            if not isinstance(rec, dict):
                continue
            card = rec.get("card") if isinstance(rec.get("card"), dict) else {}
            win = card.get("window") if isinstance(card.get("window"), list) else None
            if not win and isinstance(rec.get("window"), list):
                win = rec.get("window")
            t0 = _num(win[0]) if isinstance(win, list) and len(win) > 0 else None
            t1 = _num(win[1]) if isinstance(win, list) and len(win) > 1 else None
            jid = rec.get("judgment_id") if isinstance(rec.get("judgment_id"), str) else name[:-5]
            judgments.append({
                "id": jid,
                "template": rec.get("template"),
                "t0": t0,
                "t1": t1,
                "reviewed_by_agent": bool(card.get("reviewed_by_agent", rec.get("reviewed_by_agent", False))),
            })
    return {"relations": rel, "judgments": judgments}


# ---------------------------------------------------------------------------
# 原子写盘
# ---------------------------------------------------------------------------

def _atomic_write_json(path, obj):
    d = os.path.dirname(path)
    if d:
        os.makedirs(d, exist_ok=True)
    tmp = "%s.%d.%s.tmp" % (path, os.getpid(), secrets.token_hex(4))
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


def write_layers(media_dir, timeline, l4=None, now=None):
    """写 L0/L1/L2/L2.5 全部文件（覆盖旧的同层派生）。单文件失败只记 warning，不抛。"""
    now = time.time() if now is None else now
    if l4 is None:
        l4 = collect_l4(media_dir)
    files = []
    warnings = []

    def put(relpath, obj):
        path = os.path.join(media_dir, relpath)
        try:
            _atomic_write_json(path, obj)
            files.append(relpath)
        except Exception as e:  # noqa: BLE001
            warnings.append("%s 写入失败（%s: %s）" % (relpath, type(e).__name__, e))

    put("manifest.json", make_manifest(timeline, now=now, extra_warnings=warnings))
    put("index.json", make_index(timeline, l4=l4, now=now))
    put("tracks/objects.json", make_object_tracks(timeline, now=now))
    shards = make_shards(timeline)
    for kind in ("audio", "visual"):
        keep = set()
        for sh in shards[kind]:
            name = "%s_%04d.json" % (kind, sh["shard"])
            keep.add(name)
            put(os.path.join("timeline", kind, name), sh)
        # 清理旧的多余分片（只删本模块命名的 *_NNNN.json，防止长片缩短后残留）
        d = os.path.join(media_dir, "timeline", kind)
        try:
            for name in os.listdir(d):
                if re.match(r"^%s_\d{4,}\.json$" % kind, name) and name not in keep:
                    try:
                        os.unlink(os.path.join(d, name))
                    except Exception:
                        pass
        except Exception:
            pass
    return {"ok": not warnings, "files": files, "warnings": warnings}


def refresh_index_l4(media_dir, l4=None):
    """只刷新 index.json 的 l4 登记（relations/judgments 落盘后调用）。返回是否成功。"""
    path = os.path.join(media_dir, "index.json")
    if not os.path.isfile(path):
        return False
    try:
        with open(path, "r", encoding="utf-8") as f:
            idx = json.load(f)
        if not isinstance(idx, dict):
            return False
        fresh = normalize_l4(collect_l4(media_dir) if l4 is None else l4)
        if idx.get("l4") == fresh:
            return True
        idx["l4"] = fresh
        _atomic_write_json(path, idx)
        return True
    except Exception:
        return False


# ---------------------------------------------------------------------------
# 响应构造（含硬字符预算）
# ---------------------------------------------------------------------------

def _jlen(obj):
    return len(json.dumps(obj, ensure_ascii=False))


def _clip(s, n):
    s = str(s)
    return s if len(s) <= n else s[:n] + "…"


def build_outline(mid, timeline, index, l4=None, max_chars=OUTLINE_MAX_CHARS):
    """L0+L1 → outline 响应（硬上限 max_chars 个字符，含 JSON 结构）。"""
    index = index if isinstance(index, dict) else {}
    l4n = normalize_l4(l4 if l4 is not None else index.get("l4"))
    raw = index.get("sections") if isinstance(index.get("sections"), list) else []
    kws = index.get("keywords") if isinstance(index.get("keywords"), list) else []

    def mk(summary_n, kw_n, spk_n):
        out = []
        for s in raw:
            if not isinstance(s, dict):
                continue
            r = item_range(s)
            if r is None:
                continue
            item = {
                "t0": _r3(r[0]),
                "t1": _r3(r[1]),
                "summary": _clip(s.get("summary") or "", summary_n),
            }
            if kw_n and isinstance(s.get("keywords"), list):
                item["keywords"] = [str(k) for k in s["keywords"][:kw_n]]
            if spk_n and isinstance(s.get("speakers"), list):
                item["speakers"] = [str(k) for k in s["speakers"][:spk_n]]
            for k in ("event_count", "object_count", "ocr_count", "shot_count"):
                v = s.get(k)
                if isinstance(v, int) and not isinstance(v, bool):
                    item[k] = v
            out.append(item)
        return out

    counts = {
        "sections": len(raw),
        "keywords": len(kws),
        "tracks": flat_counts(timeline) if isinstance(timeline, dict) else {},
    }
    out = {
        "ok": True,
        "id": mid,
        "media_id": mid,
        "schema_version": SCHEMA_VERSION,
        "duration_s": _r3(_dur_of(timeline)) if isinstance(timeline, dict) else 0.0,
        "section_s": index.get("section_s") if index.get("section_s") is not None else SECTION_S,
        "sections": mk(140, 4, 3),
        "counts": counts,
        "l4": {"relations": l4n.get("relations"), "judgments": l4n.get("judgments")[:12]},
        "truncated": False,
    }
    jtotal = len(l4n.get("judgments") or [])
    if jtotal > 12:
        out["l4"]["judgments_total"] = jtotal
        out["truncated"] = True

    if _jlen(out) <= max_chars:
        if jtotal > 12:
            cand = dict(out)
            cand["note"] = "judgments 仅列前 12 条（已截断）；完整清单在 judgments/ 目录"
            if _jlen(cand) <= max_chars:
                out = cand
        return out

    # 第二轮：摘要更短、去关键词
    out["sections"] = mk(80, 0, 0)
    if _jlen(out) <= max_chars:
        out["truncated"] = True
        out["note"] = "部分摘要已压缩；请用 sense_search 或 sense_window 细看"
        return out

    # 第三轮：裁 l4 judgments（3 → 1 → 0），再裁 sections 尾部
    for keep in (3, 1, 0):
        if len(out["l4"]["judgments"]) > keep:
            out["l4"]["judgments_total"] = jtotal
            out["l4"]["judgments"] = out["l4"]["judgments"][:keep]
        if _jlen(out) <= max_chars:
            break
    out["truncated"] = True

    def _set_note():
        removed = len(raw) - len(out["sections"])
        if removed > 0:
            out["note"] = "…还有 %d 段（已截断；请用 sense_search 或 sense_window 缩窗）" % removed
        else:
            out["note"] = "摘要已压缩（已截断；请用 sense_search 或 sense_window 缩窗）"

    _set_note()
    while _jlen(out) > max_chars:
        if out["sections"]:
            out["sections"].pop()
            _set_note()
            continue
        if out.get("note"):
            out.pop("note", None)
            continue
        # 极端兜底：返回最小骨架，保证不超硬上限
        if _jlen(out) > max_chars:
            out = {
                "ok": True, "id": mid, "media_id": mid, "schema_version": SCHEMA_VERSION,
                "duration_s": out["duration_s"], "sections": [], "truncated": True,
                "counts": {"sections": len(raw), "keywords": len(kws)},
                "l4": {"relations": None, "judgments": []},
            }
        break
    return out


def _snippet_around(text, needle, width=160):
    s = str(text or "")
    pos = s.casefold().find(needle)
    if pos < 0:
        return _clip(s, width)
    if len(s) <= width:
        return s
    q = len(needle)
    start = max(0, pos - max(0, (width - q) // 4))
    end = min(len(s), start + width)
    if end - start < width:
        start = max(0, end - width)
    sn = s[start:end]
    if start > 0:
        sn = "…" + sn
    if end < len(s):
        sn = sn + "…"
    return _clip(sn, width + 2)


def _iter_text_sources(timeline, index):
    """(track, t0, t1, text) 可检索源：speech/ocr/events/speakers/objects/shots/scenes/summary。"""
    a, v = _tracks(timeline)
    order = []

    def add(track, it, text):
        r = item_range(it)
        if r is None or not text:
            return
        order.append((track, r[0], r[1], str(text)))

    for it in a.get("speech") or []:
        if isinstance(it, dict):
            add("speech", it, it.get("text"))
    for it in a.get("events") or []:
        if isinstance(it, dict):
            lab = event_label(it)
            extra = it.get("label") if isinstance(it.get("label"), str) else ""
            add("events", it, " ".join(x for x in (lab, extra) if x))
    for it in a.get("speakers") or []:
        if isinstance(it, dict):
            sp = it.get("id") or it.get("speaker") or it.get("label")
            add("speakers", it, sp)
    for it in v.get("ocr") or []:
        if isinstance(it, dict):
            add("ocr", it, it.get("text"))
    for it in v.get("objects") or []:
        if isinstance(it, dict):
            add("objects", it, it.get("cls") or it.get("label"))
    for it in v.get("shots") or []:
        if isinstance(it, dict):
            lab = it.get("label") or it.get("text") or it.get("type") or it.get("summary")
            add("shots", it, lab)
    for it in v.get("scenes") or []:
        if isinstance(it, dict):
            lab = it.get("label") or it.get("text") or it.get("summary") or it.get("title")
            add("scenes", it, lab)
    # summaries：L1 index 的分段摘要
    if isinstance(index, dict) and isinstance(index.get("sections"), list):
        for s in index["sections"]:
            if not isinstance(s, dict):
                continue
            r = item_range(s)
            if r is None:
                continue
            kws = s.get("keywords") if isinstance(s.get("keywords"), list) else []
            text = " ".join(str(x) for x in (s.get("summary") or s.get("title") or s.get("text") or "", " ".join(str(k) for k in kws)) if x)
            if text.strip():
                order.append(("summary", r[0], r[1], text))
    return order


def _norm_tracks_filter(tracks):
    if tracks is None:
        return None
    if isinstance(tracks, str):
        parts = [p.strip() for p in tracks.split(",") if p.strip()]
    elif isinstance(tracks, (list, tuple)):
        parts = [str(p).strip() for p in tracks if str(p).strip()]
    else:
        return None
    return [p.lower() for p in parts]


def _track_matches(track, group, flt):
    if not flt:
        return True
    for f in flt:
        if f == track or f == group:
            return True
        if "." in f and f.split(".", 1)[1] == track:
            return True
    return False


def search(timeline, index, query, tracks=None, limit=SEARCH_LIMIT_DEFAULT, max_chars=SEARCH_MAX_CHARS, mid=None):
    """在 timeline + L1 摘要中做子串（大小写不敏感）检索，返回硬预算内的 hits。"""
    q = str(query or "").strip()
    needle = q.casefold()
    try:
        limit = int(limit)
    except (TypeError, ValueError):
        limit = SEARCH_LIMIT_DEFAULT
    limit = max(1, min(SEARCH_LIMIT_MAX, limit))
    flt = _norm_tracks_filter(tracks)
    hits_all = []
    if needle:
        for track, t0, t1, text in _iter_text_sources(timeline, index):
            group = "audio" if track in TRACK_GROUPS["audio"] else ("visual" if track in TRACK_GROUPS["visual"] else "summary")
            if not _track_matches(track, group, flt):
                continue
            if needle not in text.casefold():
                continue
            hits_all.append({"t0": _r3(t0), "t1": _r3(t1), "track": track,
                             "snippet": _snippet_around(text, needle)})
    # 按 t0 稳定排序（同 t0 保留来源顺序）
    hits_all.sort(key=lambda h: h["t0"])
    total = len(hits_all)
    out = {
        "ok": True,
        "id": mid,
        "query": q,
        "hits": [],
        "total": total,
        "returned": 0,
        "limit": limit,
        "truncated": False,
    }
    if flt is not None:
        out["tracks"] = flt
    picked = []
    for h in hits_all:
        if len(picked) >= limit:
            break
        cand = dict(out)
        cand["hits"] = picked + [h]
        if _jlen(cand) > max_chars:
            # 单条过长：缩小 snippet 再试
            h2 = dict(h)
            h2["snippet"] = _clip(h2["snippet"], 40)
            cand["hits"] = picked + [h2]
            if _jlen(cand) > max_chars:
                break
            picked.append(h2)
        else:
            picked.append(h)
    out["hits"] = picked
    out["returned"] = len(picked)
    if total > len(picked):
        out["truncated"] = True
        out["note"] = "…还有 %d 条（已截断；请加 tracks 过滤、提高 limit 或缩窄关键词）" % (total - len(picked))
        # note 也可能把预算顶破：截短 note
        if _jlen(out) > max_chars:
            out["note"] = "…还有 %d 条（已截断）" % (total - len(picked))
        while _jlen(out) > max_chars and out["hits"]:
            out["hits"].pop()
            out["returned"] = len(out["hits"])
            out["note"] = "…还有 %d 条（已截断）" % (total - len(out["hits"]))
        if _jlen(out) > max_chars:
            out.pop("note", None)
            out["truncated"] = True
    return out


def objects_view(media_id, tracks_obj, t0=None, t1=None, track_id=None, limit=OBJECTS_LIMIT_DEFAULT):
    """L2.5 物体轨查询：按 track_id / 窗口过滤后截断到 limit。"""
    src = tracks_obj
    if isinstance(src, dict):
        src = src.get("tracks") if isinstance(src.get("tracks"), list) else []
    src = src if isinstance(src, list) else []
    try:
        limit = int(limit)
    except (TypeError, ValueError):
        limit = OBJECTS_LIMIT_DEFAULT
    limit = max(1, min(OBJECTS_LIMIT_MAX, limit))
    t0 = _num(t0)
    t1 = _num(t1)
    if t0 is not None and t1 is not None and t1 < t0:
        raise ValueError("t1 必须 >= t0")
    tid = track_id.strip() if isinstance(track_id, str) and track_id.strip() else None
    picked = []
    for it in src:
        if not isinstance(it, dict):
            continue
        if tid is not None and str(it.get("track_id")) != tid:
            continue
        r = item_range(it)
        if r is None:
            continue
        if t0 is not None and r[1] < t0:
            continue
        if t1 is not None and r[0] > t1:
            continue
        picked.append({
            "track_id": it.get("track_id"),
            "cls": it.get("cls"),
            "t0": _r3(r[0]),
            "t1": _r3(r[1]),
            "conf": it.get("conf"),
            "n_states": it.get("n_states"),
            "samples": it.get("samples") if isinstance(it.get("samples"), list) else [],
        })
    total = len(picked)
    out = {
        "ok": True,
        "id": media_id,
        "total": total,
        "returned": min(total, limit),
        "tracks": picked[:limit],
        "truncated": total > limit,
        "limit": limit,
    }
    if tid is not None:
        out["track_id"] = tid
    if t0 is not None or t1 is not None:
        out["window"] = [t0, t1]
    if total > limit:
        out["note"] = "…还有 %d 条（已截断；请加 track_id 或缩窗）" % (total - limit)
    return out
