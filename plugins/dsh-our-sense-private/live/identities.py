# -*- coding: utf-8 -*-
"""人脸档案室 → 三档身份判定（known / uncertain / unknown）。

阈值沿用 face_lib.store 默认：MATCH_T=0.45、UNCERTAIN_T=0.30（宁可不认，不硬认）。
- known     : 最佳 person 相似度 >= match_t   → name 是库内名字
- uncertain : uncertain_t <= 相似度 < match_t → name 是**候选**名字（仅线索，待核对）
- unknown   : 相似度 < uncertain_t，或库为空  → name=None

这里只是把 Gallery.match 的结果翻译成引擎字段，不改阈值、不写库。
"""
from __future__ import annotations

from typing import Any

DEFAULT_MATCH_T = 0.45
DEFAULT_UNCERTAIN_T = 0.30
TOP_K = 3

_STATE_TO_STATUS = {"matched": "known", "uncertain": "uncertain", "unknown": "unknown"}


class IdentityMatcher:
    """把 Gallery（或任何实现 match(emb, match_t, uncertain_t, top_k) 的对象）包成三档判定。"""

    def __init__(
        self,
        gallery: Any | None = None,
        match_t: float = DEFAULT_MATCH_T,
        uncertain_t: float = DEFAULT_UNCERTAIN_T,
        top_k: int = TOP_K,
    ) -> None:
        self.match_t = float(match_t)
        self.uncertain_t = float(uncertain_t)
        if self.uncertain_t > self.match_t:
            raise ValueError("uncertain_t must be <= match_t")
        self.top_k = int(top_k)
        self.gallery = gallery

    def match(self, emb: Any) -> dict:
        """返回 {name, status, score, person_id, margin?}；库空/None → unknown。"""
        if self.gallery is None:
            return {"name": None, "status": "unknown", "score": 0.0, "person_id": None}
        res = self.gallery.match(
            emb, match_t=self.match_t, uncertain_t=self.uncertain_t, top_k=self.top_k
        )
        if not isinstance(res, dict):
            res = {}
        status = _STATE_TO_STATUS.get(str(res.get("state")), "unknown")
        name = res.get("name") if status in ("known", "uncertain") else None
        if not name:
            name = None
        score = res.get("score", 0.0)
        try:
            score = round(float(score), 4)
        except Exception:
            score = 0.0
        out = {
            "name": name,
            "status": status,
            "score": score,
            "person_id": res.get("person_id") if status in ("known", "uncertain") else None,
        }
        margin = res.get("margin")
        if margin is not None:
            try:
                out["margin"] = round(float(margin), 4)
            except Exception:
                pass
        return out


class EmptyGallery:
    """备用：人脸库读不了/没建过时的空库（一律 unknown）。"""

    def match(self, emb, match_t=DEFAULT_MATCH_T, uncertain_t=DEFAULT_UNCERTAIN_T, top_k=TOP_K):
        return {"state": "unknown", "score": 0.0, "candidates": [], "margin": None}
