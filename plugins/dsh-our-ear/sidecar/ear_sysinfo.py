# -*- coding: utf-8 -*-
"""ear_sysinfo.py - "侧耳" M4 系统开销快照 (ear-sidecar)

GET /system <- snapshot()
  - 惰性后台采样线程（~1s 周期），连续 >= 60s 无请求自停并终止常驻 PowerShell 采样器；线程安全
  - CPU: ctypes kernel32.GetSystemTimes 差分：busy = ((kernel+user) - idle) / (kernel+user) * 100
         （kernel 时间含 idle；取两次差值，0–100）
  - 内存: ctypes GlobalMemoryStatusEx（ullTotalPhys / ullAvailPhys）
  - GPU: 常驻 PowerShell（-EncodedCommand）跑 Get-Counter '\\GPU Engine(*)\\Utilization Percentage'
         + Win32_VideoController.Name；Python 端按 engtype_* 分组求和、取各类最大值、clamp 0–100。
         取不到 -> percent:null, source:"unavailable", note:原因（接口不失败）
  - 硬盘: shutil.disk_usage 收集固定盘 (GetDriveTypeW == DRIVE_FIXED) 的容量；
          IO = '\\PhysicalDisk(_Total)\\% Disk Time'（同一条常驻 PowerShell 输出），clamp 0–100；
          不可得 -> io_percent:null, source:"unavailable", note:原因
  - 首次请求会等最多 ~4s 让 CPU 基线与 GPU 首行就绪（此后走缓存，绝不每请求 spawn PowerShell）
"""
import atexit
import base64
import ctypes
import json
import os
import re
import shutil
import subprocess
import threading
import time

SAMPLE_S = 1.0
IDLE_STOP_S = 60.0
FIRST_WAIT_S = 4.5

_lock = threading.Lock()
_ctx = {"thread": None, "stop": None, "last_req": 0.0, "ps": None}
_state = {
    "cpu_percent": None,
    "mem": None,
    "gpu_percent": None,
    "gpu_source": "unavailable",
    "gpu_note": "",
    "adapter": None,
    "disk_io": None,
    "disk_source": "unavailable",
    "disk_note": "",
    "ps_first": False,
}

_PS_SCRIPT = r"""
$ErrorActionPreference = 'SilentlyContinue'
$parent = $null
try { $parent = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId } catch { }
$adapter = ''
try { $adapter = [string]((Get-CimInstance Win32_VideoController | Select-Object -First 1).Name) } catch { }
while ($true) {
  if ($parent) { $pp = Get-Process -Id $parent -ErrorAction SilentlyContinue; if (-not $pp) { break } }
  $g = @()
  try { $cs = (Get-Counter '\GPU Engine(*)\Utilization Percentage' -ErrorAction Stop).CounterSamples; foreach ($s in $cs) { $g += @{ i = [string]$s.InstanceName; v = [double]$s.CookedValue } } } catch { }
  $d = $null
  try { $d = [double](Get-Counter '\PhysicalDisk(_Total)\% Disk Time' -ErrorAction Stop).CounterSamples[0].CookedValue } catch { }
  $o = @{ adapter = $adapter; gpu = $g; disk = $d }
  [Console]::Out.WriteLine('EARSYS ' + (ConvertTo-Json -InputObject $o -Compress -Depth 4))
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds 800
}
"""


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


class _FILETIME(ctypes.Structure):
    _fields_ = [("dwLowDateTime", ctypes.c_ulong), ("dwHighDateTime", ctypes.c_ulong)]


def _mem_now():
    if os.name != "nt":
        return None
    try:
        st = _MEMSTATUS()
        st.dwLength = ctypes.sizeof(_MEMSTATUS)
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
            return None
        total = int(st.ullTotalPhys)
        avail = int(st.ullAvailPhys)
        if total <= 0:
            return None
        used = max(0, total - avail)
        g = 1024.0 ** 3
        return {"total_gb": round(total / g, 1), "available_gb": round(avail / g, 1),
                "used_gb": round(used / g, 1), "percent": round(100.0 * used / total, 1)}
    except Exception:
        return None


def _system_times():
    """-> (idle, kernel+user) 累计 100ns 单位；失败 None。"""
    if os.name != "nt":
        return None
    try:
        i, k, u = _FILETIME(), _FILETIME(), _FILETIME()
        if not ctypes.windll.kernel32.GetSystemTimes(ctypes.byref(i), ctypes.byref(k), ctypes.byref(u)):
            return None
        ft = lambda x: (int(x.dwHighDateTime) << 32) | int(x.dwLowDateTime)
        return (ft(i), ft(k) + ft(u))
    except Exception:
        return None


def _fixed_drives():
    if os.name != "nt":
        return []
    out = []
    try:
        k32 = ctypes.windll.kernel32
        k32.GetDriveTypeW.argtypes = [ctypes.c_wchar_p]
        k32.GetDriveTypeW.restype = ctypes.c_uint
        for c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":
            root = c + ":\\"
            try:
                if k32.GetDriveTypeW(root) == 3 and os.path.isdir(root):  # DRIVE_FIXED
                    out.append(c + ":")
            except Exception:
                continue
    except Exception:
        pass
    return out


def _disk_volumes():
    vols = []
    g = 1024.0 ** 3
    for d in _fixed_drives():
        try:
            u = shutil.disk_usage(d + "\\")
            total = int(u.total)
            used = int(u.used)
            if total <= 0:
                continue
            vols.append({"drive": d, "used_gb": round(used / g, 1), "total_gb": round(total / g, 1),
                         "percent": round(100.0 * used / total, 1)})
        except Exception:
            continue
    return vols


def _start_ps():
    if os.name != "nt":
        return None
    ps = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32",
                      "WindowsPowerShell", "v1.0", "powershell.exe")
    if not os.path.isfile(ps):
        ps = shutil.which("powershell") or ""
    if not ps:
        return None
    enc = base64.b64encode(_PS_SCRIPT.encode("utf-16-le")).decode("ascii")
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    return subprocess.Popen([ps, "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", enc],
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            creationflags=flags)


def _apply_ps(obj):
    if not isinstance(obj, dict):
        return
    adapter = obj.get("adapter")
    gpu = obj.get("gpu")
    disk = obj.get("disk")
    items = gpu if isinstance(gpu, list) else ([gpu] if isinstance(gpu, dict) else [])
    per_type = {}
    for it in items:
        if not isinstance(it, dict):
            continue
        inst = str(it.get("i") or it.get("InstanceName") or "")
        try:
            val = float(it.get("v", it.get("CookedValue", 0.0)) or 0.0)
        except Exception:
            continue
        m = re.search(r"engtype_([A-Za-z0-9]+)", inst)
        if not m:
            continue
        key = m.group(1).lower()
        per_type[key] = per_type.get(key, 0.0) + val
    try:
        dval = float(disk) if disk is not None else None
    except Exception:
        dval = None
    with _lock:
        _state["ps_first"] = True
        if isinstance(adapter, str) and adapter.strip():
            _state["adapter"] = adapter.strip()
        if per_type:
            _state["gpu_percent"] = max(0.0, min(100.0, max(per_type.values())))
            _state["gpu_source"] = "GPU Engine counters"
            _state["gpu_note"] = ""
        else:
            _state["gpu_percent"] = None
            _state["gpu_source"] = "unavailable"
            _state["gpu_note"] = "no GPU Engine counters returned (counter set missing / inaccessible)"
        if dval is not None:
            _state["disk_io"] = max(0.0, min(100.0, dval))
            _state["disk_source"] = "PhysicalDisk % Disk Time"
            _state["disk_note"] = ""
        else:
            _state["disk_io"] = None
            _state["disk_source"] = "unavailable"
            _state["disk_note"] = "PhysicalDisk(_Total)\\% Disk Time counter unavailable"


def _ps_reader(proc):
    err = None
    try:
        for line in iter(proc.stdout.readline, b""):
            if not line:
                break
            s = line.decode("utf-8", "replace").strip()
            if s.startswith("EARSYS "):
                try:
                    obj = json.loads(s[7:])
                except Exception:
                    continue
                _apply_ps(obj)
    except Exception as e:
        err = "%s: %s" % (type(e).__name__, e)
    finally:
        with _lock:
            _state["ps_first"] = True
            if _state["gpu_percent"] is None and not _state["gpu_note"]:
                _state["gpu_note"] = err or "PowerShell GPU counter sampler ended without data"
            if _state["disk_io"] is None and not _state["disk_note"]:
                _state["disk_note"] = err or "PowerShell disk counter sampler ended without data"


def _idle_expired():
    with _lock:
        return (time.time() - _ctx["last_req"]) > IDLE_STOP_S


def _sampler_loop(stop_evt):
    ps_proc = None
    try:
        try:
            ps_proc = _start_ps()
            with _lock:
                _ctx["ps"] = ps_proc
            if ps_proc is not None:
                threading.Thread(target=_ps_reader, args=(ps_proc,), daemon=True,
                                 name="ear-sysinfo-ps").start()
            else:
                with _lock:
                    _state["ps_first"] = True
                    _state["gpu_note"] = "powershell not found; GPU counters unavailable"
                    _state["disk_note"] = "powershell not found; disk IO counter unavailable"
        except Exception as e:
            with _lock:
                _state["ps_first"] = True
                _state["gpu_note"] = "PowerShell sampler failed to start: %s: %s" % (type(e).__name__, e)
                _state["disk_note"] = _state["gpu_note"]
        last = _system_times()
        if last is None:
            with _lock:
                _state["cpu_percent"] = 0.0
        while not stop_evt.is_set():
            # ~1s 周期，期间每 0.1s 检查 idle / stop
            for _ in range(10):
                if stop_evt.wait(0.1):
                    break
                if _idle_expired():
                    stop_evt.set()
                    break
            if stop_evt.is_set():
                break
            cur = _system_times()
            if cur is not None and last is not None:
                di = cur[0] - last[0]
                dt = cur[1] - last[1]
                last = cur
                if dt > 0:
                    pct = 100.0 * (dt - di) / dt
                    with _lock:
                        _state["cpu_percent"] = max(0.0, min(100.0, pct))
            memv = _mem_now()
            with _lock:
                if memv is not None:
                    _state["mem"] = memv
    finally:
        try:
            if ps_proc is not None and ps_proc.poll() is None:
                ps_proc.terminate()
        except Exception:
            pass
        with _lock:
            if _ctx.get("stop") is stop_evt:
                _ctx["thread"] = None
                _ctx["stop"] = None
                _ctx["ps"] = None
                _state["cpu_percent"] = None
                _state["ps_first"] = False


def _start_locked():
    t = _ctx.get("thread")
    if t is not None and t.is_alive():
        return
    stop = threading.Event()
    _ctx["stop"] = stop
    _ctx["ps"] = None
    _state["cpu_percent"] = None
    _state["ps_first"] = False
    t = threading.Thread(target=_sampler_loop, args=(stop,), daemon=True, name="ear-sysinfo")
    _ctx["thread"] = t
    t.start()


def _build_snapshot():
    with _lock:
        cpu = _state["cpu_percent"]
        mem = _state["mem"]
        gpu = _state["gpu_percent"]
        gpu_source = _state["gpu_source"]
        gpu_note = _state["gpu_note"]
        adapter = _state["adapter"]
        disk_io = _state["disk_io"]
        disk_source = _state["disk_source"]
        disk_note = _state["disk_note"]
    cpu_obj = {"percent": round(max(0.0, min(100.0, cpu)), 1) if cpu is not None else 0.0,
               "cores": os.cpu_count() or 0, "source": "GetSystemTimes"}
    if cpu is None:
        cpu_obj["note"] = "warming up: initial GetSystemTimes/GlobalMemoryStatusEx baseline not ready"
    mem_obj = mem or {"total_gb": 0.0, "available_gb": 0.0, "used_gb": 0.0, "percent": 0.0}
    gpu_obj = {"percent": round(max(0.0, min(100.0, gpu)), 1) if gpu is not None else None,
               "adapter": adapter, "source": gpu_source, "note": gpu_note}
    disk_obj = {"volumes": _disk_volumes(),
                "io_percent": round(max(0.0, min(100.0, disk_io)), 1) if disk_io is not None else None,
                "source": disk_source, "note": disk_note}
    return {"ok": True, "ts": time.time(), "cpu": cpu_obj, "memory": mem_obj, "gpu": gpu_obj, "disk": disk_obj}


def snapshot():
    """GET /system 响应体（会按需启动/刷新后台采样线程，并等待首请求就绪）。"""
    deadline = time.time() + FIRST_WAIT_S
    with _lock:
        _ctx["last_req"] = time.time()
        _start_locked()
    while time.time() < deadline:
        with _lock:
            _ctx["last_req"] = time.time()
            ready = (_state["cpu_percent"] is not None) and bool(_state["ps_first"])
        if ready:
            break
        time.sleep(0.05)
    return _build_snapshot()


def _shutdown():
    with _lock:
        stop = _ctx.get("stop")
        ps = _ctx.get("ps")
    if stop is not None:
        stop.set()
    if ps is not None:
        try:
            if ps.poll() is None:
                ps.terminate()
        except Exception:
            pass


atexit.register(_shutdown)
