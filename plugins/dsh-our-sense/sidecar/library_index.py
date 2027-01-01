# -*- coding: utf-8 -*-
"""library_index.py — 观听·见微 跨素材库检索 0.3.0（库级总索引 + 跨素材检索）。

对外：
    list_media(data_dir) -> list[dict]
    search(data_dir, query, *, tracks=None, limit=20, media_id=None,
           ids=None, per_media_limit=3, max_chars=3500, mode="all") -> dict
    status(data_dir) -> dict

数据布局：
    <data_dir>/media/<id>/sense_timeline.json   时间轴（检索正文来源）
    <data_dir>/media/<id>/index.json            L1 分层（sections/keywords；缺则惰性补建）
    <data_dir>/library_index.json               库级总索引（按媒体记录 index.json mtime、
                                               标题、时长、媒体类型、关键词倒排引用；
                                               不复制整条时间轴正文）

库级索引刷新（每次 search 前）：仅新增目录或 index.json mtime 变化时才局部更新；
缺失 index.json 的旧素材惰性补建 L1 层（sense_layer.make_index 写盘）；坏 timeline /
坏 index.json 跳过并记 skipped_media，绝不拖垮整库。list_media / status 只读，不触发刷新。

依赖：Python 标准库 + 同目录 sense_layer（可选；缺失时检索用内置等价实现，
但"惰性补建 index.json"需要 sense_layer.make_index，缺失时该素材记 skipped）。
"""
from __future__ import annotations

import json
import os
import time

try:
    import sense_layer as _sl
except Exception:  # pragma: no cover - 独立运行时降级为内置实现
    _sl = None

LIB_SCHEMA = "library-index-1"
LIBRARY_INDEX_FILE = "library_index.json"

DEFAULT_LIMIT = 20
MAX_LIMIT = 50
DEFAULT_PER_MEDIA_LIMIT = 3
MAX_PER_MEDIA_LIMIT = 50
DEFAULT_MAX_CHARS = 3500
MIN_MAX_CHARS = 200
MAX_SCAN_MEDIA = 500
STATUS_MEDIA_MAX = 200
SNIPPET_WIDTH = 200

_FALLBACK_TRACKS = ("speech", "events", "speakers", "ocr", "objects", "shots", "scenes", "summary")
_FALLBACK_GROUPS = {"audio": ("speech", "events", "speakers"),
                    "visual": ("ocr", "objects", "shots", "scenes")}

SEARCH_TRACKS = tuple(getattr(_sl, "SEARCH_TRACKS", _FALLBACK_TRACKS)) if _sl is not None else _FALLBACK_TRACKS
TRACK_GROUPS = dict(getattr(_sl, "TRACK_GROUPS", _FALLBACK_GROUPS)) if _sl is not None else dict(_FALLBACK_GROUPS)

# 允许的 tracks 取值：轨道名 / 组名（audio、visual）/ 组前缀形式（audio.speech、visual.ocr）
_ALLOWED_TRACKS = set()
_ALLOWED_TRACKS.update(str(t).lower() for t in SEARCH_TRACKS)
_ALLOWED_TRACKS.add("audio")
_ALLOWED_TRACKS.add("visual")
for _g, _names in TRACK_GROUPS.items():
    for _n in _names:
        _ALLOWED_TRACKS.add("%s.%s" % (_g, str(_n).lower()))

# 命中字段映射：match_field = 该轨道里承载可检索文本的字段名
_MATCH_FIELD = {
    "speech": "text",
    "events": "label",
    "speakers": "speaker",
    "ocr": "text",
    "objects": "cls",
    "shots": "label",
    "scenes": "label",
    "summary": "summary",
}

_ENTRY_REQUIRED_KEYS = ("id", "media_id", "title", "duration_s", "media_type",
                        "index_mtime", "keywords", "indexed_at")


# ---------------------------------------------------------------------------
# 内置等价实现（sense_layer 缺失时兜底；行为与 sense_layer 保持一致）
# ---------------------------------------------------------------------------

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


def _clip(s, n):
    s = str(s)
    return s if len(s) <= n else s[:n] + "…"


def _item_range(it):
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


def _event_label(it):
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


def _tracks_of(timeline):
    tr = timeline.get("tracks") if isinstance(timeline, dict) else None
    tr = tr if isinstance(tr, dict) else {}
    a = tr.get("audio") if isinstance(tr.get("audio"), dict) else {}
    v = tr.get("visual") if isinstance(tr.get("visual"), dict) else {}
    return a, v


def _iter_sources_impl(timeline, index):
    """(track, t0, t1, text)：speech/events/speakers/ocr/objects/shots/scenes/summary。"""
    a, v = _tracks_of(timeline)
    order = []

    def add(track, it, text):
        r = _item_range(it)
        if r is None or not text:
            return
        order.append((track, r[0], r[1], str(text)))

    for it in a.get("speech") or []:
        if isinstance(it, dict):
            add("speech", it, it.get("text"))
    for it in a.get("events") or []:
        if isinstance(it, dict):
            lab = _event_label(it)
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
    if isinstance(index, dict) and isinstance(index.get("sections"), list):
        for s in index["sections"]:
            if not isinstance(s, dict):
                continue
            r = _item_range(s)
            if r is None:
                continue
            kws = s.get("keywords") if isinstance(s.get("keywords"), list) else []
            text = " ".join(str(x) for x in (s.get("summary") or s.get("title") or s.get("text") or "",
                                             " ".join(str(k) for k in kws)) if x)
            if text.strip():
                order.append(("summary", r[0], r[1], text))
    return order


def _snippet_around_impl(text, needle, width=160):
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


def _track_matches_impl(track, group, flt):
    if not flt:
        return True
    for f in flt:
        if f == track or f == group:
            return True
        if "." in f and f.split(".", 1)[1] == track:
            return True
    return False


def _iter_sources(timeline, index):
    if _sl is not None and hasattr(_sl, "_iter_text_sources"):
        return _sl._iter_text_sources(timeline, index)
    return _iter_sources_impl(timeline, index)


def _snippet(text, needle, width):
    if _sl is not None and hasattr(_sl, "_snippet_around"):
        return _sl._snippet_around(text, needle, width)
    return _snippet_around_impl(text, needle, width)


def _track_matches(track, group, flt):
    if _sl is not None and hasattr(_sl, "_track_matches"):
        return _sl._track_matches(track, group, flt)
    return _track_matches_impl(track, group, flt)


def _group_of(track):
    if track in TRACK_GROUPS.get("audio", ()):
        return "audio"
    if track in TRACK_GROUPS.get("visual", ()):
        return "visual"
    return "summary"


def _match_field(track):
    return _MATCH_FIELD.get(track, track)


# ---------------------------------------------------------------------------
# 参数校验
# ---------------------------------------------------------------------------

def _norm_limit(limit):
    if limit is None:
        return DEFAULT_LIMIT
    if isinstance(limit, bool) or not isinstance(limit, int):
        raise ValueError("limit must be a positive integer")
    if limit < 1:
        raise ValueError("limit must be >= 1")
    return min(limit, MAX_LIMIT)


def _norm_per_media_limit(v):
    if v is None:
        return DEFAULT_PER_MEDIA_LIMIT
    if isinstance(v, bool) or not isinstance(v, int) or v < 1:
        raise ValueError("per_media_limit must be a positive integer")
    return min(v, MAX_PER_MEDIA_LIMIT)


def _norm_max_chars(v):
    if v is None:
        return DEFAULT_MAX_CHARS
    if isinstance(v, bool) or not isinstance(v, int) or v < MIN_MAX_CHARS:
        raise ValueError("max_chars must be an integer >= %d" % MIN_MAX_CHARS)
    return v


def _check_mode(mode):
    if mode is None:
        return
    if not isinstance(mode, str) or mode.strip().lower() != "all":
        raise ValueError("unknown mode: %r (only 'all' is supported)" % (mode,))


def _norm_ids(ids):
    """None（不限）| list/tuple[str] → 去重保序的 id 列表；[] 表示空子集。"""
    if ids is None:
        return None
    if not isinstance(ids, (list, tuple)):
        raise ValueError("ids must be a list of strings")
    out = []
    for v in ids:
        if not isinstance(v, str):
            raise ValueError("ids must be a list of strings")
        s = v.strip()
        if s and s not in out:
            out.append(s)
    return out


def _norm_tracks(tracks):
    """None / str（逗号分隔）/ list[str] → 规范化小写列表；未知值 raise ValueError。"""
    if tracks is None:
        return None
    if isinstance(tracks, str):
        parts = [p.strip() for p in tracks.split(",") if p.strip()]
    elif isinstance(tracks, (list, tuple)):
        parts = []
        for p in tracks:
            if not isinstance(p, str):
                raise ValueError("tracks list must contain strings")
            s = p.strip()
            if s:
                parts.append(s)
    else:
        raise ValueError("tracks must be None, str or list[str]")
    out = []
    for p in parts:
        t = p.lower()
        if t not in _ALLOWED_TRACKS:
            raise ValueError("unknown track: %s" % p)
        if t not in out:
            out.append(t)
    return out if out else None


# ---------------------------------------------------------------------------
# 读盘 / 写盘
# ---------------------------------------------------------------------------

def _read_json(path):
    """读单个 JSON 文件一次 → (obj, err)；err 为 None 表示成功。"""
    try:
        with open(path, "r", encoding="utf-8") as f:
            obj = json.load(f)
    except (OSError, ValueError) as e:
        return None, "%s: %s" % (type(e).__name__, e)
    return obj, None


def _atomic_write_json(path, obj):
    if _sl is not None and hasattr(_sl, "_atomic_write_json"):
        _sl._atomic_write_json(path, obj)
        return
    d = os.path.dirname(path)
    if d:
        os.makedirs(d, exist_ok=True)
    tmp = "%s.%d.%s.tmp" % (path, os.getpid(), os.urandom(4).hex())
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    finally:
        try:
            if os.path.exists(tmp):
                os.unlink(tmp)
        except OSError:
            pass


def _jlen(obj):
    return len(json.dumps(obj, ensure_ascii=False))


def _iter_candidates(data_dir):
    """枚举 <data_dir>/media/*/sense_timeline.json → [{"id","mdir","path","mtime"}]。

    按 mtime 降序、id 升序（与 sense_server._scan_media 的排序一致）。不读文件内容。
    """
    root = os.path.join(os.fspath(data_dir), "media")
    try:
        names = os.listdir(root)
    except OSError:
        return []
    out = []
    for name in names:
        try:
            mdir = os.path.join(root, name)
            if not os.path.isdir(mdir):
                continue
            tl_path = os.path.join(mdir, "sense_timeline.json")
            if not os.path.isfile(tl_path):
                continue
            try:
                mtime = float(os.path.getmtime(tl_path))
            except OSError:
                mtime = 0.0
        except OSError:
            continue
        out.append({"id": name, "mdir": mdir, "path": tl_path, "mtime": mtime})
    out.sort(key=lambda it: (-it["mtime"], it["id"]))
    return out


# ---------------------------------------------------------------------------
# 库级总索引
# ---------------------------------------------------------------------------

def _mtime_eq(a, b):
    try:
        return abs(float(a) - float(b)) <= 1e-6
    except (TypeError, ValueError):
        return False


def _entry_ok(e):
    return isinstance(e, dict) and all(k in e for k in _ENTRY_REQUIRED_KEYS)


def _media_id_of(tl, mid):
    v = tl.get("media_id") if isinstance(tl, dict) else None
    if isinstance(v, str) and v.strip():
        return v.strip()
    return mid


def _title_of(tl, mid):
    t = tl.get("title") if isinstance(tl, dict) else None
    if isinstance(t, str) and t.strip():
        return t.strip()
    return _media_id_of(tl, mid)


def _media_type(tl):
    """显式 media_type 优先；否则按 tracks 推断 video / audio / unknown。"""
    mt = tl.get("media_type") if isinstance(tl, dict) else None
    if isinstance(mt, str) and mt.strip():
        return mt.strip().lower()
    a, v = _tracks_of(tl)
    for k in ("ocr", "shots", "keyframes", "objects", "scenes"):
        lst = v.get(k)
        if isinstance(lst, list) and lst:
            return "video"
    for k in ("speech", "events", "speakers", "vad", "acoustics"):
        lst = a.get(k)
        if isinstance(lst, list) and lst:
            return "audio"
    return "unknown"


def _keyword_refs(index):
    """关键词倒排引用：{term: [[t0, t1], ...]}（每词最多 500 处引用）。"""
    refs = {}
    if not isinstance(index, dict):
        return refs
    sections = index.get("sections")
    if isinstance(sections, list):
        for s in sections:
            if not isinstance(s, dict):
                continue
            r = _item_range(s)
            if r is None:
                continue
            kws = s.get("keywords") if isinstance(s.get("keywords"), list) else []
            for kw in kws:
                if not isinstance(kw, str):
                    continue
                term = kw.strip()[:80]
                if not term:
                    continue
                lst = refs.setdefault(term, [])
                ref = [r[0], r[1]]
                if len(lst) < 500 and ref not in lst:
                    lst.append(ref)
        return refs
    # 回退：顶层 keywords = [{"term","t0s","count"}]
    kws = index.get("keywords")
    if isinstance(kws, list):
        for item in kws:
            if not isinstance(item, dict):
                continue
            term = item.get("term")
            if not isinstance(term, str) or not term.strip():
                continue
            term = term.strip()[:80]
            t0s = item.get("t0s") if isinstance(item.get("t0s"), list) else []
            lst = refs.setdefault(term, [])
            for t0 in t0s:
                if len(lst) >= 500:
                    break
                n = _num(t0)
                if n is not None:
                    ref = [n, n]
                    if ref not in lst:
                        lst.append(ref)
    return refs


def _fallback_index(tl):
    """sense_layer.make_index 失败时的等价最小 L1（空 sections/keywords）。"""
    dur = _num(tl.get("duration_s"))
    if dur is None or dur < 0:
        dur = 0.0
    return {
        "schema_version": "0.8",
        "media_id": tl.get("media_id"),
        "duration_s": round(float(dur), 3),
        "section_s": 30.0,
        "generated_at": None,
        "sections": [],
        "keywords": [],
        "l4": {"relations": None, "judgments": []},
    }


def _build_entry(c, idx_path, idx_exists, idx_mtime):
    """为一个素材构建库级索引条目。

    返回 (entry, timeline, index, reason, note)；entry 为 None 表示跳过（reason 给原因）。
    index.json 缺失 → 读 timeline 调 sense_layer.make_index 写盘（惰性补建 L1）。
    """
    mid = c["id"]
    tl = None
    idx = None
    note = None
    if idx_exists:
        idx, err = _read_json(idx_path)
        if err is not None:
            return None, None, None, "invalid index.json (%s)" % err, None
        if not isinstance(idx, dict):
            return None, None, None, "index.json is not a JSON object", None
    else:
        tl, err = _read_json(c["path"])
        if err is not None:
            return None, None, None, "invalid sense_timeline.json (%s)" % err, None
        if not isinstance(tl, dict):
            return None, None, None, "sense_timeline.json is not a JSON object", None
        if _sl is None or not hasattr(_sl, "make_index"):
            return None, None, None, "sense_layer unavailable; cannot build index.json", None
        try:
            idx = _sl.make_index(tl)
        except Exception as e:  # noqa: BLE001
            # sense_layer.make_index 在 duration_s=0 / 缺 duration 的 timeline 上会抛错；
            # 退化为等价空 L1（无 sections/keywords），仍可检索原始轨道。
            idx = _fallback_index(tl)
            note = "minimal index.json for %s (make_index failed: %s: %s)" % (
                mid, type(e).__name__, e)
        try:
            _atomic_write_json(idx_path, idx)
        except Exception as e:  # noqa: BLE001
            return None, None, None, "failed to write index.json (%s: %s)" % (type(e).__name__, e), None
        try:
            idx_mtime = float(os.path.getmtime(idx_path))
        except OSError:
            idx_mtime = time.time()
    if tl is None:
        tl, err = _read_json(c["path"])
        if err is not None:
            return None, None, None, "invalid sense_timeline.json (%s)" % err, None
        if not isinstance(tl, dict):
            return None, None, None, "sense_timeline.json is not a JSON object", None
    dur = _num(idx.get("duration_s"))
    if dur is None:
        dur = _num(tl.get("duration_s"))
    entry = {
        "id": mid,
        "media_id": _media_id_of(tl, mid),
        "title": _title_of(tl, mid),
        "duration_s": dur,
        "media_type": _media_type(tl),
        "index_mtime": float(idx_mtime) if idx_mtime is not None else 0.0,
        "keywords": _keyword_refs(idx),
        "indexed_at": 0.0,
    }
    return entry, tl, idx, None, note


def _refresh(data_dir):
    """增量刷新 <data_dir>/library_index.json。

    仅新增目录 / index.json mtime 变化 / index 缺失（惰性补建）时才读对应素材并局部更新；
    无任何变化时不写盘（库级索引 mtime 不变）。
    返回 (lib, cache, warnings, skipped)：
      lib = {"schema_version","updated_at","media":{id:entry},"skipped_media":[{"id","reason"}]}
      cache = {id: (timeline, index)}（本轮已读过的素材对象，检索阶段复用避免二次整片读）
    """
    data_dir = os.fspath(data_dir)
    lib_path = os.path.join(data_dir, LIBRARY_INDEX_FILE)
    warnings = []
    skipped = []
    cache = {}

    old = None
    if os.path.isfile(lib_path):
        raw, err = _read_json(lib_path)
        if (err is None and isinstance(raw, dict) and raw.get("schema_version") == LIB_SCHEMA
                and isinstance(raw.get("media"), dict)):
            old = raw
        else:
            warnings.append("library_index.json unreadable, rebuilding")

    old_media = old["media"] if old is not None else {}
    old_skipped = old.get("skipped_media") if old is not None and isinstance(old.get("skipped_media"), list) else []
    touched = old is None
    new_media = {}

    for c in _iter_candidates(data_dir):
        mid = c["id"]
        mdir = c["mdir"]
        idx_path = os.path.join(mdir, "index.json")
        idx_exists = os.path.isfile(idx_path)
        idx_mtime = None
        if idx_exists:
            try:
                idx_mtime = float(os.path.getmtime(idx_path))
            except OSError:
                idx_mtime = None
        prev = old_media.get(mid)
        if (old is not None and idx_exists and idx_mtime is not None and _entry_ok(prev)
                and _mtime_eq(prev.get("index_mtime"), idx_mtime)):
            new_media[mid] = prev
            continue
        entry, tl, idx, reason, note = _build_entry(c, idx_path, idx_exists, idx_mtime)
        if note:
            warnings.append(note)
        if entry is None:
            skipped.append({"id": mid, "reason": reason or "unknown"})
            warnings.append("skip %s: %s" % (mid, reason or "unknown"))
            if mid in old_media:
                touched = True
            continue
        entry["indexed_at"] = time.time()
        new_media[mid] = entry
        if tl is not None and idx is not None:
            cache[mid] = (tl, idx)
        touched = True

    if set(new_media) != set(old_media):
        touched = True
    if skipped != old_skipped:
        touched = True

    if touched or old is None:
        lib = {
            "schema_version": LIB_SCHEMA,
            "updated_at": time.time(),
            "media": new_media,
            "skipped_media": skipped,
        }
        try:
            _atomic_write_json(lib_path, lib)
        except Exception as e:  # noqa: BLE001
            warnings.append("library_index.json write failed (%s: %s)" % (type(e).__name__, e))
    else:
        lib = old
    return lib, cache, warnings, skipped


# ---------------------------------------------------------------------------
# 打分
# ---------------------------------------------------------------------------

def _boundary_hit(text, needle, cnt):
    """needle 是否至少有一次左右都是词边界（空白/标点/串首尾）。"""
    if cnt <= 0 or not needle:
        return False
    folded = text.casefold()
    start = 0
    while True:
        i = folded.find(needle, start)
        if i < 0:
            return False
        before_ok = i == 0 or not folded[i - 1].isalnum()
        j = i + len(needle)
        after_ok = j >= len(folded) or not folded[j].isalnum()
        if before_ok and after_ok:
            return True
        start = i + 1


def _score(text, needle, cnt):
    """相关度：命中次数为主 + 独立词面加成 + 词面覆盖率（短文本里更相关）。"""
    coverage = min(1.0, len(needle) / max(1, len(text.strip())))
    bonus = 0.5 if _boundary_hit(text, needle, cnt) else 0.0
    return round(float(cnt) + 0.25 * coverage + bonus, 4)


def _hit_key(h):
    return (-h["score"], h["id"], h["t0"], h["t1"], h["track"], h["text"])


# ---------------------------------------------------------------------------
# 硬字符预算（all 模式默认 3500）
# ---------------------------------------------------------------------------

def _apply_max_chars(out, max_chars):
    """硬截断：保证 len(json.dumps(out, ensure_ascii=False)) <= max_chars；截断加 note 尾注。"""
    if _jlen(out) <= max_chars:
        return out
    base = dict(out)
    hits = list(out["hits"])
    total = out["total"]
    while True:
        base["hits"] = hits
        base["returned"] = len(hits)
        base["truncated"] = True
        remaining = total - len(hits)
        base["note"] = "…已按 max_chars=%d 截断，还有 %d 条命中未返回" % (max_chars, remaining)
        if _jlen(base) <= max_chars:
            return base
        if hits:
            hits.pop()
            continue
        # hits 已空仍超预算：精简可选回显键 + 短尾注
        for k in ("limit", "per_media_limit", "max_chars"):
            base.pop(k, None)
        base["note"] = "…还有 %d 条命中未返回（已截断）" % remaining
        if _jlen(base) <= max_chars:
            return base
        base["note"] = "…已截断"
        return base


# ---------------------------------------------------------------------------
# 公开接口
# ---------------------------------------------------------------------------

def list_media(data_dir):
    """遍历 <data_dir>/media/*/sense_timeline.json → [{"id","duration_s","mtime"}]。

    坏 JSON / 非对象 / 缺文件跳过，不抛；跳过原因不在这里返回（见 search 的 skipped_media）。
    只读，不触发库级索引刷新或 L1 补建。
    """
    warnings = []
    media = []
    for c in _iter_candidates(data_dir):
        obj, err = _read_json(c["path"])
        if err is not None:
            warnings.append("skip %s: invalid sense_timeline.json (%s)" % (c["id"], err))
            continue
        if not isinstance(obj, dict):
            warnings.append("skip %s: sense_timeline.json is not a JSON object" % c["id"])
            continue
        media.append({
            "id": c["id"],
            "duration_s": _num(obj.get("duration_s")),
            "mtime": c["mtime"],
        })
    return media


def search(data_dir, query, *, tracks=None, limit=20, media_id=None,
           ids=None, per_media_limit=DEFAULT_PER_MEDIA_LIMIT,
           max_chars=DEFAULT_MAX_CHARS, mode="all"):
    """跨素材库检索（跨素材汇总后按相关度取 limit）。

    - query：去首尾空白；空/None → raise ValueError("query is required")。
    - tracks：None（全部）| str（逗号分隔）| list[str]；未知值 raise ValueError。
    - limit：int，默认 20，上限 50（超过钳到 50）；非 int / <1 → ValueError。
    - media_id：只搜这一条（库 id = 目录名）；不存在的 id → 空 hits。
    - ids：可选数组，限定素材子集（与 media_id 取交集；[] 表示空子集）。
    - per_media_limit：每素材最多进入候选的命中条数，默认 3，上限 50（防单条长视频霸屏）；
      total 仍是截断前全量命中数。
    - max_chars：响应 JSON 字符预算，默认 3500（all 模式），下限 200；超出则硬截断 hits
      并加 note 尾注（truncated=True）。
    - mode：只支持 "all"（默认）。

    返回 {"ok","query","total","returned","scanned_media","hits","warnings",
          "skipped_media","limit","per_media_limit","max_chars","truncated"}
    （max_chars 硬截断时另有 "note"）。
    hits 每项 {"id","media_id","media_title","track","match_field","modality",
               "t0","t1","text","snippet","score"}。
    """
    if query is None:
        raise ValueError("query is required")
    q = str(query).strip()
    if not q:
        raise ValueError("query is required")
    limit = _norm_limit(limit)
    flt = _norm_tracks(tracks)
    pml = _norm_per_media_limit(per_media_limit)
    mc = _norm_max_chars(max_chars)
    _check_mode(mode)
    want = None if media_id is None else str(media_id)
    want_ids = _norm_ids(ids)
    needle = q.casefold()

    data_dir = os.fspath(data_dir)
    lib, cache, warnings, skipped = _refresh(data_dir)
    lib_media = lib.get("media") if isinstance(lib.get("media"), dict) else {}

    # 限定子集
    allowed = set(lib_media.keys())
    if want is not None:
        allowed &= {want}
    if want_ids is not None:
        allowed &= set(want_ids)
    cands = [c for c in _iter_candidates(data_dir) if c["id"] in allowed]
    if len(cands) > MAX_SCAN_MEDIA:
        warnings.append("scan truncated at %d media (%d present)" % (MAX_SCAN_MEDIA, len(cands)))
        cands = cands[:MAX_SCAN_MEDIA]

    hits = []
    total = 0
    scanned = 0
    for c in cands:
        mid = c["id"]
        entry = lib_media.get(mid)
        if not isinstance(entry, dict):
            continue
        cached = cache.get(mid)
        if cached is not None:
            tl, idx = cached
        else:
            tl, err = _read_json(c["path"])
            if err is not None or not isinstance(tl, dict):
                reason = "invalid sense_timeline.json (%s)" % (err or "not a JSON object")
                skipped.append({"id": mid, "reason": reason})
                warnings.append("skip %s: %s" % (mid, reason))
                continue
            idx, err = _read_json(os.path.join(c["mdir"], "index.json"))
            if err is not None or not isinstance(idx, dict):
                reason = "invalid index.json (%s)" % (err or "not a JSON object")
                skipped.append({"id": mid, "reason": reason})
                warnings.append("skip %s: %s" % (mid, reason))
                continue
        scanned += 1
        mtitle = entry.get("title") or mid
        mval = entry.get("media_id") or mid
        per = []
        for track, t0, t1, text in _iter_sources(tl, idx):
            group = _group_of(track)
            if not _track_matches(track, group, flt):
                continue
            cnt = text.casefold().count(needle)
            if cnt <= 0:
                continue
            snip = _snippet(text, needle, SNIPPET_WIDTH)
            per.append({
                "id": mid,
                "media_id": mval,
                "media_title": mtitle,
                "track": track,
                "match_field": _match_field(track),
                "modality": group,
                "t0": _r3(t0),
                "t1": _r3(t1),
                "text": snip,
                "snippet": snip,
                "score": _score(text, needle, cnt),
            })
        total += len(per)
        per.sort(key=_hit_key)
        hits.extend(per[:pml])

    hits.sort(key=_hit_key)
    picked = hits[:limit]
    out = {
        "ok": True,
        "query": q,
        "total": total,
        "returned": len(picked),
        "scanned_media": scanned,
        "hits": picked,
        "warnings": warnings,
        "skipped_media": skipped,
        "limit": limit,
        "per_media_limit": pml,
        "max_chars": mc,
        "truncated": len(picked) < total,
    }
    return _apply_max_chars(out, mc)


def status(data_dir):
    """库概况：{"ok": True, "media_count": n, "media": [{"id","duration_s"}]}，最多返回 200 条。

    只读，不触发库级索引刷新或 L1 补建。
    """
    media = list_media(data_dir)
    slim = [{"id": m["id"], "duration_s": m["duration_s"]} for m in media[:STATUS_MEDIA_MAX]]
    return {"ok": True, "media_count": len(media), "media": slim}
