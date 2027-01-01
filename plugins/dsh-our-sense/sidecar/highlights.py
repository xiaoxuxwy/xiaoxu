# -*- coding: utf-8 -*-
"""highlights.py — 观听·见微 高光/剪辑点候选（纯函数、启发式、0.3.0）。

读 canonical sense_timeline.json 的 tracks.audio / tracks.visual：
- 2.0s 步长滑窗（窗长 8.0s）；
- 六个信号：声学能量、声音事件峰、语音密度+说话人切换、镜头切分密度、
  OCR 文字/翻页突变、物体出现或明显位移；
- 每个信号先做**相对本片基线归一**（本片分布高于中位数才得分，避免安静/轻声视频全片零分）；
- 按 preset（general / speech / action）权重融合，相邻高分窗合并成候选片段，
  按 min_clip_s / max_clip_s 整形，起止在 ±1.5s 内吸附到 VAD 静默/句尾或镜头切点；
- score 为相对本片最高分的 0–100 排序分（启发式，不是质量结论）。
不跑模型、不联网、不写盘、不改时间轴。

公开 API:
  analyze(timeline, *, top_n=8, preset="general", min_clip_s=4.0, max_clip_s=15.0) -> dict
  format_text(result) -> str
  export_highlights(result, fmt, *, id=None, fps=30) -> dict
"""
import bisect
import math

__all__ = ["analyze", "format_text", "export_highlights"]

TARGET_WINDOW_S = 8.0          # 滑窗窗长
HOP_S = 2.0                    # 滑窗步长
MAX_WINDOWS = 20000
DEFAULT_TOP_N = 8
DEFAULT_MIN_CLIP_S = 4.0
DEFAULT_MAX_CLIP_S = 15.0
HIGH_RATIO = 0.35              # 高分窗阈值：融合分 ≥ 本片最高分 × 0.35
SNAP_RANGE_S = 1.5             # 边界吸附范围
SNAP_GAP_MIN_S = 0.25          # VAD 静默间隙中点吸附的最小间隙
MERGE_OVERLAP_RATIO = 0.7      # 候选去重：overlap / min(时长) > 0.7 的两条候选合并
CUT_POINTS_MAX = 50
CUT_MERGE_S = 0.2
REASON_MAX_CHARS = 120
PREVIEW_MAX_CHARS = 200

SPEECH_SWITCH_WEIGHT = 0.5     # 说话人切换折算成 字/秒 当量
OCR_PAGE_WEIGHT = 0.5          # OCR 新页（条目）折算成 字/秒 当量
OBJECT_APPEAR_WEIGHT = 60.0    # 物体出现折算成 px/s 当量
MOTION_FULL_PX_PER_S = 200.0   # 旧 object_motion 归一满格（px/s）

ONSET_RISE_DB = 6.0            # onset：dB 读数跃升阈值
ONSET_FULL_DB = 18.0           # onset 跃升满格

# 六信号三档权重（每档和 = 1.0）；缺信号的档内权重会重新归一化
PRESET_WEIGHTS = {
    "general": {"acoustic": 0.15, "event": 0.20, "speech": 0.25,
                "shot": 0.15, "ocr": 0.10, "object": 0.15},
    "speech": {"acoustic": 0.08, "event": 0.12, "speech": 0.45,
               "shot": 0.08, "ocr": 0.17, "object": 0.10},
    "action": {"acoustic": 0.22, "event": 0.22, "speech": 0.08,
               "shot": 0.20, "ocr": 0.06, "object": 0.22},
}
SIGNAL_ORDER = ("acoustic", "event", "speech", "shot", "ocr", "object")
SIGNAL_LABELS = {
    "acoustic": "acoustics(能量)",
    "event": "events",
    "speech": "speech",
    "shot": "shots(切点)",
    "ocr": "ocr",
    "object": "objects(运动)",
}
TRACK_NAMES = {
    "acoustic": "acoustics",
    "event": "events",
    "speech": "speech",
    "shot": "shots",
    "ocr": "ocr",
    "object": "objects",
}

EXPORT_FORMATS = {"edl": "highlights.edl", "srt": "highlights.srt", "md": "highlights.md"}

_CONF_LABELS = {"high": 0.9, "medium": 0.6, "low": 0.3, "unsure": 0.2}


# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------

def _list(v):
    return v if isinstance(v, list) else []


def _dicts(v):
    return [it for it in _list(v) if isinstance(it, dict)]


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
    return f if math.isfinite(f) else None


def _r3_floor(v):
    return math.floor(float(v) * 1000.0 + 1e-9) / 1000.0


def _clamp01(x):
    if x < 0.0:
        return 0.0
    if x > 1.0:
        return 1.0
    return x


def _clip_text(s, n=REASON_MAX_CHARS):
    s = str(s)
    if len(s) <= n:
        return s
    return s[:max(0, n - 1)] + "…"


def _dedupe(seq):
    out = []
    seen = set()
    for x in seq:
        s = str(x)
        if s and s not in seen:
            seen.add(s)
            out.append(s)
    return out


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


def _single_time(it):
    t = _num(it.get("t"))
    if t is not None:
        return t
    r = item_range(it)
    return r[0] if r is not None else None


def _strip_len(text):
    """去空白后的字数（中英文都按字符计）。"""
    return len("".join(str(text or "").split()))


def _max_time(audio, visual):
    mx = 0.0
    for grp in (audio, visual):
        for lst in grp.values():
            if not isinstance(lst, list):
                continue
            for it in lst:
                r = item_range(it)
                if r is not None and r[1] > mx:
                    mx = r[1]
    return mx


def _tracks(timeline):
    tr = timeline.get("tracks")
    tr = tr if isinstance(tr, dict) else {}
    a = tr.get("audio") if isinstance(tr.get("audio"), dict) else {}
    v = tr.get("visual") if isinstance(tr.get("visual"), dict) else {}
    return a, v


def _norm_top_n(top_n):
    if top_n is None:
        return DEFAULT_TOP_N
    if isinstance(top_n, bool):
        return None
    if isinstance(top_n, float):
        if not math.isfinite(top_n) or not top_n.is_integer():
            return None
        top_n = int(top_n)
    elif isinstance(top_n, str):
        try:
            top_n = int(top_n.strip())
        except ValueError:
            return None
    if not isinstance(top_n, int):
        return None
    return max(0, top_n)


def _norm_seconds(v, default):
    if v is None:
        return default
    if isinstance(v, bool):
        return None
    n = _num(v)
    if n is None or n <= 0.0:
        return None
    return float(n)


def _median(sorted_vals):
    n = len(sorted_vals)
    if n == 0:
        return None
    half = n // 2
    if n % 2 == 1:
        return float(sorted_vals[half])
    return (float(sorted_vals[half - 1]) + float(sorted_vals[half])) / 2.0


def _baseline_norm(values):
    """相对本片基线归一 → [0..1] 列表。

    baseline = 本片读数的中位数；norm = (v - baseline) / (max - baseline)；
    无读数（None）或低于/等于基线的记 0；全片无相对差异（max <= baseline）→ 全 0。
    """
    present = sorted(float(v) for v in values if v is not None)
    out = [0.0] * len(values)
    if not present:
        return out
    base = _median(present)
    hi = present[-1]
    if hi - base <= 1e-9:
        # 中位数贴顶（超半数窗同为最高值）：退回均值基线，避免整轨被判无区分度
        base = sum(present) / len(present)
    span = hi - base
    if span <= 1e-9:
        return out
    for i, v in enumerate(values):
        if v is None:
            continue
        out[i] = _clamp01((float(v) - base) / span)
    return out


# ---------------------------------------------------------------------------
# 信号提取
# ---------------------------------------------------------------------------

def _event_conf(it):
    for k in ("conf", "confidence", "score", "prob"):
        v = it.get(k)
        if isinstance(v, str):
            c = _CONF_LABELS.get(v.strip().lower())
            if c is not None:
                return c
            continue
        n = _num(v)
        if n is not None:
            return _clamp01(n)
    top = it.get("top")
    if isinstance(top, list) and top:
        first = top[0]
        if isinstance(first, (list, tuple)) and len(first) >= 2:
            n = _num(first[1])
            if n is not None:
                return _clamp01(n)
        if isinstance(first, dict):
            n = _num(first.get("score"))
            if n is None:
                n = _num(first.get("conf"))
            if n is not None:
                return _clamp01(n)
    return 0.5


def _acoustic_level_db(it):
    """读数 → dB（统一标度）；无可用读数 → None。优先 rms_db/peak_db，其次 rms/energy。"""
    for k in ("rms_db", "peak_db"):
        n = _num(it.get(k))
        if n is not None:
            return n
    for k in ("rms", "energy"):
        n = _num(it.get(k))
        if n is not None:
            if n < 0:
                return n
            return 20.0 * math.log10(max(n, 1e-9))
    return None


def _collect_acoustics(acoustics, dur):
    """→ (rows, onsets)；rows=[(t, db)]；onsets 为 dB 相对上一读数的跃升 [(t, strength)]。"""
    rows = []
    for it in acoustics:
        db = _acoustic_level_db(it)
        if db is None:
            continue
        t = _single_time(it)
        if t is None or t < 0.0 or t >= dur:
            continue
        rows.append((t, db))
    rows.sort(key=lambda r: r[0])
    onsets = []
    for i in range(1, len(rows)):
        t, db = rows[i]
        prev = rows[i - 1][1]
        delta = db - prev
        if delta >= ONSET_RISE_DB:
            strength = 0.5 + 0.5 * _clamp01(delta / ONSET_FULL_DB)
            onsets.append((t, strength))
    return rows, onsets


def _collect_shot_bounds(shots, dur):
    """镜头内部切点（t0/t1 落在 (0, dur)）→ 0.2s 内聚类合并后的 [(t, score)]，按时间升序。"""
    raw = []
    for sh in shots:
        r = item_range(sh)
        if r is None:
            continue
        sc = _num(sh.get("score"))
        sc = 0.5 if sc is None else _clamp01(sc)
        for t in (r[0], r[1]):
            if 0.0 < t < dur:
                raw.append((t, sc))
    raw.sort(key=lambda x: x[0])
    clusters = []
    for t, sc in raw:
        if clusters and (t - clusters[-1][-1][0]) <= CUT_MERGE_S:
            clusters[-1].append((t, sc))
        else:
            clusters.append([(t, sc)])
    out = []
    for cl in clusters:
        best = cl[0]
        for c in cl[1:]:
            if c[1] > best[1]:
                best = c
        out.append(best)
    out.sort(key=lambda x: x[0])
    return out


def _object_speed(it):
    """物体运动速度（px/s）：speed_px_s → velocity → states bbox 位移。测不到 → None。"""
    sp = _num(it.get("speed_px_s"))
    if sp is not None:
        return max(0.0, sp)
    vel = it.get("velocity")
    if isinstance(vel, (list, tuple)) and len(vel) >= 2:
        vx = _num(vel[0])
        vy = _num(vel[1])
        if vx is not None and vy is not None:
            return math.hypot(vx, vy)
    states = it.get("states")
    if isinstance(states, list):
        pts = []
        for st in states:
            if not isinstance(st, dict):
                continue
            t = _num(st.get("t"))
            bb = st.get("bbox")
            if t is None or not isinstance(bb, (list, tuple)) or len(bb) < 4:
                continue
            x = _num(bb[0])
            y = _num(bb[1])
            w = _num(bb[2])
            h = _num(bb[3])
            if x is None or y is None or w is None or h is None:
                continue
            pts.append((t, x + w / 2.0, y + h / 2.0))
        pts.sort(key=lambda p: p[0])
        dist = 0.0
        dt_sum = 0.0
        for i in range(1, len(pts)):
            dt = pts[i][0] - pts[i - 1][0]
            if dt <= 0.0:
                continue
            dist += math.hypot(pts[i][1] - pts[i - 1][1], pts[i][2] - pts[i - 1][2])
            dt_sum += dt
        if dt_sum > 0.0:
            return dist / dt_sum
    return None


def _ratio(r0, r1, w0, w1):
    """窗口 active 条目与窗口的时间重叠占比（0..1）；点条目落在窗内 → 1.0。"""
    if r1 <= r0:
        return 1.0
    ov = min(r1, w1) - max(r0, w0)
    if ov <= 0.0:
        return 0.0
    return min(1.0, ov / (r1 - r0))


def _clip_ratio(r0, r1, t0, t1):
    """条目与片段 [t0, t1] 的重叠占比；点条目在区间内 → 1.0，否则 0。"""
    if r1 <= r0:
        return 1.0 if (t0 <= r0 <= t1) else 0.0
    ov = min(r1, t1) - max(r0, t0)
    if ov <= 0.0:
        return 0.0
    return min(1.0, ov / (r1 - r0))


# ---------------------------------------------------------------------------
# 窗口索引（双指针：每条目只入队/出队一次）
# ---------------------------------------------------------------------------

class _TrackIndex:
    __slots__ = ("entries", "i", "active")

    def __init__(self, items):
        ents = []
        for it in items:
            r = item_range(it)
            if r is not None:
                ents.append((r[0], r[1], it))
        ents.sort(key=lambda e: (e[0], e[1]))
        self.entries = ents
        self.i = 0
        self.active = []

    def take(self, w0, w1, last, dur):
        ents = self.entries
        n = len(ents)
        while self.i < n:
            r0 = ents[self.i][0]
            if r0 < w1 or (last and r0 <= dur):
                self.active.append(ents[self.i])
                self.i += 1
            else:
                break
        kept = []
        for e in self.active:
            r0, r1 = e[0], e[1]
            if r1 > r0:
                if r1 > w0:
                    kept.append(e)
            else:
                if r0 >= w0:
                    kept.append(e)
        self.active = kept
        return kept


def _make_windows(dur):
    """2.0s 步长、8.0s 窗长的滑窗；→ (wins, hop)。"""
    if dur <= 0.0:
        return [], HOP_S
    hop = HOP_S
    if (dur / HOP_S) > MAX_WINDOWS:
        hop = dur / MAX_WINDOWS
    wins = []
    i = 0
    while i * hop < dur - 1e-12:
        s = i * hop
        e = min(s + TARGET_WINDOW_S, dur)
        if e - s > 1e-9:
            wins.append((s, e))
        i += 1
    return wins, hop


# ---------------------------------------------------------------------------
# 片段整形与边界吸附
# ---------------------------------------------------------------------------

def _span_around(center, length, dur):
    """以 center 为中心取 length 长，clamp 到 [0, dur]；贴边时向另一侧补足。"""
    length = min(float(length), float(dur))
    a = float(center) - length / 2.0
    b = a + length
    if a < 0.0:
        a = 0.0
        b = length
    if b > dur:
        b = float(dur)
        a = max(0.0, dur - length)
    return a, b


def _snap_candidates(shot_bounds, vad, dur):
    """吸附候选点（升序去重）：镜头切点 + VAD 段端点 + VAD 静默间隙中点。"""
    pts = []
    for (t, _sc) in shot_bounds:
        if 0.0 < t < dur:
            pts.append(float(t))
    vads = []
    for v in vad:
        r = item_range(v)
        if r is not None:
            vads.append(r)
    vads.sort(key=lambda r: (r[0], r[1]))
    for (a, b) in vads:
        for t in (a, b):
            if 0.0 < t < dur:
                pts.append(float(t))
    for i in range(1, len(vads)):
        lo = vads[i - 1][1]
        hi = vads[i][0]
        if hi - lo > SNAP_GAP_MIN_S:
            mid = (lo + hi) / 2.0
            if 0.0 < mid < dur:
                pts.append(float(mid))
    pts.sort()
    out = []
    for t in pts:
        if out and (t - out[-1]) <= 1e-9:
            continue
        out.append(t)
    return out


def _snap_bound(t, other, is_start, cands, dur, mn, mx):
    """把边界 t 吸附到 ±SNAP_RANGE_S 内最近的合法候选点 → (new_t, snapped)。"""
    lo_len = min(mn, dur) - 1e-9
    hi_len = min(mx, dur) + 1e-9
    best = None
    best_d = None
    for c in cands:
        d = abs(c - t)
        if d > SNAP_RANGE_S + 1e-9:
            continue
        na, nb = (c, other) if is_start else (other, c)
        if na < -1e-9 or nb > dur + 1e-9:
            continue
        length = nb - na
        if length <= 1e-9:
            continue
        if length < lo_len or length > hi_len:
            continue
        if best_d is None or d < best_d - 1e-12 or (abs(d - best_d) <= 1e-12 and c < best):
            best = c
            best_d = d
    if best is None:
        return t, False
    return best, True


def _shape_span(a, b, best_center, dur, mn, mx):
    """把合并区间整形成 [min_clip_s, max_clip_s]（受 dur 封顶）。"""
    length = b - a
    if length > mx + 1e-9:
        return _span_around(best_center, mx, dur)
    if length < mn - 1e-9:
        return _span_around((a + b) / 2.0, mn, dur)
    return a, b


def _window_reasons(bi, wnorm, norm, raw, det):
    """该窗口的归一化信号贡献 → 人类可读理由列表。"""
    reasons = []
    if "acoustic" in wnorm and norm["acoustic"][bi] > 0.0:
        reasons.append("声学能量偏高（窗均 %.1f dB）" % (raw["acoustic"][bi] or 0.0))
    if "event" in wnorm and norm["event"][bi] > 0.0:
        reasons.append("声音事件明显（置信累计 %.2f）" % det["event_sum"][bi])
    if "speech" in wnorm and norm["speech"][bi] > 0.0:
        sw = det["speech_switches"][bi]
        extra = "，说话人切换 %d 次" % sw if sw > 0 else ""
        reasons.append("语音密度高（%.1f 字/秒%s）" % (det["speech_chars_ps"][bi], extra))
    if "shot" in wnorm and norm["shot"][bi] > 0.0:
        reasons.append("镜头切换密集（%d 次/窗）" % det["shot_count"][bi])
    if "ocr" in wnorm and norm["ocr"][bi] > 0.0:
        reasons.append("画面文字/翻页活跃（%.1f 字/秒，新页 %d 次）"
                       % (det["ocr_chars_ps"][bi], det["ocr_new"][bi]))
    if "object" in wnorm and norm["object"][bi] > 0.0:
        reasons.append("物体运动/出现明显（均速 %.0f px/s，新现 %d 个）"
                       % (det["obj_avg_speed"][bi], det["obj_appear"][bi]))
    if not reasons:
        reasons = ["启发式融合信号命中"]
    return reasons


def _build_run_candidates(runs, wins, fused, norm, raw, det, wnorm, dur, mn, mx, snap_pts):
    """高分窗连续段 → 候选段（整形 + 边界吸附）；每条带 raw/best_i/center/reasons。"""
    out = []
    for run in runs:
        a = wins[run[0]][0]
        b = wins[run[-1]][1]
        best_i = run[0]
        for i in run[1:]:
            if fused[i] > fused[best_i] + 1e-12:
                best_i = i
        center = (wins[best_i][0] + wins[best_i][1]) / 2.0
        na, nb = _shape_span(a, b, center, dur, mn, mx)
        t0, _s0 = _snap_bound(na, nb, True, snap_pts, dur, mn, mx)
        t1, _s1 = _snap_bound(nb, t0, False, snap_pts, dur, mn, mx)
        if t1 <= t0 + 1e-9:
            t0, t1 = na, nb
        out.append({
            "t0": t0, "t1": t1, "raw": fused[best_i], "best_i": best_i,
            "center": center,
            "reasons": _window_reasons(best_i, wnorm, norm, raw, det),
        })
    return out


def _overlap_min_ratio(a, b):
    """两条候选的时间重叠占较短者时长的比例（0..1）。"""
    shortest = min(a["t1"] - a["t0"], b["t1"] - b["t0"])
    if shortest <= 1e-9:
        return 0.0
    inter = min(a["t1"], b["t1"]) - max(a["t0"], b["t0"])
    if inter <= 0.0:
        return 0.0
    return min(1.0, inter / shortest)


def _merge_pair(a, b, dur, mx):
    """合并两条高重叠候选：区间取并集（clamp [0, dur]；超 max 以高分窗中心裁）；
    raw / best_i / center 取较高分者（并列取时间早者），reasons 并集去重。"""
    if b["raw"] > a["raw"] + 1e-12 or (
            abs(b["raw"] - a["raw"]) <= 1e-12 and b["t0"] < a["t0"]):
        hi, lo = b, a
    else:
        hi, lo = a, b
    t0 = max(0.0, min(a["t0"], b["t0"]))
    t1 = min(float(dur), max(a["t1"], b["t1"]))
    if t1 - t0 > mx + 1e-9:
        center = hi.get("center")
        if center is None:
            center = (t0 + t1) / 2.0
        t0, t1 = _span_around(center, mx, dur)
    reasons = []
    for r in list(hi.get("reasons") or []) + list(lo.get("reasons") or []):
        if r not in reasons:
            reasons.append(r)
    return {
        "t0": t0, "t1": t1, "raw": hi["raw"], "best_i": hi.get("best_i"),
        "center": hi.get("center"), "reasons": reasons,
    }


def _merge_overlaps(candidates, dur, mx):
    """时间重叠度 > MERGE_OVERLAP_RATIO 的候选合并去重（簇式传递合并）。

    → (merged_list, merge_count)；merged_list 按 (-raw, t0, t1) 排序。
    输入候选形如 {"t0","t1","raw","best_i","center","reasons"}。
    """
    ordered = sorted(candidates, key=lambda c: (-c["raw"], c["t0"], c["t1"]))
    groups = []
    merge_count = 0
    for c in ordered:
        cur = {
            "t0": float(c["t0"]), "t1": float(c["t1"]), "raw": float(c["raw"]),
            "best_i": c.get("best_i"), "center": c.get("center"),
            "reasons": list(c.get("reasons") or []),
        }
        changed = True
        while changed:
            changed = False
            rest = []
            for g in groups:
                if _overlap_min_ratio(cur, g) > MERGE_OVERLAP_RATIO:
                    cur = _merge_pair(cur, g, dur, mx)
                    merge_count += 1
                    changed = True
                else:
                    rest.append(g)
            groups = rest
        groups.append(cur)
    groups.sort(key=lambda c: (-c["raw"], c["t0"], c["t1"]))
    return groups, merge_count


# ---------------------------------------------------------------------------
# 统计
# ---------------------------------------------------------------------------

def _make_stats(dur, n_windows, hop, cand_count, lens, onsets_count, used, preset, mn, mx,
                overlap_merged=0):
    return {
        "duration_s": round(float(dur), 3),
        "window_s": round(float(TARGET_WINDOW_S), 3),
        "hop_s": round(float(hop), 3),
        "windows": n_windows,
        "candidates": cand_count,
        "overlap_merged": int(overlap_merged),
        "speech_segments": lens["speech"],
        "vad_segments": lens["vad"],
        "acoustics_points": lens["acoustics"],
        "onsets": onsets_count,
        "events": lens["events"],
        "speakers": lens["speakers"],
        "shots": lens["shots"],
        "keyframes": lens["keyframes"],
        "ocr_segments": lens["ocr"],
        "objects": lens["objects"],
        "scenes": lens["scenes"],
        "used_signals": list(used),
        "preset": preset,
        "min_clip_s": float(mn),
        "max_clip_s": float(mx),
    }


# ---------------------------------------------------------------------------
# 公开 API
# ---------------------------------------------------------------------------

def analyze(timeline, *, top_n=DEFAULT_TOP_N, preset="general",
            min_clip_s=DEFAULT_MIN_CLIP_S, max_clip_s=DEFAULT_MAX_CLIP_S):
    """读 timeline（纯 dict）→ 高光候选（score 0–100 相对分降序）与剪辑点建议（时间升序）。"""
    if not isinstance(timeline, dict):
        return {"ok": False, "code": "ERR_BAD_ARGS",
                "error": "timeline must be a dict"}
    if preset not in PRESET_WEIGHTS:
        return {"ok": False, "code": "ERR_BAD_ARGS",
                "error": "preset must be one of: general, speech, action"}
    limit = _norm_top_n(top_n)
    if limit is None:
        return {"ok": False, "code": "ERR_BAD_ARGS",
                "error": "top_n must be a non-negative integer"}
    mn = _norm_seconds(min_clip_s, DEFAULT_MIN_CLIP_S)
    mx = _norm_seconds(max_clip_s, DEFAULT_MAX_CLIP_S)
    if mn is None or mx is None or mn > mx + 1e-9:
        return {"ok": False, "code": "ERR_BAD_ARGS",
                "error": "min_clip_s / max_clip_s must be positive numbers with min <= max"}

    notes = []
    audio, visual = _tracks(timeline)
    speech = _dicts(audio.get("speech"))
    vad = _dicts(audio.get("vad"))
    acoustics = _dicts(audio.get("acoustics"))
    events = _dicts(audio.get("events"))
    speakers = _dicts(audio.get("speakers"))
    shots = _dicts(visual.get("shots"))
    keyframes = _dicts(visual.get("keyframes"))
    ocr = _dicts(visual.get("ocr"))
    objects = _dicts(visual.get("objects"))
    scenes = _dicts(visual.get("scenes"))

    lens = {
        "speech": len(speech), "vad": len(vad), "acoustics": len(acoustics),
        "events": len(events), "speakers": len(speakers), "shots": len(shots),
        "keyframes": len(keyframes), "ocr": len(ocr), "objects": len(objects),
        "scenes": len(scenes),
    }

    dur = _num(timeline.get("duration_s"))
    if dur is None or dur < 0.0:
        dur = _max_time(audio, visual) or 0.0
        if dur > 0.0:
            notes.append("duration_s 缺失或非法，按轨内最大时间推断为 %.3fs" % dur)

    if dur <= 0.0:
        notes.append("时长为 0，无高光候选与剪辑点；未检到可用的音画信号")
        notes.append("片段分数为启发式排序，不是质量结论")
        notes.append("剪辑点为规则候选，需人工复核")
        return {
            "ok": True,
            "preset": preset,
            "highlights": [],
            "cut_points": [],
            "stats": _make_stats(0.0, 0, HOP_S, 0, lens, 0, [], preset, mn, mx),
            "notes": _dedupe(notes),
        }

    wins, hop = _make_windows(dur)
    if hop > HOP_S + 1e-9:
        notes.append("时长过长，窗口数封顶 %d；步长放大到 %.3fs" % (MAX_WINDOWS, hop))

    # ---- 全局派生信号（只用轨道里出现过的时刻/区间，不编造时间）----
    acoustic_rows, onsets = _collect_acoustics(acoustics, dur)
    shot_bounds = _collect_shot_bounds(shots, dur)
    obj_speeds = [_object_speed(it) for it in objects]
    obj_speed_map = {id(it): sp for it, sp in zip(objects, obj_speeds)}

    obj_first = {}
    for i, it in enumerate(objects):
        r = item_range(it)
        if r is None:
            continue
        key = it.get("track_id")
        if key in (None, ""):
            key = "#%d" % i
        if key not in obj_first or r[0] < obj_first[key]:
            obj_first[key] = r[0]
    obj_first_ts = sorted(obj_first.values())

    has_data = {
        "acoustic": len(acoustic_rows) > 0,
        "event": any(item_range(it) is not None for it in events),
        "speech": any(item_range(it) is not None for it in speech),
        "shot": len(shot_bounds) > 0,
        "ocr": any(item_range(it) is not None for it in ocr),
        "object": any(item_range(it) is not None for it in objects),
    }

    # ---- 逐窗提取 6 信号原始值 ----
    n_w = len(wins)
    raw = {k: [None if k == "acoustic" else 0.0 for _ in range(n_w)] for k in SIGNAL_ORDER}
    det = {
        "speech_chars_ps": [0.0] * n_w,
        "speech_switches": [0] * n_w,
        "shot_count": [0] * n_w,
        "ocr_chars_ps": [0.0] * n_w,
        "ocr_new": [0] * n_w,
        "obj_avg_speed": [0.0] * n_w,
        "obj_appear": [0] * n_w,
        "event_sum": [0.0] * n_w,
        "acoustic_db": [None] * n_w,
    }

    sp_idx = _TrackIndex(speech)
    ev_idx = _TrackIndex(events)
    ocr_idx = _TrackIndex(ocr)
    ob_idx = _TrackIndex(objects)
    last_idx = n_w - 1

    for wi, (w0, w1) in enumerate(wins):
        wl = w1 - w0
        if wl <= 0.0:
            continue
        last = wi == last_idx

        # 声学能量：窗内读数平均 dB
        if has_data["acoustic"]:
            vals = [db for (t, db) in acoustic_rows
                    if w0 <= t < w1 or (last and t == w1)]
            if vals:
                raw["acoustic"][wi] = sum(vals) / len(vals)
                det["acoustic_db"][wi] = raw["acoustic"][wi]

        # 声音事件峰：窗内置信累加
        if has_data["event"]:
            csum = 0.0
            for (r0, r1, it) in ev_idx.take(w0, w1, last, dur):
                ratio = _ratio(r0, r1, w0, w1)
                if ratio > 0.0:
                    csum += _event_conf(it) * ratio
            raw["event"][wi] = csum
            det["event_sum"][wi] = csum

        # 语音密度 + 说话人切换
        if has_data["speech"]:
            chars = 0.0
            sp_slice = sp_idx.take(w0, w1, last, dur)
            for (r0, r1, it) in sp_slice:
                c = _strip_len(it.get("text"))
                if c > 0:
                    chars += c * _ratio(r0, r1, w0, w1)
            switches = 0
            prev_spk = None
            for (r0, r1, it) in sp_slice:
                spk = it.get("speaker")
                if spk in (None, ""):
                    continue
                spk = str(spk)
                if prev_spk is not None and spk != prev_spk:
                    switches += 1
                prev_spk = spk
            cps = chars / wl
            det["speech_chars_ps"][wi] = cps
            det["speech_switches"][wi] = switches
            raw["speech"][wi] = cps + SPEECH_SWITCH_WEIGHT * (switches / wl)

        # 镜头切分密度
        if has_data["shot"]:
            sc_n = 0
            for (t, _sc) in shot_bounds:
                if w0 <= t < w1 or (last and t == w1):
                    sc_n += 1
            det["shot_count"][wi] = sc_n
            raw["shot"][wi] = sc_n / wl

        # OCR 文字 + 翻页突变（新条目）
        if has_data["ocr"]:
            chars = 0.0
            new_pages = 0
            for (r0, r1, it) in ocr_idx.take(w0, w1, last, dur):
                ratio = _ratio(r0, r1, w0, w1)
                if ratio <= 0.0:
                    continue
                c = _strip_len(it.get("text"))
                if c > 0:
                    chars += c * ratio
                if w0 <= r0 < w1:
                    new_pages += 1
            cps = chars / wl
            det["ocr_chars_ps"][wi] = cps
            det["ocr_new"][wi] = new_pages
            raw["ocr"][wi] = cps + OCR_PAGE_WEIGHT * (new_pages / wl)

        # 物体出现或明显位移
        if has_data["object"]:
            num = 0.0
            den = 0.0
            for (r0, r1, it) in ob_idx.take(w0, w1, last, dur):
                spd = obj_speed_map.get(id(it))
                if spd is None:
                    continue
                ratio = _ratio(r0, r1, w0, w1)
                if ratio <= 0.0:
                    continue
                num += spd * ratio
                den += ratio
            avg_speed = (num / den) if den > 0.0 else 0.0
            appear = sum(1 for t in obj_first_ts
                         if w0 <= t < w1 or (last and t == w1))
            det["obj_avg_speed"][wi] = avg_speed
            det["obj_appear"][wi] = appear
            raw["object"][wi] = avg_speed + OBJECT_APPEAR_WEIGHT * (appear / wl)

    # ---- 相对本片基线归一 ----
    norm = {k: _baseline_norm(raw[k]) for k in SIGNAL_ORDER}

    # ---- 可用信号（有数据且有相对区分度）与预设权重 ----
    usable = [k for k in SIGNAL_ORDER if has_data[k] and max(norm[k]) > 0.0]
    missing = [TRACK_NAMES[k] for k in SIGNAL_ORDER if not has_data[k]]
    idle = []
    for k in SIGNAL_ORDER:
        if has_data[k] and max(norm[k]) <= 0.0:
            idle.append("%s 轨有数据但本片无相对变化（未高于基线），未参与 %s 信号"
                        % (TRACK_NAMES[k], SIGNAL_LABELS[k]))

    preset_w = PRESET_WEIGHTS[preset]
    total_w = sum(preset_w[k] for k in usable)
    wnorm = {k: preset_w[k] / total_w for k in usable} if total_w > 0.0 else {}

    if missing:
        if wnorm:
            notes.append("未检到 %s 轨，仅用 %s 信号加权"
                         % ("、".join(missing), "、".join(SIGNAL_LABELS[k] for k in usable)))
        else:
            notes.append("未检到 %s 轨信号" % "、".join(missing))
    for s in idle:
        notes.append(s)
    if not wnorm:
        notes.append("未检到可用于打分的信号，无高光候选")
    notes.append("滑窗窗长 %.1fs、步长 %.1fs；高分窗阈值为本片最高融合分的 %d%%"
                 % (TARGET_WINDOW_S, hop, int(round(HIGH_RATIO * 100))))
    notes.append("片段边界在 ±%.1fs 内吸附到 VAD 静默/句尾或镜头切点"
                 % SNAP_RANGE_S)

    # ---- 融合与候选段 ----
    fused = [0.0] * n_w
    for k in usable:
        wk = wnorm[k]
        nk = norm[k]
        for i in range(n_w):
            fused[i] += wk * nk[i]
    max_fused = max(fused) if n_w else 0.0

    candidates = []
    if max_fused > 0.0:
        high = [i for i in range(n_w) if fused[i] > 0.0 and fused[i] >= HIGH_RATIO * max_fused - 1e-12]
        runs = []
        for i in high:
            if runs and i == runs[-1][-1] + 1:
                runs[-1].append(i)
            else:
                runs.append([i])
        snap_pts = _snap_candidates(shot_bounds, vad, dur)
        candidates = _build_run_candidates(runs, wins, fused, norm, raw, det, wnorm,
                                           dur, mn, mx, snap_pts)

    # 去重：时间重叠度 > 70%（overlap / min(时长)）的候选合并成一条
    merged_candidates, merge_count = _merge_overlaps(candidates, dur, mx)

    max_raw = max((c["raw"] for c in merged_candidates), default=0.0)
    highlights = []
    for idx, c in enumerate(merged_candidates[:limit]):
        t0 = _r3_floor(c["t0"])
        t1 = _r3_floor(c["t1"])
        if t1 <= t0:
            continue
        score = round(_clamp01(c["raw"] / max_raw) * 100.0, 2) if max_raw > 0.0 else 0.0
        reasons = list(c["reasons"])  # 来自候选归属窗（合并时为两者并集去重）

        # 兼容旧字段 signals（按片段范围重新统计，仅含可测轨道）
        sig = {}
        if has_data["speech"]:
            chars = 0.0
            for it in speech:
                r = item_range(it)
                if r is None:
                    continue
                ratio = _clip_ratio(r[0], r[1], t0, t1)
                if ratio <= 0.0:
                    continue
                ch = _strip_len(it.get("text"))
                if ch > 0:
                    chars += ch * ratio
            sig["speech_chars"] = int(round(chars))
        if has_data["event"]:
            cnt = 0
            for it in events:
                r = item_range(it)
                if r is not None and _clip_ratio(r[0], r[1], t0, t1) > 0.0:
                    cnt += 1
            sig["event_count"] = cnt
        if has_data["acoustic"]:
            sig["onset_count"] = sum(1 for (t, _s) in onsets if t0 <= t < t1)
        if has_data["shot"]:
            sig["shot_change"] = any(t0 < t < t1 for (t, _sc) in shot_bounds)
        if has_data["object"]:
            num = 0.0
            den = 0.0
            for i, it in enumerate(objects):
                r = item_range(it)
                if r is None:
                    continue
                spd = obj_speeds[i]
                if spd is None:
                    continue
                ratio = _clip_ratio(r[0], r[1], t0, t1)
                if ratio <= 0.0:
                    continue
                num += spd * ratio
                den += ratio
            om = 0.0 if den <= 0.0 else _clamp01((num / den) / MOTION_FULL_PX_PER_S)
            sig["object_motion"] = round(om, 4)
        if has_data["ocr"]:
            chars = 0.0
            for it in ocr:
                r = item_range(it)
                if r is None:
                    continue
                ratio = _clip_ratio(r[0], r[1], t0, t1)
                if ratio <= 0.0:
                    continue
                ch = _strip_len(it.get("text"))
                if ch > 0:
                    chars += ch * ratio
            sig["ocr_chars"] = int(round(chars))

        preview = _make_preview(speech, ocr, t0, t1)
        focal_center = c.get("center")
        if focal_center is None:
            focal_center = (c["t0"] + c["t1"]) / 2.0
        kt = round(min(max(focal_center, t0), t1), 3)

        highlights.append({
            "clip_id": "hl-%04d" % (idx + 1),
            "t0": t0,
            "t1": t1,
            "score": score,
            "evidence_kind": "derived_score",
            "reasons": reasons,
            "preview_text": preview,
            "keyframe_t": kt,
            "reason": _clip_text("；".join(reasons)),
            "signals": sig,
        })

    # 排序（分数降序、时间升序），并重新编号确保 clip_id 跟随输出顺序
    highlights.sort(key=lambda h: (-h["score"], h["t0"], h["t1"]))
    for i, h in enumerate(highlights):
        h["clip_id"] = "hl-%04d" % (i + 1)

    # ---- 剪辑点建议（shots 切点 + onset 峰值 + 语音段边界；0.2s 内合并）----
    raw_cuts = []
    for (t, sc) in shot_bounds:
        raw_cuts.append({"t": t, "kind": "shot", "score": round(_clamp01(sc), 4),
                         "reason": "镜头切换（shots 边界）"})
    for (t, strength) in onsets:
        raw_cuts.append({"t": t, "kind": "onset", "score": round(_clamp01(strength), 4),
                         "reason": "声学能量跃升（acoustics onset）"})
    for it in speech:
        r = item_range(it)
        if r is None:
            continue
        a0, a1 = r
        if 0.0 < a0 < dur:
            raw_cuts.append({"t": a0, "kind": "speech_start", "score": 0.45,
                             "reason": "语音段开始（speech.t0）"})
        if a1 > a0 and 0.0 < a1 < dur:
            raw_cuts.append({"t": a1, "kind": "speech_gap", "score": 0.45,
                             "reason": "语音段结束/停顿边界（speech.t1）"})

    raw_cuts.sort(key=lambda c: c["t"])
    clusters = []
    for c in raw_cuts:
        if clusters and (c["t"] - clusters[-1][-1]["t"]) <= CUT_MERGE_S:
            clusters[-1].append(c)
        else:
            clusters.append([c])
    merged = []
    for cl in clusters:
        best = cl[0]
        for c in cl[1:]:
            if c["score"] > best["score"]:
                best = c
        reasons_c = []
        for c in cl:
            if c["reason"] not in reasons_c:
                reasons_c.append(c["reason"])
        merged.append({
            "t": best["t"],
            "kind": best["kind"],
            "score": round(_clamp01(best["score"]), 4),
            "reason": _clip_text("；".join(reasons_c)),
        })
    merged.sort(key=lambda c: (-c["score"], c["t"], c["kind"]))
    merged = merged[:CUT_POINTS_MAX]
    merged.sort(key=lambda c: (c["t"], c["kind"]))
    for c in merged:
        c["t"] = _r3_floor(c["t"])

    notes.append("候选去重规则：时间重叠度 >70%%（overlap / min(时长)）的候选自动合并%s"
                 % ("（本次合并 %d 次）" % merge_count if merge_count > 0 else ""))
    stats = _make_stats(dur, n_w, hop, len(merged_candidates), lens, len(onsets),
                        usable, preset, mn, mx, merge_count)
    notes.append("片段分数为启发式排序（0–100 相对本片最高分），不是质量结论")
    notes.append("剪辑点为规则候选，需人工复核")
    return {
        "ok": True,
        "preset": preset,
        "highlights": highlights,
        "cut_points": merged,
        "stats": stats,
        "notes": _dedupe(notes),
    }


def _make_preview(speech, ocr, t0, t1):
    rows = []
    for it in speech:
        r = item_range(it)
        if r is None:
            continue
        text = str(it.get("text") or "").strip()
        if not text:
            continue
        if r[0] <= t1 and r[1] >= t0:
            rows.append((r[0], 0, text))
    for it in ocr:
        r = item_range(it)
        if r is None:
            continue
        text = str(it.get("text") or "").strip()
        if not text:
            continue
        if r[0] <= t1 and r[1] >= t0:
            rows.append((r[0], 1, text))
    if not rows:
        return ""
    rows.sort(key=lambda x: (x[0], x[1]))
    text = " / ".join(x[2] for x in rows)
    return _clip_text(text, PREVIEW_MAX_CHARS)


# ---------------------------------------------------------------------------
# 文本与导出
# ---------------------------------------------------------------------------

def format_text(result):
    """高光分析结果 → 可读中文纯文本（输入非法也不抛异常）。"""
    if not isinstance(result, dict):
        return "高光分析：输入不是结果对象"
    if not result.get("ok"):
        code = result.get("code") or "ERR_UNKNOWN"
        err = result.get("error") or ""
        return ("高光分析失败：%s %s" % (code, err)).strip()
    stats = result.get("stats") if isinstance(result.get("stats"), dict) else {}
    dur = _num(stats.get("duration_s")) or 0.0
    preset = result.get("preset") or stats.get("preset") or "general"
    hl = result.get("highlights") if isinstance(result.get("highlights"), list) else []
    cuts = result.get("cut_points") if isinstance(result.get("cut_points"), list) else []
    lines = ["高光候选（preset=%s，时长 %.2fs，%d 段，按相对分降序）：" % (preset, dur, len(hl))]
    if not hl:
        lines.append("  （无候选）")
    for i, h in enumerate(hl):
        if not isinstance(h, dict):
            continue
        cid = str(h.get("clip_id") or ("hl-%04d" % (i + 1)))
        t0 = _num(h.get("t0")) or 0.0
        t1 = _num(h.get("t1")) or 0.0
        sc = _num(h.get("score")) or 0.0
        kt = _num(h.get("keyframe_t"))
        lines.append("  %d. [%s] %.2f–%.2fs 分数 %.2f%s"
                     % (i + 1, cid, t0, t1, sc,
                        (" 关键帧 %.2fs" % kt) if kt is not None else ""))
        reasons = h.get("reasons") if isinstance(h.get("reasons"), list) else []
        if reasons:
            lines.append("     理由：%s" % "；".join(str(r) for r in reasons))
        elif h.get("reason"):
            lines.append("     理由：%s" % h.get("reason"))
        pv = str(h.get("preview_text") or "")
        if pv:
            lines.append("     预览：%s" % pv)
    lines.append("剪辑点建议（%d 个，按时间升序）：" % len(cuts))
    if not cuts:
        lines.append("  （无）")
    for i, c in enumerate(cuts):
        if not isinstance(c, dict):
            continue
        t = _num(c.get("t")) or 0.0
        sc = _num(c.get("score")) or 0.0
        lines.append("  %d. %.2fs [%s] 分数 %.3f  %s"
                     % (i + 1, t, str(c.get("kind") or ""), sc, str(c.get("reason") or "")))
    notes = result.get("notes") if isinstance(result.get("notes"), list) else []
    if notes:
        lines.append("备注：")
        for n in notes:
            lines.append("  - %s" % n)
    return "\n".join(lines)


def _srt_tc(t):
    ms = max(0, int(round(float(t) * 1000.0)))
    hh = ms // 3600000
    mm = (ms // 60000) % 60
    ss = (ms // 1000) % 60
    mmm = ms % 1000
    return "%02d:%02d:%02d,%03d" % (hh, mm, ss, mmm)


def _edl_tc(total_frames, fps_i):
    total_frames = max(0, int(total_frames))
    ff = total_frames % fps_i
    secs = total_frames // fps_i
    ss = secs % 60
    mm = (secs // 60) % 60
    hh = secs // 3600
    return "%02d:%02d:%02d:%02d" % (hh, mm, ss, ff)


def _one_line(s):
    return " ".join(str(s or "").split())


def export_highlights(result, fmt, *, id=None, fps=30):
    """把 analyze() 结果导出为纯文本：edl（CMX 3600）/ srt / md。不写盘。"""
    if not isinstance(fmt, str) or fmt.strip().lower() not in EXPORT_FORMATS:
        return {"ok": False, "code": "ERR_BAD_FMT",
                "error": "fmt must be one of: edl, srt, md"}
    fmt_n = fmt.strip().lower()
    if isinstance(fps, bool):
        return {"ok": False, "code": "ERR_BAD_ARGS", "error": "fps must be a positive number"}
    fps_v = _num(fps)
    if fps_v is None or fps_v <= 0.0 or fps_v > 240.0:
        return {"ok": False, "code": "ERR_BAD_ARGS",
                "error": "fps must be a number in (0, 240]"}
    if not isinstance(result, dict) or result.get("ok") is not True:
        return {"ok": False, "code": "ERR_BAD_ARGS",
                "error": "result must be a dict returned by analyze()"}

    title_id = str(id).strip() if id is not None else ""
    if not title_id:
        title_id = "highlights"
    preset = result.get("preset") or "general"

    items = []
    hs = result.get("highlights") if isinstance(result.get("highlights"), list) else []
    for i, h in enumerate(hs):
        if not isinstance(h, dict):
            continue
        t0 = _num(h.get("t0"))
        t1 = _num(h.get("t1"))
        if t0 is None or t1 is None or t1 <= t0:
            continue
        items.append((i, h, t0, t1))

    if fmt_n == "edl":
        fps_i = max(1, int(round(fps_v)))
        lines = ["TITLE: %s" % title_id, "FCM: NON-DROP FRAME", ""]
        rec = 0
        for n, (_i, h, t0, t1) in enumerate(items):
            f_in = int(round(t0 * fps_i))
            f_out = int(round(t1 * fps_i))
            if f_out <= f_in:
                f_out = f_in + 1
            src_in = _edl_tc(f_in, fps_i)
            src_out = _edl_tc(f_out, fps_i)
            rec_in = _edl_tc(rec, fps_i)
            rec += (f_out - f_in)
            rec_out = _edl_tc(rec, fps_i)
            cid = str(h.get("clip_id") or ("hl-%04d" % (n + 1)))
            lines.append("%03d  AX       V     C        %s %s %s %s"
                         % (n + 1, src_in, src_out, rec_in, rec_out))
            lines.append("* FROM CLIP NAME: %s" % cid)
        content = "\n".join(lines) + "\n"

    elif fmt_n == "srt":
        blocks = []
        for n, (_i, h, t0, t1) in enumerate(items):
            cid = str(h.get("clip_id") or ("hl-%04d" % (n + 1)))
            score = _num(h.get("score"))
            sc_txt = ("%.2f" % score) if score is not None else "?"
            text_lines = ["[%s] 分数 %s" % (cid, sc_txt)]
            reasons = h.get("reasons") if isinstance(h.get("reasons"), list) else []
            if not reasons and h.get("reason"):
                reasons = [str(h.get("reason"))]
            if reasons:
                text_lines.append("理由：" + "；".join(_one_line(r) for r in reasons))
            pv = _one_line(h.get("preview_text"))
            if pv:
                text_lines.append("预览：" + pv)
            block = [str(n + 1), "%s --> %s" % (_srt_tc(t0), _srt_tc(t1))] + text_lines
            blocks.append("\n".join(block))
        content = "\n\n".join(blocks)
        if blocks:
            content += "\n"

    else:  # md
        lines = ["# 高光清单 — %s（preset: %s）" % (title_id, preset), "",
                 "- preset: %s" % preset, "- 片段数: %d" % len(items), ""]
        if not items:
            lines.append("（无高光片段）")
            lines.append("")
        for n, (_i, h, t0, t1) in enumerate(items):
            cid = str(h.get("clip_id") or ("hl-%04d" % (n + 1)))
            score = _num(h.get("score"))
            sc_txt = ("%.2f" % score) if score is not None else "?"
            lines.append("## %d. %s — %.2fs–%.2fs（分数 %s）" % (n + 1, cid, t0, t1, sc_txt))
            lines.append("")
            kt = _num(h.get("keyframe_t"))
            if kt is not None:
                lines.append("- 关键时刻: %.2fs" % kt)
            lines.append("- 理由:")
            reasons = h.get("reasons") if isinstance(h.get("reasons"), list) else []
            if not reasons and h.get("reason"):
                reasons = [str(h.get("reason"))]
            if reasons:
                for r in reasons:
                    lines.append("  - %s" % _one_line(r))
            else:
                lines.append("  - （无）")
            pv = _one_line(h.get("preview_text"))
            lines.append("- 预览: %s" % (pv if pv else "（无文本）"))
            lines.append("")
        content = "\n".join(lines)
        if not content.endswith("\n"):
            content += "\n"

    return {"ok": True, "format": fmt_n, "filename": EXPORT_FORMATS[fmt_n], "content": content}
