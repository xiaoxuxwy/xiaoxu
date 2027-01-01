# -*- coding: utf-8 -*-
"""ear_llm.py - "侧耳" M2 语义层接线 (ear-sidecar)

POST /ask {id,t0,t1,question}:
  1) ffmpeg 从该媒体 audio16k.wav 切 [t0-0.3s, t1+0.3s]（clamp 到媒体时长）到临时 16k mono wav
  2) prompt 写 UTF-8 无 BOM 文件（中文问题必须走 -f；argv 传中文会被 Windows 代码页搞乱）
  3) 短命子进程 llama-cli（MiDashengLM 0.6B Q4）: --reasoning off --temp 0 -c 4096 --audio <wav> -f <prompt>
     --single-turn --display-prompt; stdin=DEVNULL; timeout=120s; 用 temp 目录（D 盘 data\\tmp）
  4) 解析 stdout: 取 "> " + prompt 之后到 llama_memory_breakdown_print 之前，去 ANSI，strip()
  5) 内存准入（ctypes GlobalMemoryStatusEx，可用物理内存 GiB）:
       >= 3.0 GiB: Vulkan 首选（失败自动回退 CPU，记录 fallback）
       2.0 - 3.0 GiB: 只用 CPU
       < 2.0 GiB: 拒绝 -> code INSUFFICIENT_MEMORY
     核显共享内存，不因 GPU 放宽准入。
  6) env: EAR_LLM_BACKEND=cpu|vulkan|auto（默认 auto）；EAR_LLM_BIN 覆盖 llama-cli.exe 路径。

已知（见 docs/m2-build.md）：中文提问弱；输出是模型推断（rough, may be wrong），不是转写；
同一段 CPU 与 Vulkan 文本可能不同；必须带 -c 4096（默认 ctx ~32K → 5.5GB RSS）。
"""
import ctypes
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import wave

import ear_pipeline as pipeline
import ear_limits
import ear_paths as P

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

# M6: 统一路径来自 ear_paths（旧布局 fallback：tools\llama-midasheng、models\hearing\midasheng、tools\bin\ffmpeg.exe）
FFMPEG = P.ffmpeg()
LLAMA_DIR = P.llama_dir()
BIN = P.llama_bins()
MODEL_DIR = P.midasheng_dir()
BACKBONE = P.midasheng_backbone()
MMPROJ = P.midasheng_mmproj()

MODEL_ID = "midasheng-0.6b-q4"
CTX = 4096
TIMEOUT_SEC = 120
DISCLAIMER = "model inference; rough, may be wrong"
DEFAULT_QUESTION = ("Describe this audio clip in detail: speech content, voices' tone, "
                    "background sounds and music. Answer briefly.")
PAD_SEC = 0.3
MIN_CLIP_SEC = 0.25
MAX_QUESTION_CHARS = 4000
GIB = 1024.0 ** 3
VULKAN_MIN_GIB = 3.0
CPU_MIN_GIB = 2.0
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[a-zA-Z]")

_ask_lock = threading.Lock()  # 同一时刻一个重模型：串行


class LlmError(Exception):
    """业务失败（带 code；由 /ask 以 {"ok":false,"code","error"} 返回）。"""

    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code
        self.message = message


def data_dir():
    return P.data_dir()


def _bin_path(backend):
    ov = os.environ.get("EAR_LLM_BIN")
    if ov:
        return ov
    return BIN[backend]


def bin_status():
    """-> (dict backend->exists, list of model files missing)."""
    has_bin = {b: os.path.isfile(_bin_path(b)) for b in ("vulkan", "cpu")}
    missing_models = [p for p in (BACKBONE, MMPROJ) if not os.path.isfile(p)]
    return has_bin, missing_models


def ready():
    has_bin, missing_models = bin_status()
    return (not missing_models) and (has_bin.get("vulkan") or has_bin.get("cpu"))


# --------------------------------------------------------------------------
# 可用物理内存（ctypes GlobalMemoryStatusEx，不依赖 psutil）
# --------------------------------------------------------------------------

class _MEMORYSTATUSEX(ctypes.Structure):
    _fields_ = [
        ("dwLength", ctypes.c_ulong),
        ("dwMemoryLoad", ctypes.c_ulong),
        ("ullTotalPhys", ctypes.c_ulonglong),
        ("ullAvailPhys", ctypes.c_ulonglong),
        ("ullTotalPageFile", ctypes.c_ulonglong),
        ("ullAvailPageFile", ctypes.c_ulonglong),
        ("ullTotalVirtual", ctypes.c_ulonglong),
        ("ullAvailVirtual", ctypes.c_ulonglong),
        ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
    ]


def avail_memory_bytes():
    """可用物理内存（bytes）；查询失败 -> None。"""
    if os.name == "nt":
        try:
            st = _MEMORYSTATUSEX()
            st.dwLength = ctypes.sizeof(_MEMORYSTATUSEX)
            # 不要给这个进程级共享的 ctypes 函数设 argtypes/restype：ear_limits / ear_sysinfo
            # 用各自不同的 _MEMSTATUS 结构体调它，类型一旦设死，它们的调用会被 ctypes 拒绝
            # （被 except 吞成 None：/ask 跑过一次之后 /limits 的 total 就一直读不到）。
            fn = ctypes.windll.kernel32.GlobalMemoryStatusEx
            if fn(ctypes.byref(st)):
                return int(st.ullAvailPhys)
            return None
        except Exception:
            return None
    try:
        with open("/proc/meminfo", "r") as f:
            for line in f:
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1]) * 1024
    except Exception:
        pass
    return None


def avail_gib(avail_bytes=None):
    b = avail_memory_bytes() if avail_bytes is None else avail_bytes
    return None if b is None else b / GIB


# --------------------------------------------------------------------------
# 后端选路 + 内存准入（纯函数，可单测）
# --------------------------------------------------------------------------

CPU_PEAK_MB = 1500      # MiDashengLM 0.6B Q4 CPU 实测进程峰值 1444.6 MB（m2-build）
VULKAN_PEAK_MB = 2200   # Vulkan 实测进程峰值 2152.5 MB（m2-build）


def plan_backends(mode=None, avail_bytes=None, has_bin=None, budget_left_mb=None):
    """返回候选后端列表（如 ['vulkan','cpu']）或抛 LlmError(code)。
    mode: auto|cpu|vulkan（None -> env EAR_LLM_BACKEND 或 auto）。
    M6 预算闸门（先查，取严）：remaining = effective_limit_mb − current_rss_mb（MB，每次现测）；
        剩余 < CPU 峰值(1500MB) -> BUDGET_EXCEEDED；
        剩余 >= Vulkan 峰值(2200MB) 且物理规则允许 -> 可选 Vulkan（auto 时失败回退 CPU）；否则只能 CPU。
    物理内存规则（保留，取严）：>=3.0GiB 才用 Vulkan；2.0-3.0GiB 只用 CPU；<2.0GiB 拒绝 INSUFFICIENT_MEMORY。
    budget_left_mb=None 时现测（ear_limits.budget_left_mb()；测不到则跳过预算闸门，按物理规则）。
    """
    if mode is None:
        mode = os.environ.get("EAR_LLM_BACKEND") or "auto"
    mode = str(mode).strip().lower()
    if mode not in ("auto", "cpu", "vulkan"):
        mode = "auto"
    if has_bin is None:
        has_bin, _ = bin_status()
    if avail_bytes is None:
        avail_bytes = avail_memory_bytes()
    if avail_bytes is None:
        raise LlmError("MEMORY_PROBE_FAILED", "cannot read available physical memory")
    if budget_left_mb is None:
        try:
            budget_left_mb = ear_limits.budget_left_mb()
        except Exception:
            budget_left_mb = None
    g = avail_bytes / GIB
    # ---- M6 预算闸门（先按预算）----
    if budget_left_mb is not None and budget_left_mb < CPU_PEAK_MB:
        raise LlmError("BUDGET_EXCEEDED",
                       "超出你设置的内存预算：剩余预算 %.0f MB < 预计 CPU 峰值 %d MB（后台设置→资源限制 可调）"
                       % (budget_left_mb, CPU_PEAK_MB))
    vulkan_budget_ok = (budget_left_mb is None) or (budget_left_mb >= VULKAN_PEAK_MB)
    if mode == "cpu":
        if not has_bin.get("cpu"):
            raise LlmError("MODEL_NOT_CONFIGURED", "llama-cli (cpu) missing: %s" % _bin_path("cpu"))
        if g < CPU_MIN_GIB:
            raise LlmError("INSUFFICIENT_MEMORY",
                           "available physical memory %.2f GiB < %.1f GiB required (CPU fallback); refusing audio-llm"
                           % (g, CPU_MIN_GIB))
        return ["cpu"]
    if mode == "vulkan":
        if not has_bin.get("vulkan"):
            raise LlmError("MODEL_NOT_CONFIGURED", "llama-cli (vulkan) missing: %s" % _bin_path("vulkan"))
        if budget_left_mb is not None and budget_left_mb < VULKAN_PEAK_MB:
            raise LlmError("BUDGET_EXCEEDED",
                           "超出你设置的内存预算：剩余预算 %.0f MB < 预计 Vulkan 峰值 %d MB（后台设置→资源限制 可调）"
                           % (budget_left_mb, VULKAN_PEAK_MB))
        if g < VULKAN_MIN_GIB:
            raise LlmError("INSUFFICIENT_MEMORY",
                           "available physical memory %.2f GiB < %.1f GiB required for Vulkan; refusing audio-llm"
                           % (g, VULKAN_MIN_GIB))
        return ["vulkan"]
    # auto
    if g < CPU_MIN_GIB:
        raise LlmError("INSUFFICIENT_MEMORY",
                       "available physical memory %.2f GiB < %.1f GiB; refusing audio-llm" % (g, CPU_MIN_GIB))
    if g >= VULKAN_MIN_GIB and has_bin.get("vulkan") and vulkan_budget_ok:
        return ["vulkan", "cpu"] if has_bin.get("cpu") else ["vulkan"]
    if has_bin.get("cpu"):
        return ["cpu"]
    raise LlmError("MODEL_NOT_CONFIGURED",
                   "no usable llama-cli binary (vulkan=%s, cpu=%s)" % (_bin_path("vulkan"), _bin_path("cpu")))


# --------------------------------------------------------------------------
# 切音频 / 写 prompt / 调 llama-cli / 解析
# --------------------------------------------------------------------------

def cut_clip(wav16, duration, t0, t1, dst):
    """从 16k mono wav 切 [t0-0.3s, t1+0.3s]（clamp 到 [0,duration]）。返回 (start, end)。失败抛 LlmError。"""
    wav16 = os.path.abspath(str(wav16))
    if wav16.startswith("-"):
        wav16 = os.path.join(".", wav16)
    dst = os.path.abspath(str(dst))
    if dst.startswith("-"):
        dst = os.path.join(".", dst)
    start = max(0.0, float(t0) - PAD_SEC)
    end = min(float(duration), float(t1) + PAD_SEC)
    if end - start < MIN_CLIP_SEC:
        raise LlmError("WINDOW_TOO_SHORT", "window after clamp is %.3fs (< %.2fs)" % (end - start, MIN_CLIP_SEC))
    cmd = [
        FFMPEG, "-y", "-v", "error", "-ss", "%.3f" % start, "-t", "%.3f" % (end - start),
        "-i", wav16, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", "-f", "wav", dst,
    ]
    try:
        r = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           timeout=120, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except subprocess.TimeoutExpired:
        raise LlmError("AUDIO_CUT_FAILED", "ffmpeg clip cut timed out")
    if r.returncode != 0 or not os.path.isfile(dst) or os.path.getsize(dst) <= 44:
        err = (r.stderr or b"").decode("utf-8", "replace").strip().replace("\n", " ")
        raise LlmError("AUDIO_CUT_FAILED", "ffmpeg clip cut failed: %s" % err[-300:])
    return start, end


def parse_answer(raw, prompt):
    """从 llama-cli stdout 提取回答："> " + prompt 之后到 llama_memory_breakdown_print 之前，去 ANSI。"""
    raw = ANSI_RE.sub("", raw).replace("\r\n", "\n").replace("\r", "\n")
    anchor = raw.find("> " + prompt)
    if anchor < 0:
        first = (prompt or "").split("\n", 1)[0].strip()
        if first:
            anchor = raw.find("> " + first)
    if anchor >= 0:
        start = raw.find("\n", anchor)
        out = raw[start + 1:] if start >= 0 else raw
    else:
        out = raw
    end = out.find("llama_memory_breakdown_print")
    if end >= 0:
        out = out[:end]
    return out.strip()


def _run_llama(backend, exe, clip_wav, prompt_file, prompt, timeout=TIMEOUT_SEC):
    """跑一次短命 llama-cli。返回 dict(ok, text, rc, elapsed_s, error_kind)。"""
    cmd = [
        exe, "--model", BACKBONE, "--mmproj", MMPROJ,
        "--reasoning", "off", "--temp", "0", "-c", str(CTX),
        "--audio", clip_wav, "-f", prompt_file, "--single-turn", "--display-prompt",
    ]
    t0 = time.time()
    try:
        p = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                           timeout=timeout, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except subprocess.TimeoutExpired:
        return {"ok": False, "text": "", "rc": None, "elapsed_s": round(time.time() - t0, 2),
                "error_kind": "timeout", "error": "llama-cli timeout after %ss" % timeout}
    except FileNotFoundError as e:
        return {"ok": False, "text": "", "rc": None, "elapsed_s": round(time.time() - t0, 2),
                "error_kind": "missing_bin", "error": "cannot start llama-cli: %s" % e}
    elapsed = round(time.time() - t0, 2)
    raw = p.stdout.decode("utf-8", errors="replace") if p.stdout else ""
    text = parse_answer(raw, prompt)
    if p.returncode != 0:
        tail = " ".join(ANSI_RE.sub("", raw).split())[-300:]
        return {"ok": False, "text": text, "rc": p.returncode, "elapsed_s": elapsed,
                "error_kind": "rc", "error": "llama-cli rc=%s: %s" % (p.returncode, tail)}
    if not text:
        return {"ok": False, "text": "", "rc": 0, "elapsed_s": elapsed,
                "error_kind": "empty", "error": "llama-cli returned empty answer"}
    return {"ok": True, "text": text, "rc": 0, "elapsed_s": elapsed, "error_kind": None, "error": None}


def ask(media_dir, duration, t0, t1, question):
    """对媒体 [t0,t1] 片段跑 MiDashengLM。返回 /ask 响应 dict（成功 ok:true；业务失败 ok:false+code）。
    可选参数校验由调用方（ear_core.ask）负责；这里也做防御性检查。
    """
    if not isinstance(question, (str, type(None))):
        raise ValueError("question must be a string")
    prompt = question if (question is not None and question.strip() != "") else DEFAULT_QUESTION
    if len(prompt) > MAX_QUESTION_CHARS:
        raise LlmError("QUESTION_TOO_LONG", "question longer than %d chars" % MAX_QUESTION_CHARS)
    wav16 = os.path.join(media_dir, "audio16k.wav")
    if not os.path.isfile(wav16):
        raise LlmError("MEDIA_NOT_FOUND", "audio16k.wav missing for media")
    if not duration:
        try:
            with wave.open(wav16, "rb") as w:
                duration = w.getnframes() / float(w.getframerate())
        except Exception:
            duration = 0.0
    pipeline.enter("gate")
    has_bin, missing_models = bin_status()
    if missing_models:
        pipeline.error("MiDashengLM model files missing: %s" % ", ".join(missing_models))
        raise LlmError("MODEL_NOT_CONFIGURED", "MiDashengLM model files missing: %s" % ", ".join(missing_models))

    with _ask_lock:
        # 1) 内存准入 + 后端选路（在切音频前，省得白做工）
        try:
            candidates = plan_backends(None, None, has_bin)
        except LlmError as e:
            pipeline.error(e.message)
            return {"ok": False, "code": e.code, "error": e.message}
        gi = avail_gib()
        bi = ear_limits.budget_left_mb()
        pipeline.done(detail="available %s GiB; budget_left %s MB; backends=%s" % (
            ("%.2f" % gi) if gi is not None else "?", ("%.0f" % bi) if bi is not None else "?", ",".join(candidates)))
        # 2) 临时工作目录（放 data\tmp，D 盘可写）
        tmp_root = os.path.join(data_dir(), "tmp")
        try:
            os.makedirs(tmp_root, exist_ok=True)
            work = tempfile.mkdtemp(prefix="ask-", dir=tmp_root)
        except Exception:
            work = tempfile.mkdtemp(prefix="ear-ask-")
        attempts = []
        try:
            clip_wav = os.path.join(work, "clip16k.wav")
            prompt_file = os.path.join(work, "prompt.txt")
            pipeline.enter("cut")
            try:
                cs, ce = cut_clip(wav16, duration, t0, t1, clip_wav)
            except LlmError as e:
                pipeline.error(e.message)
                return {"ok": False, "code": e.code, "error": e.message}
            pipeline.done(detail="clip [%.2f, %.2f]s (+/-0.3s pad) -> clip16k.wav" % (cs, ce))
            with open(prompt_file, "w", encoding="utf-8", newline="") as f:
                f.write(prompt)
            pipeline.enter("llm", detail="backends=%s" % ",".join(candidates))
            last = None
            for backend in candidates:
                exe = _bin_path(backend)
                if not os.path.isfile(exe):
                    attempts.append({"backend": backend, "rc": None, "elapsed_s": 0.0,
                                     "error": "binary missing: %s" % exe})
                    last = {"error_kind": "missing_bin", "error": "binary missing"}
                    continue
                r = _run_llama(backend, exe, clip_wav, prompt_file, prompt)
                attempts.append({
                    "backend": backend, "rc": r["rc"], "elapsed_s": r["elapsed_s"],
                    **({"error": r["error"]} if not r["ok"] else {}),
                })
                if r["ok"]:
                    res = {
                        "ok": True, "answer": r["text"], "backend": backend, "model": MODEL_ID,
                        "elapsed_s": r["elapsed_s"], "disclaimer": DISCLAIMER,
                    }
                    if len(attempts) > 1:
                        res["fallback"] = True
                        res["attempts"] = attempts
                    pipeline.done(detail="backend=%s elapsed_s=%.2f%s" % (
                        backend, r["elapsed_s"],
                        " (fallback after %d failed attempt(s))" % (len(attempts) - 1) if len(attempts) > 1 else ""))
                    pipeline.enter("parse")
                    pipeline.done(detail="answer %d chars" % len(r["text"]))
                    pipeline.finish()
                    return res
                last = r
        finally:
            shutil.rmtree(work, ignore_errors=True)

        code = "TIMEOUT" if (last and last.get("error_kind") == "timeout") else "LLM_FAILED"
        err = (last or {}).get("error") or "llama-cli failed"
        pipeline.error(err)
        return {"ok": False, "code": code, "error": err, "attempts": attempts}


def models_entry():
    has_bin, missing_models = bin_status()
    ok = (not missing_models) and (has_bin.get("vulkan") or has_bin.get("cpu"))
    note = "on-demand short-lived llama-cli; -c 4096"
    if not ok:
        miss = []
        if missing_models:
            miss.append("models: " + ", ".join(os.path.basename(p) for p in missing_models))
        if not (has_bin.get("vulkan") or has_bin.get("cpu")):
            miss.append("llama-cli binaries")
        note = "%s; missing: %s" % (note, "; ".join(miss))
    return {"id": "audio-llm", "state": "ready" if ok else "missing",
            "backend": "vulkan+cpu", "note": note}
