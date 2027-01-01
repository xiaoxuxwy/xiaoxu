# -*- coding: utf-8 -*-
"""ear_client.py - 观听·见微对侧耳（dsh-our-ear）的只读健康检查

契约（方案 §7.3）：
  * 数据根：EAR_DATA_DIR env 覆盖，默认 <SENSE_DATA_DIR 或 <包根>/data>/ear；
  * token：读 <ear_data_dir>/.auth-token，放 X-Ear-Token 头（不硬编码、不打印）；
  * 端点：GET http://127.0.0.1:<EAR_PORT|18760>/health（以 sidecar/ear_server.py 实际路径为准）；
  * 版本 >= 0.2.4 → ok；低于 → ERR_EAR_VERSION_TOO_OLD；连不上 → ERR_EAR_OFFLINE。
"""
from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request

MIN_EAR_VERSION = "0.2.4"
_MIN_EAR_TUPLE = (0, 2, 4)
DEFAULT_EAR_PORT = 18760


def default_ear_data_dir():
    """默认侧耳数据根：<SENSE_DATA_DIR 或 <包根>/data>/ear（包相对，可移植）。"""
    pkg_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    sense_data = os.environ.get("SENSE_DATA_DIR", "").strip()
    base = os.path.normpath(os.path.abspath(sense_data)) if sense_data else os.path.join(pkg_root, "data")
    return os.path.join(base, "ear")


DEFAULT_EAR_DATA_DIR = default_ear_data_dir()
TOKEN_FILE = ".auth-token"

_VER_RE = re.compile(r"^\s*v?(\d+)\.(\d+)\.(\d+)")


def ear_data_dir():
    v = os.environ.get("EAR_DATA_DIR", "").strip()
    if v:
        return os.path.normpath(os.path.abspath(v))
    return default_ear_data_dir()


def ear_port():
    raw = os.environ.get("EAR_PORT", "").strip()
    try:
        n = int(raw)
    except ValueError:
        return DEFAULT_EAR_PORT
    return n if 0 < n < 65536 else DEFAULT_EAR_PORT


def read_ear_token(data_dir=None):
    """读侧耳 .auth-token（去首尾空白）；读不到 → ''。绝不在日志/返回值里带出 token。"""
    d = data_dir if data_dir else ear_data_dir()
    try:
        with open(os.path.join(d, TOKEN_FILE), "r", encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def parse_version(text):
    """"0.2.4" / "v0.2.4-rc1" → (0, 2, 4)；解析不了 → None。"""
    m = _VER_RE.match(str(text or ""))
    if not m:
        return None
    return tuple(int(x) for x in m.groups())


def version_ok(version, min_version=MIN_EAR_VERSION):
    """侧耳版本是否满足 >= min_version；任一无法解析 → False。"""
    got = parse_version(version)
    want = parse_version(min_version)
    if got is None or want is None:
        return False
    return got >= want


def check_ear(port=None, data_dir=None, timeout=1.5):
    """调侧耳 /health 做在线与版本校验，永不抛错、永不打印 token。

    返回:
      {"ok": True, "version": "0.2.4", "min_version": "0.2.4"}
      或 {"ok": False, "code": "ERR_EAR_OFFLINE" | "ERR_EAR_VERSION_TOO_OLD" |
          "ERR_EAR_AUTH" | "ERR_EAR_BAD_RESPONSE", "error": "...", ...}
    """
    p = port if port is not None else ear_port()
    d = data_dir if data_dir is not None else ear_data_dir()
    base = {"min_version": MIN_EAR_VERSION}
    headers = {"Accept": "application/json"}
    token = read_ear_token(d)
    if token:
        headers["X-Ear-Token"] = token
    url = "http://127.0.0.1:%d/health" % p
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            raw = resp.read(65536)
    except urllib.error.HTTPError as e:
        if e.code == 401:
            return dict(base, ok=False, code="ERR_EAR_AUTH",
                        error="侧耳鉴权失败（X-Ear-Token 无效）：确认 EAR_DATA_DIR 指向侧耳数据根，或重启侧耳刷新 token。")
        return dict(base, ok=False, code="ERR_EAR_OFFLINE",
                    error="侧耳健康检查返回 HTTP %s（127.0.0.1:%d）。" % (e.code, p))
    except Exception:
        return dict(base, ok=False, code="ERR_EAR_OFFLINE",
                    error="侧耳未在线（127.0.0.1:%d）：请先启动侧耳 sidecar（start-ear.cmd）。" % p)
    if status != 200:
        return dict(base, ok=False, code="ERR_EAR_OFFLINE",
                    error="侧耳健康检查返回 HTTP %s（127.0.0.1:%d）。" % (status, p))
    try:
        data = json.loads(raw.decode("utf-8"))
    except Exception:
        return dict(base, ok=False, code="ERR_EAR_BAD_RESPONSE",
                    error="侧耳 /health 返回的不是合法 JSON。")
    if not isinstance(data, dict) or not data.get("ok"):
        return dict(base, ok=False, code="ERR_EAR_BAD_RESPONSE",
                    error="侧耳 /health 返回异常（ok != true）。")
    version = data.get("version")
    parsed = parse_version(version)
    if parsed is None:
        return dict(base, ok=False, code="ERR_EAR_BAD_RESPONSE",
                    error="无法解析侧耳版本号：%r（需要 >= %s）。" % (version, MIN_EAR_VERSION))
    if parsed < _MIN_EAR_TUPLE:
        return dict(base, ok=False, code="ERR_EAR_VERSION_TOO_OLD", version=str(version),
                    error="侧耳版本过低：%s（需要 >= %s），请升级 dsh-our-ear。" % (version, MIN_EAR_VERSION))
    return dict(base, ok=True, version=str(version))
