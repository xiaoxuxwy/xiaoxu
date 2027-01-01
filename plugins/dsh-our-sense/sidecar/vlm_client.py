# -*- coding: utf-8 -*-
"""vlm_client.py - 本地小 VLM「按需深看」（方案 §4.2 / §7.2 / §12）

公开版默认深看仍由宿主 Agent `read_image` 承担；本模块是纯本地 / 离线可选增强。
输出一律 `evidence_kind="model_inference"`、`confidence="low"`（可能看错/漏看）。

流程（deep_look）：
  1. 读 <data>/media/<id>/sense_timeline.json，取 tracks.visual.keyframes 中落在
     [t0, t1] 闭区间内的关键帧（按时间排序，最多 max_frames 张；超过时均匀抽选覆盖窗口；
     紧内存档只取 1 张——picked[0]，丢弃其余）；
     路径相对 media 目录解析；缺时间轴 → ERR_MEDIA_NOT_FOUND；窗内无关键帧 → ERR_NO_KEYFRAMES。
  2. 进程内互斥（非阻塞）：本进程同时只跑一个深看 → 否则 ERR_HEAVY_LOCK_BUSY。
  3. 内存门：psutil.virtual_memory().available（失败则用 Windows API）< min_avail（默认 6 GiB）
     → ERR_MEMORY_LOW，不启动子进程。门槛由 env SENSE_VLM_MIN_AVAIL_GIB 覆盖。
     紧内存档：min_avail <= available < min_avail + 1.0 GiB（默认 6.0 ≤ available < 7.0）→
     降档运行：强制单帧（只取 picked[0]）+ -c 2048 --image-max-tokens 512（-n 保持 384）；
     结果带 memory_tier="tight" 与 degraded={"reason":"low_memory", ...}。
     available >= min_avail + 1.0 → memory_tier="normal"，degraded=None。
  4. 模型/二进制缺失 → ERR_VLM_UNAVAILABLE。
  5. 侧耳过渡保护（§7.2：ear 0.2.4 尚不认 heavy_model.lock）：调 ear_client.check_ear()；
     离线 → 跳过，不阻塞；在线 → GET /pipeline 与 GET /live；active 任一为真 → ERR_EAR_BUSY；
     在线但状态查不到（鉴权/版本/响应异常）→ ERR_EAR_BUSY（保守，无法确认空闲）；返回 busy 时
     换用 code=ERR_HEAVY_LOCK_BUSY？不——分开：ear 忙/状态不明 → ERR_EAR_BUSY；锁被占 → ERR_HEAVY_LOCK_BUSY。
  6. 抢 heavy_model.lock（跨进程）→ 抢不到 ERR_HEAVY_LOCK_BUSY。
  7. 中文提示词写 UTF-8 临时文件（-f，避免 -p 乱码）；调 llama-cli：
       -m <model> --mmproj <mmproj> -ngl auto --temp 0 -st --no-display-prompt --no-warmup
       -f <prompt.txt> --image a[,b...]
       -n 384；
        -c：紧内存档 → 2048 + --image-max-tokens 512；否则 1 帧 → 4096；
        2–3 帧 → 2048 + --image-max-tokens 512；4 帧 → 4096 + --image-max-tokens 512。
     超时（默认 180s）kill 子进程；退出/异常一律释放锁并删临时提示词。
  8. rc != 0 → ERR_VLM_RUN_FAILED；stdout 含 `Error:`（rc=0 也算失败）→ ERR_VLM_INFERENCE；
     stdout 解析答案（去掉回显/提示词与尾部统计），空 → ERR_VLM_EMPTY_ANSWER。
  9. 返回 {ok, id, window, model, frames, answer, evidence_kind, confidence, caveat, elapsed_ms,
     memory_tier, degraded}（后两个为新增非破坏性字段）。

E2E 可用 env 覆盖：SENSE_VLM_DIR / SENSE_VLM_MODEL / SENSE_VLM_MMPROJ / SENSE_LLAMA_CLI /
SENSE_VLM_MIN_AVAIL_GIB / SENSE_VLM_TIMEOUT_S / SENSE_VLM_MAX_TOKENS / SENSE_VLM_MAX_FRAMES /
SENSE_EAR_CHECK（0/1，测试时可关）。
"""
from __future__ import annotations

import json
import math
import os
import re
import subprocess
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import ear_client  # noqa: E402
import heavy_lock  # noqa: E402
import sense_paths  # noqa: E402

PKG_ROOT = sense_paths.PKG_ROOT
WORKSPACE_ROOT = sense_paths.workspace_root()
DEFAULT_VLM_DIR = sense_paths.vlm_dir_default()
DEFAULT_MODEL_NAME = "Qwen3-VL-2B-Instruct-Q4_K_M.gguf"
DEFAULT_MMPROJ_NAME = "mmproj-F16.gguf"
DEFAULT_LLAMA_CLI = sense_paths.llama_cli_default()
DEFAULT_MIN_AVAIL_GIB = 6.0
DEFAULT_TIMEOUT_S = 180.0
DEFAULT_MAX_TOKENS = 384
DEFAULT_MAX_FRAMES = 4
SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
GIB = 1024 ** 3

CAVEAT = ("本地小 VLM 对关键帧的模型描述（model_inference，低置信），可能看错、漏看或脑补；"
          "只作参考，不是事实；画面文字以 OCR 为准，人物身份/情绪结论不采信。")

# 进程内串行（跨线程）：同时只允许一个 deep_look 推理
_inflight = threading.Lock()


def is_running():
    """本进程当前是否有深看推理在跑（供 /release 判断能否释放自己的锁）。"""
    return _inflight.locked()


class VlmError(Exception):
    def __init__(self, message, code="ERR_VLM_FAILED", extra=None):
        super().__init__(message)
        self.message = message
        self.code = code
        self.extra = extra or {}

    def to_dict(self):
        d = {"ok": False, "code": self.code, "error": self.message}
        d.update(self.extra)
        return d


def _env_float(name, default):
    try:
        v = float(os.environ.get(name, ""))
        return v if v > 0 else default
    except Exception:
        return default


def _env_int(name, default):
    try:
        v = int(os.environ.get(name, ""))
        return v if v > 0 else default
    except Exception:
        return default


def _env_off(name):
    return os.environ.get(name, "").strip().lower() in ("0", "false", "no", "off")


def min_available_gib():
    return _env_float("SENSE_VLM_MIN_AVAIL_GIB", DEFAULT_MIN_AVAIL_GIB)


def timeout_s():
    return _env_float("SENSE_VLM_TIMEOUT_S", DEFAULT_TIMEOUT_S)


def max_frames():
    return min(4, _env_int("SENSE_VLM_MAX_FRAMES", DEFAULT_MAX_FRAMES))


def max_tokens():
    return _env_int("SENSE_VLM_MAX_TOKENS", DEFAULT_MAX_TOKENS)


def vlm_paths():
    """解析模型/二进制路径（env 覆盖优先；统一模型根 OUR_SENSE_MODELS_DIR 兜底）。"""
    d = os.environ.get("SENSE_VLM_DIR", "").strip()
    base = os.path.normpath(os.path.abspath(d)) if d else sense_paths.vlm_dir_default()
    model = os.environ.get("SENSE_VLM_MODEL", "").strip() or os.path.join(base, DEFAULT_MODEL_NAME)
    mmproj = os.environ.get("SENSE_VLM_MMPROJ", "").strip() or os.path.join(base, DEFAULT_MMPROJ_NAME)
    cli = os.environ.get("SENSE_LLAMA_CLI", "").strip() or sense_paths.llama_cli_default()
    return {
        "model": os.path.normpath(os.path.abspath(model)),
        "mmproj": os.path.normpath(os.path.abspath(mmproj)),
        "llama_cli": os.path.normpath(os.path.abspath(cli)),
    }


def _file_info(path, role):
    exists = os.path.isfile(path)
    size = None
    if exists:
        try:
            size = os.path.getsize(path)
        except OSError:
            size = None
    return {"role": role, "path": path, "exists": exists, "size_bytes": size}


def vlm_status():
    """模型/二进制状态（/models 用；只读，不启动）。"""
    paths = vlm_paths()
    model = _file_info(paths["model"], "model")
    mmproj = _file_info(paths["mmproj"], "mmproj")
    cli = {"role": "llama_cli", "path": paths["llama_cli"],
           "exists": os.path.isfile(paths["llama_cli"])}
    missing = []
    if not model["exists"]:
        missing.append("model")
    if not mmproj["exists"]:
        missing.append("mmproj")
    if not cli["exists"]:
        missing.append("llama_cli")
    return {
        "available": not missing,
        "missing": missing,
        "model": model,
        "mmproj": mmproj,
        "llama_cli": cli,
        "min_available_gib": min_available_gib(),
        "timeout_s": timeout_s(),
        "max_frames": max_frames(),
        "max_tokens": max_tokens(),
    }


def memory_available_bytes():
    """系统可用内存（字节）；psutil 优先，失败用 Windows API，再失败 → None。"""
    try:
        import psutil  # type: ignore
        return int(psutil.virtual_memory().available)
    except Exception:
        pass
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes

            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", wintypes.DWORD),
                    ("dwMemoryLoad", wintypes.DWORD),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            st = MEMORYSTATUSEX()
            st.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
                return int(st.ullAvailPhys)
        except Exception:
            return None
    return None


def memory_gate():
    """→ (ok, available_gib or None, min_gib)。available 读不到 → 按不足处理（保守）。"""
    avail = memory_available_bytes()
    need = min_available_gib()
    if avail is None:
        return False, None, need
    return (avail / GIB) >= need, round(avail / GIB, 2), need


def memory_tier(avail_gib, need_gib):
    """内存档位：None/小于门槛 → "low"；[need, need+1.0) → "tight"；其余 → "normal"。

    默认门槛 6.0 GiB 时 tight 即 6.0 ≤ available < 7.0 GiB。
    """
    if avail_gib is None or need_gib is None or avail_gib < need_gib:
        return "low"
    if avail_gib < need_gib + 1.0:
        return "tight"
    return "normal"


# ---------------------------------------------------------------------------
# 侧耳过渡保护
# ---------------------------------------------------------------------------

def _ear_get(path, timeout=1.5):
    import urllib.request
    import urllib.error
    port = ear_client.ear_port()
    tok = ear_client.read_ear_token()
    headers = {"Accept": "application/json"}
    if tok:
        headers["X-Ear-Token"] = tok
    req = urllib.request.Request("http://127.0.0.1:%d%s" % (port, path), headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(262144)
        obj = json.loads(raw.decode("utf-8"))
        if not isinstance(obj, dict):
            return None, "bad_json"
        return obj, None
    except urllib.error.HTTPError as e:
        return None, "http_%s" % e.code
    except Exception as e:
        return None, type(e).__name__


def probe_ear_busy():
    """检查侧耳是否正在跑重任务（过渡期双保险）。

    返回 {"checked": bool, "busy": bool, "reasons": [..], "version": str|None, "detail": str}。
      * 侧耳离线（ERR_EAR_OFFLINE）→ checked=False, busy=False（不阻塞 VLM）；
      * 在线且 /pipeline|/live 都 inactive → busy=False；
      * 任一 active → busy=True，reasons 例如 "ear_pipeline_active:ask" / "ear_live_active"；
      * 在线但 /health 不满足（鉴权/版本/响应异常）或状态查询失败 → 保守 busy=True（无法确认空闲）。
    """
    health = ear_client.check_ear()
    if not health.get("ok") and health.get("code") == "ERR_EAR_OFFLINE":
        return {"checked": False, "busy": False, "reasons": [],
                "version": None, "detail": "ear_offline_skipped"}
    if not health.get("ok"):
        return {"checked": False, "busy": True,
                "reasons": ["ear_state_unknown:%s" % health.get("code")],
                "version": health.get("version"), "detail": "ear online but health check failed"}
    version = health.get("version")
    reasons = []
    # 未开双保险（测试用）
    if _env_off("SENSE_EAR_CHECK"):
        return {"checked": True, "busy": False, "reasons": [], "version": version, "detail": "ear_check_disabled"}
    pipeline, err1 = _ear_get("/pipeline")
    live, err2 = _ear_get("/live")
    if err1 or err2 or pipeline is None or live is None:
        return {"checked": True, "busy": True,
                "reasons": ["ear_state_unknown"] + (["pipeline:%s" % err1] if err1 else []) + (["live:%s" % err2] if err2 else []),
                "version": version, "detail": "cannot confirm ear idle"}
    p_active = pipeline.get("active") is True
    l_active = live.get("active") is True
    if p_active:
        reasons.append("ear_pipeline_active:%s" % (pipeline.get("op") or "unknown"))
    if l_active:
        reasons.append("ear_live_active")
    return {"checked": True, "busy": bool(reasons), "reasons": reasons,
            "version": version, "pipeline_active": p_active, "live_active": l_active}


# ---------------------------------------------------------------------------
# 时间轴 / 关键帧 / 提示词
# ---------------------------------------------------------------------------

def _num(value):
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        f = float(value)
    elif isinstance(value, str):
        try:
            f = float(value.strip())
        except ValueError:
            return None
    else:
        return None
    return f if math.isfinite(f) else None


def load_keyframes(media_id, t0, t1, data_dir=None, max_n=None):
    """读时间轴并选出与 [t0, t1] 重叠（关键帧为点 t）的关键帧。

    返回 (timeline, frames)；frames 元素 {"t": float, "path": 相对路径, "abs": 绝对路径, "why": str|None}。
    错误抛 VlmError：ERR_MEDIA_NOT_FOUND / ERR_BAD_TIMELINE / ERR_NO_KEYFRAMES / ERR_KEYFRAME_MISSING。
    """
    d = heavy_lock.default_data_dir() if data_dir is None else data_dir
    media_root = os.path.realpath(os.path.join(d, "media"))
    media_dir = os.path.realpath(os.path.join(media_root, media_id))
    if media_dir != media_root and not media_dir.startswith(media_root + os.sep):
        raise VlmError("媒体 id 不合法（不允许路径分隔符）", "ERR_BAD_ID")
    tl_path = os.path.join(media_dir, "sense_timeline.json")
    if not os.path.isfile(tl_path):
        raise VlmError("未找到媒体 %s 的公开时间轴 sense_timeline.json" % media_id, "ERR_MEDIA_NOT_FOUND")
    try:
        with open(tl_path, "r", encoding="utf-8") as f:
            timeline = json.load(f)
    except Exception as e:
        raise VlmError("读取时间轴失败：%s" % e, "ERR_BAD_TIMELINE")
    if not isinstance(timeline, dict):
        raise VlmError("时间轴格式不对：顶层需为 JSON 对象", "ERR_BAD_TIMELINE")
    visual = ((timeline.get("tracks") or {}).get("visual") or {}) if isinstance(timeline.get("tracks"), dict) else {}
    raw_list = visual.get("keyframes") if isinstance(visual, dict) else None
    if not isinstance(raw_list, list):
        raw_list = []
    picked = []
    for kf in raw_list:
        if not isinstance(kf, dict):
            continue
        t = _num(kf.get("t"))
        rel = kf.get("path")
        if t is None or not isinstance(rel, str) or not rel.strip():
            continue
        if t < t0 - 1e-9 or t > t1 + 1e-9:
            continue
        rel_clean = rel.strip().replace("\\", "/")
        abs_path = os.path.realpath(os.path.join(media_dir, rel_clean))
        if abs_path != media_dir and not abs_path.startswith(media_dir + os.sep):
            continue  # 越出 media 目录的路径不认
        why = kf.get("why") if isinstance(kf.get("why"), str) else None
        picked.append({"t": round(t, 3), "path": rel_clean, "abs": abs_path, "why": why})
    picked.sort(key=lambda x: x["t"])
    if not picked:
        raise VlmError("时间窗 [%.3f, %.3f] 内没有关键帧，无法深看" % (t0, t1), "ERR_NO_KEYFRAMES")
    # 同一文件去重（保留时间最早的一张）
    seen = set()
    uniq = []
    for kf in picked:
        if kf["abs"] in seen:
            continue
        seen.add(kf["abs"])
        uniq.append(kf)
    picked = uniq
    n = max_n if max_n else max_frames()
    n = max(1, int(n))
    if len(picked) <= n:
        chosen = picked
    else:
        # 均匀抽选 n 张覆盖整个窗口（含首尾）
        idx = sorted({int(round(i * (len(picked) - 1) / (n - 1))) for i in range(n)}) if n > 1 else [0]
        chosen = [picked[i] for i in idx]
    missing = [kf["path"] for kf in chosen if not os.path.isfile(kf["abs"])]
    if missing:
        raise VlmError("关键帧文件不存在：%s（相对 %s）" % ("、".join(missing), media_dir), "ERR_KEYFRAME_MISSING")
    return timeline, chosen


def build_prompt(t0, t1, question=None):
    """中文提示词（UTF-8 写入 -f 文件）。只描述可见场景/动作/物体，不下身份/情绪结论。"""
    lines = [
        "你是本地视觉描述模型。下面给出同一段视频中某个时间窗口（%.2fs 到 %.2fs）的关键帧，按时间顺序排列。" % (t0, t1),
        "请用中文回答：这个时间段画面里有什么、在做什么？",
        "只描述画面中可见的场景、动作和物体；不要推断人物身份，不要判断情绪，不要猜测画外信息；看不清就说看不清。",
    ]
    q = (question or "").strip() if isinstance(question, str) else ""
    if q:
        lines.append("用户的问题：" + q)
    return "\n".join(lines) + "\n"


def _ctx_for(frames, tight, prompt_text=None, out_cap=None):
    """按 prompt 长度 + 图像 token + 输出上限估算 ctx（1024 对齐；默认规则不变）。"""
    n = len(frames)
    if tight:
        base = 2048
    elif n <= 1:
        base = 4096
    elif n <= 3:
        base = 2048
    else:
        base = 4096
    if out_cap is None:
        return base
    img_tok = 512 * max(1, n) if (tight or n >= 2) else 512
    need = len(prompt_text or "") + img_tok + int(out_cap) + 128
    return max(base, ((need + 1023) // 1024) * 1024)


def build_command(paths, frames, prompt_file, ctx=None, tight=False, max_out=None):
    """构造 llama-cli 参数（不含可执行文件本身）。

    tight=True 时走紧内存档：单帧 + -c 2048 + --image-max-tokens 512（-n 保持 max_tokens()）。
    max_out：单次调用的输出 token 上限（0.3.1 判断卡复核逐条输出用；默认 max_tokens()）。
    """
    model = os.path.basename(paths["model"])
    n = len(frames)
    if ctx is None:
        if tight:
            ctx = 2048
        elif n <= 1:
            ctx = 4096
        elif n <= 3:
            ctx = 2048
        else:
            ctx = 4096
    out_cap = max_tokens() if max_out is None else int(max_out)
    cmd = [
        "-m", paths["model"],
        "--mmproj", paths["mmproj"],
        "-c", str(ctx),
        "-n", str(out_cap),
        "-ngl", "auto",
        "--temp", "0",
        "-st",
        "--no-display-prompt",
        "--no-warmup",
        "-f", prompt_file,
        "--image", ",".join(kf["abs"] for kf in frames),
    ]
    if tight or n >= 2:
        cmd.extend(["--image-max-tokens", "512"])
    return cmd


def _strip_cr(text):
    return text.replace("\r\n", "\n").replace("\r", "\n")


def parse_answer(stdout, prompt_text=None):
    """从 llama-cli stdout 抽出答案：去掉 banner、prompt 回显、尾部统计与 Exiting。"""
    out = _strip_cr(stdout or "")
    # 尾部统计 / 退出
    for marker in ("\n[ Prompt:", "\nExiting..."):
        idx = out.find(marker)
        if idx >= 0:
            out = out[:idx]
    # 回显：优先按完整提示词切
    start = -1
    rest_override = None
    if prompt_text:
        p = _strip_cr(prompt_text).strip()
        idx = out.rfind(p)
        if idx >= 0:
            start = idx + len(p)
        else:
            first = p.split("\n")[0].strip()
            if first:
                idx = out.rfind(first)
                if idx >= 0:
                    start = idx + len(first)
                    # 回显可能按行截断/换行：把紧随其后的提示词剩余行也剥掉
                    rest = out[start:]
                    lines = rest.split("\n")
                    tail = [ln for ln in p.split("\n")[1:] if ln.strip()]
                    j = 0
                    while j < len(lines) and lines[j].strip() == "":
                        j += 1
                    k = 0
                    while j < len(lines) and k < len(tail) and lines[j].strip() == tail[k].strip():
                        j += 1
                        k += 1
                    rest_override = "\n".join(lines[j:])
                    start = 0
    if start < 0:
        # 退化：最后一个 "> " 行之后（-f 回显）
        m = None
        for mm in re.finditer(r"(?m)^>\s?", out):
            m = mm
        if m is not None:
            line_end = out.find("\n", m.end())
            start = len(out) if line_end < 0 else line_end + 1
        else:
            lm = out.rfind("Loaded media from")
            if lm >= 0:
                line_end = out.find("\n", lm)
                start = len(out) if line_end < 0 else line_end + 1
            else:
                return ""  # 找不到任何答案锚点：不把 banner 当答案
    ans = rest_override if rest_override is not None else out[start:]
    # 去掉可能残留的 "> " 前缀
    ans = re.sub(r"^\s*>\s?", "", ans)
    return ans.strip()


def _decode(data):
    if isinstance(data, bytes):
        return data.decode("utf-8", errors="replace")
    return data or ""


def _run_cli(cmd, timeout):
    """跑 llama-cli，返回 (rc, stdout, stderr)；超时 → 抛 subprocess.TimeoutExpired（已 kill）。"""
    exe = cmd[0]
    args = [exe] + list(cmd[1:])
    kwargs = {}
    if os.name == "nt":
        try:
            kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW  # 不弹控制台
        except Exception:
            pass
    proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **kwargs)
    try:
        out, err = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            proc.kill()
        except Exception:
            pass
        try:
            proc.communicate(timeout=10)
        except Exception:
            pass
        raise
    return proc.returncode, _decode(out), _decode(err)


def _error_line(stdout):
    for line in _strip_cr(stdout or "").split("\n"):
        s = line.strip()
        if s.startswith("Error:") or "error:" in s[:20].lower():
            return s[:400]
    return None


def deep_look(media_id, t0, t1, question=None, data_dir=None, max_out=None):
    """按需深看一个时间窗口（同步阻塞，可能 8–20s）。成功返回 dict；失败抛 VlmError。

    max_out（0.3.1，可选）：输出 token 上限；给定时 ctx 会按 prompt 长度/帧数/输出上限
    自动放大到够用，并反映在 degraded.ctx 里。缺省行为与 0.3.0 完全一致。
    """
    t_start = time.time()
    if not isinstance(media_id, str) or not SAFE_ID.match(media_id.strip()):
        raise VlmError("媒体 id 不合法：需为以字母数字开头的安全标识（不允许路径分隔符）", "ERR_BAD_ID")
    media_id = media_id.strip()
    v0, v1 = _num(t0), _num(t1)
    if v0 is None or v1 is None:
        raise VlmError("t0 和 t1 需要是有限数字（单位：秒）", "ERR_BAD_RANGE")
    if v1 < v0:
        raise VlmError("区间不对：t1 必须 >= t0", "ERR_BAD_RANGE")
    if question is not None and not isinstance(question, str):
        raise VlmError("question 需要是字符串或省略", "ERR_BAD_QUESTION")
    q = question.strip() if isinstance(question, str) else ""
    if len(q) > 2000:
        raise VlmError("question 过长（最多 2000 字）", "ERR_BAD_QUESTION")
    if max_out is not None:
        if isinstance(max_out, bool) or not isinstance(max_out, int) or max_out < 1:
            raise VlmError("max_out 需要是正整数", "ERR_BAD_RANGE")
        max_out = min(max_out, 4096)
    data_dir = heavy_lock.default_data_dir() if data_dir is None else data_dir

    # 1) 内存门（启动前）：不足直接拒，不读时间轴、不启动子进程、不碰锁
    ok_mem, avail_gib, need_gib = memory_gate()
    if not ok_mem:
        raise VlmError(
            "可用内存不足：当前 %s GiB < 需要 ≥ %.1f GiB；不启动本地 VLM，请退回宿主 read_image 或稍后再试。"
            % ("未知" if avail_gib is None else ("%.2f" % avail_gib), need_gib),
            "ERR_MEMORY_LOW",
            extra={"available_gib": avail_gib, "min_available_gib": need_gib},
        )
    tier_pre = memory_tier(avail_gib, need_gib)

    # 2) 时间轴 + 关键帧（参数/素材错误不碰锁）；紧内存档只取 1 张（picked[0]）
    timeline, frames = load_keyframes(media_id, v0, v1, data_dir=data_dir,
                                      max_n=(1 if tier_pre == "tight" else None))

    # 3) 进程内互斥（非阻塞）
    if not _inflight.acquire(blocking=False):
        raise VlmError("本进程已有深看任务在跑（重模型串行），请稍后再试或退回宿主 read_image。",
                       "ERR_HEAVY_LOCK_BUSY")
    lease = None
    tmp_dir = None
    prompt_file = None
    try:
        # 4) 模型/二进制
        st = vlm_status()
        if not st["available"]:
            raise VlmError("本地 VLM 不可用：缺少 %s。" % "、".join(st["missing"]),
                           "ERR_VLM_UNAVAILABLE", extra={"missing": st["missing"]})
        paths = vlm_paths()

        # 5) 侧耳过渡保护
        ear = probe_ear_busy()
        if ear.get("busy"):
            raise VlmError(
                "侧耳正在运行重任务或状态无法确认（%s）；为免内存撞车，本次不启动 VLM，请稍后或退回宿主 read_image。"
                % "、".join(ear.get("reasons") or ["unknown"]),
                "ERR_EAR_BUSY", extra={"ear": ear},
            )

        # 6) 跨进程锁
        try:
            lease = heavy_lock.acquire(data_dir=data_dir, owner="our-sense", model="vlm",
                                       mem_mb=4600, ttl_s=60.0)
        except heavy_lock.HeavyLockBusy as e:
            raise VlmError(e.message, "ERR_HEAVY_LOCK_BUSY", extra={"holder": e.holder})

        # 拿到锁后再确认一次内存（等锁期间可能被别人吃掉）
        ok_mem2, avail_gib2, need_gib2 = memory_gate()
        if not ok_mem2:
            raise VlmError(
                "可用内存不足（持锁后复核）：当前 %s GiB < 需要 ≥ %.1f GiB；不启动本地 VLM。"
                % ("未知" if avail_gib2 is None else ("%.2f" % avail_gib2), need_gib2),
                "ERR_MEMORY_LOW",
                extra={"available_gib": avail_gib2, "min_available_gib": need_gib2},
            )
        tier = memory_tier(avail_gib2, need_gib2)
        tight = (tier == "tight")
        if tight and len(frames) > 1:
            # 等锁期间掉进紧内存档：重选关键帧，只保留 1 张（picked[0]）
            _, frames = load_keyframes(media_id, v0, v1, data_dir=data_dir, max_n=1)

        # 7) 提示词临时 UTF-8 文件 + 调 llama-cli
        tmp_dir = os.path.join(data_dir, "tmp")
        os.makedirs(tmp_dir, exist_ok=True)
        fd, prompt_file = tempfile.mkstemp(prefix="p4_vlm_prompt_", suffix=".txt", dir=tmp_dir)
        prompt_text = build_prompt(v0, v1, q)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(prompt_text)
        ctx_used = _ctx_for(frames, tight, prompt_text, max_out)
        cmd = [paths["llama_cli"]] + build_command(paths, frames, prompt_file, ctx=ctx_used,
                                                   tight=tight, max_out=max_out)
        try:
            rc, stdout, stderr = _run_cli(cmd, timeout_s())
        except subprocess.TimeoutExpired:
            raise VlmError("本地 VLM 推理超时（> %.0f 秒），已终止子进程并释放重模型锁。" % timeout_s(),
                           "ERR_VLM_TIMEOUT")
        except FileNotFoundError:
            raise VlmError("找不到 llama-cli：%s" % paths["llama_cli"], "ERR_VLM_UNAVAILABLE")
        except OSError as e:
            raise VlmError("启动 llama-cli 失败：%s" % e, "ERR_VLM_UNAVAILABLE")

        # 8) 退出码 / stdout Error:（超上下文时 rc 仍为 0）
        if rc != 0:
            tail = (stderr or stdout or "").strip()[-300:]
            raise VlmError("llama-cli 退出码 %s：%s" % (rc, tail), "ERR_VLM_RUN_FAILED")
        err_line = _error_line(stdout)
        if err_line:
            raise VlmError("llama-cli 报告错误（exit code 可能是 0，仍按失败处理）：%s" % err_line,
                           "ERR_VLM_INFERENCE")
        if "error:" in _strip_cr(stderr or "").lower():
            tail = (stderr or "").strip()[-300:]
            raise VlmError("llama-cli stderr 报告错误：%s" % tail, "ERR_VLM_INFERENCE")
        answer = parse_answer(stdout, prompt_text)
        if not answer:
            raise VlmError("本地 VLM 没有产出可解析的回答（stdout 为空或只有回显/统计）。", "ERR_VLM_EMPTY_ANSWER")

        elapsed_ms = round((time.time() - t_start) * 1000.0, 1)
        return {
            "ok": True,
            "id": media_id,
            "window": [round(v0, 3), round(v1, 3)],
            "model": os.path.basename(paths["model"]),
            "frames": [{"t": kf["t"], "path": kf["path"], "why": kf["why"]} for kf in frames],
            "answer": answer,
            "evidence_kind": "model_inference",
            "confidence": "low",
            "caveat": CAVEAT,
            "elapsed_ms": elapsed_ms,
            "memory_tier": tier,
            "degraded": ({"reason": "low_memory", "max_frames": 1, "ctx": ctx_used,
                          "image_max_tokens": 512, "available_gib": avail_gib2}
                         if tight else None),
        }
    finally:
        if prompt_file:
            try:
                os.remove(prompt_file)
            except OSError:
                pass
        if lease is not None:
            try:
                lease.release()
            except Exception:
                pass
        try:
            _inflight.release()
        except RuntimeError:
            pass


def release_if_stale(data_dir=None):
    """清理过期/僵尸锁（不动活锁）。"""
    return heavy_lock.release_stale(data_dir=data_dir)


__all__ = [
    "VlmError", "deep_look", "vlm_status", "vlm_paths", "probe_ear_busy",
    "load_keyframes", "build_prompt", "build_command", "parse_answer",
    "memory_gate", "memory_tier", "memory_available_bytes", "min_available_gib",
    "max_frames", "max_tokens", "is_running", "CAVEAT",
]
