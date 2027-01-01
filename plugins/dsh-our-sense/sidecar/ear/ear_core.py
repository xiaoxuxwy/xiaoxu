# -*- coding: utf-8 -*-
"""ear_core.py - "侧耳" M0 sidecar 分析核心 (ear-sidecar)

职责（纯函数/文件层，不碰 HTTP）：
  - ffprobe 取 media facts (duration / fps / audio start offset / has_video)
  - ffmpeg 转 16k mono PCM wav
  - SenseVoice int8 (sherpa-onnx OfflineRecognizer) 整段/分块转写，token 时间戳合并成句
  - 每条 speech 段的 DSP: rms_db / peak_db / f0_hz(自相关) / f0_slope / speech_rate / pause_before
  - 视频锚点帧抽取 frames\\f_<t>.jpg
  - 写 media 包: meta.json / audio16k.wav / timeline.json / frames\\
详见 docs/CONTRACT.md §1。契约字段名不要改。
"""
import datetime
import json
import math
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import ear_paths as P  # noqa: E402

# M6: 统一路径来自 ear_paths（显式 env -> EAR_HOME -> 旧布局 fallback -> 默认）
SITE = P.site_dir()
MODEL_DIR = P.sensevoice_dir()
MODEL_FILE = P.sensevoice_model()
TOKENS_FILE = P.sensevoice_tokens()
FFMPEG = P.ffmpeg()
FFPROBE = P.ffprobe()
if SITE and os.path.isdir(SITE) and SITE not in sys.path:
    sys.path.insert(0, SITE)
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

import numpy as np  # noqa: E402
import sherpa_onnx  # noqa: E402

if HERE not in sys.path:
    sys.path.insert(0, HERE)
import ear_m1 as m1  # noqa: E402
import ear_llm as llm  # noqa: E402
import ear_live as live  # noqa: E402
import ear_fetch as fetch_mod  # noqa: E402
import ear_sysinfo as sysinfo  # noqa: E402
import ear_pipeline as pipeline  # noqa: E402
import ear_switch as switch  # noqa: E402
import ear_limits as limits  # noqa: E402

VERSION = "0.7.0"

# 数据目录：ear_paths.data_dir()（env EAR_DATA_DIR -> EAR_HOME\data -> 旧布局 tools\our-ear\data -> 默认）
DATA_DIR = P.data_dir()
MEDIA_DIR = os.path.join(DATA_DIR, "media")
ID_RE = re.compile(r"^m-\d{8}-\d{6}-[0-9a-f]{4}$")
FRAME_NAME_RE = re.compile(r"^f_\d+(?:\.\d+)?\.jpg$")

# --- ASR 参数 ---
ASR_CHUNK_SEC = 24.0        # SenseVoice 单次解码上限保守取 24s（<30s）
ASR_LANG = "auto"           # SenseVoice 自动语种检测
GAP_SPLIT_SEC = 1.5         # token 间隙兜底切句阈值（主导切分是句末标点；1.5s 避免句内停顿切碎）
SENT_END = "。！？!?…;；."  # 句末标点（英文句点也切）
SPECIAL_TOK_RE = re.compile(r"^<\|.*\|>$")

# --- DSP 参数 ---
F0_MIN, F0_MAX = 70.0, 500.0
F0_FRAME_SEC, F0_HOP_SEC = 0.04, 0.01
F0_VOICE_RMS = 0.01         # 低于此 rms (≈ -40 dBFS) 的帧不参与 F0
F0_CORR_THRESHOLD = 0.5     # 归一化自相关峰值阈值
F0_SLOPE_REL = 0.10         # 首尾中位差 > max(12Hz, 10%) 才算 up/down
F0_SLOPE_ABS = 12.0
PUNCT = set("，。！？、；：“”‘’\"'（）()《》〈〉【】[]{}…—·.,!?;:-_~`")


class EarError(Exception):
    """带 HTTP 状态的业务错误（由 HTTP 层转成 {"ok":false,"error":...}）。"""

    def __init__(self, status, message):
        Exception.__init__(self, message)
        self.status = status
        self.message = message


# --------------------------------------------------------------------------
# 基础工具
# --------------------------------------------------------------------------

def _run(cmd, timeout=600):
    try:
        return subprocess.run(
            cmd, capture_output=True, timeout=timeout,
            encoding="utf-8", errors="replace",
        )
    except FileNotFoundError as e:
        raise EarError(500, "executable not found: %s (%s)" % (cmd[0], e))
    except subprocess.TimeoutExpired:
        raise EarError(500, "subprocess timeout after %ss: %s" % (timeout, os.path.basename(cmd[0])))


def _err_tail(r, n=600):
    txt = (r.stderr or "") + (r.stdout or "")
    txt = " ".join(txt.split())
    return txt[-n:]


def _to_float(v):
    try:
        x = float(v)
        if math.isnan(x) or math.isinf(x):
            return None
        return x
    except Exception:
        return None


def fmt_t(t):
    """帧文件名里的时间：0.0 -> '0.0'，1.26 -> '1.26'，12.9 -> '12.9'。"""
    s = ("%.2f" % float(t)).rstrip("0")
    if s.endswith("."):
        s += "0"
    return s


def new_id():
    now = datetime.datetime.now()
    return "m-%s-%s" % (now.strftime("%Y%m%d-%H%M%S"), secrets.token_hex(2))


def now_iso():
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def ensure_media_dir():
    os.makedirs(MEDIA_DIR, exist_ok=True)


# --------------------------------------------------------------------------
# 安全路径
# --------------------------------------------------------------------------

def media_dir_for(media_id):
    """校验 id 并返回媒体目录；非法 id -> 400，不存在 -> 404。"""
    if not isinstance(media_id, str) or not ID_RE.match(media_id):
        raise EarError(400, "invalid media id (expect m-YYYYMMDD-HHMMSS-xxxx)")
    d = os.path.join(MEDIA_DIR, media_id)
    if not os.path.isdir(d):
        raise EarError(404, "media not found: %s" % media_id)
    return d


def load_meta(media_id):
    d = media_dir_for(media_id)
    mp = os.path.join(d, "meta.json")
    if not os.path.isfile(mp):
        raise EarError(404, "meta.json missing for media %s" % media_id)
    try:
        with open(mp, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception as e:
        raise EarError(500, "meta.json unreadable: %s" % e)


def load_timeline(media_id):
    d = media_dir_for(media_id)
    tp = os.path.join(d, "timeline.json")
    if not os.path.isfile(tp):
        raise EarError(404, "timeline.json missing for media %s" % media_id)
    try:
        with open(tp, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception as e:
        raise EarError(500, "timeline.json unreadable: %s" % e)


def frame_path(media_dir, t):
    """媒体目录内的帧文件路径（只接受数字时间，防路径穿越）。"""
    name = "f_%s.jpg" % fmt_t(t)
    if not FRAME_NAME_RE.match(name):
        raise EarError(400, "invalid frame time")
    p = os.path.join(media_dir, "frames", name)
    return p, "frames\\" + name


def resolve_file(media_id, name, t_raw=None):
    """GET /file 的路径解析：白名单 name，仅限该媒体目录/登记源。
    返回 (path, display_name)。"""
    d = media_dir_for(media_id)
    if name == "source":
        meta = load_meta(media_id)
        src = meta.get("source_path") or meta.get("src")
        if not src or not isinstance(src, str):
            raise EarError(404, "no registered source path")
        if not os.path.isfile(src):
            raise EarError(404, "source file no longer exists")
        return src, src
    if name == "audio16k.wav":
        p = os.path.join(d, "audio16k.wav")
        if not os.path.isfile(p):
            raise EarError(404, "audio16k.wav missing")
        return p, p
    if name == "frame":
        t = _to_float(t_raw)
        if t is None or t < 0:
            raise EarError(400, "frame requires numeric t (seconds) >= 0")
        p, rel = frame_path(d, t)
        if not os.path.isfile(p):
            raise EarError(404, "frame not found: %s" % rel)
        return p, p
    raise EarError(400, "unknown file name (expect source|audio16k.wav|frame)")


# --------------------------------------------------------------------------
# ffprobe / ffmpeg
# --------------------------------------------------------------------------

def _media_arg(p):
    """传给 ffmpeg/ffprobe 的本地路径：先转绝对路径；若仍以 '-' 开头就补 './' 前缀，避免被当成命令行选项。"""
    p = os.path.abspath(str(p))
    if p.startswith("-"):
        p = os.path.join(".", p)
    return p


def probe_media(src):
    """ffprobe -> media facts。"""
    r = _run([FFPROBE, "-v", "error", "-show_format", "-show_streams", "-of", "json", _media_arg(src)], timeout=120)
    if r.returncode != 0:
        raise EarError(500, "ffprobe failed: %s" % _err_tail(r, 300))
    try:
        info = json.loads(r.stdout or "{}")
    except Exception as e:
        raise EarError(500, "ffprobe returned unparsable JSON: %s" % e)
    streams = info.get("streams") or []
    fmt = info.get("format") or {}
    vstreams = [
        s for s in streams
        if s.get("codec_type") == "video"
        and not (s.get("disposition") or {}).get("attached_pic")
    ]
    astreams = [s for s in streams if s.get("codec_type") == "audio"]
    if not astreams:
        raise EarError(400, "no audio stream in source")
    has_video = bool(vstreams)
    fps = None
    if has_video:
        fr = vstreams[0].get("avg_frame_rate") or ""
        if "/" in fr:
            n, dd = fr.split("/", 1)
            nf, df = _to_float(n), _to_float(dd)
            if nf is not None and df:
                fps = round(nf / df, 3)
        else:
            fps = _to_float(fr)
        if fps is not None and fps <= 0:
            fps = None
    duration = _to_float(fmt.get("duration"))
    if duration is None or duration <= 0:
        cands = []
        for s in streams:
            sd = _to_float(s.get("duration"))
            if sd:
                cands.append(sd)
        duration = max(cands) if cands else 0.0
    fmt_start = _to_float(fmt.get("start_time"))
    if fmt_start is None:
        fmt_start = 0.0
    a_start = _to_float(astreams[0].get("start_time"))
    audio_offset = round((a_start - fmt_start), 3) if a_start is not None else 0.0
    return {
        "kind": "video" if has_video else "audio",
        "has_video": has_video,
        "fps": fps,
        "duration": round(duration or 0.0, 3),
        "audio_offset": audio_offset,
        "video_duration": round(_to_float(vstreams[0].get("duration")) or 0.0, 3) if has_video else None,
    }


def convert_to_wav(src, dst):
    """ffmpeg -> 16k mono s16le wav（取第一条音轨）。失败 -> 500。"""
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    cmd = [
        FFMPEG, "-y", "-v", "error", "-i", _media_arg(src),
        "-map", "0:a:0", "-vn", "-ar", "16000", "-ac", "1",
        "-c:a", "pcm_s16le", "-f", "wav", _media_arg(dst),
    ]
    r = _run(cmd, timeout=1800)
    if r.returncode != 0 or not os.path.isfile(dst) or os.path.getsize(dst) < 44:
        raise EarError(500, "ffmpeg convert failed: %s" % _err_tail(r, 400))


def read_wav(path):
    """读 16k mono s16 wav -> (rate, float32 [-1,1])。"""
    try:
        with wave.open(path, "rb") as w:
            rate = w.getframerate()
            ch = w.getnchannels()
            n = w.getnframes()
            raw = w.readframes(n)
    except Exception as e:
        raise EarError(500, "cannot read wav: %s" % e)
    x = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        x = x.reshape(-1, ch).mean(axis=1).astype(np.float32)
    return rate, x


def extract_frame(src, t, dst):
    """精确抽帧（-ss t -i src：input seek 默认 accurate_seek，从最近关键帧解码到 t）。返回 (ok, err)。

    先写临时文件，成功后 os.replace 到 dst；失败/超时不留半成品。
    """
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = dst + ".part.jpg"
    cmd = [
        FFMPEG, "-y", "-v", "error", "-ss", "%.3f" % float(t), "-accurate_seek",
        "-i", _media_arg(src), "-frames:v", "1", "-q:v", "3", "-an", _media_arg(tmp),
    ]
    try:
        r = _run(cmd, timeout=180)
        ok = r.returncode == 0 and os.path.isfile(tmp) and os.path.getsize(tmp) > 0
        if ok:
            os.replace(tmp, dst)
        return ok, _err_tail(r, 300)
    finally:
        if os.path.isfile(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def collect_anchor_frames(src, anchor_ts, media_dir):
    """逐帧抽锚点帧：已有非空帧直接复用（resume），单帧失败（含超时）记错不中断整单。
    返回 (anchors, frame_errors)。"""
    anchors = []
    frame_errors = []
    for tt in anchor_ts:
        p, rel = frame_path(media_dir, tt)
        if os.path.isfile(p) and os.path.getsize(p) > 0:
            anchors.append({"t": tt, "file": rel})
            continue
        try:
            okf, err = extract_frame(src, tt, p)
        except Exception as e:
            okf, err = False, str(e)
        if okf:
            anchors.append({"t": tt, "file": rel})
        else:
            frame_errors.append("%s (err: %s)" % (rel, (err or "")[:120]))
    return anchors, frame_errors


# --------------------------------------------------------------------------
# ASR: SenseVoice (sherpa-onnx)
# --------------------------------------------------------------------------

_recognizer = None
_asr_lock = threading.Lock()


def _get_recognizer():
    global _recognizer
    if _recognizer is None:
        if not os.path.isfile(MODEL_FILE) or not os.path.isfile(TOKENS_FILE):
            raise EarError(500, "SenseVoice model missing: %s" % MODEL_DIR)
        _recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=MODEL_FILE, tokens=TOKENS_FILE,
            num_threads=4, use_itn=True, language=ASR_LANG, debug=False,
        )
    return _recognizer


def _clean_lang(raw):
    if not raw:
        return None
    s = str(raw).strip()
    if s.startswith("<|") and s.endswith("|>"):
        s = s[2:-2]
    s = s.strip()
    if not s or s.lower() in ("nospeech", "unknown", "auto"):
        return None
    return s


def _clean_tok(tok):
    if not tok:
        return ""
    if SPECIAL_TOK_RE.match(tok):
        return ""
    return tok


def _tokens_to_speech(r, chunk_t0, chunk_dur, audio_dur):
    """把一个 chunk 的识别结果按 token 时间戳/标点/间隙切成句子。
    返回 speech 列表（wav 时间，秒，已含 chunk_t0 偏移）。"""
    toks = list(getattr(r, "tokens", None) or [])
    ts = list(getattr(r, "timestamps", None) or [])
    text = (getattr(r, "text", "") or "").strip()
    lang = _clean_lang(getattr(r, "lang", None)) or "zh"
    pairs = []
    for i, tok in enumerate(toks):
        tok = _clean_tok(tok)
        if not tok:
            continue
        if i >= len(ts):
            break
        t = _to_float(ts[i])
        if t is None:
            continue
        pairs.append((tok, float(t)))
    if not pairs:
        # 没有 token 时间戳：整块退化成一段
        if text:
            return [{
                "t0": round(chunk_t0, 3),
                "t1": round(min(chunk_t0 + chunk_dur, audio_dur), 3),
                "text": text, "lang": lang, "conf": None,
            }]
        return []
    # 单个 token 的持续时间：相邻 token 时间差的中位数（0.08..0.5 夹紧）
    diffs = [b[1] - a[1] for a, b in zip(pairs, pairs[1:]) if 0.0 < (b[1] - a[1]) < 1.0]
    tok_dur = float(np.median(diffs)) if diffs else 0.24
    tok_dur = min(max(tok_dur, 0.08), 0.5)

    out = []
    sent = []

    def flush():
        if not sent:
            return
        t0 = chunk_t0 + sent[0][1]
        t1 = min(chunk_t0 + sent[-1][1] + tok_dur, chunk_t0 + chunk_dur, audio_dur)
        seg_text = "".join(t for t, _ in sent).strip()
        if seg_text:
            t0 = max(0.0, t0)
            if t1 <= t0:
                t1 = min(audio_dur, t0 + 0.05)
            out.append({
                "t0": round(t0, 3), "t1": round(t1, 3),
                "text": seg_text, "lang": lang, "conf": None,
            })
        del sent[:]

    for i, (tok, t) in enumerate(pairs):
        if sent:
            last_raw_tok, last_t = sent[-1]
            last_s = last_raw_tok.strip()
            ends_sentence = bool(last_s) and last_s[-1] in SENT_END
            cur_s = tok.strip()
            cur_is_punct = bool(cur_s) and all(ch in SENT_END or ch in PUNCT for ch in cur_s)
            gap = t - last_t
            if ends_sentence or (gap > GAP_SPLIT_SEC and not cur_is_punct):
                flush()
        sent.append((tok, t))
    flush()
    return out


def decode_all(rate, data):
    """整段音频分块（24s）解码 -> speech 列表（wav 时间）。
    模型识别与解码全程串行（recognizer 非线程安全）。"""
    if len(data) == 0:
        return []
    audio_dur = len(data) / float(rate)
    chunk = int(ASR_CHUNK_SEC * rate)
    speech = []
    with _asr_lock:
        rec = _get_recognizer()
        for start in range(0, len(data), chunk):
            piece = data[start:start + chunk]
            if len(piece) < int(rate * 0.05):
                continue
            chunk_t0 = start / float(rate)
            chunk_dur = len(piece) / float(rate)
            s = rec.create_stream()
            s.accept_waveform(rate, piece)
            rec.decode_stream(s)
            speech.extend(_tokens_to_speech(s.result, chunk_t0, chunk_dur, audio_dur))
    return speech


# --------------------------------------------------------------------------
# DSP
# --------------------------------------------------------------------------

def _rms_db(seg):
    if len(seg) == 0:
        return -120.0
    rms = float(np.sqrt(np.mean(np.square(seg, dtype=np.float64))))
    return round(max(-120.0, 20.0 * math.log10(rms + 1e-12)), 2)


def _peak_db(seg):
    if len(seg) == 0:
        return -120.0
    peak = float(np.max(np.abs(seg)))
    return round(max(-120.0, 20.0 * math.log10(peak + 1e-12)), 2)


def _f0_frames(x, sr):
    """帧级自相关 F0 粗估，返回 voiced 帧的 F0 列表（时间顺序）。"""
    x = np.asarray(x, dtype=np.float64)
    frame = int(F0_FRAME_SEC * sr)
    hop = int(F0_HOP_SEC * sr)
    lag_min = max(1, int(sr / F0_MAX))
    lag_max = int(sr / F0_MIN)
    need = frame + lag_max
    if len(x) < need:
        return []
    cs = np.concatenate([[0.0], np.cumsum(x * x)])
    # 预计算每帧对 x 的窗口平方和与均值，供归一化
    out = []
    lags = np.arange(lag_min, lag_max + 1)
    for s in range(0, len(x) - need + 1, hop):
        w = x[s:s + frame]
        w0 = w - w.mean()
        e0 = float(np.dot(w0, w0))
        if e0 <= 1e-12:
            continue
        if math.sqrt(e0 / frame) < F0_VOICE_RMS:
            continue
        seg = x[s:s + need]
        ac = np.correlate(seg, w0, mode="valid")  # ac[k] = sum_i seg[i+k]*w0[i], k=0..lag_max
        idx = lags + frame
        e_full = cs[s + idx] - cs[s + lags]
        mean_k = e_full / frame
        e_k = e_full - frame * mean_k * mean_k  # 去均值窗口能量
        denom = np.sqrt(np.maximum(e0 * e_k, 1e-18))
        r = ac[lags] / denom
        k = int(np.argmax(r))
        val = float(r[k])
        if val >= F0_CORR_THRESHOLD:
            out.append(sr / float(lags[k]))
    return out


def f0_and_slope(seg, sr):
    """返回 (f0_hz 中位数 or None, f0_slope 'up'|'down'|'flat'|None)。"""
    fr = _f0_frames(seg, sr)
    if not fr:
        return None, None
    med = float(np.median(fr))
    if len(fr) < 4:
        return round(med, 1), None
    third = max(1, len(fr) // 3)
    head = float(np.median(fr[:third]))
    tail = float(np.median(fr[-third:]))
    diff = tail - head
    thr = max(F0_SLOPE_ABS, F0_SLOPE_REL * med)
    slope = "up" if diff > thr else ("down" if diff < -thr else "flat")
    return round(med, 1), slope


def count_chars(text):
    """语速的字数：去掉空白与标点后的可见字符数。"""
    return sum(1 for ch in text if (not ch.isspace()) and ch not in PUNCT)


def dsp_for_segments(speech, data, rate, offset, vad_mask=None):
    """每条 speech 段算声学；t0/t1 是媒体时间（已含 offset）。
    vad_mask: 与 data 等长的 bool 数组（VAD 判为语音的样本）；None 时 vad_* 字段为 null。
    """
    acoustics = []
    prev_t1 = None
    for sp in speech:
        s0 = max(0, int(round((sp["t0"] - offset) * rate)))
        s1 = min(len(data), int(round((sp["t1"] - offset) * rate)))
        seg = data[s0:s1] if s1 > s0 else np.zeros(0, dtype=np.float32)
        f0, slope = f0_and_slope(seg, rate)
        dur = float(sp["t1"] - sp["t0"])
        chars = count_chars(sp["text"])
        speech_rate = round(chars / dur, 2) if dur > 0.08 and chars > 0 else None
        pause_before = None if prev_t1 is None else round(max(0.0, sp["t0"] - prev_t1), 2)
        vad_ratio = None
        voice_bg_db = None
        if vad_mask is not None and len(seg) > 0:
            v = vad_mask[s0:s1]
            vad_ratio = round(float(v.mean()), 3)
            act = seg[v]
            bg = seg[~v]
            if len(act) >= 80 and len(bg) >= 80:
                # 近似：VAD 判为语音的样本 rms dBFS 减其余样本 rms dBFS（没有做声源分离）
                voice_bg_db = round(_rms_db(act) - _rms_db(bg), 2)
        acoustics.append({
            "t0": sp["t0"], "t1": sp["t1"],
            "rms_db": _rms_db(seg), "peak_db": _peak_db(seg),
            "f0_hz": f0, "f0_slope": slope,
            "speech_rate": speech_rate, "pause_before": pause_before,
            "vad_speech_ratio": vad_ratio, "voice_bg_ratio_db": voice_bg_db,
        })
        prev_t1 = sp["t1"]
    return acoustics


# --------------------------------------------------------------------------
# 分析主流程
# --------------------------------------------------------------------------

def analyze(src, _pipeline_continue=False):
    """分析一个本地音频/视频 -> 返回 analyze 响应体（不含 ok 断言用；含 ok）。
    _pipeline_continue=True：作为 /fetch 的接续阶段，不重置 /pipeline。"""
    if not isinstance(src, str) or not src.strip():
        raise EarError(400, "src (absolute path) is required")
    src = src.strip()
    if not os.path.isabs(src):
        raise EarError(400, "src must be an absolute path: %s" % src)
    if not os.path.isfile(src):
        raise EarError(400, "source file not found: %s" % src)
    src = os.path.normpath(os.path.abspath(src))

    if not _pipeline_continue:
        pipeline.begin("analyze", src=os.path.basename(src), stages=pipeline.ANALYZE_STAGES)
    ok = False
    media_dir = None
    try:
        pipeline.enter("probe")
        facts = probe_media(src)
        pipeline.done(detail="kind=%s duration=%.3fs fps=%s" % (facts["kind"], facts["duration"], facts["fps"]))
        ensure_media_dir()
        media_id = new_id()
        pipeline.set_media(media_id)
        media_dir = os.path.join(MEDIA_DIR, media_id)
        frames_dir = os.path.join(media_dir, "frames")
        os.makedirs(frames_dir, exist_ok=False)
        wav_path = os.path.join(media_dir, "audio16k.wav")
        pipeline.enter("decode")
        convert_to_wav(src, wav_path)
        rate, data = read_wav(wav_path)
        audio_dur = len(data) / float(rate)
        pipeline.done(detail="16k mono %.2fs" % audio_dur)
        offset = float(facts["audio_offset"] or 0.0)
        duration = facts["duration"] or 0.0
        duration = round(max(duration, audio_dur + offset), 3)
        has_video = bool(facts["has_video"])
        fps = facts["fps"]
        kind = facts["kind"]
        source_name = os.path.basename(src)
        created = now_iso()

        notes = []
        # 0) VAD (M1): silero_vad_v5 on wav -> timeline.vad_segments
        pipeline.enter("vad")
        vad_wav = []
        try:
            vad_wav = m1.run_vad(data, rate)
        except Exception as e:
            notes.append("M1 vad failed (degraded, vad_segments empty): %s" % e)
        vad_segments = []
        for a, b in vad_wav:
            ta = round(max(0.0, a + offset), 3)
            tb = round(min(duration, b + offset), 3)
            if tb > ta:
                vad_segments.append({"t0": ta, "t1": tb})
        pipeline.done(detail="%d VAD segment(s)" % len(vad_segments))

        # 1) ASR（wav 时间） -> 媒体时间
        pipeline.enter("asr")
        speech_wav = decode_all(rate, data)
        speech = []
        for sp in speech_wav:
            t0 = max(0.0, sp["t0"] + offset)
            t1 = min(duration, sp["t1"] + offset)
            if t1 <= t0:
                t1 = min(duration, t0 + 0.05) if duration > t0 else t0 + 0.05
            sp2 = dict(sp)
            sp2["t0"] = round(t0, 3)
            sp2["t1"] = round(t1, 3)
            speech.append(sp2)
        pipeline.done(detail="%d sentence(s)" % len(speech))

        # 2) DSP (+ VAD-based voice/background approximation, M1)
        pipeline.enter("dsp")
        vad_mask = m1.vad_mask(vad_wav, len(data), rate) if vad_wav else None
        acoustics = dsp_for_segments(speech, data, rate, offset, vad_mask)
        pipeline.done(detail="%d span(s)" % len(acoustics))

        # 2b) speakers (M1): CAM++ embedding + one global average-linkage clustering
        pipeline.enter("speaker")
        spk_stats = {"clusters": 0, "valid": 0, "uncertain": 0}
        try:
            speakers, spk_stats = m1.assign_speakers(speech, data, rate, offset)
        except Exception as e:
            notes.append("M1 speakers failed (degraded, speaker=U): %s" % e)
            for sp in speech:
                sp["speaker"] = "U"
                sp["speaker_uncertain"] = True
            speakers = [{"t0": sp["t0"], "t1": sp["t1"], "id": "U"} for sp in speech]
        pipeline.done(detail="clusters=%d valid=%d uncertain=%d" % (
            spk_stats.get("clusters", 0), spk_stats.get("valid", 0), spk_stats.get("uncertain", 0)))

        # 2c) events (M1): CED-mini sliding windows
        pipeline.enter("events")
        events = []
        try:
            events = m1.tag_events(data, rate, duration, offset)
        except Exception as e:
            notes.append("M1 events failed (degraded, events empty): %s" % e)
        pipeline.done(detail="%d window(s)" % len(events))

        # 3) 锚点帧
        pipeline.enter("anchors")
        anchors = []
        frame_errors = []
        if has_video:
            video_dur = facts.get("video_duration") or duration
            max_t = max(0.0, float(video_dur) - 0.05)
            anchor_ts = []
            if speech:
                for sp in speech:
                    tt = round(min(max(0.0, sp["t0"]), max_t), 2)
                    if all(abs(tt - x) >= 0.005 for x in anchor_ts):
                        anchor_ts.append(tt)
            else:
                tt = round(min(max(0.0, duration / 10.0), max_t), 2)
                anchor_ts.append(tt)
            anchors, frame_errors = collect_anchor_frames(src, anchor_ts, media_dir)

        # 4) timeline / meta
        pipeline.done(detail=("%d frame(s)" % len(anchors)) if has_video else "audio only: no frames")
        pipeline.enter("merge")
        notes.append("M1+M2: vad/speakers/events enabled; semantic is on-demand via POST /ask (not stored in timeline.semantic)")
        notes.append(
            "M2 semantic (on-demand, NOT in this file): POST /ask {id,t0,t1,question} cuts [t0,t1] (+-0.3s pad) from "
            "audio16k.wav and runs MiDashengLM 0.6B Q4 (midasheng-0.6b-q4) via a short-lived llama-cli child "
            "(--reasoning off --temp 0 -c 4096 --single-turn --display-prompt; Vulkan preferred with CPU fallback; "
            "admission: >=3.0GiB free physical RAM for Vulkan, 2.0-3.0GiB CPU only, <2.0GiB refused with "
            "INSUFFICIENT_MEMORY). Answers are MODEL INFERENCE - rough, may be wrong; Chinese questions are weak; "
            "NOT a transcript (use speech[] for text); answers are not written into timeline.semantic."
        )
        notes.append(
            "M3: realtime listening (POST /live/start {source:mic|loopback}, GET /live, POST /live/stop) is a separate "
            "in-memory feature: streaming zipformer zh-int8 ASR + soundcard 16k mono; times are relative to session "
            "start; segments kept for the latest 90s; idle auto-stop after EAR_LIVE_IDLE_S (default 120s) of "
            "silence/no new text; live text is NOT stored in this timeline. POST /fetch downloads a http(s) URL "
            "(yt-dlp 480p cap preferred, direct media URL fallback) into data/downloads then runs this same pipeline."
        )
        notes.append(
            "M4: GET /system = server-side CPU/memory/GPU/disk overhead snapshot (lazy 1s sampler, 60s idle auto-stop); "
            "GET /pipeline = stage-level progress of the current analyze/ask/fetch/live op (percent = (done + 0.5*running) / total)."
        )
        notes.append(
            "M6: paths resolved via ear_paths (EAR_HOME=%s; legacy_root=%s); resource budget via data/limits.json "
            "(GET/POST /limits; effective_limit_mb = min(max_background_mb, total_mem × percent%%); the gate is a "
            "pre-load budget check, NOT an OS hard limit)." % (P.ear_home(), P.legacy_root())
        )
        notes.append(
            "ASR: SenseVoice int8 via sherpa-onnx (CPU, language=%s, use_itn=True); "
            "audio decoded in %.0fs chunks; tokens merged into sentences on sentence-end punctuation "
            "or token gap > %.2fs; t0 = first token timestamp; t1 = last token timestamp + median "
            "token duration (clamped to chunk/audio end). Timestamps are SenseVoice token positions "
            "(~40-60ms granularity, not word-aligned ground truth). conf=null: sherpa-onnx result "
            "exposes no per-segment confidence (ys_log_probs is empty)." % (ASR_LANG, ASR_CHUNK_SEC, GAP_SPLIT_SEC)
        )
        notes.append(
            "VAD (M1): silero_vad_v5.onnx via sherpa-onnx VoiceActivityDetector (CPU; threshold=%.2f, "
            "min_silence=%.2fs, min_speech=%.2fs, window=%d samples). timeline.vad_segments = VAD speech spans "
            "(media time). acoustics.vad_speech_ratio = fraction of that speech span's samples inside VAD speech "
            "spans; acoustics.voice_bg_ratio_db = rms_db(VAD-speech samples) - rms_db(other samples) inside the "
            "span (null if either side < 80 samples). APPROXIMATION: VAD 'speech' is not identical to a person's "
            "voice and no source separation (HTDemucs) is applied."
            % (m1.VAD_THRESHOLD, m1.VAD_MIN_SILENCE_SEC, m1.VAD_MIN_SPEECH_SEC, m1.VAD_WINDOW_SIZE)
        )
        notes.append(
            "speakers (M1): CAM++ (sherpa-onnx SpeakerEmbeddingExtractor, 192-dim, CPU) per speech span, "
            "L2-normalized; ONE global average-linkage clustering over the whole media (cosine >= %.2f merges); "
            "ids A,B,C... are anonymous and local to this media; spans shorter than %.1fs or members whose mean "
            "similarity to their cluster is < %.2f get speaker='U' and speaker_uncertain=true. "
            "timeline.speakers mirrors speech spans {t0,t1,id}."
            % (m1.SPEAKER_THRESHOLD, m1.SPEAKER_MIN_SEC, m1.SPEAKER_MEMBER_MIN_SIM)
        )
        notes.append(
            "events (M1): CED-mini int8 (onnxruntime CPU, 527 AudioSet classes; sherpa_onnx 2.0.1 "
            "AudioTaggingModelConfig has no ced field, so the ONNX model runs directly) on numpy features "
            "replicating sherpa-onnx CEDTag: kaldi fbank 64 mel, 32ms hann frame, 10ms hop, snip_edges=false, "
            "use_power, no log fbank -> 10*log10(max(mel,1e-10)) clamped at max-120dB (float [-1,1] waveform). "
            "windows %.1fs / hop %.1fs (min tail window %.1fs; shorter audio = one window); each window's top=%d "
            "uses probabilities averaged over %d neighboring windows, entries < %.2f dropped (top-1 kept); "
            "labels are English AudioSet display names; score is mean probability (model judgement, not measurement)."
            % (m1.CED_WIN_SEC, m1.CED_HOP_SEC, m1.CED_MIN_WIN_SEC, m1.CED_TOP_K, m1.CED_SMOOTH_WINDOWS,
               m1.CED_MIN_PROB)
        )
        notes.append(
            "DSP: rms_db/peak_db are dBFS over each speech span; f0_hz = median of autocorrelation voiced "
            "frames (%.0f-%.0fHz, %.0fms frame/%.0fms hop, corr>=%.2f); f0_slope compares first/last third "
            "voiced frames (>max(%.0fHz,%.0f%%)); speech_rate = non-punctuation, non-space chars / (t1-t0); "
            "pause_before = gap to previous speech t1 (null for the first)."
            % (F0_MIN, F0_MAX, F0_FRAME_SEC * 1000, F0_HOP_SEC * 1000, F0_CORR_THRESHOLD,
               F0_SLOPE_ABS, F0_SLOPE_REL * 100)
        )
        notes.append(
            "audio_offset = audio stream start_time - format start_time (media time = wav time + audio_offset); "
            "t values in timeline are media time, seconds."
        )
        if has_video:
            notes.append(
                "anchors: one frame per speech t0 (or duration/10 if no speech), input seek "
                "'ffmpeg -ss <t> -accurate_seek -i src -frames:v 1'; exact (decode from the previous "
                "keyframe to t); existing frames are reused on rerun."
            )
            if frame_errors:
                notes.append("anchor extraction failed for: " + "; ".join(frame_errors))
            if not speech:
                notes.append("no speech detected by SenseVoice: single anchor at duration/10")
        else:
            notes.append("kind=audio: no video stream; anchors/frames are empty (POST /frames returns 400)")
        if len(data) > int(ASR_CHUNK_SEC * rate):
            notes.append("audio longer than %.0fs: split into %.0fs chunks; a sentence crossing a chunk "
                         "boundary may be split in two." % (ASR_CHUNK_SEC, ASR_CHUNK_SEC))

        media_obj = {
            "id": media_id,
            "source_path": src,
            "source_name": source_name,
            "kind": kind,
            "duration": duration,
            "fps": fps,
            "audio_offset": offset,
            "has_video": has_video,
        }
        timeline = {
            "media": media_obj,
            "speech": speech,
            "speakers": speakers,
            "events": events,
            "vad_segments": vad_segments,
            "acoustics": acoustics,
            "anchors": anchors,
            "semantic": [],
            "notes": notes,
        }
        meta = {
            "id": media_id,
            "src": src,
            "source_path": src,
            "source_name": source_name,
            "kind": kind,
            "duration": duration,
            "fps": fps,
            "audio_offset": offset,
            "has_video": has_video,
            "created": created,
        }
        with open(os.path.join(media_dir, "timeline.json"), "w", encoding="utf-8") as f:
            json.dump(timeline, f, ensure_ascii=False, indent=2)
        with open(os.path.join(media_dir, "meta.json"), "w", encoding="utf-8") as f:
            json.dump(meta, f, ensure_ascii=False, indent=2)
        ok = True
        pipeline.done(detail="timeline.json + meta.json written (media_id=%s)" % media_id)
        pipeline.finish()
        return {
            "ok": True,
            "id": media_id,
            "media": media_obj,
            "timeline": timeline,
            "frames": anchors,
        }
    except BaseException as e:
        if not ok:
            try:
                pipeline.error("%s: %s" % (type(e).__name__, getattr(e, "message", str(e))))
            except Exception:
                pass
        raise
    finally:
        if not ok and media_dir:
            shutil.rmtree(media_dir, ignore_errors=True)


def window(media_id, t0, t1):
    """按区间过滤 timeline。返回 window 响应体。"""
    if not isinstance(media_id, str) or not media_id:
        raise EarError(400, "id is required")
    a = _to_float(t0)
    b = _to_float(t1)
    if a is None or b is None:
        raise EarError(400, "t0 and t1 (seconds) are required numbers")
    if b < a:
        raise EarError(400, "t1 must be >= t0")
    tl = load_timeline(media_id)

    def segs(key):
        out = []
        for it in tl.get(key) or []:
            s0, s1 = _to_float(it.get("t0")), _to_float(it.get("t1"))
            if s0 is None or s1 is None:
                continue
            if s1 >= a and s0 <= b:  # 含边界，重叠即算
                out.append(it)
        return out

    anchors = []
    for an in tl.get("anchors") or []:
        tt = _to_float(an.get("t"))
        if tt is not None and a <= tt <= b:
            anchors.append(an)
    return {
        "ok": True,
        "id": media_id,
        "window": {"t0": round(a, 3), "t1": round(b, 3)},
        "speech": segs("speech"),
        "events": segs("events"),
        "speakers": segs("speakers"),
        "acoustics": segs("acoustics"),
        "anchors": anchors,
        "semantic": segs("semantic"),
    }


def ask(media_id, t0, t1, question):
    """POST /ask：对媒体 [t0,t1] 片段跑 MiDashengLM（按需短命子进程，M2）。
    参数错误 -> EarError(400/404)；业务失败 -> {"ok":False,"code","error"}（HTTP 200）。"""
    if not isinstance(media_id, str) or not media_id:
        raise EarError(400, "id is required")
    meta = load_meta(media_id)
    d = media_dir_for(media_id)
    a = _to_float(t0)
    b = _to_float(t1)
    if a is None or b is None:
        raise EarError(400, "t0 and t1 (seconds) are required numbers")
    if b <= a:
        raise EarError(400, "t1 must be > t0")
    if a < 0:
        raise EarError(400, "t0 must be >= 0")
    duration = float(meta.get("duration") or 0.0)
    if duration > 0 and a >= duration:
        raise EarError(400, "t0 out of range [0, %.3f]" % duration)
    if question is not None and not isinstance(question, str):
        raise EarError(400, "question must be a string")
    pipeline.begin("ask", src=meta.get("source_name"), media_id=media_id, stages=pipeline.ASK_STAGES)
    try:
        return llm.ask(d, duration, a, b, question)
    except llm.LlmError as e:
        pipeline.error(e.message)
        return {"ok": False, "code": e.code, "error": e.message}
    except BaseException as e:
        pipeline.error("%s: %s" % (type(e).__name__, getattr(e, "message", str(e))))
        raise


def live_start(source):
    """POST /live/start {source: mic|loopback}（M3 实时听，默认关，显式调用才开）。"""
    if source not in ("mic", "loopback"):
        raise EarError(400, "source must be 'mic' or 'loopback'")
    return live.start(source)


def live_status():
    """GET /live（M3 实时听状态；active:false 时保留最后一段）。"""
    return live.snapshot()


def live_stop():
    """POST /live/stop（M3；没有在跑时幂等返回 segments:[]）。"""
    return live.stop()


def fetch(url):
    """POST /fetch：下载 http(s) URL 到 data/downloads，再走 /analyze 同一管线，返回整卡 + source_url。"""
    if not isinstance(url, str) or not url.strip():
        raise EarError(400, "url is required")
    return fetch_mod.fetch(url, lambda p: analyze(p, _pipeline_continue=True))


def system_status():
    """GET /system：系统开销快照（CPU/内存/GPU/硬盘；服务端 1s 采样缓存，60s 无请求自停）。"""
    return sysinfo.snapshot()


def pipeline_status():
    """GET /pipeline：当前处理任务各阶段状态（阶段级进度）。"""
    return pipeline.snapshot()


def switch_enabled():
    """M5 总开关当前状态（缺 switch.json 默认 True）。"""
    return switch.enabled()


def switch_get():
    """GET /switch -> {"ok":true,"enabled":bool}。"""
    return {"ok": True, "enabled": switch.enabled()}


def switch_set(enabled):
    """POST /switch {"enabled":bool}：持久化（原子写）；关闭时自动 stop 正在跑的实时听。
    非 bool -> 400；写盘失败 -> 500。"""
    if not isinstance(enabled, bool):
        raise EarError(400, "enabled must be a boolean (true/false)")
    try:
        val = switch.set_enabled(enabled)
    except Exception as e:
        raise EarError(500, "cannot persist switch.json: %s: %s" % (type(e).__name__, e))
    if not val:
        try:
            live.stop()
        except Exception:
            pass
    return {"ok": True, "enabled": val}


def limits_get():
    """GET /limits（M6 资源限制）：{ok, max_background_mb, max_total_mem_percent, total_mem_mb,
    effective_limit_mb, current_rss_mb, note}"""
    return limits.snapshot()


def limits_set(max_background_mb, max_total_mem_percent):
    """POST /limits（M6）：校验（非法 400）→ 原子保存 → 返回同 GET；立即生效（下次闸门读新值）。"""
    try:
        return limits.validate_and_set(max_background_mb, max_total_mem_percent)
    except ValueError as e:
        raise EarError(400, str(e))


def frames_for(media_id, t_raw, k_raw=1):
    """按需抽 k 帧（从 t 起，按 1/fps 间隔；默认 1 帧）。视频才有。返回 frames 响应体。"""
    if not isinstance(media_id, str) or not media_id:
        raise EarError(400, "id is required")
    d = media_dir_for(media_id)
    meta = load_meta(media_id)
    if not meta.get("has_video"):
        raise EarError(400, "frames are only available for video media (this media has no video stream)")
    t = _to_float(t_raw)
    if t is None:
        raise EarError(400, "t (seconds) is required number")
    try:
        k = int(k_raw if k_raw is not None else 1)
    except Exception:
        raise EarError(400, "k must be an integer")
    if k < 1 or k > 10:
        raise EarError(400, "k must be 1..10")
    duration = float(meta.get("duration") or 0.0)
    vdur = duration
    if t < 0 or (duration > 0 and t > duration):
        raise EarError(400, "t out of range [0, %.3f]" % duration)
    fps = _to_float(meta.get("fps")) or 0.0
    step = (1.0 / fps) if fps > 0 else 0.5
    src = meta.get("source_path") or meta.get("src")
    if not src or not os.path.isfile(src):
        raise EarError(404, "registered source file no longer exists")
    max_t = max(0.0, vdur - 0.05)
    out = []
    seen = set()
    for i in range(k):
        tt = round(min(max(0.0, t + i * step), max_t), 2)
        if tt in seen:
            continue
        seen.add(tt)
        p, rel = frame_path(d, tt)
        if not (os.path.isfile(p) and os.path.getsize(p) > 0):
            okf, err = extract_frame(src, tt, p)
            if not okf:
                raise EarError(500, "frame extract failed at t=%.2f: %s" % (tt, err[:200]))
        out.append({"t": tt, "file": rel})
    return {"ok": True, "frames": out}


def models_payload():
    asr_ready = os.path.isfile(MODEL_FILE) and os.path.isfile(TOKENS_FILE)
    m1_ready = m1.ready()
    return {
        "ok": True,
        "models": [
            {"id": "dsp", "state": "ready", "backend": "numpy (CPU)",
             "note": "rms_db/peak_db/f0_hz/f0_slope/speech_rate/pause_before; no model"},
            {"id": "asr", "state": "ready" if asr_ready else "missing",
             "backend": "sherpa-onnx (CPU, SenseVoice int8)",
             "note": "token timestamps merged into sentences; model=model.int8.onnx" if asr_ready
                     else "SenseVoice model files missing under %s" % MODEL_DIR},
            {"id": "vad", "state": "ready" if m1_ready["vad"] else "missing",
             "backend": "sherpa-onnx VoiceActivityDetector (CPU, silero_vad_v5)",
             "note": "vad_segments + acoustics.vad_speech_ratio / voice_bg_ratio_db (approximation)"
                     if m1_ready["vad"] else "VAD model missing: %s" % m1.VAD_MODEL},
            {"id": "speaker", "state": "ready" if m1_ready["speaker"] else "missing",
             "backend": "sherpa-onnx SpeakerEmbeddingExtractor (CPU, CAM++ 192-dim)",
             "note": "global average-linkage clustering per media; anonymous ids A/B/C; short/low-confidence -> U"
                     if m1_ready["speaker"] else "speaker model missing: %s" % m1.SPEAKER_MODEL},
            {"id": "events", "state": "ready" if m1_ready["events"] else "missing",
             "backend": "onnxruntime (CPU, CED-mini int8, 527 classes)",
             "note": "onnxruntime direct (sherpa_onnx 2.0.1 AudioTaggingModelConfig has no ced field); "
                     "numpy kaldi fbank features; 2s/1s windows, smoothed top-5"
                     if m1_ready["events"] else "CED model/labels missing under %s"
                     % os.path.join(m1.HEARING_DIR, "events", "ced-mini")},
            llm.models_entry(),
            {"id": "stream-asr", "state": "ready" if live.model_ready() else "missing",
             "backend": "sherpa-onnx (CPU, streaming zipformer zh-int8)",
             "note": "on-demand for live only"},
        ],
    }


def list_media():
    items = []
    if os.path.isdir(MEDIA_DIR):
        for name in os.listdir(MEDIA_DIR):
            if not ID_RE.match(name):
                continue
            d = os.path.join(MEDIA_DIR, name)
            mp = os.path.join(d, "meta.json")
            tp = os.path.join(d, "timeline.json")
            if not (os.path.isfile(mp) and os.path.isfile(tp)):
                continue
            try:
                with open(mp, "r", encoding="utf-8") as f:
                    meta = json.load(f)
                items.append({
                    "id": meta.get("id") or name,
                    "source_name": meta.get("source_name") or os.path.basename(meta.get("source_path") or ""),
                    "kind": meta.get("kind"),
                    "duration": meta.get("duration"),
                    "created": meta.get("created"),
                })
            except Exception:
                continue
    items.sort(key=lambda x: x.get("created") or "", reverse=True)
    return {"ok": True, "items": items}
