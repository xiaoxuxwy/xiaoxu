# -*- coding: utf-8 -*-
"""facial_cue —— 面部可见外观线索（「观听·见微」自用私有增强，仅本地）。

流程：YuNet 检测（复用 face_lib.engine）→ SFace alignCrop 112x112 对齐
      → 灰度 64x64 → FER+ ONNX（emotion-ferplus-8.onnx，MIT，ONNX Model Zoo）
      → softmax → 保守映射为可见外观标签。

红线：
  - 输出字段叫 facial_cue / cue，纯可见外观标签：smile / frown / surprise /
    mouth_open_talking / squint_blink / head_turn_away / neutral / unclear。
  - 模型的 8 类分数只作 model_inference 的表情线索（仅供参考）；
    happiness→smile、surprise→surprise、neutral→neutral，其余（sadness / anger /
    disgust / fear / contempt）→ unclear，绝不输出心理状态断言。
  - 不判断真实情绪；文案固定带「外观线索，不判断真实情绪」。
  - 拒识门（默认未校准）：人脸宽 < 64px、det_score 过低、大侧脸 → unclear。

模型：<模型根>/vision/face_cue/emotion-ferplus-8.onnx（OUR_SENSE_MODELS_DIR 或 FACE_CUE_MODEL_DIR 可覆盖）
      来源 onnx/models validated/vision/body_analysis/emotion_ferplus（MIT）
      输入 1x1x64x64 float32，灰度原始 0..255 尺度（官方预处理即 resize 后转 float32，
      不除以 255；实测 /255 会让输出饱和成常量）。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort

# 同级包 face_lib 在 tools/our-sense-private 下；cue_cli.py 已把它塞进 sys.path，这里兜底。
_PRIVATE_ROOT = Path(__file__).resolve().parents[1]
if str(_PRIVATE_ROOT) not in sys.path:
    sys.path.insert(0, str(_PRIVATE_ROOT))

from face_lib.engine import DEFAULT_DET_T, FaceEngine, read_image  # noqa: E402
from our_sense_private_paths import models_root  # noqa: E402

# ---------------------------------------------------------------------------
# 模型与许可
# ---------------------------------------------------------------------------
MODEL_FILE = "emotion-ferplus-8.onnx"
MODEL_LICENSE = "MIT"
MODEL_SOURCE = (
    "https://github.com/onnx/models/tree/main/validated/vision/body_analysis/emotion_ferplus"
    " (emotion-ferplus-8.onnx, 经 media.githubusercontent.com LFS 下载)"
)
MODEL_SHA256 = "a2a2ba6a335a3b29c21acb6272f962bd3d47f84952aaffa03b60986e04efa61c"
MODEL_NAME = "FER+ emotion-ferplus-8.onnx (ONNX Model Zoo)"
MODEL_PREPROCESSING = (
    "SFace alignCrop 112x112 -> grayscale -> resize 64x64 -> float32 raw 0..255 -> softmax"
)

# FER+ 8 类顺序（ONNX Model Zoo README）：neutral, happiness, surprise, sadness, anger,
# disgust, fear, contempt。
FER_CLASSES = ("neutral", "happiness", "surprise", "sadness", "anger", "disgust", "fear", "contempt")

# 只映射「可见外观」安全的 3 类；其余情绪类一律 unclear（不把心理状态词给出去）。
CLASS_TO_CUE = {
    "happiness": "smile",
    "surprise": "surprise",
    "neutral": "neutral",
}

# 可见外观标签全集（方案 §10 收口）。
CUE_LABELS = (
    "smile",
    "frown",
    "surprise",
    "mouth_open_talking",
    "squint_blink",
    "head_turn_away",
    "neutral",
    "unclear",
)

# ---- 拒识门 / 置信阈值（默认值，未在真实自拍集上校准，标 default-uncalibrated）----
MIN_FACE_WIDTH_PX = 64.0   # 人脸框宽（原图像素）下限；小于 → unclear
MIN_DET_SCORE = 0.70       # YuNet det_score 下限；低于 → unclear
YAW_TURN_T = 0.40          # yaw proxy 超过 → head_turn_away / weak
YAW_UNCLEAR_T = 0.60       # yaw proxy 超过 → unclear（大侧脸）
CLEAR_TOP1 = 0.75          # 状态 clear：top1 ≥ 0.75 且 margin ≥ 0.25
CLEAR_MARGIN = 0.25
WEAK_TOP1 = 0.55           # 状态 weak：top1 ≥ 0.55 且 margin ≥ 0.15
WEAK_MARGIN = 0.15

DISCLAIMER = (
    "面部外观线索（model_inference），仅供参考；不判断真实情绪，请回看原图核对。"
)

DEFAULT_DET_T = DEFAULT_DET_T


def default_model_dir() -> Path:
    env = os.environ.get("FACE_CUE_MODEL_DIR", "").strip()
    if env:
        return Path(env)
    # 具体 env > OUR_SENSE_MODELS_DIR/vision/face_cue > 旧布局 <workspace>/models/vision/face_cue > <pkg>/models
    return models_root() / "vision" / "face_cue"


def default_model_path() -> Path:
    return default_model_dir() / MODEL_FILE


def softmax(logits) -> np.ndarray:
    """数值稳定的 softmax（FER+ 输出 logits → 8 类分数）。"""
    x = np.asarray(logits, dtype=np.float64).reshape(-1)
    x = x - x.max()
    e = np.exp(x)
    s = float(e.sum())
    return e / s if s > 0 else np.zeros_like(e)


def yaw_proxy(row) -> float | None:
    """用 YuNet 5 个 landmark 估一个「侧头程度」代理值（0 = 正脸；越大越偏）。

    proxy = max(|nose_x - eye_mid_x|, |mouth_mid_x - eye_mid_x|) / 双眼距离。
    只是几何启发式、不是真实 yaw 角度；阈值未校准。
    """
    r = np.asarray(row, dtype=np.float64).reshape(-1)
    re = r[4:6]
    le = r[6:8]
    nose = r[8:10]
    rm = r[10:12]
    lm = r[12:14]
    eye_dist = float(np.linalg.norm(le - re))
    if eye_dist <= 1e-6:
        return None
    eye_mid_x = (re[0] + le[0]) / 2.0
    nose_off = abs(float(nose[0]) - eye_mid_x) / eye_dist
    mouth_off = abs(((rm[0] + lm[0]) / 2.0) - eye_mid_x) / eye_dist
    return float(max(nose_off, mouth_off))


def _rounded_scores(probs) -> dict:
    out = {}
    for name, p in zip(FER_CLASSES, probs):
        out[name] = round(float(p), 6)
    return out


class CueEngine:
    """YuNet/SFace（face_lib.engine）+ FER+ ONNX 的面部外观线索引擎。"""

    def __init__(self, face_engine: FaceEngine | None = None, model_path: str | Path | None = None):
        self.face = face_engine or FaceEngine()
        self.model_path = Path(model_path) if model_path else default_model_path()
        if not self.model_path.is_file():
            raise FileNotFoundError(f"FER 模型缺失: {self.model_path}")
        self.sess = ort.InferenceSession(str(self.model_path), providers=["CPUExecutionProvider"])
        inp = self.sess.get_inputs()[0]
        self.input_name = inp.name
        self.input_shape = list(inp.shape)

    def _run_fer(self, aligned_bgr: np.ndarray) -> tuple[np.ndarray, float]:
        """对齐后的 112x112 BGR → 64x64 灰度 → FER+ logits → softmax。返回 (probs, ms)。"""
        gray = cv2.cvtColor(aligned_bgr, cv2.COLOR_BGR2GRAY)
        g64 = cv2.resize(gray, (64, 64), interpolation=cv2.INTER_AREA)
        x = g64.astype(np.float32).reshape(1, 1, 64, 64)  # 原始 0..255 尺度（不 /255）
        t0 = time.perf_counter()
        logits = self.sess.run(None, {self.input_name: x})[0]
        ms = (time.perf_counter() - t0) * 1000.0
        return softmax(logits), ms

    def analyze_face(self, img: np.ndarray, row: np.ndarray) -> tuple[dict, float]:
        """单张脸（YuNet 的一行）→ 输出 dict（bbox/det_score/cue）+ 线索耗时。"""
        r = np.asarray(row, dtype=np.float32).reshape(-1)
        w = float(r[2])
        h = float(r[3])
        det_score = float(r[14])
        proxy = yaw_proxy(r)
        geometry = {
            "face_width_px": round(w, 1),
            "face_height_px": round(h, 1),
            "yaw_proxy": None if proxy is None else round(proxy, 4),
        }
        base = {
            "bbox": [round(float(v), 1) for v in r[:4]],
            "det_score": round(det_score, 4),
            "geometry": geometry,
        }

        def reject(reason: str, label: str = "unclear", state: str = "unclear") -> dict:
            base["cue"] = {
                "label": label,
                "raw_scores": {},
                "state": state,
                "reason": reason,
                "evidence_kind": "model_inference",
                "confidence": "unsure" if state == "unclear" else "low",
            }
            return base, 0.0

        # ---- 拒识门（在 FER 之前；不跑模型，raw_scores 留空）----
        if w < MIN_FACE_WIDTH_PX:
            return reject(f"face_too_small:宽度 {w:.1f}px < {MIN_FACE_WIDTH_PX:.0f}px")
        if det_score < MIN_DET_SCORE:
            return reject(f"low_det_score:{det_score:.3f} < {MIN_DET_SCORE:.2f}")
        if proxy is None:
            return reject("landmarks_unusable")
        if proxy > YAW_UNCLEAR_T:
            return reject(f"large_yaw_proxy:{proxy:.3f} > {YAW_UNCLEAR_T:.2f}")

        # 中等侧头：直接给可见外观标签 head_turn_away / weak（不跑 FER，避免侧脸表情误判）
        if proxy > YAW_TURN_T:
            base["cue"] = {
                "label": "head_turn_away",
                "raw_scores": {},
                "state": "weak",
                "reason": f"yaw_proxy:{proxy:.3f} > {YAW_TURN_T:.2f}（侧头线索，几何启发式）",
                "evidence_kind": "model_inference",
                "confidence": "low",
                "thresholds_policy": "default-uncalibrated",
            }
            return base, 0.0

        # ---- 对齐 + FER 推理 ----
        _, aligned = self.face.embed(img, r)  # SFace alignCrop → 112x112
        probs, ms = self._run_fer(aligned)
        raw_scores = _rounded_scores(probs)
        order = np.argsort(-probs)
        top_i = int(order[0])
        top_class = FER_CLASSES[top_i]
        top_p = float(probs[top_i])
        second_p = float(probs[int(order[1])]) if len(order) > 1 else 0.0
        margin = top_p - second_p

        info = {
            "top_class": top_class,
            "top_prob": round(top_p, 4),
            "margin": round(margin, 4),
            "mapped_from": top_class,
            "thresholds_policy": "default-uncalibrated",
        }

        mapped = CLASS_TO_CUE.get(top_class)
        if mapped is None:
            base["cue"] = {
                "label": "unclear",
                "raw_scores": raw_scores,
                "state": "unclear",
                "reason": f"top_class_not_mapped:{top_class}（不把心理状态词当线索输出）",
                "evidence_kind": "model_inference",
                "confidence": "unsure",
                **info,
            }
            return base, ms

        if top_p >= CLEAR_TOP1 and margin >= CLEAR_MARGIN:
            state, conf = "clear", "medium"
        elif top_p >= WEAK_TOP1 and margin >= WEAK_MARGIN:
            state, conf = "weak", "low"
        else:
            base["cue"] = {
                "label": "unclear",
                "raw_scores": raw_scores,
                "state": "unclear",
                "reason": f"low_confidence:top1={top_p:.3f} margin={margin:.3f}",
                "evidence_kind": "model_inference",
                "confidence": "unsure",
                **info,
            }
            return base, ms

        base["cue"] = {
            "label": mapped,
            "raw_scores": raw_scores,
            "state": state,
            "reason": None,
            "evidence_kind": "model_inference",
            "confidence": conf,
            **info,
        }
        return base, ms


def model_info(model_path: str | Path | None = None) -> dict:
    p = Path(model_path) if model_path else default_model_path()
    return {
        "name": MODEL_NAME,
        "file": MODEL_FILE,
        "license": MODEL_LICENSE,
        "source": MODEL_SOURCE,
        "sha256": MODEL_SHA256,
        "preprocessing": MODEL_PREPROCESSING,
        "path": str(p),
    }


def facial_cues(
    image: str | Path,
    all_faces: bool = False,
    *,
    engine: CueEngine | None = None,
    model_path: str | Path | None = None,
    det_threshold: float = DEFAULT_DET_T,
    face_model_dir: str | Path | None = None,
) -> dict:
    """分析一张本地图片的人脸可见外观线索。

    返回 {state:"ok"|"no_face", faces:[{bbox, det_score, geometry, cue:{label,
    raw_scores, state, ...}}], disclaimer, model:{...}, timings_ms:{...}}。
    图像读不到 → 抛 FileNotFoundError / ValueError；无脸 → state="no_face", faces=[]。
    """
    t_start = time.perf_counter()
    img = read_image(image)
    eng = engine
    if eng is None:
        fe = FaceEngine(model_dir=face_model_dir, det_threshold=det_threshold)
        eng = CueEngine(face_engine=fe, model_path=model_path)

    rows, det_ms = eng.face.detect(img)
    out_faces: list[dict] = []
    cue_ms_total = 0.0
    if rows is not None:
        picked = rows if all_faces else rows[:1]
        for row in picked:
            item, cue_ms = eng.analyze_face(img, row)
            cue_ms_total += cue_ms
            out_faces.append(item)

    return {
        "ok": True,
        "state": "ok" if out_faces else "no_face",
        "image": str(Path(image).resolve()),
        "faces": out_faces,
        "disclaimer": DISCLAIMER,
        "model": model_info(eng.model_path),
        "thresholds": {
            "policy": "default-uncalibrated",
            "min_face_width_px": MIN_FACE_WIDTH_PX,
            "min_det_score": MIN_DET_SCORE,
            "yaw_turn": YAW_TURN_T,
            "yaw_unclear": YAW_UNCLEAR_T,
            "clear_top1": CLEAR_TOP1,
            "clear_margin": CLEAR_MARGIN,
            "weak_top1": WEAK_TOP1,
            "weak_margin": WEAK_MARGIN,
        },
        "timings_ms": {
            "detect": round(det_ms, 2),
            "cue": round(cue_ms_total, 2),
            "total": round((time.perf_counter() - t_start) * 1000.0, 2),
        },
    }


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
class CueCliError(Exception):
    pass


def emit(obj) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="face_cue",
        description="facial_cue 面部可见外观线索（自用、本地；不判断真实情绪）",
    )
    p.add_argument("image", help="本地图片路径")
    p.add_argument("--all", action="store_true", dest="all_faces", help="每张图取所有检出人脸（默认只取主脸）")
    p.add_argument("--model", default=None, help="FER ONNX 路径（默认 <repo>/models/vision/face_cue/emotion-ferplus-8.onnx）")
    p.add_argument("--model-dir", default=None, help="FER 模型目录（FACE_CUE_MODEL_DIR > OUR_SENSE_MODELS_DIR/vision/face_cue）")
    p.add_argument("--face-model-dir", default=None, help="YuNet/SFace 模型目录（FACE_MODEL_DIR > OUR_SENSE_MODELS_DIR/vision/face）")
    p.add_argument("--det-t", type=float, default=DEFAULT_DET_T, help="YuNet 检测分数阈值（默认 0.6）")
    return p


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    args = build_parser().parse_args(argv)
    try:
        model_path = args.model
        if model_path is None and args.model_dir:
            model_path = str(Path(args.model_dir) / MODEL_FILE)
        out = facial_cues(
            args.image,
            all_faces=bool(args.all_faces),
            model_path=model_path,
            det_threshold=float(args.det_t),
            face_model_dir=args.face_model_dir,
        )
        emit(out)
        return 0
    except CueCliError as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False), file=sys.stderr)
        return 2
    except Exception as e:  # 统一成 JSON 错误，便于 node 解析
        print(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}"}, ensure_ascii=False), file=sys.stderr)
        return 2
