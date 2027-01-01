"""face_lib —— 自用本地人脸库（观听·见微 P5a 私有增强）。

数据只在本机：默认库目录 <本包根>/data/faces（FACE_DATA_DIR 可覆盖）。
绝不写入公开包 tools\\our-sense\\。
"""
from .engine import DEFAULT_DET_T, DET_MODEL, REC_MODEL, FaceEngine, cosine, read_image
from .store import MATCH_T, UNCERTAIN_T, Gallery

__all__ = [
    "FaceEngine",
    "Gallery",
    "MATCH_T",
    "UNCERTAIN_T",
    "DEFAULT_DET_T",
    "DET_MODEL",
    "REC_MODEL",
    "read_image",
    "cosine",
]
