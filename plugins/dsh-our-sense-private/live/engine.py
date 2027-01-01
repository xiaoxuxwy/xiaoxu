# -*- coding: utf-8 -*-
"""LiveSenseEngine —— 私有「实时观听」识别引擎（本地、默认不自行开启）。

调用方（camera_server 或测试）：
    eng = LiveSenseEngine(...)          # 不加载模型、不开麦、不起线程
    eng.start()                         # 会话开始：t0 基准 + 懒加载模型 + （可选）开麦采集
    eng.feed_frame(frame_bgr, t_rel)    # 摄像头线程每帧喂入；t_rel = 相对 t0 的秒
    eng.feed_audio(chunk, 16000, t_rel) # 可选：调用方自采音频（use_mic=False 时用，或不开内置麦）
    rec = eng.stop()                    # 停采集、整段音频转写/DSP/CED、返回一次会话记录（幂等）

设计要点：
- 所有时间（tracks / cues / events）都是相对会话开始 t0 的秒；feed_frame 的 t_rel 由调用方
  按同一个 t0 给出（实时摄像头 ≈ clock()-start 的 elapsed）。
- 频率：face_every=3（每 3 帧人脸检测）、object_every=3（每 3 帧物体检测）、cue_every=1
  （每 1 次人脸检测对每张检出脸跑 FER+ 表情）。每个检测结果都记一条观测，不打折。
- 身份三档（known / uncertain / unknown）沿用 face_lib.store 默认阈值 0.45 / 0.30；
  表情线索固定 confidence='low'、evidence_kind='model_inference'，不参与 identity/status。
- 文字/线索记录上限 record_max_s=7200s：运行中按「时钟相对 t0」裁掉早于 now-7200 的观测、
  表情、已生成线索；stop() 汇总后的语音/声学/事件/轨迹仍按同一 cutoff 裁。视频 1h 上限
  由 camera 层管，这里只写进 limits。
- stop() 第一次之后冻结并返回同一个 dict；之后再 stop() 返回它。
"""
from __future__ import annotations

import math
import secrets
import threading
import time
from collections import deque
from datetime import datetime
from typing import Any, Callable

import numpy as np

from . import audio as audio_mod
from . import visual
from .identities import (
    DEFAULT_MATCH_T,
    DEFAULT_UNCERTAIN_T,
    IdentityMatcher,
)

RECORD_MAX_S = 7200.0
VIDEO_MAX_S = 3600.0
AUDIO_RATE = 16000

_NOTES = [
    "全部时间（t/t0/t1/duration_s）均为相对会话开始 t0 的秒。",
    "表情线索为 model_inference，固定 confidence=low，仅作展示参考；不参与身份判定，也不作为后续推理判据。",
    "身份三档：known=档案库最佳相似度≥match_t；uncertain=候选相似度∈[uncertain_t, match_t)（name 为候选名，待核对）；unknown=低于 uncertain_t 或库为空。",
    "cues 是并列的观察线索（人脸/语音/声音事件/物体位移），不构成因果断言。",
    "object positions 为检测帧的实测观测（bbox=[x,y,w,h]，conf=检测分）；检测间隔内由跟踪器线性预测仅用于关联补间。",
    "声音在 stop() 时对会话音频整段计算：SenseVoice 转写（24s 分块）+ dsp_for_segments 声学 + CED-mini 声音事件；时间已对齐到会话 t0。",
    "文字/线索记录只保留最近 record_max_s 秒；video 1h 上限由 camera 层负责（limits.video_max_s 仅登记）。",
]


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


class LiveEngineError(RuntimeError):
    pass


class LiveSenseEngine:
    def __init__(
        self,
        *,
        # ---- 可注入的模型/后端（None = 首次 start 时懒加载真实实现）----
        face_engine: Any = None,
        gallery: Any = None,
        identity_matcher: Any = None,
        cue_engine: Any = None,
        object_detector: Any = None,
        tracker: Any = None,
        recorder: Any = None,
        audio_analyzer: Callable | None = None,
        # ---- 频率（帧/检测次数）----
        face_every: int = 3,
        object_every: int = 3,
        cue_every: int = 1,
        # ---- 身份阈值 ----
        match_t: float = DEFAULT_MATCH_T,
        uncertain_t: float = DEFAULT_UNCERTAIN_T,
        # ---- 功能开关 ----
        enable_faces: bool = True,
        enable_cues: bool = True,
        enable_objects: bool = True,
        enable_audio: bool = True,
        use_mic: bool = True,
        mic_source: str = "mic",
        # ---- 上限与其它 ----
        record_max_s: float = RECORD_MAX_S,
        video_max_s: float = VIDEO_MAX_S,
        moving_min_px: float = 8.0,
        clock: Callable[[], float] | None = None,
        started_at: str | None = None,
        record_id: str | None = None,
        source: str = "camera+mic",
        # ---- 真实模型路径覆盖（一般不用）----
        face_model_dir: str | None = None,
        cue_model_path: str | None = None,
        gallery_dir: str | None = None,
    ) -> None:
        if record_max_s <= 0:
            raise ValueError("record_max_s must be > 0")
        if uncertain_t > match_t:
            raise ValueError("uncertain_t must be <= match_t")
        self._face_every = max(1, int(face_every))
        self._object_every = max(1, int(object_every))
        self._cue_every = max(1, int(cue_every))
        self._match_t = float(match_t)
        self._uncertain_t = float(uncertain_t)
        self._enable_faces = bool(enable_faces)
        self._enable_cues = bool(enable_cues)
        self._enable_objects = bool(enable_objects)
        self._enable_audio = bool(enable_audio)
        self._use_mic = bool(use_mic)
        self._mic_source = str(mic_source)
        self._record_max_s = float(record_max_s)
        self._video_max_s = float(video_max_s)
        self._moving_min_px = float(moving_min_px)
        self._source = str(source)
        self._clock = clock or time.monotonic

        self._face_model_dir = face_model_dir
        self._cue_model_path = cue_model_path
        self._gallery_dir = gallery_dir

        # 注入的后端（None 表示懒加载真实实现）
        self._face_engine = face_engine
        self._gallery = gallery
        self._matcher = identity_matcher
        self._cue_engine = cue_engine
        self._object_detector = object_detector
        self._tracker = tracker
        self._recorder = recorder if (recorder is not None and use_mic and enable_audio) else None
        self._audio_analyzer = audio_analyzer or audio_mod.analyze_audio

        self._lock = threading.RLock()
        self._loaded = False
        self._started = False
        self._stopped = False
        self._t0_mono: float | None = None
        self._started_at_iso = started_at
        self._record_id = record_id or (
            "live-" + datetime.now().strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(2)
        )
        self._record: dict | None = None

        self._frame_idx = 0
        self._face_detect_count = 0
        self._last_t = 0.0
        self._last_cutoff = float("-inf")

        self._obs: dict[str, list] = {
            "faces": [],
            "identities": [],
            "expressions": [],
            "speech": [],
            "acoustics": [],
            "events": [],
        }
        self._cues: list[dict] = []
        self._warnings: list[str] = []

        self._stats: dict[str, Any] = {
            "frames_fed": 0,
            "face_detect_runs": 0,
            "cue_runs": 0,
            "object_detect_runs": 0,
            "stage_ms": {},
        }

        # 调用方自采音频缓冲（int16；保留最近 record_max_s 秒）
        self._audio_rate = AUDIO_RATE
        self._audio_chunks: deque = deque()
        self._audio_total = 0
        self._audio_kept = 0

        # 实时快照用：最近一次物体检测的观测 + 按 track 累计的实时位移（供 GET /cues）
        self._live_objects: list[dict] = []
        self._live_obj_tracks: dict[str, dict] = {}

    # ------------------------------------------------------------------
    # 基础状态
    # ------------------------------------------------------------------
    @property
    def record_id(self) -> str:
        return self._record_id

    @property
    def started(self) -> bool:
        return self._started

    @property
    def stopped(self) -> bool:
        return self._stopped

    def status(self) -> dict:
        with self._lock:
            return {
                "record_id": self._record_id,
                "started": self._started,
                "stopped": self._stopped,
                "t_rel": round(self._now_rel(), 3),
                "frames_fed": self._stats["frames_fed"],
                "warnings": len(self._warnings),
            }

    def snapshot(self, max_cues: int = 50, max_items: int = 50) -> dict:
        """只读实时快照（GET /cues 的数据源）。

        运行中：faces=最近一次人脸检测批（各带 identity 与同帧 expression），objects=最近一次
        物体检测批（带实时 moving/displacement_px），cues=最近事件（face_known/face_uncertain +
        实时合成 object_moving）。停后：返回最终记录里的 cues/speech/events 裁剪版。
        不写任何状态；调用方拿到的都是拷贝。
        """
        max_cues = max(1, int(max_cues))
        max_items = max(1, int(max_items))
        with self._lock:
            base = {
                "record_id": self._record_id,
                "active": bool(self._started and not self._stopped),
                "started": self._started,
                "stopped": self._stopped,
                "t_rel": round(self._now_rel(), 3),
            }
            if self._stopped and isinstance(self._record, dict):
                rec = self._record
                tracks = rec.get("tracks") or {}
                out = dict(base)
                out.update({
                    "t_rel": round(float(rec.get("duration_s") or 0.0), 3),
                    "faces": [],
                    "objects": [],
                    "expressions": [],
                    "cues": list(rec.get("cues") or [])[-max_cues:],
                    "speech": list(tracks.get("speech") or [])[-max_items:],
                    "events": list(tracks.get("events") or [])[-max_items:],
                    "acoustics": list(tracks.get("acoustics") or [])[-max_items:],
                    "warnings": list(self._warnings[-20:]),
                    "stats": rec.get("stats") or {},
                })
                return out

            # ---- 运行中：最近一次人脸检测批 ----
            faces: list = []
            exprs: list = []
            try:
                if self._obs["faces"]:
                    last_t = self._obs["faces"][-1].get("t")
                    batch = []
                    for f in reversed(self._obs["faces"]):
                        if f.get("t") != last_t:
                            break
                        batch.append(f)
                    batch.reverse()
                    if self._obs["expressions"]:
                        et = self._obs["expressions"][-1].get("t")
                        eb = []
                        for e in reversed(self._obs["expressions"]):
                            if e.get("t") != et:
                                break
                            eb.append(e)
                        eb.reverse()
                        exprs = [dict(e) for e in eb]
                    for f in batch[-max_items:]:
                        item = dict(f)
                        ident = f.get("identity")
                        item["identity"] = (
                            dict(ident) if isinstance(ident, dict)
                            else {"name": None, "status": "unknown", "score": 0.0}
                        )
                        match = None
                        for e in exprs:
                            if e.get("bbox") == f.get("bbox"):
                                match = e
                        item["expression"] = dict(match) if match is not None else None
                        faces.append(item)
            except Exception as exc:  # noqa: BLE001
                self._warn(f"snapshot: faces failed: {type(exc).__name__}: {exc}")

            objects = []
            try:
                for o in list(self._live_objects)[-max_items:]:
                    if isinstance(o, dict):
                        objects.append(dict(o))
            except Exception as exc:  # noqa: BLE001
                self._warn(f"snapshot: objects failed: {type(exc).__name__}: {exc}")

            cues: list = []
            try:
                cues = [dict(c) for c in self._cues[-max_cues:]]
                for o in objects:
                    if o.get("moving"):
                        tid = o.get("track_id")
                        st = self._live_obj_tracks.get(str(tid)) or {}
                        cues.append({
                            "t": round(float(st.get("t0", 0.0)), 3),
                            "t1": round(float(st.get("t1", 0.0)), 3),
                            "type": "object_moving",
                            "text": f"物体（{o.get('cls')}）在画面中移动，像素位移 {o.get('displacement_px')}px（轨迹线索）",
                            "evidence_kind": "tracker",
                            "track_id": tid,
                            "cls": o.get("cls"),
                            "displacement_px": o.get("displacement_px"),
                            "live": True,
                        })
                cues.sort(key=lambda c: (float(c.get("t", 0.0) or 0.0), str(c.get("type", ""))))
                cues = cues[-max_cues:]
            except Exception as exc:  # noqa: BLE001
                self._warn(f"snapshot: cues failed: {type(exc).__name__}: {exc}")

            out = dict(base)
            out.update({
                "faces": faces,
                "objects": objects,
                "expressions": exprs[-max_items:],
                "cues": cues,
                "speech": list(self._obs["speech"])[-max_items:],
                "events": list(self._obs["events"])[-max_items:],
                "acoustics": list(self._obs["acoustics"])[-max_items:],
                "warnings": list(self._warnings[-20:]),
                "stats": self._build_stats(),
            })
            return out

    def _warn(self, msg: str) -> None:
        if msg not in self._warnings and len(self._warnings) < 200:
            self._warnings.append(msg)

    def _time_add(self, name: str, ms: float) -> None:
        st = self._stats["stage_ms"].setdefault(name, {"count": 0, "total": 0.0, "max": 0.0})
        st["count"] += 1
        st["total"] += float(ms)
        if ms > st["max"]:
            st["max"] = float(ms)

    def _now_rel(self) -> float:
        if not self._started or self._t0_mono is None:
            return self._last_t
        try:
            elapsed = max(0.0, float(self._clock()) - self._t0_mono)
        except Exception:
            elapsed = 0.0
        return max(elapsed, self._last_t)

    # ------------------------------------------------------------------
    # 懒加载（只在 start 时一次；失败只 warning，不崩）
    # ------------------------------------------------------------------
    def _ensure_visual(self) -> None:
        if self._loaded:
            return
        self._loaded = True

        if self._enable_faces:
            if self._face_engine is None:
                try:
                    self._face_engine = visual.load_face_engine(self._face_model_dir)
                except Exception as exc:  # noqa: BLE001
                    self._warn(f"face: model load failed: {type(exc).__name__}: {exc}")
                    self._face_engine = None
            if self._face_engine is not None and self._matcher is None:
                gal = self._gallery
                if gal is None:
                    try:
                        gal = visual.load_gallery(self._gallery_dir)
                    except Exception as exc:  # noqa: BLE001
                        self._warn(
                            f"face: gallery load failed; identity=unknown only: {type(exc).__name__}: {exc}"
                        )
                        gal = None
                if gal is None:
                    self._matcher = IdentityMatcher(None, match_t=self._match_t, uncertain_t=self._uncertain_t)
                else:
                    try:
                        self._matcher = IdentityMatcher(gal, match_t=self._match_t, uncertain_t=self._uncertain_t)
                    except Exception as exc:  # noqa: BLE001
                        self._warn(f"face: identity matcher init failed: {type(exc).__name__}: {exc}")
                        self._matcher = None
            if self._enable_cues and self._cue_engine is None and self._face_engine is not None:
                try:
                    self._cue_engine = visual.load_cue_engine(self._face_engine, self._cue_model_path)
                except Exception as exc:  # noqa: BLE001
                    self._warn(f"face_cue: model load failed: {type(exc).__name__}: {exc}")
                    self._cue_engine = None

        if self._enable_objects:
            if self._object_detector is None:
                try:
                    self._object_detector = visual.load_object_detector()
                except Exception as exc:  # noqa: BLE001
                    self._warn(f"objects: detector load failed: {type(exc).__name__}: {exc}")
                    self._object_detector = None
            if self._tracker is None and self._object_detector is not None:
                try:
                    self._tracker = visual.load_tracker()
                except Exception as exc:  # noqa: BLE001
                    self._warn(f"objects: tracker init failed: {type(exc).__name__}: {exc}")
                    self._tracker = None

    # ------------------------------------------------------------------
    # start
    # ------------------------------------------------------------------
    def start(self) -> bool:
        """会话开始（幂等）。不自动开始——必须由调用方显式调用。"""
        with self._lock:
            if self._stopped:
                self._warn("start ignored: engine already stopped")
                return False
            if self._started:
                return True
            self._ensure_visual()
            self._t0_mono = float(self._clock())
            if not self._started_at_iso:
                self._started_at_iso = _now_iso()
            self._started = True
            if self._enable_audio and self._use_mic:
                rec = self._recorder
                if rec is None:
                    try:
                        rec = audio_mod.MicRecorder(
                            rate=AUDIO_RATE, max_s=self._record_max_s, source=self._mic_source
                        )
                        self._recorder = rec
                    except Exception as exc:  # noqa: BLE001
                        self._warn(f"audio: recorder init failed: {type(exc).__name__}: {exc}")
                        rec = None
                if rec is not None:
                    try:
                        rec.start()
                    except Exception as exc:  # noqa: BLE001
                        self._warn(f"audio: microphone start failed: {type(exc).__name__}: {exc}")
            return True

    # ------------------------------------------------------------------
    # 时间与裁剪
    # ------------------------------------------------------------------
    def _coerce_t(self, t_rel) -> float:
        now = self._now_rel()
        if t_rel is None:
            t = now
        else:
            try:
                t = float(t_rel)
            except Exception:
                self._warn("frame: non-numeric t_rel; using elapsed")
                t = now
            if not math.isfinite(t):
                self._warn("frame: non-finite t_rel; using elapsed")
                t = now
        if t < 0:
            t = 0.0
        t = round(t, 3)
        if t > self._last_t:
            self._last_t = t
        return t

    def _trim(self, t_now: float) -> None:
        """丢弃早于 now-record_max_s 的观测/线索（保留最近 record_max_s 秒）。"""
        cutoff = float(t_now) - self._record_max_s
        if cutoff <= self._last_cutoff:
            return
        self._last_cutoff = cutoff
        for key in ("faces", "identities", "expressions"):
            self._obs[key] = [it for it in self._obs[key] if float(it.get("t", 0.0)) >= cutoff]
        self._cues = [c for c in self._cues if float(c.get("t", 0.0)) >= cutoff]
        for key in ("speech", "acoustics", "events"):
            self._obs[key] = [
                it for it in self._obs[key] if float(it.get("t1", it.get("t0", 0.0))) >= cutoff
            ]

    # ------------------------------------------------------------------
    # 摄像头帧
    # ------------------------------------------------------------------
    def feed_frame(self, frame_bgr, t_rel: float | None = None) -> dict | None:
        """喂一帧 BGR（H,W,3）画面；t_rel 相对会话 t0 秒（None=当前 elapsed）。

        返回本帧新产生的观测 {t, faces, identities, expressions, objects}（供实时界面用）。
        - 没 start：抛 LiveEngineError（引擎不自行开启）。
        - 帧缺失/非法：记 warning，返回 None。
        - stop 之后：记 warning，返回 None（不崩）。
        """
        with self._lock:
            if self._stopped:
                self._warn("frame: ignored after stop")
                return None
            if not self._started:
                raise LiveEngineError("LiveSenseEngine not started; call start() first")
            t = self._coerce_t(t_rel)
            self._trim(self._now_rel())
            valid = False
            try:
                valid = (
                    frame_bgr is not None
                    and hasattr(frame_bgr, "shape")
                    and getattr(frame_bgr, "ndim", 0) == 3
                    and len(frame_bgr.shape) == 3
                    and frame_bgr.shape[2] == 3
                    and getattr(frame_bgr, "size", 0) > 0
                )
            except Exception:
                valid = False
            if not valid:
                self._warn("frame: missing/invalid frame ignored (expect BGR HxWx3)")
                return None
            idx = self._frame_idx
            self._frame_idx += 1
            self._stats["frames_fed"] += 1
            out = {"t": t, "faces": [], "identities": [], "expressions": [], "objects": []}
            if (
                self._enable_faces
                and self._face_engine is not None
                and idx % self._face_every == 0
            ):
                self._run_faces(frame_bgr, t, out)
            if (
                self._enable_objects
                and self._object_detector is not None
                and self._tracker is not None
                and idx % self._object_every == 0
            ):
                self._run_objects(frame_bgr, t, out)
            return out

    # ---- 人脸 / 身份 / 表情 ----
    def _run_faces(self, img, t: float, out: dict) -> None:
        self._stats["face_detect_runs"] += 1
        self._face_detect_count += 1
        t_start = time.perf_counter()
        try:
            rows, _det_ms = self._face_engine.detect(img)
        except Exception as exc:  # noqa: BLE001
            self._warn(f"face: detect failed: {type(exc).__name__}: {exc}")
            return
        self._time_add("face_detect", (time.perf_counter() - t_start) * 1000.0)
        if rows is None:
            return
        try:
            n = len(rows)
        except Exception:
            return
        if n == 0:
            return
        do_cue = (
            self._enable_cues
            and self._cue_engine is not None
            and self._face_detect_count % self._cue_every == 0
        )
        for row in rows:
            try:
                arr = np.asarray(row, dtype=np.float32).reshape(-1)
            except Exception:
                continue
            if arr.size < 4:
                continue
            bbox = [round(float(v), 1) for v in arr[:4]]
            if arr.size >= 15:
                det_score = round(float(arr[14]), 4)
            elif arr.size > 4:
                det_score = round(float(arr[4]), 4)
            else:
                det_score = 0.0

            identity = {"name": None, "status": "unknown", "score": 0.0, "person_id": None}
            if self._matcher is not None and self._face_engine is not None:
                t_emb = time.perf_counter()
                emb = None
                try:
                    emb, _aligned = self._face_engine.embed(img, arr)
                except Exception as exc:  # noqa: BLE001
                    self._warn(f"face: embed failed: {type(exc).__name__}: {exc}")
                self._time_add("face_embed", (time.perf_counter() - t_emb) * 1000.0)
                if emb is not None:
                    t_m = time.perf_counter()
                    try:
                        identity = self._normalize_identity(self._matcher.match(emb))
                    except Exception as exc:  # noqa: BLE001
                        self._warn(f"face: identity match failed: {type(exc).__name__}: {exc}")
                        identity = {"name": None, "status": "unknown", "score": 0.0, "person_id": None}
                    self._time_add("face_match", (time.perf_counter() - t_m) * 1000.0)

            face_item = {"t": t, "bbox": bbox, "det_score": det_score, "identity": identity}
            self._obs["faces"].append(face_item)
            ident_item = {
                "t": t,
                "bbox": bbox,
                "name": identity["name"],
                "status": identity["status"],
                "score": identity["score"],
            }
            self._obs["identities"].append(ident_item)
            out["faces"].append(face_item)
            out["identities"].append(ident_item)

            status = identity["status"]
            if status == "known":
                self._cues.append(
                    {
                        "t": t,
                        "type": "face_known",
                        "text": f"识别到人脸：{identity['name']}（档案库匹配，相似度 {identity['score']}）",
                        "evidence_kind": "identity_match",
                        "name": identity["name"],
                        "score": identity["score"],
                        "bbox": bbox,
                    }
                )
            elif status == "uncertain":
                nm = identity["name"] or "未知候选"
                self._cues.append(
                    {
                        "t": t,
                        "type": "face_uncertain",
                        "text": f"疑似人脸：{nm}（候选相似度 {identity['score']}，未达认出阈值，待核对）",
                        "evidence_kind": "identity_match",
                        "name": identity["name"],
                        "score": identity["score"],
                        "bbox": bbox,
                    }
                )

            # 表情线索：只展示；失败不影响人脸/身份记录；不参与 identity
            if do_cue:
                try:
                    t_cue = time.perf_counter()
                    item, _ms = self._cue_engine.analyze_face(img, arr)
                    self._time_add("face_cue", (time.perf_counter() - t_cue) * 1000.0)
                    self._stats["cue_runs"] += 1
                    cue = (item or {}).get("cue") or {}
                    raw = cue.get("raw_scores") or {}
                    probs = {}
                    for k, v in raw.items():
                        try:
                            probs[str(k)] = round(float(v), 6)
                        except Exception:
                            continue
                    exp = {
                        "t": t,
                        "bbox": bbox,
                        "label": str(cue.get("label", "unclear")),
                        "probs": probs,
                        "confidence": "low",
                        "evidence_kind": "model_inference",
                        "cue_state": cue.get("state"),
                        "reason": cue.get("reason"),
                        "note": "表情线索仅作展示参考（model_inference·低置信）；不参与身份判定，也不作为后续推理判据。",
                    }
                    self._obs["expressions"].append(exp)
                    out["expressions"].append(exp)
                except Exception as exc:  # noqa: BLE001
                    self._warn(f"face_cue: analyze failed: {type(exc).__name__}: {exc}")

    def _normalize_identity(self, identity) -> dict:
        if not isinstance(identity, dict):
            return {"name": None, "status": "unknown", "score": 0.0, "person_id": None}
        status = str(identity.get("status", "unknown"))
        if status not in ("known", "uncertain", "unknown"):
            status = "unknown"
        name = identity.get("name") if status in ("known", "uncertain") else None
        if not name:
            name = None
        try:
            score = round(float(identity.get("score", 0.0) or 0.0), 4)
        except Exception:
            score = 0.0
        out = {
            "name": name,
            "status": status,
            "score": score,
            "person_id": identity.get("person_id") if status in ("known", "uncertain") else None,
        }
        margin = identity.get("margin")
        if margin is not None:
            try:
                out["margin"] = round(float(margin), 4)
            except Exception:
                pass
        return out

    # ---- 物体 / 跟踪 ----
    def _run_objects(self, img, t: float, out: dict) -> None:
        self._stats["object_detect_runs"] += 1
        t_start = time.perf_counter()
        try:
            dets = self._object_detector.detect(img)
        except Exception as exc:  # noqa: BLE001
            self._warn(f"objects: detect failed: {type(exc).__name__}: {exc}")
            return
        self._time_add("object_detect", (time.perf_counter() - t_start) * 1000.0)
        clean = []
        for d in dets or []:
            if not isinstance(d, dict):
                continue
            bbox = d.get("bbox")
            cls = d.get("cls")
            conf = d.get("conf")
            if bbox is None or cls is None or conf is None:
                continue
            try:
                if len(bbox) != 4:
                    continue
                clean.append(
                    {
                        "cls": str(cls),
                        "conf": float(conf),
                        "bbox": [float(v) for v in bbox],
                    }
                )
            except Exception:
                continue
        t_tr = time.perf_counter()
        try:
            active = self._tracker.update(clean, t)
        except Exception as exc:  # noqa: BLE001
            self._warn(f"objects: tracker update failed: {type(exc).__name__}: {exc}")
            return
        self._time_add("tracker", (time.perf_counter() - t_tr) * 1000.0)
        for tr in active or []:
            bbox = getattr(tr, "bbox", None)
            try:
                bbox = [round(float(v), 1) for v in bbox] if bbox is not None else None
            except Exception:
                bbox = None
            tid = getattr(tr, "track_id", None)
            cls = getattr(tr, "cls", None)
            disp_px = 0.0
            moving = False
            # 实时位移：按 track 累计首/末中心距离（与 stop() 的 _build_objects 同口径）
            try:
                if bbox is not None and len(bbox) == 4 and tid is not None:
                    cx = bbox[0] + bbox[2] / 2.0
                    cy = bbox[1] + bbox[3] / 2.0
                    key = str(tid)
                    st = self._live_obj_tracks.get(key)
                    if st is None:
                        if len(self._live_obj_tracks) >= 500:
                            # 上限保护：丢最早的 track
                            oldest = min(self._live_obj_tracks.items(), key=lambda kv: kv[1].get("t0", 0.0))[0]
                            self._live_obj_tracks.pop(oldest, None)
                        st = {"first": (cx, cy), "last": (cx, cy), "n": 1, "t0": t, "t1": t, "cls": cls}
                        self._live_obj_tracks[key] = st
                    else:
                        st["last"] = (cx, cy)
                        st["n"] = int(st.get("n", 1)) + 1
                        st["t1"] = t
                        st["cls"] = cls
                    d = math.hypot(st["last"][0] - st["first"][0], st["last"][1] - st["first"][1])
                    disp_px = round(d, 1)
                    moving = bool(st["n"] >= 2 and d >= self._moving_min_px)
            except Exception:
                disp_px = 0.0
                moving = False
            out["objects"].append(
                {
                    "track_id": tid,
                    "cls": cls,
                    "bbox": bbox,
                    "conf": round(float(getattr(tr, "conf", 0.0) or 0.0), 4),
                    "displacement_px": disp_px,
                    "moving": moving,
                }
            )
        self._live_objects = out["objects"]

    # ------------------------------------------------------------------
    # 调用方自采音频
    # ------------------------------------------------------------------
    def _audio_append(self, x: np.ndarray, rate: int) -> None:
        pcm = np.clip(np.rint(x.astype(np.float32) * 32768.0), -32768, 32767).astype(np.int16)
        self._audio_chunks.append(pcm)
        self._audio_total += int(pcm.size)
        self._audio_kept += int(pcm.size)
        max_samples = max(1, int(round(self._record_max_s * rate)))
        drop = self._audio_kept - max_samples
        while drop > 0 and self._audio_chunks:
            head = self._audio_chunks[0]
            if head.size <= drop:
                self._audio_chunks.popleft()
                self._audio_kept -= int(head.size)
                drop -= int(head.size)
            else:
                self._audio_chunks[0] = head[drop:].copy()
                self._audio_kept -= drop
                drop = 0

    def feed_audio(self, data, rate: int = AUDIO_RATE, t_rel: float | None = None) -> bool:
        """给一段音频（float [-1,1] 或 int16，1-D / (N,ch)，16k mono）。

        与内置麦克风采集（use_mic=True 且 recorder 有数据）互斥：两者同时存在时 stop() 用
        麦克风录音并记 warning。t_rel=None 按当前缓冲末尾顺序追加；给了起始秒则按时间轴补静音
        或拒收乱序块。返回是否收下。
        """
        with self._lock:
            if self._stopped:
                self._warn("audio: chunk ignored after stop")
                return False
            if not self._started:
                raise LiveEngineError("LiveSenseEngine not started; call start() first")
            if not self._enable_audio:
                self._warn("audio: disabled; chunk ignored")
                return False
            try:
                rate = int(rate)
            except Exception:
                self._warn("audio: invalid rate; chunk ignored")
                return False
            if rate != self._audio_rate:
                self._warn(f"audio: rate {rate} unsupported (need {self._audio_rate}); chunk ignored")
                return False
            try:
                arr = np.asarray(data)
                if arr.size == 0:
                    return False
                if arr.ndim == 2:
                    arr = arr.mean(axis=1)
                arr = arr.reshape(-1)
                if arr.dtype == np.int16:
                    x = arr.astype(np.float32) / 32768.0
                else:
                    x = arr.astype(np.float32)
                    x = np.nan_to_num(x, nan=0.0, posinf=1.0, neginf=-1.0)
                    x = np.clip(x, -1.0, 1.0)
                x = np.ascontiguousarray(x, dtype=np.float32)
            except Exception as exc:  # noqa: BLE001
                self._warn(f"audio: bad chunk ignored: {type(exc).__name__}: {exc}")
                return False
            cur_dur = self._audio_total / float(self._audio_rate)
            if t_rel is not None:
                try:
                    tr = float(t_rel)
                except Exception:
                    self._warn("audio: non-numeric t_rel; appended sequentially")
                    tr = None
                if tr is not None and not math.isfinite(tr):
                    tr = None
                if tr is not None:
                    if tr < cur_dur - 0.05:
                        self._warn("audio: out-of-order chunk ignored")
                        return False
                    if tr > cur_dur + 0.05:
                        gap = int(round((tr - cur_dur) * self._audio_rate))
                        if gap > 0:
                            self._audio_append(np.zeros(gap, dtype=np.float32), self._audio_rate)
            self._audio_append(x, self._audio_rate)
            self._coerce_t(t_rel)
            self._trim(self._now_rel())
            return True

    # ------------------------------------------------------------------
    # stop（幂等）
    # ------------------------------------------------------------------
    def stop(self) -> dict:
        with self._lock:
            if self._stopped:
                return self._record  # type: ignore[return-value]
            audio_end = 0.0

            # 1) 内置麦克风
            rec_data = None
            rec = self._recorder
            if rec is not None:
                try:
                    try:
                        rec_data = rec.stop()
                    except Exception as exc:  # noqa: BLE001
                        self._warn(f"audio: recorder stop failed: {type(exc).__name__}: {exc}")
                    for w in getattr(rec, "warnings", None) or []:
                        self._warn(str(w))
                except Exception as exc:  # noqa: BLE001
                    self._warn(f"audio: recorder stop failed: {type(exc).__name__}: {exc}")

            # 2) 汇总音频（麦克风优先；没有则用 feed_audio）
            audio_rate = None
            audio_data = None
            t_start = 0.0
            if self._enable_audio:
                if rec_data is not None:
                    try:
                        audio_rate, audio_data, t_start = rec_data
                        audio_rate = int(audio_rate)
                        audio_data = np.asarray(audio_data, dtype=np.float32).reshape(-1)
                        t_start = float(t_start or 0.0)
                    except Exception as exc:  # noqa: BLE001
                        self._warn(f"audio: bad recorder data: {type(exc).__name__}: {exc}")
                        audio_data = None
                    if audio_data is not None and self._audio_total > 0:
                        self._warn("audio: both mic and feed_audio present; mic recording used")
                elif self._audio_total > 0:
                    with self._lock:
                        chunks = list(self._audio_chunks)
                        total = int(self._audio_total)
                    if chunks:
                        pcm = np.concatenate(chunks)
                        audio_data = pcm.astype(np.float32) / 32768.0
                        audio_rate = self._audio_rate
                        t_start = max(0.0, (total - int(pcm.size)) / float(audio_rate))
                if audio_data is not None and audio_data.size > 0:
                    audio_end = t_start + audio_data.size / float(audio_rate)
                    self._stats["audio_s"] = round(audio_data.size / float(audio_rate), 3)
                    self._stats["audio_t_start_s"] = round(t_start, 3)
                    try:
                        res = self._audio_analyzer(audio_rate, audio_data, t_start) or {}
                    except Exception as exc:  # noqa: BLE001
                        self._warn(f"audio: analysis failed: {type(exc).__name__}: {exc}")
                        res = {}
                    if isinstance(res, dict):
                        for w in res.get("warnings", None) or []:
                            self._warn(str(w))
                        self._obs["speech"] = [
                            dict(s) for s in (res.get("speech") or []) if isinstance(s, dict)
                        ]
                        self._obs["acoustics"] = [
                            dict(a) for a in (res.get("acoustics") or []) if isinstance(a, dict)
                        ]
                        self._obs["events"] = [
                            dict(e) for e in (res.get("events") or []) if isinstance(e, dict)
                        ]
                else:
                    self._warn("audio: no audio captured (mic unavailable or no feed_audio)")

            # 3) 时长与 cutoff（文字/线索记录只保留最近 record_max_s 秒）
            duration = round(max(self._now_rel(), audio_end), 3)
            self._trim(duration)
            cutoff = float(duration) - self._record_max_s
            if cutoff <= self._last_cutoff:
                cutoff = self._last_cutoff
            # 声音结果是 stop() 时才填进来的，_trim 的早退保护不会处理它们，这里显式按 cutoff 裁
            for key in ("speech", "acoustics", "events"):
                self._obs[key] = [
                    it
                    for it in self._obs[key]
                    if float(it.get("t1", it.get("t0", 0.0))) >= cutoff
                ]

            objects = self._build_objects(cutoff)
            tracks = {
                "faces": list(self._obs["faces"]),
                "identities": list(self._obs["identities"]),
                "expressions": list(self._obs["expressions"]),
                "objects": objects,
                "speech": list(self._obs["speech"]),
                "acoustics": list(self._obs["acoustics"]),
                "events": list(self._obs["events"]),
            }
            cues = list(self._cues)
            cues.extend(self._synth_audio_cues(tracks["speech"], tracks["events"]))
            cues.extend(self._synth_object_cues(objects))
            cues = [c for c in cues if float(c.get("t", 0.0)) >= cutoff]
            cues.sort(key=lambda c: (float(c.get("t", 0.0)), str(c.get("type", ""))))

            record = {
                "record_id": self._record_id,
                "started_at": self._started_at_iso or _now_iso(),
                "duration_s": duration,
                "source": self._source,
                "tracks": tracks,
                "cues": cues,
                "warnings": list(self._warnings),
                "limits": {
                    "record_max_s": self._record_max_s,
                    "video_max_s": self._video_max_s,
                },
                "notes": list(_NOTES),
                "stats": self._build_stats(),
            }
            self._record = record
            self._stopped = True
            return record

    # ---- stop 辅助 ----
    def _build_objects(self, cutoff: float) -> list[dict]:
        objs: list[dict] = []
        if not (self._enable_objects and self._tracker is not None and self._object_detector is not None):
            return objs
        try:
            finished = self._tracker.finish() or []
        except Exception as exc:  # noqa: BLE001
            self._warn(f"objects: tracker finish failed: {type(exc).__name__}: {exc}")
            return objs
        for tr in finished:
            try:
                tid = str(getattr(tr, "track_id", "obj?"))
                if hasattr(tr, "dominant_cls"):
                    cls = tr.dominant_cls()
                else:
                    cls = getattr(tr, "cls", "?")
                cls = str(cls)
                states = list(getattr(tr, "states", None) or [])
                positions = []
                for s in states:
                    if not isinstance(s, dict):
                        continue
                    try:
                        ts = float(s.get("t"))
                        if ts < cutoff:
                            continue
                        bbox = [float(v) for v in (s.get("bbox") or [])]
                        if len(bbox) != 4:
                            continue
                        positions.append(
                            {
                                "t": round(ts, 3),
                                "bbox": [round(v, 1) for v in bbox],
                                "conf": round(float(s.get("conf", 0.0) or 0.0), 4),
                            }
                        )
                    except Exception:
                        continue
                if not positions:
                    continue
                positions.sort(key=lambda p: p["t"])
                t0 = positions[0]["t"]
                t1 = positions[-1]["t"]
                cx0 = positions[0]["bbox"][0] + positions[0]["bbox"][2] / 2.0
                cy0 = positions[0]["bbox"][1] + positions[0]["bbox"][3] / 2.0
                cx1 = positions[-1]["bbox"][0] + positions[-1]["bbox"][2] / 2.0
                cy1 = positions[-1]["bbox"][1] + positions[-1]["bbox"][3] / 2.0
                disp = round(math.hypot(cx1 - cx0, cy1 - cy0), 1)
                moving = bool(len(positions) >= 2 and disp >= self._moving_min_px)
                item = {
                    "track_id": tid,
                    "cls": cls,
                    "t0": t0,
                    "t1": t1,
                    "positions": positions,
                    "displacement_px": disp,
                    "moving": moving,
                    "evidence_kind": "detector",
                }
                try:
                    if hasattr(tr, "velocity"):
                        vx, vy = tr.velocity()
                        item["velocity"] = [round(float(vx), 1), round(float(vy), 1)]
                        item["speed_px_s"] = round(math.hypot(float(vx), float(vy)), 1)
                except Exception:
                    pass
                objs.append(item)
            except Exception as exc:  # noqa: BLE001
                self._warn(f"objects: track summary failed: {type(exc).__name__}: {exc}")
                continue
        objs.sort(key=lambda o: (o.get("t0", 0.0), str(o.get("track_id"))))
        return objs

    @staticmethod
    def _synth_audio_cues(speech: list[dict], events: list[dict]) -> list[dict]:
        cues: list[dict] = []
        for sp in speech:
            try:
                txt = str(sp.get("text", "") or "").strip()
                if not txt:
                    continue
                t0 = float(sp.get("t0", 0.0))
                cues.append(
                    {
                        "t": t0,
                        "t1": sp.get("t1"),
                        "type": "speech_start",
                        "text": f"听到语音：{txt}",
                        "evidence_kind": "asr",
                        "lang": sp.get("lang"),
                    }
                )
            except Exception:
                continue
        for ev in events:
            try:
                top = ev.get("top") or []
                label = None
                if top:
                    first = top[0]
                    if isinstance(first, (list, tuple)) and first:
                        label = str(first[0])
                    elif isinstance(first, dict):
                        label = first.get("label") or first.get("name")
                if not label:
                    continue
                t0 = float(ev.get("t0", 0.0))
                cues.append(
                    {
                        "t": t0,
                        "t1": ev.get("t1"),
                        "type": "audio_event",
                        "text": f"声音事件线索：{label}（CED 模型输出，仅供参考）",
                        "evidence_kind": "model_inference",
                        "event": {"t0": ev.get("t0"), "t1": ev.get("t1"), "top": top},
                    }
                )
            except Exception:
                continue
        return cues

    @staticmethod
    def _synth_object_cues(objects: list[dict]) -> list[dict]:
        cues: list[dict] = []
        for ob in objects:
            if not ob.get("moving"):
                continue
            cues.append(
                {
                    "t": float(ob.get("t0", 0.0)),
                    "t1": ob.get("t1"),
                    "type": "object_moving",
                    "text": f"物体（{ob.get('cls')}）在画面中移动，像素位移 {ob.get('displacement_px')}px（轨迹线索）",
                    "evidence_kind": "tracker",
                    "track_id": ob.get("track_id"),
                    "cls": ob.get("cls"),
                    "displacement_px": ob.get("displacement_px"),
                }
            )
        return cues

    def _build_stats(self) -> dict:
        stages = {}
        total = 0.0
        for name, st in self._stats["stage_ms"].items():
            count = int(st["count"])
            total += float(st["total"])
            stages[name] = {
                "count": count,
                "total_ms": round(float(st["total"]), 3),
                "avg_ms": round(float(st["total"]) / count, 3) if count else 0.0,
                "max_ms": round(float(st["max"]), 3),
            }
        frames = int(self._stats["frames_fed"])
        out = {
            "frames_fed": frames,
            "face_detect_runs": int(self._stats["face_detect_runs"]),
            "cue_runs": int(self._stats["cue_runs"]),
            "object_detect_runs": int(self._stats["object_detect_runs"]),
            "stage_ms": stages,
            "model_total_ms": round(total, 3),
            "avg_model_ms_per_frame": round(total / frames, 3) if frames else 0.0,
        }
        for k in ("audio_s", "audio_t_start_s"):
            if k in self._stats:
                out[k] = self._stats[k]
        return out
