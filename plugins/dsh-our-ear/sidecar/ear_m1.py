# -*- coding: utf-8 -*-
"""ear_m1.py - "侧耳" M1 轻模型轨 (ear-sidecar)

三条轨（全部 CPU，不装任何新 pip 包；模型在 <models_dir>/hearing/ 下）:
  - VAD:     silero_vad_v5.onnx via sherpa_onnx.VoiceActivityDetector
  - Speaker: CAM++ 192-dim embedding via sherpa_onnx.SpeakerEmbeddingExtractor;
             整片一次全局 average-linkage 聚类（不分块独立聚）→ 匿名 id A/B/C...
  - Events:  CED-mini int8 (527 AudioSet classes) via onnxruntime.
             sherpa_onnx 2.0.1 的 AudioTaggingModelConfig 只有 `zipformer` 字段、没有 `ced`，
             所以直接喂 ONNX。特征用 numpy 复刻 sherpa-onnx CEDTag（offline-stream.cc 的 Impl(CEDTag)）:
             kaldi fbank 64 mel / 32ms hann frame / 10ms hop / snip_edges=false / preemph=0 /
             remove_dc_offset=false / dither=0 / use_power=true / use_log_fbank=false
             -> 10*log10(max(mel, 1e-10))，按整段最大值 -120dB 夹紧（AmplitudeToDB）。
             输入 float [-1,1]（同 CED 官方 onnx_inference_with_kaldi.py）。
"""
import csv
import os
import sys
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import ear_paths as P  # noqa: E402

_SITE = P.site_dir()
if _SITE and os.path.isdir(_SITE) and _SITE not in sys.path:
    sys.path.insert(0, _SITE)

import numpy as np  # noqa: E402
import onnxruntime as ort  # noqa: E402
import sherpa_onnx  # noqa: E402

# M6: 统一路径来自 ear_paths（旧布局 fallback 到 <旧根>\models\hearing）
HEARING_DIR = P.hearing_dir()
VAD_MODEL = P.vad_model()
SPEAKER_MODEL = P.speaker_model()
CED_MODEL = P.ced_model()
CED_LABELS = P.ced_labels()

# --- VAD 参数 ---
VAD_THRESHOLD = 0.5
VAD_MIN_SILENCE_SEC = 0.25
VAD_MIN_SPEECH_SEC = 0.25
VAD_MAX_SPEECH_SEC = 10.0
VAD_WINDOW_SIZE = 512
VAD_NUM_THREADS = 2

# --- Speaker 参数（2026-12-31 实测：同说话人分段余弦 0.40–0.79，跨说话人 0.008–0.32；
#     <1s 的段余弦 0.26–0.49，噪声大 -> 不参与聚类标 U）---
SPEAKER_THRESHOLD = 0.55
SPEAKER_MIN_SEC = 1.0
SPEAKER_MEMBER_MIN_SIM = 0.45

# --- Events (CED) 参数 ---
CED_FEAT_DIM = 64
CED_FRAME_LEN_SAMPLES = 512   # 32ms @16k
CED_FRAME_SHIFT_SAMPLES = 160  # 10ms @16k
CED_WIN_SEC = 2.0
CED_HOP_SEC = 1.0
CED_MIN_WIN_SEC = 0.8
CED_TOP_K = 5
CED_MIN_PROB = 0.05
CED_SMOOTH_WINDOWS = 3

_lock = threading.Lock()
_spk_extractor = None
_ced_session = None
_ced_labels = None


def ready():
    return {
        "vad": os.path.isfile(VAD_MODEL),
        "speaker": os.path.isfile(SPEAKER_MODEL),
        "events": os.path.isfile(CED_MODEL) and os.path.isfile(CED_LABELS),
    }


# --------------------------------------------------------------------------
# VAD
# --------------------------------------------------------------------------

def run_vad(data, rate=16000):
    """silero_vad_v5 -> [(t0, t1)]（wav 时间，秒，按样本精确）。失败抛异常（调用方降级）。"""
    if len(data) == 0:
        return []
    if not os.path.isfile(VAD_MODEL):
        raise RuntimeError("VAD model missing: %s" % VAD_MODEL)
    cfg = sherpa_onnx.VadModelConfig()
    cfg.silero_vad.model = VAD_MODEL
    cfg.silero_vad.threshold = VAD_THRESHOLD
    cfg.silero_vad.min_silence_duration = VAD_MIN_SILENCE_SEC
    cfg.silero_vad.min_speech_duration = VAD_MIN_SPEECH_SEC
    cfg.silero_vad.max_speech_duration = VAD_MAX_SPEECH_SEC
    cfg.silero_vad.window_size = VAD_WINDOW_SIZE
    cfg.sample_rate = rate
    cfg.num_threads = VAD_NUM_THREADS
    cfg.provider = "cpu"
    cfg.debug = False
    duration = len(data) / float(rate)
    # buffer 只存尚未 pop 的语音段：每 ~2s drain 一次，60s buffer 足够
    vad = sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=60.0)
    ws = VAD_WINDOW_SIZE
    n = len(data)
    if n < ws:
        return []
    segs = []

    def drain():
        while not vad.empty():
            seg = vad.front
            s0 = float(seg.start) / float(rate)
            s1 = s0 + len(seg.samples) / float(rate)
            segs.append((round(s0, 3), round(min(s1, duration), 3)))
            vad.pop()

    for i in range(0, n - ws + 1, ws):
        vad.accept_waveform(data[i:i + ws])
        if (i // ws) % 64 == 0:  # ~2s
            drain()
    vad.flush()
    drain()
    return [s for s in segs if s[1] > s[0]]


def vad_mask(vad_segs_wav, n, rate=16000):
    """[(t0,t1)] (wav 秒) -> 与 data 等长 bool 数组。"""
    m = np.zeros(n, dtype=bool)
    for a, b in vad_segs_wav:
        s0 = max(0, int(round(a * rate)))
        s1 = min(n, int(round(b * rate)))
        if s1 > s0:
            m[s0:s1] = True
    return m


# --------------------------------------------------------------------------
# Speaker embedding (CAM++) + one global average-linkage clustering
# --------------------------------------------------------------------------

def _get_speaker_extractor():
    global _spk_extractor
    if _spk_extractor is None:
        if not os.path.isfile(SPEAKER_MODEL):
            raise RuntimeError("speaker model missing: %s" % SPEAKER_MODEL)
        sc = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=SPEAKER_MODEL, num_threads=2, provider="cpu", debug=False)
        _spk_extractor = sherpa_onnx.SpeakerEmbeddingExtractor(sc)
    return _spk_extractor


def _embed(samples, rate=16000):
    """L2-normalized embedding（失败/未就绪 -> None）。"""
    ex = _get_speaker_extractor()
    s = ex.create_stream()
    s.accept_waveform(rate, np.ascontiguousarray(samples, dtype=np.float32))
    if not ex.is_ready(s):
        return None
    v = np.asarray(ex.compute(s), dtype=np.float32)
    n = float(np.linalg.norm(v))
    if n <= 1e-8:
        return None
    return v / n


def _average_linkage(embs, threshold):
    """全局平均链接凝聚聚类。embs: list[np.ndarray L2-normalized] -> labels(list[int], 0..k-1 按簇内最小下标排序)."""
    n = len(embs)
    if n == 0:
        return []
    M = np.stack(embs).astype(np.float64)
    S = M @ M.T
    clusters = [[i] for i in range(n)]
    while len(clusters) > 1:
        best = -2.0
        bi = bj = -1
        for a in range(len(clusters)):
            for b in range(a + 1, len(clusters)):
                m = float(S[np.ix_(clusters[a], clusters[b])].mean())
                if m > best:
                    best = m
                    bi, bj = a, b
        if best < threshold:
            break
        clusters[bi] = clusters[bi] + clusters[bj]
        del clusters[bj]
    labels = [0] * n
    for ci, c in enumerate(sorted(clusters, key=lambda c: min(c))):
        for i in c:
            labels[i] = ci
    return labels


def _letter(ci):
    return chr(ord("A") + ci) if 0 <= ci < 26 else ("S%d" % (ci + 1))


def assign_speakers(speech, data, rate, offset):
    """对每条 speech 段抽 CAM++ embedding -> 整片一次全局平均链接聚类 -> 匿名 id。
    修改 speech 就地加 speaker / speaker_uncertain；返回 (speakers[], stats)。
    speech 的 t0/t1 是媒体时间，减 offset 得 wav 时间。
    """
    n = len(speech)
    for sp in speech:
        sp["speaker"] = "U"
        sp["speaker_uncertain"] = True
    if n == 0:
        return [], {"clusters": 0, "valid": 0, "uncertain": 0}
    embs = [None] * n
    for i, sp in enumerate(speech):
        s0 = max(0, int(round((sp["t0"] - offset) * rate)))
        s1 = min(len(data), int(round((sp["t1"] - offset) * rate)))
        dur = (s1 - s0) / float(rate)
        if dur < SPEAKER_MIN_SEC or (s1 - s0) < 16:
            continue  # 短段不抽/不聚 -> 保持 U(uncertain)
        try:
            with _lock:
                embs[i] = _embed(data[s0:s1], rate)
        except Exception:
            embs[i] = None
    valid = [i for i in range(n) if embs[i] is not None]
    labels = _average_linkage([embs[i] for i in valid], SPEAKER_THRESHOLD) if valid else []
    n_clusters = (max(labels) + 1) if labels else 0
    # 簇内一致性：某成员与同簇其它成员的平均相似度 < 阈值 -> 该成员标 U（低置信）
    uncertain_k = set()
    for ci in range(n_clusters):
        members = [k for k in range(len(valid)) if labels[k] == ci]
        if len(members) <= 1:
            continue
        for k in members:
            sims = [float(np.dot(embs[valid[k]], embs[valid[j]])) for j in members if j != k]
            if sims and float(np.mean(sims)) < SPEAKER_MEMBER_MIN_SIM:
                uncertain_k.add(k)
    for k, i in enumerate(valid):
        if k in uncertain_k:
            speech[i]["speaker"] = "U"
            speech[i]["speaker_uncertain"] = True
        else:
            speech[i]["speaker"] = _letter(labels[k])
            speech[i]["speaker_uncertain"] = False
    speakers = [{"t0": sp["t0"], "t1": sp["t1"], "id": sp["speaker"]} for sp in speech]
    stats = {"clusters": n_clusters, "valid": len(valid), "uncertain": n - len(valid) + len(uncertain_k)}
    return speakers, stats


# --------------------------------------------------------------------------
# Events: CED-mini (onnxruntime CPU) + numpy kaldi fbank (sherpa-onnx CEDTag replica)
# --------------------------------------------------------------------------

def _mel_banks(num_bins, fft_size, sr, low_freq, high_freq):
    """kaldi mel filterbank（mel = 1127*ln(1+f/700)，fft bin 空间三角，不归一化）。返回 (num_bins, fft_size/2+1)。"""
    mel_low = 1127.0 * np.log(1.0 + low_freq / 700.0)
    mel_high = 1127.0 * np.log(1.0 + high_freq / 700.0)
    mel_delta = (mel_high - mel_low) / (num_bins + 1)
    b = np.arange(num_bins, dtype=np.float64)[:, None]
    left = mel_low + b * mel_delta
    center = mel_low + (b + 1) * mel_delta
    right = mel_low + (b + 2) * mel_delta
    fft_freq = np.arange(fft_size // 2 + 1, dtype=np.float64) * (sr / float(fft_size))
    mel = 1127.0 * np.log(1.0 + fft_freq / 700.0)
    up = (mel[None, :] - left) / (center - left)
    down = (right - mel[None, :]) / (right - center)
    return np.maximum(0.0, np.minimum(up, down))


def ced_features(x, sr=16000, block_frames=2048):
    """float [-1,1] 波形 -> (T, 64) dB 特征（sherpa-onnx CEDTag 口径）。分块算 FFT 省内存。"""
    x = np.asarray(x, dtype=np.float64)
    n = len(x)
    if n <= 0:
        return np.zeros((0, CED_FEAT_DIM), dtype=np.float32)
    frame_len = CED_FRAME_LEN_SAMPLES
    frame_shift = CED_FRAME_SHIFT_SAMPLES
    n_fft = 512
    num_frames = (n + frame_shift // 2) // frame_shift
    if num_frames <= 0:
        return np.zeros((0, CED_FEAT_DIM), dtype=np.float32)
    win = 0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(frame_len) / (frame_len - 1))  # hann, periodic=False
    banks = _mel_banks(CED_FEAT_DIM, n_fft, sr, 0.0, 8000.0)
    out = np.empty((num_frames, CED_FEAT_DIM), dtype=np.float32)
    offs = np.arange(frame_len)
    for s in range(0, num_frames, block_frames):
        e = min(num_frames, s + block_frames)
        starts = np.arange(s, e) * frame_shift + (frame_shift // 2) - (frame_len // 2)
        idx = starts[:, None] + offs[None, :]
        # kaldi snip_edges=false 的镜像反射
        idx = np.where(idx < 0, -idx - 1, idx)
        idx = np.where(idx >= n, 2 * n - 1 - idx, idx)
        idx = np.clip(idx, 0, n - 1)
        frames = x[idx] * win[None, :]
        spec = np.fft.rfft(frames, n=n_fft, axis=1)
        power = spec.real ** 2 + spec.imag ** 2
        mel = power @ banks.T
        db = 10.0 * np.log10(np.maximum(mel, 1e-10))
        out[s:e] = db.astype(np.float32)
    out = np.maximum(out, out.max() - 120.0)  # AmplitudeToDB: top_db=120, amin=1e-10
    return out


def _get_ced():
    global _ced_session, _ced_labels
    if _ced_session is None:
        if not os.path.isfile(CED_MODEL):
            raise RuntimeError("CED model missing: %s" % CED_MODEL)
        if not os.path.isfile(CED_LABELS):
            raise RuntimeError("CED labels missing: %s" % CED_LABELS)
        labels = {}
        with open(CED_LABELS, "r", encoding="utf-8", errors="replace") as f:
            for row in csv.DictReader(f):
                try:
                    labels[int(row["index"])] = (row.get("display_name") or "").strip()
                except Exception:
                    continue
        if not labels:
            raise RuntimeError("CED labels file empty/unreadable")
        so = ort.SessionOptions()
        so.intra_op_num_threads = 2
        so.inter_op_num_threads = 1
        so.log_severity_level = 3
        _ced_session = ort.InferenceSession(
            CED_MODEL, sess_options=so, providers=["CPUExecutionProvider"])
        _ced_labels = labels
    return _ced_session, _ced_labels


def _ced_probs(feats_T64):
    sess, labels = _get_ced()
    inp = np.ascontiguousarray(feats_T64.T[None, :, :], dtype=np.float32)  # (1, 64, T)
    with _lock:
        out = sess.run(None, {"feats": inp})[0][0]
    return np.asarray(out, dtype=np.float32), labels


def tag_events(data, rate, duration, offset):
    """CED-mini 滑窗事件标签 -> [{"t0","t1","top":[[label,score],...]}], 媒体时间。
    窗 CED_WIN_SEC / hop CED_HOP_SEC（音频 <= 窗长 -> 整段一窗；尾窗 < CED_MIN_WIN_SEC 丢弃）；
    每个窗的 top=CED_TOP_K 用相邻 CED_SMOOTH_WINDOWS 窗概率平均后排序，低于 CED_MIN_PROB 的丢掉（全丢则保留 top1）。
    """
    n = len(data)
    if n <= 0:
        return []
    feats = ced_features(data, rate)
    T = feats.shape[0]
    if T < 20:
        return []
    total = n / float(rate)
    if total <= CED_WIN_SEC:
        windows = [(0.0, total)]
    else:
        windows = []
        t = 0.0
        while t + CED_MIN_WIN_SEC <= total + 1e-9:
            windows.append((t, min(t + CED_WIN_SEC, total)))
            t += CED_HOP_SEC
    if not windows:
        windows = [(0.0, total)]
    raw = []
    kept = []
    for st, en in windows:
        a = int(round(st * 100.0))
        b = int(round(en * 100.0))
        a = max(0, min(a, T - 1))
        b = max(a + 1, min(b, T))
        if b - a < 20:
            continue
        probs, labels = _ced_probs(feats[a:b])
        raw.append(probs)
        kept.append((st, en))
    W = len(raw)
    if W == 0:
        return []
    P = np.stack(raw).astype(np.float32)
    half = CED_SMOOTH_WINDOWS // 2
    events = []
    for i in range(W):
        lo = max(0, i - half)
        hi = min(W, i + half + 1)
        smooth = P[lo:hi].mean(axis=0)
        order = np.argsort(smooth)[::-1][:CED_TOP_K]
        top = []
        for k in order:
            sc = float(smooth[int(k)])
            if sc < CED_MIN_PROB:
                continue
            top.append([str(labels.get(int(k), str(int(k)))), round(sc, 3)])
        if not top:
            k = int(order[0])
            top = [[str(labels.get(k, str(k))), round(float(smooth[k]), 3)]]
        t0, t1 = kept[i]
        events.append({
            "t0": round(t0 + offset, 3),
            "t1": round(min(t1 + offset, duration), 3),
            "top": top,
        })
    return events
