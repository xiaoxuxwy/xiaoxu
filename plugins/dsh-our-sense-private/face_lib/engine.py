"""YuNet + SFace 本地人脸检测 / 对齐 / embedding 引擎（纯本机，CPU）。

模型：OpenCV Zoo
  - face_detection_yunet_2023mar.onnx  (MIT)
  - face_recognition_sface_2021dec.onnx (Apache-2.0)
"""
from __future__ import annotations

import os
import sys
import time
from pathlib import Path

import cv2
import numpy as np

_PRIV_ROOT = Path(__file__).resolve().parents[1]
if str(_PRIV_ROOT) not in sys.path:
    sys.path.insert(0, str(_PRIV_ROOT))
from our_sense_private_paths import models_root  # noqa: E402

# OpenCV 5.x 新图引擎会打印 setPreferableTarget WARN（无害，但会污染 stderr）；压到 ERROR 级别。
try:
    cv2.utils.logging.setLogLevel(cv2.utils.logging.LOG_LEVEL_ERROR)
except Exception:
    pass

DET_MODEL = "face_detection_yunet_2023mar.onnx"
REC_MODEL = "face_recognition_sface_2021dec.onnx"

DEFAULT_DET_T = 0.6
DEFAULT_NMS_T = 0.3
DEFAULT_TOP_K = 5000
DEFAULT_MAX_SIDE = 1280  # 检测前长边上限；坐标会映射回原图


def default_model_dir() -> Path:
    env = os.environ.get("FACE_MODEL_DIR", "").strip()
    if env:
        return Path(env)
    # 具体 env > OUR_SENSE_MODELS_DIR/vision/face > 旧布局 <workspace>/models/vision/face > <pkg>/models/vision/face
    return models_root() / "vision" / "face"


def read_image(path: str | Path) -> np.ndarray:
    """读图（支持中文路径）；失败抛异常。"""
    p = Path(path)
    if not p.is_file():
        raise FileNotFoundError(f"图像不存在: {p}")
    data = np.fromfile(str(p), dtype=np.uint8)
    img = cv2.imdecode(data, cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError(f"无法解码图像: {p}")
    return img


def cosine(a: np.ndarray, b: np.ndarray) -> float:
    """归一化后的点积（cosine similarity）。"""
    a = np.asarray(a, dtype=np.float32).reshape(-1)
    b = np.asarray(b, dtype=np.float32).reshape(-1)
    if a.size == 0 or b.size == 0 or a.size != b.size:
        return 0.0
    na = float(np.linalg.norm(a))
    nb = float(np.linalg.norm(b))
    if na <= 0 or nb <= 0:
        return 0.0
    return float(np.dot(a / na, b / nb))


class FaceEngine:
    """封装 YuNet 检测 + SFace 对齐/特征。dtype: BGR uint8。"""

    def __init__(
        self,
        model_dir: str | Path | None = None,
        det_threshold: float = DEFAULT_DET_T,
        nms_threshold: float = DEFAULT_NMS_T,
        top_k: int = DEFAULT_TOP_K,
        max_side: int | None = DEFAULT_MAX_SIDE,
    ) -> None:
        md = Path(model_dir) if model_dir else default_model_dir()
        self.model_dir = md
        self.det_model = md / DET_MODEL
        self.rec_model = md / REC_MODEL
        for f in (self.det_model, self.rec_model):
            if not f.is_file():
                raise FileNotFoundError(f"模型缺失: {f}")
        self._det = cv2.FaceDetectorYN.create(
            str(self.det_model), "", (320, 320), float(det_threshold), float(nms_threshold), int(top_k)
        )
        self._rec = cv2.FaceRecognizerSF.create(str(self.rec_model), "")
        self.max_side = max_side

    # ---- 检测 ----
    def detect(self, img: np.ndarray):
        """返回 (faces, det_ms)。faces: (N,15) float32，按 det_score 降序；无脸为 None。

        列：[x, y, w, h, 5 landmarks(10), det_score]。坐标是原图像素坐标。
        """
        h, w = img.shape[:2]
        scale = 1.0
        det_img = img
        if self.max_side and max(h, w) > self.max_side:
            scale = self.max_side / float(max(h, w))
            det_img = cv2.resize(
                img, (max(1, round(w * scale)), max(1, round(h * scale))), interpolation=cv2.INTER_AREA
            )
        dh, dw = det_img.shape[:2]
        self._det.setInputSize((dw, dh))
        t0 = time.perf_counter()
        _, faces = self._det.detect(det_img)
        det_ms = (time.perf_counter() - t0) * 1000.0
        if faces is None or len(faces) == 0:
            return None, det_ms
        faces = faces.astype(np.float32).copy()
        if scale != 1.0:
            faces[:, :14] /= scale  # box + 5 landmarks
        order = np.argsort(-faces[:, -1])
        return faces[order], det_ms

    # ---- 对齐 + embedding ----
    def embed(self, img: np.ndarray, face_row: np.ndarray):
        """对齐成 112x112，返回 (embedding 128 维 L2 归一化, aligned_bgr 112x112)。"""
        aligned = self._rec.alignCrop(img, np.asarray(face_row, dtype=np.float32))
        feat = self._rec.feature(aligned).astype(np.float32).reshape(-1)
        n = float(np.linalg.norm(feat))
        if n > 0:
            feat = feat / n
        return feat, aligned

    # ---- 一步到位 ----
    def analyze(self, img: np.ndarray, take_all: bool = False):
        """检测 + 对通过的人脸算 embedding。

        返回 list[dict]：每项 {box:[x,y,w,h], det_score, embedding, aligned, landmark?}
        take_all=False 时只取主脸（det_score 最高）。
        """
        faces, det_ms = self.detect(img)
        out = []
        embed_ms_total = 0.0
        if faces is None:
            return out, det_ms, embed_ms_total
        rows = faces if take_all else faces[:1]
        for row in rows:
            t0 = time.perf_counter()
            emb, aligned = self.embed(img, row)
            embed_ms_total += (time.perf_counter() - t0) * 1000.0
            out.append(
                {
                    "box": [round(float(x), 1) for x in row[:4]],
                    "det_score": round(float(row[-1]), 4),
                    "embedding": emb,
                    "aligned": aligned,
                }
            )
        return out, det_ms, embed_ms_total
