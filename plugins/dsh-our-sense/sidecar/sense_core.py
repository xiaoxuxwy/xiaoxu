# -*- coding: utf-8 -*-
"""sense_core.py - 观听·见微公开内核（纯函数，P1 骨架）

只处理公开轨道：tracks.audio（speech / vad / acoustics / events / speakers / …）
与 tracks.visual（shots / keyframes / ocr / scenes / …）。不读、不认识任何私有字段。

窗口规则（方案 §3.2）：
  * [t0, t1] 闭区间重叠即返回；
  * 返回的时间保留 3 位小数。

条目时间形态（缺字段容错）：
  * 区间条目：有 t0 / t1（缺一端时用另一端；两端都缺才算点条目）；
  * 点条目（如 keyframes 的 t）：t0 <= t <= t1 即命中；
  * 没有可用时间字段、时间不是有限数字、t0 > t1、或条目不是对象：跳过并计入 skipped，不抛错。
"""
from __future__ import annotations

import math

# 方案 §3.3 的公开轨道字段（用于报告 missing；未知字段照样过滤，不丢数据）
EXPECTED_TRACKS = {
    "audio": ("speech", "vad", "acoustics", "events", "speakers"),
    "visual": ("shots", "keyframes", "ocr", "scenes"),
}
TRACK_NAMES = ("audio", "visual")
TIME_KEYS = ("t", "t0", "t1")


def _num(value):
    """有限数字 → float；bool / None / 非数字字符串 / 非有限 → None。"""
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


def _round3(value):
    return round(float(value), 3)


def _item_span(item):
    """返回 (start, end) 或 None（该条目没有可用时间，跳过）。"""
    a = _num(item.get("t0"))
    b = _num(item.get("t1"))
    if a is None and b is None:
        t = _num(item.get("t"))
        if t is None:
            return None
        return (t, t)
    if a is None:
        a = b
    if b is None:
        b = a
    if a > b:
        return None
    return (a, b)


def _round_item(item):
    """浅拷贝条目，把数值型时间字段（t / t0 / t1）round 到 3 位小数。"""
    out = dict(item)
    for key in TIME_KEYS:
        v = out.get(key)
        if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v)):
            out[key] = _round3(v)
    return out


def window_query(timeline, t0, t1):
    """闭区间 [t0, t1] 重叠过滤公开时间轴。

    timeline: sense_timeline.json 解析出来的 dict（任何缺字段/坏形状都容错）。
    t0, t1:   有限数字（秒）；t1 < t0 抛 ValueError。

    返回:
      {
        "media_id": ..., "schema_version": ...,
        "window": {"t0": ..., "t1": ...},
        "tracks": {"audio": {field: [命中条目]}, "visual": {...}},
        "available": {"audio": [原始存在且为 list 的字段], "visual": [...]},
        "missing":   {"audio": [期望但缺失的字段], "visual": [...]},
        "counts": {"audio": n, "visual": m, "total": n+m},
        "skipped": k        # 缺可用时间字段被跳过的条目数
      }
    """
    qt0 = _num(t0)
    qt1 = _num(t1)
    if qt0 is None or qt1 is None:
        raise ValueError("t0/t1 must be finite numbers")
    if qt1 < qt0:
        raise ValueError("t1 must be >= t0")

    tl = timeline if isinstance(timeline, dict) else {}
    raw_tracks = tl.get("tracks")
    if not isinstance(raw_tracks, dict):
        raw_tracks = {}

    result = {
        "media_id": tl.get("media_id"),
        "schema_version": tl.get("schema_version"),
        "window": {"t0": _round3(qt0), "t1": _round3(qt1)},
        "tracks": {name: {} for name in TRACK_NAMES},
        "available": {name: [] for name in TRACK_NAMES},
        "missing": {name: [] for name in TRACK_NAMES},
        "counts": {"audio": 0, "visual": 0, "total": 0},
        "skipped": 0,
    }

    for track_name in TRACK_NAMES:
        raw_track = raw_tracks.get(track_name)
        if not isinstance(raw_track, dict):
            raw_track = {}
        out_track = result["tracks"][track_name]
        for field, entries in raw_track.items():
            if not isinstance(field, str):
                continue
            hits = []
            if isinstance(entries, list):
                result["available"][track_name].append(field)
                for item in entries:
                    if not isinstance(item, dict):
                        result["skipped"] += 1
                        continue
                    span = _item_span(item)
                    if span is None:
                        result["skipped"] += 1
                        continue
                    start, end = span
                    # 闭区间重叠：不满足「完全在窗口之前」也不满足「完全在窗口之后」
                    if not (end < qt0 or start > qt1):
                        hits.append(_round_item(item))
            out_track[field] = hits
            result["counts"][track_name] += len(hits)
        result["missing"][track_name] = [
            f for f in EXPECTED_TRACKS[track_name] if f not in result["tracks"][track_name]
        ]

    result["counts"]["total"] = result["counts"]["audio"] + result["counts"]["visual"]
    return result
