# -*- coding: utf-8 -*-
"""实时观听 · 视觉侧懒加载工厂（只读复用现有模型封装，不改它们）。

- 人脸检测/对齐/embedding：face_lib.engine.FaceEngine（YuNet + SFace）
- 人脸档案室：face_lib.store.Gallery（data/faces/gallery.json 或 FACE_DATA_DIR）
- 表情线索：face_cue.cues.CueEngine（FER+，共享同一个 FaceEngine 实例）
- 物体检测：public p0/objects/objects_proto.py Detector("yolox_nano")
- 跟踪：public p0/objects/simple_tracker.py SimpleTracker
"""
from __future__ import annotations

import sys
from pathlib import Path

PRIVATE_ROOT = Path(__file__).resolve().parents[1]  # 私有包根
if str(PRIVATE_ROOT) not in sys.path:
    sys.path.insert(0, str(PRIVATE_ROOT))
from our_sense_private_paths import models_root, public_package_dir  # noqa: E402

# 公开包位置：OUR_SENSE_PUBLIC_DIR -> 同级 our-sense / dsh-our-sense -> 旧布局 <workspace>/tools/our-sense
PUBLIC_OBJECTS = public_package_dir() / "p0" / "objects"


def _ensure_paths() -> None:
    for p in (str(PRIVATE_ROOT), str(PUBLIC_OBJECTS)):
        if p not in sys.path:
            sys.path.insert(0, p)


def load_face_engine(face_model_dir: str | None = None):
    _ensure_paths()
    from face_lib.engine import FaceEngine

    return FaceEngine(model_dir=face_model_dir) if face_model_dir else FaceEngine()


def load_gallery(data_dir: str | None = None):
    _ensure_paths()
    from face_lib.store import Gallery

    return Gallery(data_dir=data_dir) if data_dir else Gallery()


def load_cue_engine(face_engine, cue_model_path: str | None = None):
    _ensure_paths()
    from face_cue.cues import CueEngine

    return CueEngine(face_engine=face_engine, model_path=cue_model_path)


def load_object_detector(model: str = "yolox_nano", conf_thr: float = 0.25):
    _ensure_paths()
    from objects_proto import Detector

    # 统一模型根下的物体模型（<模型根>/vision/objects/<model>.onnx）；找不到就交给 objects_proto 自己解析。
    mp = models_root() / "vision" / "objects" / (model + ".onnx")
    if mp.is_file():
        return Detector(model, conf_thr=conf_thr, model_path=mp)
    return Detector(model, conf_thr=conf_thr)


def load_tracker(prefix: str = "obj", max_age: int = 3, high_thr: float = 0.5, low_thr: float = 0.3):
    _ensure_paths()
    from simple_tracker import SimpleTracker

    return SimpleTracker(prefix=prefix, max_age=max_age, high_thr=high_thr, low_thr=low_thr)
