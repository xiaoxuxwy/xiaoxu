# -*- coding: utf-8 -*-
"""heavy_lock.py - 跨进程重模型文件租约锁（方案 §7.2）

一把锁：<data>/locks/heavy_model.lock（默认 data = env SENSE_DATA_DIR 或 <pkg>/data）。
字段：{pid, owner, model, mem_mb, started_at, heartbeat_at, ttl_s, lease_id}

语义：
  * 抢锁 O_CREAT|O_EXCL 原子创建；已存在则读旧记录判断：
      - 旧 pid 不存活 → 僵尸锁，可安全回收；
      - heartbeat_at（缺则 started_at）距现在超过 ttl_s → 过期，可回收；
      - 记录损坏但文件刚写入（< 5s）→ 视为「正在写」，按持有处理（busy）；
      - 其余 → 有人持有 → HeavyLockBusy（code=ERR_HEAVY_LOCK_BUSY）。
  * 回收过期/僵尸锁时先拿 <lock>.reclaim 互斥标记（O_EXCL），再复核一次，
    避免两个进程同时回收互相踩。
  * Lease 持有期间后台线程按 ttl_s/3 续心跳（写临时文件 + os.replace 原子替换）；
    release() 只在锁内 lease_id 仍是自己时才删除，绝不删别人的活锁。
  * release_stale() 只清理已判定为 stale 的锁；release_owned(pid) 只按 pid（可加 model）
    清理本进程的锁；都不会碰别的进程的活锁。

本模块不依赖 psutil（缺失时用 ctypes 查 Windows 进程存活）；不打印任何敏感信息。
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
import uuid
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
PKG_ROOT = os.path.dirname(HERE)
LOCK_NAME = "heavy_model.lock"
DEFAULT_TTL_S = 60.0
CORRUPT_GRACE_S = 5.0
RECLAIM_STALE_S = 10.0


class HeavyLockError(Exception):
    def __init__(self, message, code="ERR_HEAVY_LOCK"):
        super().__init__(message)
        self.message = message
        self.code = code


class HeavyLockBusy(HeavyLockError):
    def __init__(self, message, holder=None):
        super().__init__(message, "ERR_HEAVY_LOCK_BUSY")
        self.holder = holder


def default_data_dir():
    v = os.environ.get("SENSE_DATA_DIR", "").strip()
    if v:
        return os.path.normpath(os.path.abspath(v))
    return os.path.join(PKG_ROOT, "data")


def lock_path(data_dir=None):
    d = data_dir if data_dir else default_data_dir()
    return os.path.join(d, "locks", LOCK_NAME)


def _now():
    return time.time()


def _iso(ts):
    try:
        return datetime.fromtimestamp(float(ts)).astimezone().isoformat(timespec="milliseconds")
    except Exception:
        return None


def _parse_ts(value):
    """ISO 字符串或 epoch 数字 → epoch 秒；解析不了 → None。"""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    s = str(value).strip()
    if not s:
        return None
    try:
        return float(s)
    except ValueError:
        pass
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            return dt.timestamp()
        return dt.timestamp()
    except Exception:
        return None


def pid_alive(pid):
    """pid 是否存活。Windows 用 psutil（有则用）或 ctypes OpenProcess；POSIX 用 os.kill(pid, 0)。

    注意：不调用 os.kill(pid, 0) 在 Windows 上（会 TerminateProcess 误杀）。PID 复用是已知边界。
    """
    try:
        p = int(pid)
    except Exception:
        return False
    if p <= 0:
        return False
    if p == os.getpid():
        return True
    try:
        import psutil  # type: ignore
        try:
            proc = psutil.Process(p)
            return proc.is_running() and proc.status() != psutil.STATUS_ZOMBIE
        except Exception:
            return False
    except Exception:
        pass
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            STILL_ACTIVE = 259
            k32 = ctypes.windll.kernel32
            k32.OpenProcess.restype = wintypes.HANDLE
            k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            h = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, p)
            if not h:
                # 进程不存在，或权限不足（系统进程）；权限不足按存活处理更保守
                return ctypes.GetLastError() == 5
            try:
                code = wintypes.DWORD(0)
                if not k32.GetExitCodeProcess(h, ctypes.byref(code)):
                    return True
                return code.value == STILL_ACTIVE
            finally:
                k32.CloseHandle(h)
        except Exception:
            return False
    try:
        os.kill(p, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def read_lease(path=None):
    """读锁文件 → dict 或 None（不存在/读不了）。"""
    pth = path or lock_path()
    try:
        with open(pth, "r", encoding="utf-8") as f:
            obj = json.load(f)
        return obj if isinstance(obj, dict) else {"_raw": obj}
    except FileNotFoundError:
        return None
    except Exception:
        return {"_corrupt": True}


def _lease_age_s(record, now=None):
    now = _now() if now is None else now
    hb = _parse_ts(record.get("heartbeat_at"))
    if hb is None:
        hb = _parse_ts(record.get("started_at"))
    if hb is None:
        return None
    return max(0.0, now - hb)


def classify(record, now=None, path=None):
    """判定记录状态 → (state, reason, remaining_s)。

    state: "held" | "stale"；record 为 None 由调用方处理为"free"。
    """
    now = _now() if now is None else now
    if record is None:
        return "free", "missing", 0.0
    if record.get("_corrupt"):
        try:
            age = now - os.path.getmtime(path or lock_path())
        except Exception:
            age = CORRUPT_GRACE_S + 1
        if age < CORRUPT_GRACE_S:
            return "held", "corrupt_recent_write", max(0.0, CORRUPT_GRACE_S - age)
        return "stale", "corrupt", 0.0
    try:
        ttl = float(record.get("ttl_s") or DEFAULT_TTL_S)
    except Exception:
        ttl = DEFAULT_TTL_S
    if ttl <= 0:
        ttl = DEFAULT_TTL_S
    age = _lease_age_s(record, now)
    pid = record.get("pid")
    alive = pid_alive(pid)
    if not alive:
        return "stale", "pid_dead", 0.0
    if age is None:
        return "stale", "no_timestamp", 0.0
    if age > ttl:
        return "stale", "ttl_expired", 0.0
    return "held", "alive", max(0.0, ttl - age)


def _holder_summary(record, state, reason, remaining_s):
    rec = record if isinstance(record, dict) else {}
    return {
        "state": state,
        "reason": reason,
        "pid": rec.get("pid"),
        "owner": rec.get("owner"),
        "model": rec.get("model"),
        "mem_mb": rec.get("mem_mb"),
        "started_at": rec.get("started_at"),
        "heartbeat_at": rec.get("heartbeat_at"),
        "ttl_s": rec.get("ttl_s"),
        "remaining_s": round(float(remaining_s), 1),
    }


def inspect_lock(data_dir=None, path=None, now=None):
    """只读查看锁状态 → {path, exists, held, state, reason, remaining_s, holder}。"""
    pth = path or lock_path(data_dir)
    if not os.path.exists(pth):
        return {"path": pth, "exists": False, "held": False, "state": "free",
                "reason": "missing", "remaining_s": 0.0, "holder": None}
    rec = read_lease(pth)
    state, reason, remaining = classify(rec, now=now, path=pth)
    return {"path": pth, "exists": True, "held": state == "held", "state": state,
            "reason": reason, "remaining_s": round(remaining, 1),
            "holder": _holder_summary(rec, state, reason, remaining)}


def _try_create(pth, record):
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    try:
        fd = os.open(pth, flags, 0o600)
    except FileExistsError:
        return False
    try:
        data = json.dumps(record, ensure_ascii=False).encode("utf-8")
        os.write(fd, data)
        try:
            os.fsync(fd)
        except OSError:
            pass
    finally:
        os.close(fd)
    return True


def _atomic_write(pth, record):
    tmp = "%s.%s.tmp" % (pth, uuid.uuid4().hex[:8])
    data = json.dumps(record, ensure_ascii=False).encode("utf-8")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, data)
        try:
            os.fsync(fd)
        except OSError:
            pass
    finally:
        os.close(fd)
    os.replace(tmp, pth)


class _ReclaimGuard:
    """回收互斥标记：<lock>.reclaim（O_EXCL）。"""

    def __init__(self, pth):
        self.marker = pth + ".reclaim"
        self.held = False

    def __enter__(self):
        os.makedirs(os.path.dirname(self.marker), exist_ok=True)
        try:
            fd = os.open(self.marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                os.write(fd, str(os.getpid()).encode("ascii"))
            finally:
                os.close(fd)
            self.held = True
            return self
        except FileExistsError:
            # 回收者自己崩了留下的旧标记 → 超时后可清；否则视为并发回收中
            try:
                age = _now() - os.path.getmtime(self.marker)
            except OSError:
                age = RECLAIM_STALE_S + 1
            if age > RECLAIM_STALE_S:
                try:
                    os.remove(self.marker)
                except OSError:
                    pass
                try:
                    fd = os.open(self.marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                    os.close(fd)
                    self.held = True
                    return self
                except OSError:
                    pass
            raise HeavyLockBusy("重模型锁正在被另一个进程回收/持有，稍后再试。", holder=None)

    def __exit__(self, exc_type, exc, tb):
        if self.held:
            try:
                os.remove(self.marker)
            except OSError:
                pass
        return False


def _reclaim_if_stale(data_dir=None, path=None, now=None):
    """若锁已 stale 则安全回收；返回 (reclaimed: bool, holder_summary or None)。"""
    pth = path or lock_path(data_dir)
    rec = read_lease(pth)
    state, reason, remaining = classify(rec, now=now, path=pth)
    if state != "stale":
        return False, _holder_summary(rec, state, reason, remaining) if rec else None
    try:
        with _ReclaimGuard(pth):
            rec2 = read_lease(pth)
            if rec2 is None:
                return False, None
            st2, rs2, rem2 = classify(rec2, now=_now(), path=pth)
            if st2 != "stale":
                return False, _holder_summary(rec2, st2, rs2, rem2)
            try:
                os.remove(pth)
                return True, _holder_summary(rec2, st2, rs2, rem2)
            except FileNotFoundError:
                return False, None
    except HeavyLockBusy:
        raise


class Lease:
    """一次持锁。用 `with acquire(...) as lease:` 或手动 release()。"""

    def __init__(self, path, record, heartbeat_enabled=True):
        self.path = path
        self.record = dict(record)
        self.lease_id = record.get("lease_id")
        self.heartbeat_enabled = heartbeat_enabled
        self._stop = threading.Event()
        self._thread = None
        self._released = False
        self._lock = threading.Lock()
        if heartbeat_enabled:
            self._start_heartbeat()

    def _start_heartbeat(self):
        try:
            ttl = float(self.record.get("ttl_s") or DEFAULT_TTL_S)
        except Exception:
            ttl = DEFAULT_TTL_S
        interval = max(0.15, min(ttl / 4.0, 10.0))

        def _beat():
            while not self._stop.wait(interval):
                try:
                    if not self.heartbeat():
                        break
                except Exception:
                    break

        self._thread = threading.Thread(target=_beat, name="heavy-lock-heartbeat", daemon=True)
        self._thread.start()

    def is_held(self):
        if self._released:
            return False
        rec = read_lease(self.path)
        return isinstance(rec, dict) and rec.get("lease_id") == self.lease_id

    def heartbeat(self):
        with self._lock:
            if self._released:
                return False
            rec = read_lease(self.path)
            if not isinstance(rec, dict) or rec.get("lease_id") != self.lease_id:
                return False
            rec["heartbeat_at"] = _iso(_now())
            _atomic_write(self.path, rec)
            self.record["heartbeat_at"] = rec["heartbeat_at"]
            return True

    def release(self):
        """只删自己的锁（lease_id 匹配）；幂等。返回是否删除。"""
        with self._lock:
            if self._released:
                return False
            self._released = True
            self._stop.set()
            rec = read_lease(self.path)
            if isinstance(rec, dict) and rec.get("lease_id") == self.lease_id:
                try:
                    os.remove(self.path)
                    return True
                except FileNotFoundError:
                    return False
                except OSError:
                    return False
            return False

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.release()
        return False

    def __del__(self):
        try:
            if not self._released:
                self._stop.set()
        except Exception:
            pass


def acquire(data_dir=None, owner="our-sense", model="vlm", mem_mb=4600,
            ttl_s=DEFAULT_TTL_S, path=None, heartbeat=True):
    """抢重型模型锁；成功返回 Lease，抢不到抛 HeavyLockBusy（code=ERR_HEAVY_LOCK_BUSY）。"""
    pth = path or lock_path(data_dir)
    os.makedirs(os.path.dirname(pth), exist_ok=True)
    owner = str(owner or "our-sense")
    model = str(model or "vlm")
    try:
        ttl = float(ttl_s)
    except Exception:
        ttl = DEFAULT_TTL_S
    if ttl <= 0:
        ttl = DEFAULT_TTL_S
    for _attempt in range(3):
        now = _now()
        rec = {
            "pid": os.getpid(),
            "owner": owner,
            "model": model,
            "mem_mb": int(mem_mb) if isinstance(mem_mb, (int, float)) else 0,
            "started_at": _iso(now),
            "heartbeat_at": _iso(now),
            "ttl_s": ttl,
            "lease_id": uuid.uuid4().hex,
        }
        if _try_create(pth, rec):
            return Lease(pth, rec, heartbeat_enabled=heartbeat)
        old = read_lease(pth)
        state, reason, remaining = classify(old, now=now, path=pth)
        if state == "held":
            hd = _holder_summary(old, state, reason, remaining)
            raise HeavyLockBusy(
                "重模型锁被占用：owner=%s pid=%s model=%s（%s，剩余 %.1fs）；请等它结束或退回轻量取证 / 宿主 read_image。"
                % (hd.get("owner"), hd.get("pid"), hd.get("model"), reason, remaining),
                holder=hd,
            )
        # stale → 安全回收后再抢
        _reclaim_if_stale(data_dir=None, path=pth, now=now)
    raise HeavyLockBusy("重模型锁竞争激烈，未能抢到，请稍后重试。", holder=None)


def release_stale(data_dir=None, path=None):
    """只清理 stale（僵尸/过期/坏记录）锁；返回被清理记录的摘要列表。"""
    pth = path or lock_path(data_dir)
    rec = read_lease(pth)
    if rec is None:
        return []
    state, reason, _ = classify(rec, now=_now(), path=pth)
    if state != "stale":
        return []
    out = []
    with _ReclaimGuard(pth) as guard:
        if not guard.held:
            return []
        rec2 = read_lease(pth)
        if rec2 is None:
            return []
        st2, rs2, _ = classify(rec2, now=_now(), path=pth)
        if st2 != "stale":
            return []
        try:
            os.remove(pth)
        except FileNotFoundError:
            return []
        out.append({
            "path": pth, "reason": "stale", "why": rs2,
            "owner": (rec2 or {}).get("owner"), "pid": (rec2 or {}).get("pid"),
            "model": (rec2 or {}).get("model"),
        })
    return out


def release_owned(pid=None, model=None, data_dir=None, path=None):
    """释放属于指定 pid（默认本进程）的锁；model 给定时还需 model 相等。

    绝不删别的进程的锁；如果锁已 stale 也可被清理（reason="stale"）。
    返回被释放记录的摘要列表。
    """
    pth = path or lock_path(data_dir)
    target_pid = os.getpid() if pid is None else pid
    rec = read_lease(pth)
    if rec is None:
        return []
    state, reason, _ = classify(rec, now=_now(), path=pth)
    rec_pid = rec.get("pid")
    rec_model = rec.get("model")
    is_own = rec_pid == target_pid and (model is None or rec_model == model)
    if not is_own:
        # 只删自己的锁；过期/僵尸锁由 release_stale() 单独清理（/release 分开报告）
        return []
    with _ReclaimGuard(pth) as guard:
        if not guard.held:
            return []
        rec2 = read_lease(pth)
        if rec2 is None:
            return []
        own2 = rec2.get("pid") == target_pid and (model is None or rec2.get("model") == model)
        if not own2:
            return []
        try:
            os.remove(pth)
        except FileNotFoundError:
            return []
        return [{
            "path": pth, "reason": "owned", "why": "pid_match",
            "owner": rec2.get("owner"), "pid": rec2.get("pid"), "model": rec2.get("model"),
        }]


__all__ = [
    "HeavyLockError", "HeavyLockBusy", "Lease", "acquire", "inspect_lock",
    "release_owned", "release_stale", "lock_path", "default_data_dir",
    "read_lease", "classify", "pid_alive", "DEFAULT_TTL_S", "LOCK_NAME",
]
