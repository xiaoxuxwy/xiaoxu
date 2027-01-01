# -*- coding: utf-8 -*-
"""ear_switch.py - "侧耳" M5 插件总开关 (ear-sidecar)

持久化: <EAR_DATA_DIR 或 tools\\our-ear\\data>\\switch.json  {"enabled": true|false}
  - 缺文件 -> 默认 enabled=true；文件损坏/内容非法 -> 也按 true（不把插件永久关死）
  - 原子写：同目录临时文件 -> flush + fsync -> os.replace（Windows 上同卷原子替换）
  - 每次读取直接读文件（小文件），多线程安全由 _lock 保护写

语义（由 ear_core / ear_server 落实）:
  - GET  /switch -> {"ok":true,"enabled":bool}
  - POST /switch {"enabled":bool} -> {"ok":true,"enabled":bool}；非 bool -> 400
  - 关闭时：正在跑的实时听被 stop 释放；之后的新 /analyze /ask /fetch /live/start 在入口被拦，
    返回 HTTP 200 {"ok":false,"code":"PLUGIN_DISABLED","error":"侧耳已关闭（后台设置 → 总开关）"}；
    在途 /ask 不杀；只读/监控端点（/health /models /system /pipeline /window /frames /media /file /live GET）照常；
  - 开启后恢复。
"""
import json
import os
import secrets
import sys
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import ear_paths as P  # noqa: E402

_lock = threading.Lock()


def data_dir():
    return P.data_dir()


def switch_path():
    return P.switch_file()


def enabled():
    """当前总开关状态。缺文件 / 读不了 / 内容非法 -> True（默认开）。"""
    p = switch_path()
    try:
        with open(p, "r", encoding="utf-8") as f:
            obj = json.load(f)
    except FileNotFoundError:
        return True
    except Exception:
        return True
    if isinstance(obj, dict) and isinstance(obj.get("enabled"), bool):
        return obj["enabled"]
    return True


def set_enabled(value):
    """持久化开关值（原子写）。value 必须是 bool（调用方已校验）。返回回读后的值。"""
    if not isinstance(value, bool):
        raise ValueError("enabled must be a boolean")
    p = switch_path()
    d = os.path.dirname(p)
    os.makedirs(d, exist_ok=True)
    payload = json.dumps({"enabled": value}, ensure_ascii=False)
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
    try:
        with open(p, "r", encoding="utf-8") as f:
            obj = json.load(f)
        if isinstance(obj, dict) and isinstance(obj.get("enabled"), bool):
            return obj["enabled"]
    except Exception:
        pass
    return value
