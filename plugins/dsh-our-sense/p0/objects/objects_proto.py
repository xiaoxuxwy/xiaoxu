"""objects_proto.py — P0 原型：通用物体检测 + 轻量跟踪（观听·见微 §4.6）。

用法（import）:
    from objects_proto import process_video
    res = process_video(r"...\\obj_move.mp4", model="yolox_nano", sample_fps=2.0)
    res["objects"]  # 符合 §3.3 tracks.visual.objects 的列表

用法（CLI）:
    py.cmd -X utf8 objects_proto.py --video x.mp4 --model yolox_nano --sample-fps 2 --out out.json

模型（ONNX，onnxruntime CPUExecutionProvider；许可见 REPORT.md）：
    yolox_nano  : models/vision/objects/yolox_nano.onnx                 input 416, out [1,3549,85]  (COCO-80)
    nanodet320  : models/vision/objects/nanodet_plus_m_320/nanodet-plus-m_320.onnx  input 320, out [1,2125,112] (GFL)
    nanodet416  : models/vision/objects/nanodet_plus_m_416/nanodet-plus-m_416.onnx  input 416, out [1,3598,112] (GFL)

约束：本文件是 P0 原型，不接入正式 lib/sidecar；不常驻（每次 process_video 自己加载并释放）。
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
from simple_tracker import SimpleTracker, STATE_CLEAR, STATE_UNCLEAR, STATE_WEAK  # noqa: E402

_WORKSPACE = HERE.parents[3]  # 包根上两级（兼容旧布局：tools/our-sense/p0/objects -> 工作区根）


def _models_root() -> Path:
    """统一模型根：OUR_SENSE_MODELS_DIR > workspace\\models（存在时）> <包根>\\models。"""
    v = os.environ.get("OUR_SENSE_MODELS_DIR", "").strip()
    if v:
        return Path(v)
    ws = _WORKSPACE / "models"
    if ws.is_dir():
        return ws
    return HERE.parents[1] / "models"


def _objects_dir() -> Path:
    """objects 模型目录：SENSE_OBJECTS_DIR 显式覆盖，否则 <统一模型根>/vision/objects。"""
    v = os.environ.get("SENSE_OBJECTS_DIR", "").strip()
    if v:
        return Path(v)
    return _models_root() / "vision" / "objects"


ROOT = _WORKSPACE
MODEL_DIR = _objects_dir()

COCO_CLASSES = [
    "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat",
    "traffic light", "fire hydrant", "stop sign", "parking meter", "bench", "bird", "cat", "dog",
    "horse", "sheep", "cow", "elephant", "bear", "zebra", "giraffe", "backpack", "umbrella",
    "handbag", "tie", "suitcase", "frisbee", "skis", "snowboard", "sports ball", "kite",
    "baseball bat", "baseball glove", "skateboard", "surfboard", "tennis racket", "bottle",
    "wine glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple", "sandwich",
    "orange", "broccoli", "carrot", "hot dog", "pizza", "donut", "cake", "chair", "couch",
    "potted plant", "bed", "dining table", "toilet", "tv", "laptop", "mouse", "remote",
    "keyboard", "cell phone", "microwave", "oven", "toaster", "sink", "refrigerator", "book",
    "clock", "vase", "scissors", "teddy bear", "hair drier", "toothbrush",
]

MODEL_REGISTRY = {
    "yolox_nano": {"kind": "yolox", "path": MODEL_DIR / "yolox_nano.onnx", "input": 416,
                   "license": "Apache-2.0 (Megvii YOLOX repo; weights from official release 0.1.1rc0)"},
    "nanodet320": {"kind": "nanodet", "path": MODEL_DIR / "nanodet_plus_m_320" / "nanodet-plus-m_320.onnx",
                   "input": 320, "license": "Apache-2.0 (RangiLyu/nanodet; official ONNX via HF mirror)"},
    "nanodet416": {"kind": "nanodet", "path": MODEL_DIR / "nanodet_plus_m_416" / "nanodet-plus-m_416.onnx",
                   "input": 416, "license": "Apache-2.0 (RangiLyu/nanodet; official ONNX via HF mirror)"},
}


def _sigmoid(x: np.ndarray) -> np.ndarray:
    return 1.0 / (1.0 + np.exp(-x))


def nms_class_aware(boxes: np.ndarray, scores: np.ndarray, cls_ids: np.ndarray,
                    iou_thr: float, max_det: int = 100) -> list[int]:
    """boxes: Nx4 xywh；class-aware greedy NMS。返回保留的下标。"""
    order = np.argsort(-scores)
    keep: list[int] = []
    kept_boxes: list[np.ndarray] = []
    kept_cls: list[int] = []
    for i in order:
        if len(keep) >= max_det:
            break
        b = boxes[i]
        ok = True
        for kb, kc in zip(kept_boxes, kept_cls):
            if kc != cls_ids[i]:
                continue
            ix1 = max(b[0], kb[0]); iy1 = max(b[1], kb[1])
            ix2 = min(b[0] + b[2], kb[0] + kb[2]); iy2 = min(b[1] + b[3], kb[1] + kb[3])
            iw = max(0.0, ix2 - ix1); ih = max(0.0, iy2 - iy1)
            inter = iw * ih
            if inter <= 0:
                continue
            union = b[2] * b[3] + kb[2] * kb[3] - inter
            if union > 0 and inter / union > iou_thr:
                ok = False
                break
        if ok:
            keep.append(int(i))
            kept_boxes.append(b)
            kept_cls.append(int(cls_ids[i]))
    return keep


def _clamp_xywh(box: np.ndarray, w_img: int, h_img: int) -> list[float]:
    """box 已是 [x, y, w, h]；把框夹到画面内。"""
    x = float(min(max(box[0], 0.0), w_img))
    y = float(min(max(box[1], 0.0), h_img))
    bw = float(min(max(box[2], 0.0), w_img - x))
    bh = float(min(max(box[3], 0.0), h_img - y))
    return [round(x, 1), round(y, 1), round(bw, 1), round(bh, 1)]


class Detector:
    """ONNX 通用检测器（COCO-80）。kind: 'yolox' | 'nanodet'。"""

    def __init__(self, model: str = "yolox_nano", *, conf_thr: float = 0.25,
                 nms_thr: float | None = None, threads: int = 0,
                 model_path: str | Path | None = None, kind: str | None = None,
                 input_size: int | None = None, use_dml: bool | None = None):
        if model in MODEL_REGISTRY:
            spec = MODEL_REGISTRY[model]
            self.model_name = model
            path = Path(model_path) if model_path else spec["path"]
            kind = kind or spec["kind"]
            input_size = input_size or spec["input"]
        else:  # custom path: model 当作路径，需给 kind / input_size
            if kind is None or input_size is None:
                raise ValueError("custom model path requires kind ('yolox'|'nanodet') and input_size")
            self.model_name = Path(model).name
            path = Path(model); model_path = path
        if not path.exists():
            raise FileNotFoundError(f"model not found: {path}")
        self.kind = kind
        self.input_size = int(input_size)
        self.conf_thr = float(conf_thr)
        default_nms = 0.45 if kind == "yolox" else 0.5
        self.nms_thr = float(nms_thr) if nms_thr is not None else default_nms
        self.model_path = str(path)

        so = ort.SessionOptions()
        so.intra_op_num_threads = int(threads)          # 0 = ORT 默认
        so.inter_op_num_threads = 0
        so.log_severity_level = 3                        # 压掉旧导出模型的图优化告警
        # DML 默认开（SENSE_DML=0 可关）；仅当 onnxruntime 实际带 DmlExecutionProvider 才请求，
        # 构造失败回退 CPU 并记 warning（不静默）。provider 记实际 session providers。
        self.warnings: list[str] = []
        want_dml = (str(os.environ.get("SENSE_DML", "1")).strip().lower()
                    not in ("0", "false", "no", "off")) if use_dml is None else bool(use_dml)
        if want_dml and "DmlExecutionProvider" in ort.get_available_providers():
            providers = ["DmlExecutionProvider", "CPUExecutionProvider"]
        else:
            providers = ["CPUExecutionProvider"]
        try:
            self.sess = ort.InferenceSession(str(path), so, providers=providers)
        except Exception as exc:
            if providers[0] != "DmlExecutionProvider":
                raise
            self.warnings.append(
                "objects: DmlExecutionProvider session 构造失败，回退 CPU（%s: %s）" % (type(exc).__name__, exc))
            self.sess = ort.InferenceSession(str(path), so, providers=["CPUExecutionProvider"])
        actual = list(self.sess.get_providers())
        self.providers = actual
        self.provider = actual[0] if actual else "CPUExecutionProvider"
        inp = self.sess.get_inputs()[0]
        self.input_name = inp.name
        self.output_name = self.sess.get_outputs()[0].name
        self.threads = int(threads)

        # 缓存 anchor grid（与输入尺寸绑定，只建一次）
        if self.kind == "yolox":
            self._yolo_grids = self._make_yolox_grids()
        else:
            self._nd_centers, self._nd_strides = self._make_nanodet_grids()

    # ---------- anchor grids ----------
    def _make_yolox_grids(self):
        strides = [8, 16, 32]
        grids, ex = [], []
        for s in strides:
            gh = self.input_size // s
            gy, gx = np.meshgrid(np.arange(gh), np.arange(gh), indexing="ij")
            grids.append(np.stack([gx, gy], -1).reshape(-1, 2).astype(np.float32))
            ex.append(np.full((gh * gh, 1), s, dtype=np.float32))
        return np.concatenate(grids), np.concatenate(ex)

    def _make_nanodet_grids(self):
        strides = [8, 16, 32, 64]
        centers, sp = [], []
        for s in strides:
            gh = int(math.ceil(self.input_size / s))
            gy, gx = np.meshgrid(np.arange(gh), np.arange(gh), indexing="ij")
            c = np.stack([(gx + 0.5) * s, (gy + 0.5) * s], -1).reshape(-1, 2)
            centers.append(c.astype(np.float32))
            sp.append(np.full(gh * gh, s, dtype=np.float32))
        return np.concatenate(centers), np.concatenate(sp)

    # ---------- preprocessing ----------
    def _prep_yolox(self, bgr: np.ndarray):
        h, w = bgr.shape[:2]
        r = min(self.input_size / h, self.input_size / w)
        nh, nw = int(round(h * r)), int(round(w * r))
        resized = cv2.resize(bgr, (nw, nh), interpolation=cv2.INTER_LINEAR)
        padded = np.full((self.input_size, self.input_size, 3), 114, dtype=np.uint8)
        padded[:nh, :nw] = resized
        # YOLOX 官方 demo 直接喂 cv2 读到的 BGR（0..255，float32），不做 BGR->RGB
        x = padded.astype(np.float32)
        x = np.ascontiguousarray(x.transpose(2, 0, 1)[None])
        return x, r

    def _prep_nanodet(self, bgr: np.ndarray):
        mean = np.array([103.53, 116.28, 123.675], dtype=np.float32).reshape(1, 1, 3)
        std = np.array([57.375, 57.12, 58.395], dtype=np.float32).reshape(1, 1, 3)
        img = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
        img = cv2.resize(img, (self.input_size, self.input_size), interpolation=cv2.INTER_LINEAR)
        img = img.astype(np.float32)
        img = (img - mean) / std
        return np.ascontiguousarray(img.transpose(2, 0, 1)[None])

    # ---------- detection ----------
    def detect(self, bgr: np.ndarray) -> list[dict]:
        if self.kind == "yolox":
            return self._detect_yolox(bgr)
        return self._detect_nanodet(bgr)

    def _detect_yolox(self, bgr: np.ndarray) -> list[dict]:
        h, w = bgr.shape[:2]
        x, r = self._prep_yolox(bgr)
        out = self.sess.run(None, {self.input_name: x})[0][0]  # (N,85)
        n = min(out.shape[0], self._yolo_grids[0].shape[0])
        pred = out[:n].copy()
        grids, ex = self._yolo_grids[0][:n], self._yolo_grids[1][:n]
        pred[:, :2] = (pred[:, :2] + grids) * ex
        pred[:, 2:4] = np.exp(pred[:, 2:4]) * ex
        # YOLOX 导出图内已对 obj / cls 做 sigmoid（原始输出都在 [0,1]）；score = obj * cls
        obj = pred[:, 4]
        cls_scores = pred[:, 5:]
        scores_all = cls_scores * obj[:, None]
        cls_ids = scores_all.argmax(1)
        scores = scores_all[np.arange(n), cls_ids]
        keep = scores >= self.conf_thr
        if not keep.any():
            return []
        b = pred[keep, :4]
        cx, cy, bw, bh = b[:, 0] / r, b[:, 1] / r, b[:, 2] / r, b[:, 3] / r
        boxes = np.stack([cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2], -1)
        return self._finalize(boxes, scores[keep], cls_ids[keep], w, h)

    def _detect_nanodet(self, bgr: np.ndarray) -> list[dict]:
        h, w = bgr.shape[:2]
        x = self._prep_nanodet(bgr)
        out = self.sess.run(None, {self.input_name: x})[0][0]  # (N,112)
        n = out.shape[0]
        # NanoDet-Plus ONNX 的 cls 段已在图内 sigmoid（原始输出都在 [0,1]）；reg 段仍是分布 logits
        cls_scores = out[:, :80]
        cls_ids = cls_scores.argmax(1)
        scores = cls_scores[np.arange(n), cls_ids]
        keep = scores >= self.conf_thr
        if not keep.any():
            return []
        reg = out[keep, 80:].reshape(-1, 4, 8)
        reg = reg - reg.max(-1, keepdims=True)
        e = np.exp(reg)
        prob = e / e.sum(-1, keepdims=True)
        dist = (prob * np.arange(8, dtype=np.float32)).sum(-1)  # (M,4) stride units
        c = self._nd_centers[:n][keep]
        s = self._nd_strides[:n][keep][:, None]
        d = dist * s
        x1 = c[:, 0] - d[:, 0]; y1 = c[:, 1] - d[:, 1]
        x2 = c[:, 0] + d[:, 2]; y2 = c[:, 1] + d[:, 3]
        sx, sy = w / self.input_size, h / self.input_size
        boxes = np.stack([x1 * sx, y1 * sy, x2 * sx, y2 * sy], -1)
        return self._finalize(boxes, scores[keep], cls_ids[keep], w, h)

    def _finalize(self, boxes_xyxy: np.ndarray, scores: np.ndarray, cls_ids: np.ndarray,
                  w: int, h: int) -> list[dict]:
        boxes_xyxy = np.clip(boxes_xyxy, 0, [w, h, w, h])
        boxes = np.stack([boxes_xyxy[:, 0], boxes_xyxy[:, 1],
                          boxes_xyxy[:, 2] - boxes_xyxy[:, 0],
                          boxes_xyxy[:, 3] - boxes_xyxy[:, 1]], -1)
        good = (boxes[:, 2] >= 1.0) & (boxes[:, 3] >= 1.0)
        if not good.any():
            return []
        boxes, scores, cls_ids = boxes[good], scores[good], cls_ids[good]
        keep = nms_class_aware(boxes, scores, cls_ids, self.nms_thr)
        out = []
        for i in keep:
            out.append({"cls": COCO_CLASSES[int(cls_ids[i])], "cls_id": int(cls_ids[i]),
                        "conf": round(float(scores[i]), 4),
                        "bbox": _clamp_xywh(boxes[i], w, h)})
        return out


# ---------------- quality / shot-change helper ----------------
def frame_quality_stats(bgr: np.ndarray) -> tuple[float, float, np.ndarray]:
    """下采样灰度上的亮度 / 清晰度（Laplacian var）/ 32-bin 直方图。"""
    small = cv2.resize(bgr, (320, 180), interpolation=cv2.INTER_AREA)
    g = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
    bright = float(g.mean())
    sharp = float(cv2.Laplacian(g, cv2.CV_64F).var())
    hist = cv2.calcHist([g], [0], None, [32], [0, 256]).ravel()
    hist = hist / (hist.sum() + 1e-9)
    return bright, sharp, hist


def _hist_dist(h1: np.ndarray, h2: np.ndarray) -> float:
    return float(0.5 * np.abs(h1 - h2).sum())


def rss_snapshot_mb() -> tuple[float | None, float | None]:
    """Windows: (PeakWorkingSetSize MB, WorkingSetSize MB)。失败返回 (None, None)。"""
    try:
        import ctypes
        from ctypes import wintypes

        class_ = type("PMC", (ctypes.Structure,), {
            "_fields_": [
                ("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD),
                ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t),
            ]
        })
        pmc = class_()
        pmc.cb = ctypes.sizeof(pmc)
        fn = ctypes.windll.psapi.GetProcessMemoryInfo
        fn.argtypes = [wintypes.HANDLE, ctypes.POINTER(class_), wintypes.DWORD]
        fn.restype = wintypes.BOOL
        h = ctypes.windll.kernel32.GetCurrentProcess()
        ok = fn(ctypes.c_void_p(h), ctypes.byref(pmc), ctypes.sizeof(pmc))
        if ok:
            return pmc.PeakWorkingSetSize / 1048576.0, pmc.WorkingSetSize / 1048576.0
    except Exception:
        pass
    return None, None


# ---------------- main pipeline ----------------
class ObjectsSession:
    """流式物体检测 + 跟踪会话（vision 单遍解码共用同一帧流，不再二次打开视频）。

    用法：构造 → 逐帧 session.feed(idx, frame) → session.finish(decoded_frames)。
    采样帧/时间口径与旧 process_video 一致（stride=round(native_fps/sample_fps)，
    pts_media 给定时 t=pts_media[idx]，否则 CFR 公式 idx/native_fps）。
    """

    def __init__(
        self,
        video: str | Path,
        *,
        model: str = "yolox_nano",
        sample_fps: float = 2.0,
        conf_thr: float = 0.25,
        nms_thr: float | None = None,
        high_thr: float = 0.5,
        low_thr: float = 0.3,
        max_age: int = 3,
        threads: int = 0,
        min_states: int = 2,
        quality_checks: bool = True,
        bright_jump: float = 35.0,
        sharp_drop: float = 0.5,
        sharp_floor: float = 8.0,
        hist_jump: float = 0.55,
        max_det: int = 50,
        detector: "Detector | None" = None,
        model_path: str | Path | None = None,
        kind: str | None = None,
        input_size: int | None = None,
        pts_media: list[float] | None = None,
        native_fps: float | None = None,
        nframes: int | None = None,
    ):
        self.video = Path(video)
        pts_seq: list[float] | None = None
        if pts_media is not None:
            try:
                pts_seq = [float(x) for x in pts_media]
            except (TypeError, ValueError):
                raise ValueError("pts_media must be a sequence of float seconds")
            if not pts_seq:
                pts_seq = None
            else:
                if any(not math.isfinite(x) for x in pts_seq):
                    raise ValueError("pts_media contains non-finite values")
                if any(pts_seq[i + 1] < pts_seq[i] for i in range(len(pts_seq) - 1)):
                    raise ValueError("pts_media must be non-decreasing (sorted by display PTS)")
        self.pts_seq = pts_seq
        self.use_pts = pts_seq is not None
        self.t_start = time.perf_counter()
        self.timing: dict = {}
        if detector is None:
            t0 = time.perf_counter()
            detector = Detector(model, conf_thr=conf_thr, nms_thr=nms_thr, threads=threads,
                                model_path=model_path, kind=kind, input_size=input_size)
            self.timing["load_ms"] = round((time.perf_counter() - t0) * 1000, 1)
        else:
            self.timing["load_ms"] = None
        self.detector = detector
        self.warnings: list[str] = list(getattr(detector, "warnings", []) or [])
        self.native_fps = float(native_fps) if native_fps else 30.0
        self.nframes = int(nframes) if nframes is not None else 0
        self.stride = max(1, int(round(self.native_fps / float(sample_fps))))
        self.eff_fps = self.native_fps / self.stride
        self.min_states = int(min_states)
        self.quality_checks = bool(quality_checks)
        self.bright_jump = float(bright_jump)
        self.sharp_drop = float(sharp_drop)
        self.sharp_floor = float(sharp_floor)
        self.hist_jump = float(hist_jump)
        self.max_det = int(max_det)
        self.tracker = SimpleTracker(high_thr=high_thr, low_thr=low_thr, max_age=max_age)
        self.detect_ms: list[float] = []
        self.track_ms: list[float] = []
        self.events: list[dict] = []
        self.base_b: list[float] = []
        self.base_s: list[float] = []
        self.last_hist: np.ndarray | None = None
        self.n_samples = 0
        self.n_dets = 0
        self.effective_quality: list = []
        self.sample_times: list[float] = []
        self.sample_indices: list[int] = []
        self.finished = False

    def feed(self, idx: int, frame: np.ndarray) -> None:
        """喂第 idx 帧（顺序）；只在采样帧 idx % stride == 0 做画质统计 + 检测 + 跟踪。"""
        if self.use_pts and idx >= len(self.pts_seq):
            raise ValueError(
                "pts_media_length_mismatch: decoded frames exceed pts_media length %d" % len(self.pts_seq))
        if idx % self.stride != 0:
            return
        t = self.pts_seq[idx] if self.use_pts else idx / self.native_fps
        self.sample_times.append(round(t, 3))
        self.sample_indices.append(idx)
        # --- quality / shot-change check on sampled frames ---
        if self.quality_checks:
            b, s, hist = frame_quality_stats(frame)
            trig = None
            if self.base_b:
                b_med = float(np.median(self.base_b[-5:]))
                s_med = float(np.median(self.base_s[-5:]))
                if abs(b - b_med) >= self.bright_jump:
                    trig = f"brightness_jump({b_med:.1f}->{b:.1f})"
                elif s_med >= self.sharp_floor and s < s_med * self.sharp_drop:
                    trig = f"sharpness_drop({s_med:.1f}->{s:.1f})"
                elif self.last_hist is not None and _hist_dist(self.last_hist, hist) >= self.hist_jump:
                    trig = f"hist_jump({_hist_dist(self.last_hist, hist):.2f})"
            if trig:
                self.tracker.reset()
                self.events.append({"t": round(t, 3), "kind": "reset", "why": trig})
                self.base_b, self.base_s = [], []   # 重新建立基线
                self.last_hist = None
            self.base_b.append(b); self.base_s.append(s); self.last_hist = hist
            self.effective_quality.append((round(t, 3), round(b, 1), round(s, 1)))
        # --- detect ---
        td = time.perf_counter()
        dets = self.detector.detect(frame)
        self.detect_ms.append((time.perf_counter() - td) * 1000.0)
        dets = dets[:self.max_det]
        self.n_dets += len(dets)
        # --- track ---
        tt = time.perf_counter()
        self.tracker.update(dets, t)
        self.track_ms.append((time.perf_counter() - tt) * 1000.0)
        self.n_samples += 1

    def finish(self, decoded_frames: int) -> dict:
        """收尾：校验帧/PTS 对齐，返回与 process_video 同结构的 dict。"""
        if self.finished:
            raise RuntimeError("ObjectsSession.finish 只能调用一次")
        self.finished = True
        if self.use_pts and int(decoded_frames) != len(self.pts_seq):
            raise ValueError(
                "pts_media_length_mismatch: decoded %d frames vs pts_media %d" % (
                    int(decoded_frames), len(self.pts_seq)))
        tracks = self.tracker.finish()
        objects = [tr.to_public() for tr in tracks if len(tr.states) >= self.min_states]
        wall_ms = (time.perf_counter() - self.t_start) * 1000.0
        peak, cur = rss_snapshot_mb()

        def _stat(xs):
            if not xs:
                return {"n": 0}
            a = np.asarray(xs, dtype=float)
            return {"n": int(len(a)), "median": round(float(np.median(a)), 2),
                    "mean": round(float(a.mean()), 2), "p95": round(float(np.percentile(a, 95)), 2),
                    "max": round(float(a.max()), 2)}

        self.timing.update({
            "detect_ms": _stat(self.detect_ms),
            "track_ms": _stat(self.track_ms),
            "wall_ms": round(wall_ms, 1),
            "rss_peak_mb": round(peak, 1) if peak is not None else None,
            "rss_mb": round(cur, 1) if cur is not None else None,
        })
        if self.use_pts:
            pts_seq = self.pts_seq
            last_gap = (pts_seq[-1] - pts_seq[-2]) if len(pts_seq) > 1 else (
                1.0 / self.native_fps if self.native_fps else 0.0)
            duration_s = round(pts_seq[-1] + last_gap, 3) if pts_seq else None
        else:
            duration_s = round(self.nframes / self.native_fps, 3) if self.native_fps else None
        return {
            "video": str(self.video),
            "model": self.detector.model_name,
            "model_kind": self.detector.kind,
            "input_size": self.detector.input_size,
            "provider": self.detector.provider,
            "providers": list(getattr(self.detector, "providers", [self.detector.provider])),
            "threads": self.detector.threads,
            "native_fps": round(self.native_fps, 3),
            "sample_fps": round(self.eff_fps, 3),
            "stride": self.stride,
            "nframes": self.nframes,
            "duration_s": duration_s,
            "time_source": "pts" if self.use_pts else "cfr",
            "sample_frame_indices": self.sample_indices,
            "sample_times_s": self.sample_times,
            "n_samples": self.n_samples,
            "n_dets": self.n_dets,
            "reset_count": self.tracker.reset_count,
            "events": self.events,
            "objects": objects,
            "timing": self.timing,
            "quality_trace": self.effective_quality,
            "schema_version": "0.7",
            "evidence_kind": "detector",
            "warnings": list(self.warnings),
        }


def process_video(
    video: str | Path,
    *,
    model: str = "yolox_nano",
    sample_fps: float = 2.0,
    conf_thr: float = 0.25,
    nms_thr: float | None = None,
    high_thr: float = 0.5,
    low_thr: float = 0.3,
    max_age: int = 3,
    threads: int = 0,
    min_states: int = 2,
    quality_checks: bool = True,
    bright_jump: float = 35.0,
    sharp_drop: float = 0.5,
    sharp_floor: float = 8.0,
    hist_jump: float = 0.55,
    max_det: int = 50,
    detector: "Detector | None" = None,
    model_path: str | Path | None = None,
    kind: str | None = None,
    input_size: int | None = None,
    pts_media: list[float] | None = None,
) -> dict:
    """对视频按 sample_fps 采样，检测+跟踪，返回 §3.3 objects 列表与计时统计。

    内部用 ObjectsSession（与 vision_proto 单遍解码共用同一流式实现）；本函数自行打开视频，
    供 CLI / 独立调用使用。
    - 检测器每次调用自行加载/释放（可传入已加载的 detector 复用以测热态）；
    - 时间戳：传 pts_media（packet PTS 已减 fmt_start 的媒体时间列表，已按显示时间升序，
      与解码帧序一一对应）时，每帧 t = pts_media[frame_idx]（媒体时间，秒），不传（None/空）
      保持旧行为 t = frame_idx / native_fps（CFR 兼容）；pts_media 长度与解码帧数不一致直接
      抛 ValueError（不降级到 CFR 假装准确）；
    - 采样：仍按 stride = round(native_fps / sample_fps) 的帧号步长选帧——VFR 下采样时刻
      不再是等间隔，但每个采样点的 t 都是该帧的真实 PTS；
    - 镜头切换/画质剧变由帧级统计（亮度/清晰度/直方图）触发 tracker.reset()，不跨镜头硬续。
    """
    video = Path(video)
    if not video.exists():
        raise FileNotFoundError(video)
    cap = cv2.VideoCapture(str(video))
    if not cap.isOpened():
        raise RuntimeError(f"cannot open video: {video}")
    try:
        native_fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        nframes = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        session = ObjectsSession(
            video, model=model, sample_fps=sample_fps, conf_thr=conf_thr, nms_thr=nms_thr,
            high_thr=high_thr, low_thr=low_thr, max_age=max_age, threads=threads,
            min_states=min_states, quality_checks=quality_checks, bright_jump=bright_jump,
            sharp_drop=sharp_drop, sharp_floor=sharp_floor, hist_jump=hist_jump,
            max_det=max_det, detector=detector, model_path=model_path, kind=kind,
            input_size=input_size, pts_media=pts_media, native_fps=native_fps, nframes=nframes)
        idx = 0
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            session.feed(idx, frame)
            idx += 1
        return session.finish(idx)
    finally:
        cap.release()


def main(argv=None):
    ap = argparse.ArgumentParser(description="P0 objects prototype: detect + track")
    ap.add_argument("--video", required=True)
    ap.add_argument("--model", default="yolox_nano", choices=list(MODEL_REGISTRY.keys()))
    ap.add_argument("--sample-fps", type=float, default=2.0)
    ap.add_argument("--conf-thr", type=float, default=0.25)
    ap.add_argument("--nms-thr", type=float, default=None)
    ap.add_argument("--high-thr", type=float, default=0.5)
    ap.add_argument("--low-thr", type=float, default=0.3)
    ap.add_argument("--max-age", type=int, default=3)
    ap.add_argument("--threads", type=int, default=0)
    ap.add_argument("--min-states", type=int, default=2)
    ap.add_argument("--no-quality", action="store_true")
    ap.add_argument("--out", default="")
    a = ap.parse_args(argv)
    res = process_video(
        a.video, model=a.model, sample_fps=a.sample_fps, conf_thr=a.conf_thr, nms_thr=a.nms_thr,
        high_thr=a.high_thr, low_thr=a.low_thr, max_age=a.max_age, threads=a.threads,
        min_states=a.min_states, quality_checks=not a.no_quality,
    )
    summary = {k: v for k, v in res.items() if k != "quality_trace"}
    print(json.dumps(summary, ensure_ascii=False, indent=1))
    if a.out:
        Path(a.out).write_text(json.dumps(res, ensure_ascii=False, indent=1), encoding="utf-8")
        print(f"[written] {a.out}")


if __name__ == "__main__":
    main()
