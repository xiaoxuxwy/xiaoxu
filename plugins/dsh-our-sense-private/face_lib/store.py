"""本地人脸库存储：gallery.json + 对齐库图。只在本机，不上传、不外发。"""
from __future__ import annotations

import json
import os
import re
import secrets
import shutil
from datetime import datetime
from pathlib import Path

import cv2
import numpy as np

# ---- 默认阈值（宁可不认，不硬认；按自测集可调）----
MATCH_T = 0.45
UNCERTAIN_T = 0.30

GALLERY_VERSION = 1
PID_RE = re.compile(r"^p_[0-9a-f]{12}$")
IMG_EXT = {".jpg", ".jpeg", ".png", ".bmp", ".webp"}


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def default_data_dir() -> Path:
    env = os.environ.get("FACE_DATA_DIR")
    if env:
        return Path(env)
    # <repo>/tools/our-sense-private/face_lib/store.py -> <repo>/tools/our-sense-private/data/faces
    return Path(__file__).resolve().parents[1] / "data" / "faces"


def _unit(v) -> np.ndarray:
    a = np.asarray(v, dtype=np.float32).reshape(-1)
    n = float(np.linalg.norm(a))
    return a / n if n > 0 else a


class Gallery:
    """persons: dict[person_id, {person_id, name, embeddings[], source[], created_at, updated_at}]"""

    def __init__(self, data_dir: str | Path | None = None) -> None:
        self.data_dir = Path(data_dir) if data_dir else default_data_dir()
        self.gallery_path = self.data_dir / "gallery.json"
        self.persons: dict[str, dict] = {}
        self._load()

    # ---- 读写 ----
    def _load(self) -> None:
        self.persons = {}
        if not self.gallery_path.is_file():
            return
        raw = json.loads(self.gallery_path.read_text(encoding="utf-8"))
        persons = raw.get("persons", {})
        if isinstance(persons, list):  # 容错：数组也接受
            persons = {p["person_id"]: p for p in persons}
        self.persons = persons

    def save(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        doc = {"version": GALLERY_VERSION, "updated_at": now_iso(), "persons": self.persons}
        tmp = self.gallery_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self.gallery_path)

    # ---- 人员 ----
    def find_by_name(self, name: str) -> str | None:
        for pid, p in self.persons.items():
            if p.get("name") == name:
                return pid
        return None

    def find_by_pid(self, person_id: str) -> str | None:
        return person_id if person_id in self.persons else None

    def create_person(self, name: str) -> str:
        while True:
            pid = "p_" + secrets.token_hex(6)
            if pid not in self.persons:
                break
        ts = now_iso()
        self.persons[pid] = {
            "person_id": pid,
            "name": name,
            "embeddings": [],
            "source": [],
            "created_at": ts,
            "updated_at": ts,
        }
        return pid

    def add_embedding(self, pid: str, emb: np.ndarray, source: str, image_rel: str, det_score: float) -> None:
        p = self.persons[pid]
        v = _unit(emb)
        p["embeddings"].append(
            {
                "embedding": [round(float(x), 6) for x in v],
                "source": source,
                "image": image_rel,
                "det_score": round(float(det_score), 4),
                "created_at": now_iso(),
            }
        )
        if source not in p["source"]:
            p["source"].append(source)
        p["updated_at"] = now_iso()

    def save_face_image(self, pid: str, aligned_bgr: np.ndarray, stem: str = "") -> str:
        """把对齐后的 112x112 人脸存到 data/faces/<pid>/，返回相对 data_dir 的路径。"""
        d = self.data_dir / pid
        d.mkdir(parents=True, exist_ok=True)
        seq = len([f for f in d.iterdir() if f.suffix.lower() in (".jpg", ".jpeg")]) + 1
        safe = re.sub(r"[^0-9A-Za-z_-]+", "_", stem)[:24].strip("_") or "face"
        fname = f"{seq:04d}_{safe}.jpg"
        ok, buf = cv2.imencode(".jpg", aligned_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 95])
        if not ok:
            raise RuntimeError("库图 JPEG 编码失败")
        (d / fname).write_bytes(buf.tobytes())
        return f"{pid}/{fname}"

    def list_persons(self) -> list[dict]:
        out = []
        for pid, p in self.persons.items():
            out.append(
                {
                    "person_id": pid,
                    "name": p.get("name", ""),
                    "count": len(p.get("embeddings", [])),
                    "source": p.get("source", []),
                    "created_at": p.get("created_at"),
                    "updated_at": p.get("updated_at"),
                }
            )
        out.sort(key=lambda x: x.get("created_at") or "")
        return out

    def rename(self, pid: str, new_name: str) -> None:
        self.persons[pid]["name"] = new_name
        self.persons[pid]["updated_at"] = now_iso()

    def delete(self, pid: str) -> bool:
        if pid not in self.persons:
            return False
        del self.persons[pid]
        if PID_RE.match(pid):
            d = (self.data_dir / pid).resolve()
            root = self.data_dir.resolve()
            try:
                d.relative_to(root)
                if d.is_dir():
                    shutil.rmtree(d)
            except ValueError:
                pass
        self.save()
        return True

    # ---- 匹配 ----
    def match(
        self,
        emb: np.ndarray,
        match_t: float = MATCH_T,
        uncertain_t: float = UNCERTAIN_T,
        top_k: int = 3,
    ) -> dict:
        """对一条查询 embedding 在库里找最佳 person（每人取 max over embeddings）。"""
        q = _unit(emb)
        scores: list[tuple[float, str, str]] = []
        for pid, p in self.persons.items():
            best = -1.0
            for e in p.get("embeddings", []):
                v = np.asarray(e.get("embedding", []), dtype=np.float32).reshape(-1)
                if v.size != q.size or v.size == 0:
                    continue
                n = float(np.linalg.norm(v))
                if n <= 0:
                    continue
                s = float(np.dot(q, v / n))
                if s > best:
                    best = s
            if best > -1.0:
                scores.append((best, pid, p.get("name", "")))
        scores.sort(key=lambda x: -x[0])
        candidates = [
            {"person_id": pid, "name": name, "score": round(s, 4)} for s, pid, name in scores[:top_k]
        ]
        if not scores:
            return {"state": "unknown", "score": 0.0, "candidates": [], "margin": None}
        top_s, top_pid, top_name = scores[0]
        margin = round(top_s - scores[1][0], 4) if len(scores) > 1 else None
        if top_s < uncertain_t:
            return {
                "state": "unknown",
                "score": round(top_s, 4),
                "candidates": candidates,
                "margin": margin,
            }
        return {
            "state": "matched" if top_s >= match_t else "uncertain",
            "name": top_name,
            "person_id": top_pid,
            "score": round(top_s, 4),
            "candidates": candidates,
            "margin": margin,
        }
