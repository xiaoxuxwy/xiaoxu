# -*- coding: utf-8 -*-
"""ear_limits.py - "侧耳" M6 资源限制 / 内存预算闸门 (ear-sidecar)

data/limits.json（原子写；缺省默认值）:
  {"max_background_mb": 4096, "max_total_mem_percent": 50}
语义:
  effective_limit_mb = min(max_background_mb, total_phys_mem_mb × max_total_mem_percent%)
  是「加载前预算闸门」——不是 OS 硬限制（不 cgroup、不杀进程）。
  /ask 的 LLM 准入前、/live/start 加载 zipformer 前:
      remaining_budget = effective_limit_mb - current_rss_mb（每次闸门检查现测）
      /ask：CPU 预计峰值 ≈ 1500 MB；Vulkan ≈ 2200 MB（m2-build 实测：CPU 1.44GB / Vulkan 2.15GB 进程峰值）
      /live：zipformer 加载+解码预计增量 ≈ LIVE_PEAK_MB（实测后填）
  剩余不够 CPU 峰值 -> BUDGET_EXCEEDED；够 CPU 不够 Vulkan -> 只能 CPU；原物理内存规则（≥3GiB Vulkan / ≥2GiB CPU）保留，两者取严。

API:
  load() / save(cfg) / snapshot() / set_limits(bg, pct)（校验，非法 raise ValueError）
  total_mem_mb()（GlobalMemoryStatusEx.ullTotalPhys）、current_rss_mb()（GetProcessMemoryInfo.WorkingSetSize）
  budget_left_mb() -> effective - rss（取不到 rss/total 时 None）
"""
import ctypes
import json
import os
import secrets
import threading

import ear_paths as P

DEFAULTS = {"max_background_mb": 4096, "max_total_mem_percent": 50}
MIN_BG_MB, MAX_BG_MB = 256, 65536
MIN_PCT, MAX_PCT = 5, 90
MB = 1024.0 * 1024.0

# 预计峰值（加载前闸门用）
CPU_PEAK_MB = 1500      # MiDashengLM 0.6B Q4 走 CPU：m2-build 实测进程峰值 1444.6 MB
VULKAN_PEAK_MB = 2200   # 走 Vulkan：m2-build 实测进程峰值 2152.5 MB
# streaming zipformer zh-int8 加载+解码的内存增量：本机实测 loading +252 MB / 解码后 +260 MB（进程 WorkingSet 18→278 MB），
# 保守取 400 MB 作预算阈值（不是精确预测；见 notes）
LIVE_PEAK_MB = 400

_lock = threading.Lock()


def limits_path():
    return P.limits_file()


def _valid_cfg(obj):
    if not isinstance(obj, dict):
        return None
    bg = obj.get("max_background_mb")
    pct = obj.get("max_total_mem_percent")
    if isinstance(bg, bool) or not isinstance(bg, int):
        return None
    if bg < MIN_BG_MB or bg > MAX_BG_MB:
        return None
    if isinstance(pct, bool) or not isinstance(pct, (int, float)):
        return None
    if not (MIN_PCT <= pct <= MAX_PCT):
        return None
    return {"max_background_mb": int(bg), "max_total_mem_percent": pct}


def load():
    """读 limits.json；缺文件 / 读坏 / 非法内容 -> 默认值。"""
    try:
        with open(limits_path(), "r", encoding="utf-8") as f:
            obj = json.load(f)
    except Exception:
        return dict(DEFAULTS)
    cfg = _valid_cfg(obj)
    return cfg if cfg is not None else dict(DEFAULTS)


def save(cfg):
    """原子写 limits.json。"""
    p = limits_path()
    os.makedirs(os.path.dirname(p), exist_ok=True)
    payload = json.dumps({"max_background_mb": int(cfg["max_background_mb"]),
                          "max_total_mem_percent": cfg["max_total_mem_percent"]}, ensure_ascii=False)
    with _lock:
        tmp = p + ".tmp-%d-%s" % (os.getpid(), secrets.token_hex(3))
        try:
            with open(tmp, "w", encoding="utf-8", newline="\n") as f:
                f.write(payload)
                f.flush()
                try:
                    os.fsync(f.fileno())
                except Exception:
                    pass
            os.replace(tmp, p)
        finally:
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except OSError:
                pass


class _MEMSTATUS(ctypes.Structure):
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


class _PMC(ctypes.Structure):
    _fields_ = [
        ("cb", ctypes.c_ulong),
        ("PageFaultCount", ctypes.c_ulong),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]


def total_mem_mb():
    """物理内存总量（MB）；取不到 -> None。"""
    if os.name == "nt":
        try:
            st = _MEMSTATUS()
            st.dwLength = ctypes.sizeof(_MEMSTATUS)
            if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
                return None
            total = int(st.ullTotalPhys)
            return (total / MB) if total > 0 else None
        except Exception:
            return None
    try:
        with open("/proc/meminfo", "r") as f:
            for line in f:
                if line.startswith("MemTotal:"):
                    return int(line.split()[1]) / 1024.0
    except Exception:
        pass
    return None


def current_rss_mb():
    """本进程 WorkingSet（MB）；取不到 -> None。"""
    if os.name == "nt":
        try:
            pmc = _PMC()
            pmc.cb = ctypes.sizeof(_PMC)
            k32 = ctypes.windll.kernel32
            k32.GetCurrentProcess.restype = ctypes.c_void_p
            h = k32.GetCurrentProcess()
            fn = ctypes.windll.psapi.GetProcessMemoryInfo
            fn.argtypes = [ctypes.c_void_p, ctypes.POINTER(_PMC), ctypes.c_ulong]
            fn.restype = ctypes.c_int
            if not fn(h, ctypes.byref(pmc), ctypes.sizeof(_PMC)):
                return None
            return float(pmc.WorkingSetSize) / MB
        except Exception:
            return None
    try:
        with open("/proc/self/status", "r") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) / 1024.0
    except Exception:
        pass
    return None


def effective_limit_mb(cfg=None, total=None):
    """effective_limit_mb = min(max_background_mb, total_phys_mem_mb × max_total_mem_percent%)。"""
    cfg = load() if cfg is None else cfg
    total = total_mem_mb() if total is None else total
    bg = float(cfg["max_background_mb"])
    if total is None or total <= 0:
        return bg
    pct_part = float(total) * float(cfg["max_total_mem_percent"]) / 100.0
    return min(bg, pct_part)


def snapshot():
    """GET /limits 响应体。"""
    cfg = load()
    total = total_mem_mb()
    rss = current_rss_mb()
    eff = effective_limit_mb(cfg, total)
    notes = []
    if total is None or total <= 0:
        notes.append("total physical memory unavailable (GlobalMemoryStatusEx failed)")
    if rss is None:
        notes.append("current RSS unavailable (GetProcessMemoryInfo failed)")
    if not notes:
        notes.append("加载前预算闸门：深听预计占用 CPU≈%d MB / Vulkan≈%d MB，实时听≈%d MB；不够就先拦下，不会强行结束正在运行的程序"
                     % (CPU_PEAK_MB, VULKAN_PEAK_MB, LIVE_PEAK_MB))
    return {
        "ok": True,
        "max_background_mb": int(cfg["max_background_mb"]),
        "max_total_mem_percent": cfg["max_total_mem_percent"],
        "total_mem_mb": round(total, 1) if total is not None else None,
        "effective_limit_mb": round(float(eff), 1) if eff is not None else None,
        "current_rss_mb": round(rss, 1) if rss is not None else None,
        "note": "; ".join(notes),
    }


def validate_and_set(max_background_mb, max_total_mem_percent):
    """校验并保存；非法 -> ValueError（调用方转 400）；返回 snapshot()。"""
    if isinstance(max_background_mb, bool) or not isinstance(max_background_mb, int):
        raise ValueError("max_background_mb 必须是整数（MB），范围 256–65536")
    if max_background_mb < MIN_BG_MB or max_background_mb > MAX_BG_MB:
        raise ValueError("max_background_mb 超出范围：256–65536（MB），收到 %r" % (max_background_mb,))
    if isinstance(max_total_mem_percent, bool) or not isinstance(max_total_mem_percent, (int, float)):
        raise ValueError("max_total_mem_percent 必须是数字（%），范围 5–90")
    if not (MIN_PCT <= max_total_mem_percent <= MAX_PCT):
        raise ValueError("max_total_mem_percent 超出范围：5–90，收到 %r" % (max_total_mem_percent,))
    pct = int(max_total_mem_percent) if float(max_total_mem_percent).is_integer() else round(float(max_total_mem_percent), 2)
    save({"max_background_mb": int(max_background_mb), "max_total_mem_percent": pct})
    return snapshot()


def budget_left_mb():
    """剩余预算 = effective_limit_mb − current_rss_mb（每次现测）；取不到 rss/total -> None。"""
    cfg = load()
    total = total_mem_mb()
    rss = current_rss_mb()
    if rss is None:
        return None
    eff = effective_limit_mb(cfg, total)
    if eff is None:
        return None
    return round(float(eff) - float(rss), 1)
