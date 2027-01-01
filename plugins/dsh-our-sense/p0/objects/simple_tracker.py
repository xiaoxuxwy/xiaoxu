"""simple_tracker.py — 轻量多目标跟踪（纯 Python，无第三方依赖；IoU + 中心距离 + 线性预测）。

对应 docs/av-sense-design.md §4.6：
- 匿名 track_id（"obj1","obj2",...），只在当前段内唯一，不跨镜头续、不作为身份；
- 高置信 det（conf >= high_thr，默认 0.5）才新建 track；
- 低分 det（low_thr <= conf < high_thr，默认 0.3–0.5）只用于关联续命，不新建；
- missed / max_age 生命周期：连续未命中采样点数 > max_age 即结束；
- 线性预测（bbox 中心 + 速度 × dt，速度指数平滑），输出带速度；
- reset() 清空活动 track（镜头切换 / 画质剧变时由调用方触发），编号继续自增、不复用。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Iterable

STATE_CLEAR = "clear"
STATE_WEAK = "weak"
STATE_UNCLEAR = "unclear"


def iou(a: list[float], b: list[float]) -> float:
    """a,b = [x, y, w, h]"""
    ax1, ay1, aw, ah = a
    bx1, by1, bw, bh = b
    ax2, ay2 = ax1 + aw, ay1 + ah
    bx2, by2 = bx1 + bw, by1 + bh
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    iw, ih = max(0.0, ix2 - ix1), max(0.0, iy2 - iy1)
    inter = iw * ih
    if inter <= 0:
        return 0.0
    union = aw * ah + bw * bh - inter
    return inter / union if union > 0 else 0.0


def _center(b: list[float]) -> tuple[float, float]:
    return b[0] + b[2] / 2.0, b[1] + b[3] / 2.0


def _dist_norm(a: list[float], b: list[float]) -> float:
    """中心 L1 距离 / 两框对角线的**较小者**（量纲无关；用较紧的门限防大小悬殊误配）。"""
    ca, cb = _center(a), _center(b)
    diag = min((a[2] ** 2 + a[3] ** 2) ** 0.5, (b[2] ** 2 + b[3] ** 2) ** 0.5, 1e6) or 1e-6
    return (abs(ca[0] - cb[0]) + abs(ca[1] - cb[1])) / max(diag, 1e-6)


def _size_ok(a: list[float], b: list[float], lo: float = 0.4, hi: float = 2.5) -> bool:
    """面积比门控：IoU 不够时只允许同量级框按中心距离兜底（挡掉跨泳道/跨尺度误配）。"""
    aa = a[2] * a[3]
    ab = b[2] * b[3]
    if aa <= 0 or ab <= 0:
        return False
    r = aa / ab
    return lo <= r <= hi


@dataclass
class Track:
    track_id: str
    cls: str
    t0: float
    t1: float
    bbox: list[float]                 # last observed bbox [x,y,w,h]
    vel: list[float]                  # px/s, smoothed center velocity (vx, vy)
    last_t: float
    missed: int = 0
    conf: float = 0.0                 # last observed conf
    states: list[dict] = field(default_factory=list)
    matched_weak: bool = False
    history: list[tuple[float, float, float]] = field(default_factory=list)  # (t, cx, cy)
    votes: dict = field(default_factory=dict)  # cls -> sum(conf)，类别投票（关联类无关，类别取多数）

    def vote(self, cls: str, conf: float) -> None:
        self.votes[cls] = self.votes.get(cls, 0.0) + float(conf)

    def dominant_cls(self) -> str:
        if not self.votes:
            return self.cls
        return max(self.votes.items(), key=lambda kv: kv[1])[0]

    def predicted_bbox(self, t: float) -> list[float]:
        dt = max(0.0, t - self.last_t)
        px, py = _center(self.bbox)
        nx, ny = px + self.vel[0] * dt, py + self.vel[1] * dt
        return [nx - self.bbox[2] / 2.0, ny - self.bbox[3] / 2.0, self.bbox[2], self.bbox[3]]

    def velocity(self) -> tuple[float, float]:
        """整段观测中心的最小二乘斜率（px/s）；比只看最后两点稳（出画截断框不乱飞）。"""
        n = len(self.history)
        if n >= 2:
            ts = [p[0] for p in self.history]
            xs = [p[1] for p in self.history]
            ys = [p[2] for p in self.history]
            tm = sum(ts) / n; xm = sum(xs) / n; ym = sum(ys) / n
            den = sum((t - tm) ** 2 for t in ts)
            if den > 1e-9:
                return (sum((t - tm) * (x - xm) for t, x in zip(ts, xs)) / den,
                        sum((t - tm) * (y - ym) for t, y in zip(ts, ys)) / den)
        return self.vel[0], self.vel[1]

    def state(self) -> str:
        """段级状态：按高置信（>=0.5）观测占比划分 clear / weak / unclear。"""
        n = len(self.states)
        if n == 0:
            return STATE_UNCLEAR
        hi = sum(1 for s in self.states if s["conf"] >= 0.5)
        frac = hi / n
        if frac >= 0.7:
            return STATE_CLEAR
        if frac >= 0.25:
            return STATE_WEAK
        return STATE_UNCLEAR

    def to_public(self) -> dict:
        vx, vy = self.velocity()
        return {
            "track_id": self.track_id,
            "cls": self.dominant_cls(),
            "t0": round(self.t0, 3),
            "t1": round(self.t1, 3),
            "states": [
                {"t": round(s["t"], 3), "bbox": [round(v, 1) for v in s["bbox"]],
                 "conf": round(s["conf"], 4)}
                for s in self.states
            ],
            "state": self.state(),
            "evidence_kind": "detector",
            "velocity": [round(vx, 1), round(vy, 1)],   # px/s
            "speed_px_s": round((vx * vx + vy * vy) ** 0.5, 1),
        }


class SimpleTracker:
    """IoU/距离贪心关联 + 线性预测 + ByteTrack 式高低分两段匹配。

    update(dets, t) 的 dets: iterable of {"cls": str, "conf": float, "bbox": [x,y,w,h]}。
    """

    def __init__(
        self,
        high_thr: float = 0.5,
        low_thr: float = 0.3,
        max_age: int = 3,          # 连续未命中采样点数，> max_age 即结束
        iou_thr: float = 0.3,
        dist_thr: float = 0.6,     # 中心 L1 距离 / 较小框对角线（IoU 不够时兜底，另需面积比 0.4–2.5）
        vel_smooth: float = 0.5,
        prefix: str = "obj",
    ):
        self.high_thr = high_thr
        self.low_thr = low_thr
        self.max_age = max_age
        self.iou_thr = iou_thr
        self.dist_thr = dist_thr
        self.vel_smooth = vel_smooth
        self.prefix = prefix
        self._next = 0
        self.active: list[Track] = []
        self.finished: list[Track] = []
        self.reset_count = 0

    # ---- lifecycle ----
    def reset(self) -> None:
        """镜头切换 / 画质剧变：活动 track 全部归档；编号不复用。"""
        self.finished.extend(self.active)
        self.active = []
        self.reset_count += 1

    def finish(self) -> list[Track]:
        """全部 track（已结束 + 仍在活动），按开始顺序。"""
        return sorted(self.finished + self.active, key=lambda r: r.t0)

    # ---- association ----
    def _match(self, tracks: list[Track], dets: list[dict], t: float) -> list[tuple[int, int]]:
        """贪心最小代价匹配（类别无关，同 ByteTrack；类别由 track 投票取多数）。返回 (track_idx, det_idx)。"""
        pairs: list[tuple[float, int, int]] = []
        for ti, tr in enumerate(tracks):
            pred = tr.predicted_bbox(t)
            for di, d in enumerate(dets):
                ov = iou(pred, d["bbox"])
                if ov >= self.iou_thr:
                    pairs.append((1.0 - ov, ti, di))
                    continue
                if not _size_ok(pred, d["bbox"]):
                    continue
                dn = _dist_norm(pred, d["bbox"])
                if dn <= self.dist_thr:
                    pairs.append((1.0 - self.iou_thr + dn, ti, di))
        pairs.sort(key=lambda p: p[0])
        used_t, used_d, out = set(), set(), []
        for _, ti, di in pairs:
            if ti in used_t or di in used_d:
                continue
            used_t.add(ti); used_d.add(di)
            out.append((ti, di))
        return out

    def _update(self, tr: Track, d: dict, t: float, weak: bool) -> None:
        dt = t - tr.last_t
        ncx, ncy = _center(d["bbox"])
        ocx, ocy = _center(tr.bbox)
        if dt > 1e-3:
            ivx, ivy = (ncx - ocx) / dt, (ncy - ocy) / dt
            tr.vel = [tr.vel[0] + self.vel_smooth * (ivx - tr.vel[0]),
                      tr.vel[1] + self.vel_smooth * (ivy - tr.vel[1])]
        tr.bbox = [float(v) for v in d["bbox"]]
        tr.last_t = t
        tr.t1 = t
        tr.conf = float(d["conf"])
        tr.missed = 0
        tr.matched_weak = weak
        tr.history.append((t, ncx, ncy))
        tr.vote(d["cls"], d["conf"])
        tr.states.append({"t": t, "bbox": [float(v) for v in d["bbox"]], "conf": float(d["conf"])})

    def _new_track(self, d: dict, t: float) -> None:
        self._next += 1
        bbox = [float(v) for v in d["bbox"]]
        cx, cy = _center(bbox)
        tr = Track(
            track_id=f"{self.prefix}{self._next}",
            cls=str(d["cls"]),
            t0=t, t1=t,
            bbox=bbox,
            vel=[0.0, 0.0],
            last_t=t,
            conf=float(d["conf"]),
            states=[{"t": t, "bbox": bbox, "conf": float(d["conf"])}],
            history=[(t, cx, cy)],
            votes={str(d["cls"]): float(d["conf"])},
        )
        self.active.append(tr)

    # ---- main step ----
    def update(self, dets: Iterable[dict], t: float) -> list[Track]:
        """喂入某一时刻 s 的全部 det；返回当前活动 track 列表。"""
        dets = [d for d in dets if d["conf"] >= self.low_thr]
        hi = [d for d in dets if d["conf"] >= self.high_thr]
        lo = [d for d in dets if d["conf"] < self.high_thr]

        # 1) high-confidence dets ↔ active tracks
        m_hi = self._match(self.active, hi, t)
        used_t = {ti for ti, _ in m_hi}
        used_hi = {di for _, di in m_hi}
        for ti, di in m_hi:
            self._update(self.active[ti], hi[di], t, weak=False)

        # 2) low-confidence dets ↔ still-unmatched active tracks (只续命，不新建)
        if lo:
            rest_idx = [i for i in range(len(self.active)) if i not in used_t]
            rest = [self.active[i] for i in rest_idx]
            for xi, di in self._match(rest, lo, t):
                self._update(rest[xi], lo[di], t, weak=True)
                used_t.add(rest_idx[xi])

        # 3) new tracks from unmatched HIGH-confidence dets only
        for di, d in enumerate(hi):
            if di not in used_hi:
                self._new_track(d, t)

        # 4) unmatched tracks: missed++ / expire
        still: list[Track] = []
        # step 3 可能在 self.active 末尾追加了新 track：它们天然存活，用下标区间排除。
        n_before_new = len(self.active) - (len(hi) - len(used_hi))
        for i, tr in enumerate(self.active):
            if i >= n_before_new or i in used_t:
                still.append(tr)
            else:
                tr.missed += 1
                if tr.missed > self.max_age:
                    self.finished.append(tr)
                else:
                    still.append(tr)
        self.active = still
        return self.active
