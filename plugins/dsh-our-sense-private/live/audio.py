# -*- coding: utf-8 -*-
"""实时观听 · 声音侧：麦克风采集（soundcard 16k mono）+ 会话结束后的离线分析。

沿用公开侧耳现成实现（只读 import，不改它们）：
  - ear_core.decode_all(rate, data)               SenseVoice 整段转写（24s 分块）
  - ear_core.dsp_for_segments(speech, data, rate, offset)  声学 DSP
  - ear_m1.tag_events(data, rate, duration, offset)        CED-mini 声音事件
  - ear_live 的 _import_soundcard/_open_mic/_co_init 做法（独立实例，不碰 18770 sidecar）

所有时间都相对会话开始 t0 的秒。音频缓冲以 int16 存（2h@16k mono ≈ 230MB）；超过
max_s 的旧音频从头部丢弃，并记 dropped_samples 算出 t_start，分析时 offset=t_start。
"""
from __future__ import annotations

import os
import sys
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any

import numpy as np

RATE = 16000
BLOCK_S = 0.1
DEFAULT_MAX_S = 7200.0


# ---------------------------------------------------------------------------
# ear 路径准备 + 懒加载
# ---------------------------------------------------------------------------
_PRIV_ROOT = Path(__file__).resolve().parents[1]
if str(_PRIV_ROOT) not in sys.path:
    sys.path.insert(0, str(_PRIV_ROOT))
from our_sense_private_paths import models_root, public_package_dir, workspace_root  # noqa: E402


def _repo_root() -> Path:
    """旧布局 workspace（包根上两级）；新布局下只用于旧工具目录兜底。"""
    return workspace_root()


def _ear_dir() -> Path:
    return public_package_dir() / "sidecar" / "ear"


def prepare_ear_env() -> None:
    """独立进程按 live_engine 同一规则补齐 EAR_*（不覆盖已有 env）。

    模型根：EAR_MODELS_DIR 已有则不动；否则 OUR_SENSE_MODELS_DIR 显式给了就用它；
    再否则取统一模型根解析结果（旧布局 <workspace>/models 或本包 models，存在才设）。
    """
    try:
        import onnxruntime  # noqa: F401  先让解释器自己的 onnxruntime 进 sys.modules
    except Exception:
        pass
    root = _repo_root()
    if not os.environ.get("EAR_MODELS_DIR", "").strip():
        mroot = models_root()
        if os.environ.get("OUR_SENSE_MODELS_DIR", "").strip() or mroot.is_dir():
            os.environ["EAR_MODELS_DIR"] = str(mroot)
    pairs = (
        ("EAR_SITE", root / "tools" / "asr" / "site-clean"),
        ("EAR_AUDIO_SITE", root / "tools" / "audio"),
        ("EAR_FFMPEG", root / "tools" / "bin" / "ffmpeg.exe"),
        ("EAR_FFPROBE", root / "tools" / "bin" / "ffprobe.exe"),
    )
    for key, path in pairs:
        if not os.environ.get(key, "").strip() and path.exists():
            os.environ[key] = str(path)


def load_ear():
    """懒加载 (ear_core, ear_m1)。导入失败直接抛给调用方（engine 记 warning）。"""
    prepare_ear_env()
    d = str(_ear_dir())
    if d not in sys.path:
        sys.path.insert(0, d)
    import ear_core  # noqa: E402
    import ear_m1  # noqa: E402

    return ear_core, ear_m1


def _import_soundcard():
    """参考 ear_live._import_soundcard：优先 tools/audio 里的 soundcard。"""
    prepare_ear_env()
    audio_site = os.environ.get("EAR_AUDIO_SITE", "")
    if audio_site and os.path.isdir(audio_site) and audio_site not in sys.path:
        sys.path.insert(0, audio_site)
    import soundcard as sc  # noqa: E402

    return sc


def _co_init() -> None:
    """soundcard 要在 import/录音的线程各自 CoInitialize（同 ear_live._co_init）。"""
    if os.name == "nt":
        try:
            import ctypes

            ctypes.windll.ole32.CoInitialize(None)
        except Exception:
            pass


def _open_mic(source: str = "mic"):
    _co_init()
    sc = _import_soundcard()
    if source == "mic":
        mic = sc.default_microphone()
        if mic is None:
            raise RuntimeError("no default microphone")
        return mic
    spk = sc.default_speaker()
    if spk is None:
        raise RuntimeError("no default speaker (loopback needs a default speaker)")
    mic = sc.get_microphone(id=str(spk.name), include_loopback=True)
    if mic is None:
        raise RuntimeError("no loopback device for default speaker %r" % (spk.name,))
    return mic


# ---------------------------------------------------------------------------
# 采集：soundcard 麦克风 16k mono，后台线程，失败只记 warning 不崩
# ---------------------------------------------------------------------------
class MicRecorder:
    """后台线程录音（16k mono）。start() 失败不抛异常，写 warnings。stop() 幂等。"""

    def __init__(
        self,
        rate: int = RATE,
        block_s: float = BLOCK_S,
        max_s: float = DEFAULT_MAX_S,
        source: str = "mic",
    ) -> None:
        self.rate = int(rate)
        self.block_s = float(block_s)
        self.max_s = float(max_s)
        self.source = str(source)
        self.block_samples = max(160, int(round(self.rate * self.block_s)))
        self._max_samples = max(1, int(round(self.max_s * self.rate)))
        self._chunks: deque = deque()  # int16 1-D
        self._total = 0  # 追加过的总样本数（含被丢弃的）
        self._kept = 0  # 当前缓冲里的样本数
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._started = False
        self._stopped = False
        self.warnings: list[str] = []
        self.error: str | None = None

    # ---- 缓冲 ----
    def _append(self, x: np.ndarray) -> None:
        if x.size == 0:
            return
        pcm = np.clip(np.rint(x.astype(np.float32) * 32768.0), -32768, 32767).astype(np.int16)
        with self._lock:
            self._chunks.append(pcm)
            self._total += int(pcm.size)
            self._kept += int(pcm.size)
            drop = self._kept - self._max_samples
            while drop > 0 and self._chunks:
                head = self._chunks[0]
                if head.size <= drop:
                    self._chunks.popleft()
                    self._kept -= int(head.size)
                    drop -= int(head.size)
                else:
                    self._chunks[0] = head[drop:].copy()
                    self._kept -= drop
                    drop = 0

    @property
    def total_samples(self) -> int:
        with self._lock:
            return int(self._total)

    @property
    def dropped_samples(self) -> int:
        with self._lock:
            return int(self._total - self._kept)

    # ---- 线程 ----
    def _run(self) -> None:
        try:
            _co_init()  # 录音线程自己初始化 COM
            mic = _open_mic(self.source)
            with mic.recorder(samplerate=self.rate, blocksize=self.block_samples) as rec:
                while not self._stop.is_set():
                    try:
                        data = rec.record(numframes=self.block_samples)
                    except Exception as exc:  # noqa: BLE001
                        self.error = f"{type(exc).__name__}: {exc}"
                        break
                    x = np.asarray(data, dtype=np.float32)
                    if x.ndim == 2:
                        x = x.mean(axis=1)
                    x = np.ascontiguousarray(x.reshape(-1), dtype=np.float32)
                    self._append(x)
        except Exception as exc:  # noqa: BLE001 - 麦克风打不开/录音崩 → warning，不中断视频
            self.error = f"{type(exc).__name__}: {exc}"
            self.warnings.append(f"audio: microphone unavailable: {self.error}")

    def start(self) -> bool:
        """开始录音。已启动返回 True；失败返回 False 且把原因放进 warnings。"""
        if self._started:
            return self._thread is not None and self._thread.is_alive()
        self._started = True
        self._stopped = False
        self._stop.clear()
        self.error = None
        thread = threading.Thread(target=self._run, name="live-mic", daemon=True)
        self._thread = thread
        try:
            thread.start()
        except Exception as exc:  # noqa: BLE001
            self.error = f"{type(exc).__name__}: {exc}"
            self.warnings.append(f"audio: microphone thread failed: {self.error}")
            self._thread = None
            return False
        return True

    def stop(self):
        """停线程并返回 (rate, float32 [-1,1], t_start_s) 或 None（无样本）。幂等。"""
        self._stop.set()
        t = self._thread
        if t is not None and t is not threading.current_thread():
            try:
                t.join(timeout=2.0)
            except Exception:
                pass
        self._stopped = True
        with self._lock:
            chunks = list(self._chunks)
            total = int(self._total)
        if not chunks:
            return None
        pcm = np.concatenate(chunks)
        kept = int(pcm.size)
        t_start = max(0.0, (total - kept) / float(self.rate))
        data = pcm.astype(np.float32) / 32768.0
        return self.rate, data, t_start

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()


# ---------------------------------------------------------------------------
# 离线分析（stop 时整段算）
# ---------------------------------------------------------------------------
def _clean_speech(speech) -> list[dict]:
    out = []
    for sp in speech or []:
        if not isinstance(sp, dict):
            continue
        try:
            t0 = round(float(sp.get("t0", 0.0)), 3)
            t1 = round(float(sp.get("t1", t0)), 3)
        except Exception:
            continue
        item = {
            "t0": t0,
            "t1": t1,
            "text": str(sp.get("text", "") or ""),
            "lang": sp.get("lang"),
            "conf": sp.get("conf"),
        }
        out.append(item)
    return out


def analyze_audio(rate: int, data, offset: float = 0.0) -> dict:
    """整段音频 → {speech, acoustics, events, warnings}。三段各自 try/except，互不连累。

    data: 1-D float32 [-1,1]；offset: 这段音频在会话 t0 之后的起始秒。
    返回的所有时间都是相对会话 t0。转写由 SenseVoice 给出，events 的 top 为 CED 输出。
    """
    warnings: list[str] = []
    out = {"speech": [], "acoustics": [], "events": [], "warnings": warnings}
    x = np.asarray(data, dtype=np.float32).reshape(-1)
    if x.size == 0:
        return out
    off = float(offset or 0.0)
    try:
        ear_core, ear_m1 = load_ear()
    except Exception as exc:  # noqa: BLE001
        warnings.append(f"audio: ear modules unavailable: {type(exc).__name__}: {exc}")
        return out

    # 1) SenseVoice 整段转写（24s 分块）
    speech: list[dict] = []
    try:
        raw = ear_core.decode_all(rate, x)
        speech = _clean_speech(raw)
        if off:
            for sp in speech:
                sp["t0"] = round(sp["t0"] + off, 3)
                sp["t1"] = round(sp["t1"] + off, 3)
        out["speech"] = speech
    except Exception as exc:  # noqa: BLE001
        warnings.append(f"audio: asr failed: {type(exc).__name__}: {exc}")
        speech = []

    # 2) 声学 DSP（按 speech 段）
    try:
        if speech:
            out["acoustics"] = ear_core.dsp_for_segments(speech, x, rate, off)
    except Exception as exc:  # noqa: BLE001
        warnings.append(f"audio: dsp failed: {type(exc).__name__}: {exc}")

    # 3) CED-mini 声音事件
    try:
        dur = off + x.size / float(rate)
        out["events"] = ear_m1.tag_events(x, rate, dur, off)
    except Exception as exc:  # noqa: BLE001
        warnings.append(f"audio: events failed: {type(exc).__name__}: {exc}")

    return out
