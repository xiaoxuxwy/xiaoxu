# -*- coding: utf-8 -*-
"""sense_server.py - "观听·见微" 公开骨架 sidecar（P1）

启动:
  python -X utf8 sidecar/sense_server.py [--port 18770] [--data-dir <dir>]

约定:
  * 只绑 127.0.0.1；端口优先级 --port > env SENSE_PORT > 18770；不发 CORS 头。
  * 数据根：--data-dir > env SENSE_DATA_DIR > <包根>/data。
  * 所有 HTTP 请求须带 X-Sense-Token；token 读 <data>/.auth-token，没有就生成随机并写 0600
    （已存在且非空则沿用，不每次刷新）。
  * 错误一律 {"ok":false,"error":"...","code":"..."}；token 不进日志、不进响应。

端点（P1 骨架）:
  GET  /health              -> {ok, name, version}
  GET  /status              -> 运行状态 + 侧耳在线/版本检查结果 + heavy_lock + system 遥测
                                （cpu/memory/disk/gpu；GPU 不可用时 percent=null, available=false）
  GET  /models              -> 真实状态：本地 VLM 模型/二进制路径与是否存在/大小、侧耳在线/版本、
                                heavy_model.lock 当前持有者、内存门与超时参数
  POST /release             -> 释放【本进程】持有的 heavy_model.lock + 清理 stale（过期/僵尸）锁；
                                深看推理进行中时不释放自己正在用的锁（避免并发顶爆内存）；
                                绝不释放别的进程的活锁
  POST /api/sense/window    -> {id, t0, t1}：读 <data>/media/<id>/sense_timeline.json，
                               走 sense_core.window_query（闭区间重叠、3 位小数）
  POST /api/sense/analyze   -> {src, media_id?}：校验本地视频文件，调 p0/vision/vision_proto.py
                               的 process_video()（镜头/关键帧/OCR/画质/对齐 + objects），写
                               <data>/media/<id>/sense_timeline.json，再试 audio_merge 合流侧耳音频
                               （tracks.audio 五键；成功 audio_track="ok"，离线/失败/超时 → "missing"+warnings）；
                               纯音频/无视频轨 → A 只解封装 → B audio_merge.analyze_audio_file →
                               E 写 media_kind="audio" 的 schema 0.7 时间轴（visual/quality/alignment
                               用 not_applicable 哨兵；audio_track ok/missing）；引擎异常 → ok:false 不 500）
  POST /api/sense/relations -> {id|media_id, t0?, t1?}：读公开时间轴（可裁窗），
                               judge_runtime.build_events + build_relations →
                               {ok, id, window?, events, relations:{links,downgraded_count,gate_ok}, counts,
                                saved}；成功落盘 <data>/media/<id>/relations.json（原子写，含时间戳）
  POST /api/sense/judge     -> {id|media_id, question, template?, t0?, t1?}：读公开时间轴（可裁窗），
                               judge_runtime.judge_with_gate → {ok, id, judgment_id, card, template, gate, saved}
                               （离线卡：reviewed_by_agent=false，confidence ≤ medium，过 schema_gate）
                               成功落盘 <data>/media/<id>/judgments/<judgment_id>.json（不覆盖旧卡）
  POST /api/sense/micro_probe -> {id, t0, t1, fps?, roi?, seed_points?, band_hz?, lip?, lip_roi?, pen_long?, pen_roi?}：
                               micro_probe(track_project) → 落盘 <data>/media/<id>/micro_probes/<probe_id>/result.json
                               + projection.png；窗口 ≤15s（超出 400 ERR_WINDOW_TOO_LONG），fps ∈ {15,30,60}；
                               lip 默认 false（结果无 lip 字段）；lip:true 时 result.lip = 唇动量测档（不识字），
                               lip_roi=[x,y,w,h] 可选手动嘴部 ROI（非法 400 ERR_BAD_LIP_ROI），缺省自动找脸
                               pen_long 默认 false（结果无 pen_long 字段）；pen_long:true 时
                               result.pen_long = 整杆长基线追踪 + 高频声学门控（不识字、未标定），
                               pen_roi=[x,y,w,h] 可选首帧 ROI（非法 400 ERR_BAD_PEN_ROI），缺省由 seeds 或全帧搜索
  GET  /api/sense/media/<id>/micro_probe/<probe_id>/<name> -> 白名单 .png 产物（允许 query token，同 /file /frame）
  POST /api/sense/deep_look -> {id|media_id, t0, t1, question?}：本地小 VLM 按需深看
                               （vlm_client.deep_look；model_inference/低置信；失败返回错误 JSON 不 500）
  异步任务（async: true）：task.phases 仍为 A+C / B / E（phase_order 不变）；真实子步骤
  （demux/shots/keyframes/ocr/objects/assemble/audio）记在各 phase 的 steps[] 里（来自 process_video 的
  progress_cb 与纯音频真实边界；没发生的步骤不写）。
  GET  /api/sense/system  -> 非阻塞缓存封装 ear_sysinfo（首次后台预热 → warming:true；1s 采样，
                             60s 无请求自停；形状 {ok, warming, cpu, memory, gpu, disk}）
  POST /api/sense/task/<id>/cancel -> 协作式取消（置位 task["cancel"]；返回 {ok, task_id, state, note}）
  POST /api/sense/media/<id>/attach_audio -> 异步补合音频轨（复用/等待/重提交侧耳；返回 {ok, task_id} 供轮询）
  实时轻型（live；sidecar/live_engine.py；默认关，只有显式 start 才采集，同一时刻一个会话）：
  POST /api/sense/live/start {audio?: "mic"|"loopback"(默认)} -> {ok, task_id, media_id, state:"running"}
  GET  /api/sense/live -> {ok, active, task_id, media_id, state, elapsed_ms, window:{t0,t1},
                            segments:[{t0,t1,text}], cues:[{t,kind,note,ocr,objects}], task}
                            （无会话时 {ok:true, active:false, task:null}）
  POST /api/sense/live/stop {task_id?} -> 停采样/停侧耳/落盘成同 schema 的 media；重复 stop 幂等
  任务表：kind="live"，phases 仍是 A+C / B / E（A+C: demux/shots；B: vad/asr；E: 收尾落盘）
"""
from __future__ import annotations

import argparse
import hmac
import http.client
import importlib.util
import json
import mimetypes
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, parse_qsl, unquote, urlencode, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import sense_paths  # noqa: E402
import ear_client  # noqa: E402
import sense_core  # noqa: E402
import audio_merge  # noqa: E402
import judge_runtime  # noqa: E402
import heavy_lock  # noqa: E402
import vlm_client  # noqa: E402
import sense_layer  # noqa: E402
import live_engine  # noqa: E402
import library_index  # noqa: E402
import judge_review  # noqa: E402
import live_notes  # noqa: E402
import highlights  # noqa: E402
import live_minutes  # noqa: E402

# 必须在任何 ear 模块被导入之前执行：ear_core / ear_m1 会把旧 site-clean（内含 CPU 版
# onnxruntime 1.32，无 DmlExecutionProvider）插到 sys.path[0]；若 ear 先 import onnxruntime，
# 同进程里 OCR 的 "import onnxruntime" 就会拿到那个 CPU 版，DirectML 请求静默退回 CPU。
# 解释器自带的是 onnxruntime-directml（含 DmlExecutionProvider + CPUExecutionProvider），
# 先导入让它进 sys.modules；之后 ear 的 import onnxruntime 复用同一模块（实测 1.24.4 下
# ear_m1 的 CED InferenceSession 以 CPUExecutionProvider 跑 tag_events 正常）。
try:  # noqa: E402
    import onnxruntime as _ORT_PRELOAD_MOD  # noqa: F401
    _ORT_PRELOAD = {"ok": True,
                    "version": getattr(_ORT_PRELOAD_MOD, "__version__", None),
                    "providers": list(_ORT_PRELOAD_MOD.get_available_providers())}
except Exception as _e:  # noqa: BLE001 - 预加载失败不阻断启动；OCR 会按实际 provider 记 warning
    _ORT_PRELOAD_MOD = None
    _ORT_PRELOAD = {"ok": False, "error": "%s: %s" % (type(_e).__name__, _e)}

VERSION = "0.3.1"
NAME = "dsh-our-sense"
HOST = "127.0.0.1"
DEFAULT_PORT = 18770
PKG_ROOT = os.path.dirname(HERE)
MAX_BODY = 1024 * 1024
SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
FRAME_NAME_RE = re.compile(r"^k_[A-Za-z0-9_-]+\.jpg$")
VISION_PROTO_PATH = os.path.join(PKG_ROOT, "p0", "vision", "vision_proto.py")

# ---- 显微探针 / 落盘计数（P6 收口）常量 ----
PROBE_ID_RE = re.compile(r"^mp-[0-9]{8}-[0-9]{6}-[0-9a-f]{8}$")
JUDGMENT_ID_RE = re.compile(r"^j-[0-9]{8}-[0-9]{6}-[0-9a-f]{8}$")
PROBE_ARTIFACT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.png$")
MICRO_PROBE_MAX_WINDOW_S = 15.0
MICRO_PROBE_FPS_ALLOWED = (15, 30, 60)
MICRO_PROBE_DEFAULT_FPS = 30

# ---- MVP-1 UI 后端（P5）常量 ----
FFMPEG_FALLBACK = sense_paths.find_bin("ffmpeg", ()) or os.path.join(
    sense_paths.workspace_root(), "tools", "bin", "ffmpeg.exe")
WAVEFORM_POINTS_DEFAULT = 300
WAVEFORM_POINTS_MAX = 400
MAX_TASKS = 64                 # 任务注册表内存态上限（超出时淘汰最老的终态任务）
TASK_TTL_S = 3600.0            # 终态任务保留时长（秒）；到期清理由新任务提交触发

# config.json 允许的键（未知键/危险值一律拒绝）；默认 config 为 {}，读取时按有效默认值补齐
CONFIG_KEYS = ("objects_enabled", "run_ocr", "objects_model", "vlm_model", "version")
DEFAULT_CONFIG = {
    "objects_enabled": True,
    "run_ocr": True,
    "objects_model": "yolox_nano",
    "vlm_model": None,       # 仅存储，暂不生效（VLM 路径仍由 vlm_client 决定）
    "version": 1,
}
ALLOWED_OBJECTS_MODELS = ("yolox_nano",)
CONFIG_STR_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

# 异步任务注册表（内存态；服务重启即丢）
_TASKS = {}
_TASKS_LOCK = threading.Lock()
_TASK_SEQ = 0

# ---- 实时轻型会话（live）：同一时刻只允许一个 running 会话；默认关 ----
_LIVE_LOCK = threading.Lock()
_LIVE = {"session": None, "exported_tid": None}


class _TaskCancelled(Exception):
    """协作式取消信号（panic 置位）；在阶段边界抛出。"""


class RangeNotSatisfiable(Exception):
    """HTTP Range 不可满足 → 416。"""

# 懒加载的视觉原型模块（首次 /api/sense/analyze 时导入；不放进 sys.path 前面，不遮蔽 numpy/cv2）
_VISION_PROTO = None
# 懒加载的显微探针模块（首次 micro_probe 请求时导入）
_MICRO_PROBE = None

AUTH_TOKEN = None
DATA_DIR = None
STARTED_AT = None

# ---- P8: 内嵌侧耳（ear）服务：同进程、127.0.0.1:0 临时端口、daemon 线程 ----
# 对外只有 SENSE 端口；外部访问 /api/ear/* 由此代理到内部 ear（去掉 /api/ear 前缀）。
_EAR_SERVICE = None        # {"server", "thread", "port", "token", "data_dir"}；token 只用于本进程内部转发
_EAR_LOCK = threading.Lock()
EAR_PROXY_PREFIX = "/api/ear"
EAR_QUERY_TOKEN_PATHS = ("/api/ear/file", "/api/ear/frames")
EAR_PROXY_TIMEOUT_LONG_S = 600.0   # POST /analyze /fetch /ask 等可能长耗时
EAR_PROXY_TIMEOUT_S = 60.0
EAR_PROXY_MAX_BODY = 16 * 1024 * 1024
EAR_PROXY_BAD_RESPONSE_HEADERS = frozenset((
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailer", "transfer-encoding", "upgrade", "server", "date", "x-ear-token",
))


def _ear_legacy_root():
    """旧布局根：公开包上两级（tools/our-sense -> 旧根，如 <workspace>）。
    旧侧耳 ear_paths 的 legacy 探测按 ear 模块自身位置算，并入 sidecar/ear 后指向 wrong 层，
    所以由这里探测并用 EAR_* env 显式告诉内嵌 ear 旧模型/ffmpeg/site 的位置。"""
    root = sense_paths.workspace_root()
    if (os.path.isdir(os.path.join(root, "models"))
            or os.path.isdir(os.path.join(root, "tools", "our-ear", "data"))):
        return root
    return None


def _ear_legacy_data_dir():
    v = os.environ.get("SENSE_EAR_LEGACY_DIR", "").strip()
    if v:
        return os.path.normpath(os.path.abspath(v))
    root = _ear_legacy_root()
    if root:
        return os.path.join(root, "tools", "our-ear", "data")
    return None


def _migrate_legacy_ear_data(ear_dir):
    """新 <data>/ear 为空且旧侧耳数据目录存在 → 一次性复制（copytree dirs_exist_ok）。
    失败只告警、不阻断启动。返回 {"migrated": bool, "from": src|None, "error": str|None}。"""
    info = {"migrated": False, "from": None, "error": None}
    src = _ear_legacy_data_dir()
    if not src or not os.path.isdir(src):
        return info
    try:
        if os.path.realpath(src) == os.path.realpath(ear_dir):
            return info
        if os.listdir(ear_dir):
            return info
    except OSError:
        return info
    info["from"] = src
    try:
        shutil.copytree(src, ear_dir, dirs_exist_ok=True)
        info["migrated"] = True
    except Exception as e:  # noqa: BLE001 - 迁移失败不能影响启动
        info["error"] = "%s: %s" % (type(e).__name__, e)
        try:
            sys.stderr.write("[our-sense] ear legacy migration warning: %s\n" % info["error"])
            sys.stderr.flush()
        except Exception:
            pass
    return info


def _prepare_ear_env(data_dir):
    """在 import ear 模块之前把 EAR_* env 设好。返回 (ear_dir, explicit_data, migration)。"""
    explicit_data = bool(os.environ.get("EAR_DATA_DIR", "").strip())
    if explicit_data:
        ear_dir = os.path.normpath(os.path.abspath(os.environ["EAR_DATA_DIR"]))
    else:
        ear_dir = os.path.join(data_dir, "ear")
    os.makedirs(ear_dir, exist_ok=True)
    migration = {"migrated": False, "from": None, "error": None}
    if not explicit_data:
        migration = _migrate_legacy_ear_data(ear_dir)
        os.environ["EAR_DATA_DIR"] = ear_dir
    root = _ear_legacy_root()
    # 统一模型根：OUR_SENSE_MODELS_DIR > workspace\models（存在时）> <包根>\models。
    # 各具体 env（EAR_MODELS_DIR / EAR_HOME 等）仍最优先，不覆盖。
    if not os.environ.get("EAR_MODELS_DIR", "").strip():
        mr = sense_paths.models_root()
        if os.environ.get("OUR_SENSE_MODELS_DIR", "").strip() or os.path.isdir(mr):
            os.environ["EAR_MODELS_DIR"] = mr
    if root:
        for k, v in (("EAR_SITE", os.path.join(root, "tools", "asr", "site-clean")),
                     ("EAR_AUDIO_SITE", os.path.join(root, "tools", "audio"))):
            if not os.environ.get(k, "").strip() and os.path.isdir(v):
                os.environ[k] = v
    for k, name, sname in (("EAR_FFMPEG", "ffmpeg", "SENSE_FFMPEG"), ("EAR_FFPROBE", "ffprobe", "SENSE_FFPROBE")):
        if not os.environ.get(k, "").strip():
            p = sense_paths.find_bin(name, (sname,))
            if p:
                os.environ[k] = p
    if not os.environ.get("EAR_LLM_BIN", "").strip():
        cands = []
        if root:
            for layout in (("build-vulkan", "bin"), ("build-cpu", "bin")):
                cands.append(os.path.join(root, "tools", "llama-midasheng", layout[0], layout[1], "llama-cli.exe"))
        cands += sense_paths.llama_candidates()
        for p in cands:
            if os.path.isfile(p):
                os.environ["EAR_LLM_BIN"] = p
                break
    return ear_dir, explicit_data, migration


def _ear_token_for(ear_server, ear_dir, explicit_data):
    """内部转发 token：默认 <data>/ear 每次启动生成新 token；显式 EAR_DATA_DIR 且已有非空 token 则沿用
    （兼容旧测试里外部假 ear 共用同一 token 文件的场景）。绝不打日志。"""
    if explicit_data:
        try:
            with open(os.path.join(ear_dir, ".auth-token"), "r", encoding="utf-8") as f:
                tok = f.read().strip()
            if tok:
                return tok
        except OSError:
            pass
    return ear_server.write_auth_token()


def start_internal_ear(data_dir):
    """同进程起内嵌侧耳 HTTP 服务（127.0.0.1:0 → 临时端口，daemon 线程）。失败不致命（/api/ear/* 将 502）。"""
    global _EAR_SERVICE
    with _EAR_LOCK:
        if _EAR_SERVICE is not None:
            return _EAR_SERVICE
        try:
            ear_dir, explicit_data, migration = _prepare_ear_env(data_dir)
            ear_pkg = os.path.join(HERE, "ear")
            if not os.path.isdir(ear_pkg):
                raise RuntimeError("sidecar/ear directory missing")
            if ear_pkg not in sys.path:
                sys.path.insert(0, ear_pkg)
            import ear_server  # noqa: E402  (必须在 EAR_* env 设好之后导入)
            token = _ear_token_for(ear_server, ear_dir, explicit_data)
            ear_server.AUTH_TOKEN = token
            srv = ear_server.make_server(0)
            port = int(srv.server_address[1])
            t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.2},
                                 name="ear-internal-http", daemon=True)
            t.start()
            if not os.environ.get("EAR_PORT", "").strip():
                # 本进程内 ear_client / vlm_client / audio_merge 默认指向内嵌 ear（显式 EAR_PORT 时尊重外部）
                os.environ["EAR_PORT"] = str(port)
            _EAR_SERVICE = {"server": srv, "thread": t, "port": port,
                            "token": token, "data_dir": ear_dir}
            try:
                sys.stderr.write(
                    "[our-sense] ear internal listening on http://127.0.0.1:%d (data: %s, legacy_migrated: %s)\n"
                    % (port, ear_dir, bool(migration.get("migrated"))))
                sys.stderr.flush()
            except Exception:
                pass
            return _EAR_SERVICE
        except Exception as e:  # noqa: BLE001
            try:
                traceback.print_exc()
                sys.stderr.write("[our-sense] ear internal start failed: %s: %s\n" % (type(e).__name__, e))
                sys.stderr.flush()
            except Exception:
                pass
            return None


def stop_internal_ear():
    """停掉内嵌 ear 服务（main 的 finally 调用）；daemon 线程随进程退出兜底。"""
    global _EAR_SERVICE
    with _EAR_LOCK:
        svc = _EAR_SERVICE
        _EAR_SERVICE = None
    if not svc:
        return
    try:
        svc["server"].shutdown()
    except Exception:
        pass
    try:
        svc["server"].server_close()
    except Exception:
        pass


def default_data_dir():
    v = os.environ.get("SENSE_DATA_DIR", "").strip()
    if v:
        return os.path.normpath(os.path.abspath(v))
    return os.path.join(PKG_ROOT, "data")


def default_port():
    raw = os.environ.get("SENSE_PORT", "").strip()
    try:
        n = int(raw)
    except ValueError:
        return DEFAULT_PORT
    return n if 0 < n < 65536 else DEFAULT_PORT


def _chmod_0600(path):
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass  # Windows 上 chmod 仅能设只读位；尽力而为，不阻断


def load_or_create_token(data_dir):
    """读 <data>/.auth-token；不存在或为空则生成 48 hex 随机 token 并写 0600。返回 token。"""
    os.makedirs(data_dir, exist_ok=True)
    p = os.path.join(data_dir, ".auth-token")
    try:
        with open(p, "r", encoding="utf-8") as f:
            tok = f.read().strip()
        if tok:
            _chmod_0600(p)
            return tok
    except OSError:
        pass
    tok = secrets.token_hex(24)
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
        f.write(tok)
    _chmod_0600(p)
    return tok


def load_vision_proto():
    """按包根相对路径加载 p0/vision/vision_proto.py；不依赖 sys.path 顺序，不遮蔽系统 numpy/cv2。"""
    global _VISION_PROTO
    if _VISION_PROTO is not None:
        return _VISION_PROTO
    if not os.path.isfile(VISION_PROTO_PATH):
        raise RuntimeError("视觉原型不存在：%s" % VISION_PROTO_PATH)
    spec = importlib.util.spec_from_file_location("our_sense_vision_proto", VISION_PROTO_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError("无法加载视觉原型：%s" % VISION_PROTO_PATH)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    try:
        spec.loader.exec_module(mod)
    except Exception:
        sys.modules.pop(spec.name, None)
        raise
    _VISION_PROTO = mod
    return mod


def load_micro_probe():
    """懒加载 sidecar/micro_probe.py（numpy/cv2 只在首次探针请求时导入）。"""
    global _MICRO_PROBE
    if _MICRO_PROBE is not None:
        return _MICRO_PROBE
    p = os.path.join(HERE, "micro_probe.py")
    if not os.path.isfile(p):
        raise RuntimeError("显微探针模块不存在：%s" % p)
    spec = importlib.util.spec_from_file_location("our_sense_micro_probe", p)
    if spec is None or spec.loader is None:
        raise RuntimeError("无法加载显微探针模块：%s" % p)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    try:
        spec.loader.exec_module(mod)
    except Exception:
        sys.modules.pop(spec.name, None)
        raise
    _MICRO_PROBE = mod
    return mod


def _new_media_id():
    """生成 m-<本地时间戳>-<8 hex> 的安全 media_id。"""
    return "m-%s-%s" % (time.strftime("%Y%m%d-%H%M%S"), secrets.token_hex(4))


def _num(value):
    """有限数字（数或数字字符串）→ float；否则 None。"""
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
    return f if f == f and f not in (float("inf"), float("-inf")) else None


def _reload_timeline(path, fallback):
    """audio_merge 写回后重读 timeline（以磁盘为准）；读失败则用内存里的 fallback。"""
    try:
        with open(path, "r", encoding="utf-8") as f:
            obj = json.load(f)
        if isinstance(obj, dict):
            return obj
    except Exception:
        pass
    return fallback


# ---- v3 分层产物（schema 0.8；L0–L2.5 从 canonical timeline 派生）----

def _media_dir_of(mid):
    """<data>/media/<id> 的真实路径（防穿越）；不校验存在性。"""
    media_root = os.path.realpath(os.path.join(DATA_DIR, "media"))
    media_dir = os.path.realpath(os.path.join(media_root, mid))
    if media_dir != media_root and not media_dir.startswith(media_root + os.sep):
        raise SenseError(400, "id 不合法", "ERR_BAD_ID")
    return media_dir


def _write_layers_safe(out_dir, timeline):
    """写 L0/L1/L2/L2.5 分层产物；失败不抛，返回 warnings 列表（不阻断主流程）。"""
    try:
        l4 = sense_layer.collect_l4(out_dir)
        res = sense_layer.write_layers(out_dir, timeline, l4=l4)
        return list(res.get("warnings") or [])
    except Exception as e:  # noqa: BLE001
        return ["分层产物写入失败（%s: %s）" % (type(e).__name__, e)]


def _ensure_layers(mid, timeline):
    """读（缺则惰性生成）分层产物 → (media_dir, index, manifest, warnings)。"""
    media_dir = _media_dir_of(mid)
    tl_path = os.path.join(media_dir, "sense_timeline.json")
    idx_path = os.path.join(media_dir, "index.json")
    man_path = os.path.join(media_dir, "manifest.json")
    warnings = []

    def _read(p):
        try:
            with open(p, "r", encoding="utf-8") as f:
                obj = json.load(f)
            return obj if isinstance(obj, dict) else None
        except Exception:
            return None

    index = _read(idx_path)
    manifest = _read(man_path)
    need = (
        not isinstance(index, dict) or index.get("schema_version") != sense_layer.SCHEMA_VERSION
        or not isinstance(manifest, dict) or manifest.get("schema_version") != sense_layer.SCHEMA_VERSION
        or index.get("media_id") != mid or manifest.get("media_id") != mid
    )
    if not need:
        try:
            # canonical timeline 更新（如 attach_audio 后）而层文件还是旧的 → 重建
            if os.path.getmtime(tl_path) > os.path.getmtime(idx_path) + 1e-4:
                need = True
        except Exception:
            pass
    l4 = sense_layer.collect_l4(media_dir)
    if need:
        warnings = _write_layers_safe(media_dir, timeline)
        index = _read(idx_path)
        manifest = _read(man_path)
        if not isinstance(index, dict) or not isinstance(index.get("sections"), list):
            index = sense_layer.make_index(timeline, l4=l4)  # 写盘失败时内存兜底
        if not isinstance(manifest, dict):
            manifest = sense_layer.make_manifest(timeline)
    else:
        fresh = sense_layer.normalize_l4(l4)
        if index.get("l4") != fresh:
            index["l4"] = fresh
            try:
                sense_layer._atomic_write_json(idx_path, index)
            except Exception as e:  # noqa: BLE001
                warnings.append("index.json 刷新 l4 失败（%s: %s）" % (type(e).__name__, e))
    return media_dir, index, manifest, warnings


class SenseError(Exception):
    def __init__(self, status, message, code=None):
        super().__init__(message)
        self.status = status
        self.message = message
        self.code = code


def _body_media_id(body):
    """POST body 取媒体 id：优先 id，其次 media_id；须为安全标识。"""
    raw = body.get("id")
    if raw is None:
        raw = body.get("media_id")
    if not isinstance(raw, str) or not raw.strip():
        raise SenseError(400, "id（或 media_id）需要是非空字符串", "ERR_BAD_ID")
    mid = raw.strip()
    if not SAFE_ID.match(mid):
        raise SenseError(400, "id 不合法：需为以字母数字开头的安全标识（不允许路径分隔符）", "ERR_BAD_ID")
    return mid


def _load_media_timeline(mid):
    """读 <data>/media/<id>/sense_timeline.json；缺 → 404 ERR_MEDIA_NOT_FOUND。"""
    media_root = os.path.realpath(os.path.join(DATA_DIR, "media"))
    media_dir = os.path.realpath(os.path.join(media_root, mid))
    if media_dir != media_root and not media_dir.startswith(media_root + os.sep):
        raise SenseError(400, "id 不合法", "ERR_BAD_ID")
    path = os.path.join(media_dir, "sense_timeline.json")
    if not os.path.isfile(path):
        raise SenseError(404, "未找到媒体 %s 的公开时间轴 sense_timeline.json" % mid,
                         "ERR_MEDIA_NOT_FOUND")
    try:
        with open(path, "r", encoding="utf-8") as f:
            timeline = json.load(f)
    except Exception as e:
        raise SenseError(500, "读取时间轴失败：%s" % e, "ERR_BAD_TIMELINE")
    if not isinstance(timeline, dict):
        raise SenseError(500, "时间轴格式不对：顶层需为 JSON 对象", "ERR_BAD_TIMELINE")
    return timeline


def _window_range(body, timeline):
    """解析可选 t0/t1：都缺 → None（不裁窗，用全片）；否则返回 (t0, t1)。

    只给一端时：t0 缺省 0；t1 缺省取 timeline.duration_s（缺 duration_s → 400）。
    给了非有限数字、或 t1 < t0 → 400 ERR_BAD_RANGE。
    """
    raw_t0 = body.get("t0")
    raw_t1 = body.get("t1")
    if raw_t0 is None and raw_t1 is None:
        return None
    t0 = _num(raw_t0) if raw_t0 is not None else None
    t1 = _num(raw_t1) if raw_t1 is not None else None
    if raw_t0 is not None and t0 is None:
        raise SenseError(400, "t0 需要是有限数字（单位：秒）", "ERR_BAD_RANGE")
    if raw_t1 is not None and t1 is None:
        raise SenseError(400, "t1 需要是有限数字（单位：秒）", "ERR_BAD_RANGE")
    if t0 is None:
        t0 = 0.0
    if t1 is None:
        dur = _num(timeline.get("duration_s"))
        if dur is None:
            raise SenseError(400, "只给了 t0 且时间轴缺 duration_s，无法确定 t1；请显式给 t1",
                             "ERR_BAD_RANGE")
        t1 = dur
    if t1 < t0:
        raise SenseError(400, "区间不对：t1 必须 >= t0", "ERR_BAD_RANGE")
    return (t0, t1)


def _crop_timeline(timeline, t0, t1):
    """用 sense_core.window_query 裁窗，返回新的 timeline 副本（不改原对象）。

    window_query 只保留 tracks 里的时间列表字段；非 list 的标量（如
    visual.objects_status）原样保留。顶层元数据（duration_s / audio_track /
    warnings / provenance 等）不动；事件时间码仍是原片时间。
    """
    try:
        wq = sense_core.window_query(timeline, t0, t1)
    except ValueError as e:
        raise SenseError(400, str(e), "ERR_BAD_RANGE")
    out = dict(timeline)
    raw_tracks = timeline.get("tracks") if isinstance(timeline.get("tracks"), dict) else {}
    tracks = {}
    for name in ("audio", "visual"):
        got = ((wq.get("tracks") or {}).get(name)) or {}
        orig = raw_tracks.get(name) if isinstance(raw_tracks.get(name), dict) else {}
        new_track = {}
        for k, v in orig.items():
            if isinstance(v, list):
                hits = got.get(k)
                new_track[k] = hits if isinstance(hits, list) else []
            else:
                new_track[k] = v
        tracks[name] = new_track
    out["tracks"] = tracks
    return out


# ---------------------------------------------------------------------------
# MVP-1 UI 后端（P5）：配置 / 存储 / 媒体列表 / 源路径 / 波形 / Range / 任务
# ---------------------------------------------------------------------------

def _iso(ts):
    try:
        return time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(float(ts)))
    except Exception:
        return None


def _atomic_write_json(path, obj):
    d = os.path.dirname(path)
    if d:
        os.makedirs(d, exist_ok=True)
    tmp = "%s.%s.tmp" % (path, secrets.token_hex(4))
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def _atomic_write_text(path, text):
    d = os.path.dirname(path)
    if d:
        os.makedirs(d, exist_ok=True)
    tmp = "%s.%s.tmp" % (path, secrets.token_hex(4))
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    os.replace(tmp, path)


# ---- config ----

def _validate_config_patch(body):
    """校验 POST /api/sense/config 的 body → 返回可合并的 patch dict；非法抛 SenseError。"""
    if not isinstance(body, dict):
        raise SenseError(400, "config body 必须是 JSON 对象", "ERR_BAD_CONFIG")
    patch = {}
    for k, v in body.items():
        if k not in CONFIG_KEYS:
            raise SenseError(400, "未知的配置键：%s（允许：%s）" % (k, ", ".join(CONFIG_KEYS)),
                             "ERR_BAD_CONFIG")
        if k in ("objects_enabled", "run_ocr"):
            if not isinstance(v, bool):
                raise SenseError(400, "%s 需要是布尔值" % k, "ERR_BAD_CONFIG")
            patch[k] = v
        elif k == "objects_model":
            if not isinstance(v, str) or v not in ALLOWED_OBJECTS_MODELS:
                raise SenseError(400, "objects_model 仅允许：%s" % ", ".join(ALLOWED_OBJECTS_MODELS),
                                 "ERR_BAD_CONFIG")
            patch[k] = v
        elif k == "vlm_model":
            if v is None:
                patch[k] = None
            elif isinstance(v, str) and CONFIG_STR_RE.match(v):
                patch[k] = v
            else:
                raise SenseError(400, "vlm_model 需要是 None 或安全的模型标识（字母数字开头，"
                                      "仅字母/数字/点/下划线/连字符，最长 128）", "ERR_BAD_CONFIG")
        elif k == "version":
            if isinstance(v, bool) or not isinstance(v, int) or v < 0 or v > 1000000:
                raise SenseError(400, "version 需要是非负整数（上限 1000000）", "ERR_BAD_CONFIG")
            patch[k] = v
    return patch


def _config_path(data_dir=None):
    return os.path.join(data_dir or DATA_DIR or default_data_dir(), "config.json")


def _read_config(data_dir=None):
    """读 <data>/config.json（缺失/损坏 → 有效默认值）；只采纳已知且合法的键。"""
    cfg = dict(DEFAULT_CONFIG)
    try:
        with open(_config_path(data_dir), "r", encoding="utf-8") as f:
            raw = json.load(f)
    except Exception:
        return cfg
    if not isinstance(raw, dict):
        return cfg
    for k in CONFIG_KEYS:
        if k not in raw:
            continue
        try:
            patch = _validate_config_patch({k: raw[k]})
        except SenseError:
            continue
        cfg.update(patch)
    return cfg


def _write_config(cfg, data_dir=None):
    """把完整有效配置写入 <data>/config.json（原子替换）。"""
    out = {k: cfg.get(k, DEFAULT_CONFIG[k]) for k in CONFIG_KEYS}
    _atomic_write_json(_config_path(data_dir), out)


# ---- 源路径 / 关键帧名 / Range ----

def _resolve_source(media_dir):
    """源视频路径：source.json.src > media_meta.json 里可用的源路径 > audio16k.wav。

    只返回实际存在的文件；否则 None（不猜、不造假）。
    """
    p = os.path.join(media_dir, "source.json")
    try:
        with open(p, "r", encoding="utf-8") as f:
            obj = json.load(f)
        if isinstance(obj, dict):
            src = obj.get("src")
            if isinstance(src, str) and src.strip() and os.path.isfile(src.strip()):
                return os.path.abspath(src.strip())
    except Exception:
        pass
    p = os.path.join(media_dir, "media_meta.json")
    try:
        with open(p, "r", encoding="utf-8") as f:
            obj = json.load(f)
        if isinstance(obj, dict):
            for key in ("src", "source", "source_path", "video", "path", "file"):
                v = obj.get(key)
                if isinstance(v, str) and v.strip() and os.path.isfile(v.strip()):
                    return os.path.abspath(v.strip())
    except Exception:
        pass
    p = os.path.join(media_dir, "audio16k.wav")
    if os.path.isfile(p):
        return p
    return None


def parse_range_header(value, size):
    """解析单段 HTTP Range。返回 None（忽略，发 200 全量）或 (start, end)；不可满足抛 RangeNotSatisfiable。

    支持：bytes=start-end / bytes=start- / bytes=-suffix。多段/非 bytes / 语法坏 → 忽略。
    """
    if not value or not isinstance(value, str):
        return None
    s = value.strip()
    if not s.lower().startswith("bytes="):
        return None
    spec = s[6:].strip()
    if not spec or "," in spec or "-" not in spec:
        return None
    a, b = spec.split("-", 1)
    a = a.strip()
    b = b.strip()
    if not a and not b:
        return None
    try:
        if not a:
            suffix = int(b)
            if suffix <= 0 or size <= 0:
                raise RangeNotSatisfiable()
            start = max(0, size - suffix)
            end = size - 1
        else:
            start = int(a)
            if start < 0 or size <= 0 or start >= size:
                raise RangeNotSatisfiable()
            if b:
                end = int(b)
                if end < start:
                    raise RangeNotSatisfiable()
                end = min(end, size - 1)
            else:
                end = size - 1
            if start > end:
                raise RangeNotSatisfiable()
    except ValueError:
        return None
    return (start, end)


# ---- 波形降采样 ----

def _normalize_peaks(arr, max_n=WAVEFORM_POINTS_MAX):
    """把数值数组规整成 0..1 有限浮点（最多 max_n 点，等距抽样）；不能用 → None。"""
    if not isinstance(arr, (list, tuple)) or not arr:
        return None
    vals = []
    for x in arr:
        if isinstance(x, bool):
            continue
        try:
            f = float(x)
        except (TypeError, ValueError):
            continue
        if f != f or f in (float("inf"), float("-inf")):
            continue
        vals.append(min(1.0, max(0.0, f)))
    if not vals:
        return None
    n = len(vals)
    if n > max_n:
        vals = [vals[round(i * (n - 1) / (max_n - 1))] for i in range(max_n)]
    return [round(v, 4) for v in vals]


def _waveform_file_peaks(path):
    """读 <media_dir>/waveform.json：接受 [..] 或 {"peaks": [..]}；坏/空 → None。"""
    try:
        with open(path, "r", encoding="utf-8") as f:
            obj = json.load(f)
    except Exception:
        return None
    if isinstance(obj, dict):
        obj = obj.get("peaks")
    return _normalize_peaks(obj)


def _ffmpeg_exe():
    return sense_paths.find_bin("ffmpeg", ("SENSE_FFMPEG",))


FFPROBE_FALLBACK = sense_paths.find_bin("ffprobe", ()) or os.path.join(
    sense_paths.workspace_root(), "tools", "bin", "ffprobe.exe")
PREVIEW_CACHE_NAME = "preview_h264.mp4"
PREVIEW_LOCK = threading.Lock()


def _ffprobe_exe():
    return sense_paths.find_bin("ffprobe", ("SENSE_FFPROBE",))


def _video_codec(path):
    """第一路视频流的 codec_name；无视频轨/失败 → None。"""
    exe = _ffprobe_exe()
    if not exe or not os.path.isfile(path):
        return None
    try:
        cp = subprocess.run(
            [exe, "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=codec_name", "-of", "default=nw=1:nk=1", path],
            capture_output=True, text=True, timeout=20)
        if cp.returncode != 0:
            return None
        lines = [x.strip() for x in cp.stdout.splitlines() if x.strip()]
        return lines[0] if lines else None
    except Exception:
        return None


def _preview_source(src, media_dir):
    """给浏览器 <video> 用的可播源。

    h264 的 mp4/m4v/mov 直接回源；无视频轨（纯音频）直接回源；
    其余视频（如 mpeg4/HEVC/MKV）懒转码成 H.264 MP4，缓存到 media_dir/preview_h264.mp4。
    转码失败/不可用 → 退回源文件（不报错，行为同旧版）。
    """
    ext = os.path.splitext(src)[1].lower()
    codec = _video_codec(src)
    if codec is None:
        return src
    if codec == "h264" and ext in (".mp4", ".m4v", ".mov"):
        return src
    cache = os.path.join(media_dir, PREVIEW_CACHE_NAME)
    try:
        src_mtime = os.path.getmtime(src)
        if os.path.isfile(cache) and os.path.getsize(cache) > 0 and os.path.getmtime(cache) >= src_mtime:
            return cache
    except OSError:
        return src
    exe = _ffmpeg_exe()
    if not exe:
        return src
    with PREVIEW_LOCK:
        try:
            if os.path.isfile(cache) and os.path.getsize(cache) > 0 and os.path.getmtime(cache) >= os.path.getmtime(src):
                return cache
            tmp = cache + ".tmp.mp4"
            cmd = [exe, "-y", "-v", "error", "-i", src,
                   "-map", "0:v:0", "-map", "0:a:0?",
                   "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
                   "-pix_fmt", "yuv420p",
                   "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                   "-c:a", "aac", "-b:a", "128k", "-ac", "2",
                   "-movflags", "+faststart", tmp]
            cp = subprocess.run(cmd, capture_output=True, timeout=600)
            if cp.returncode == 0 and os.path.isfile(tmp) and os.path.getsize(tmp) > 0:
                os.replace(tmp, cache)
                return cache
        except Exception:
            pass
        try:
            os.remove(cache + ".tmp.mp4")
        except OSError:
            pass
    return src


def _ffmpeg_waveform(media_path, points=WAVEFORM_POINTS_DEFAULT):
    """ffmpeg 解码成 8k 单声道 s16，按等宽 bin 算 RMS 并归一化到 0..1；失败 → None。"""
    exe = _ffmpeg_exe()
    if not exe or not os.path.isfile(media_path):
        return None
    cmd = [exe, "-v", "error", "-nostdin", "-i", media_path, "-vn",
           "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"]
    try:
        r = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                           timeout=25, check=False)
    except Exception:
        return None
    if r.returncode != 0 or not r.stdout:
        return None
    n = len(r.stdout) // 2
    if n <= 0:
        return None
    try:
        import numpy as np
        a = np.frombuffer(r.stdout[:n * 2], dtype="<i2").astype(np.float64)
        bins = min(int(points), len(a))
        edges = [(i * len(a)) // bins for i in range(bins + 1)]
        rms = np.array([np.sqrt(np.mean(a[edges[i]:edges[i + 1]] ** 2)) for i in range(bins)])
    except Exception:
        return None
    mx = float(rms.max()) if len(rms) else 0.0
    if mx <= 0.0:
        return [0.0 for _ in range(len(rms))]
    return _normalize_peaks((rms / mx).tolist())


def _compute_waveform(media_dir):
    """waveform.json 优先；否则 ffmpeg 从 source.json / media_meta.json / audio16k.wav 降采样。

    做不到 → []（不造假；响应里 waveform_available=false）。
    """
    peaks = _waveform_file_peaks(os.path.join(media_dir, "waveform.json"))
    if peaks:
        return peaks
    src = _resolve_source(media_dir)
    if src:
        peaks = _ffmpeg_waveform(src)
        if peaks:
            return peaks
    return []


# ---- /status 遥测（CPU / 内存 / 硬盘 / GPU；按 client.js readTelemetry 的字段形状） ----

_TELEMETRY_CACHE = {"ts": 0.0, "data": None}
_TELEMETRY_TTL_S = 5.0


def _fmt_gib(n_bytes):
    try:
        return round(float(n_bytes) / 1073741824.0, 2)
    except (TypeError, ValueError):
        return None


def _probe_gpu():
    """GPU：可用 nvidia-smi 才给真实值；没有/失败 → available:false + percent:null（不编造）。"""
    out = {"name": "", "percent": None, "available": False}
    exe = shutil.which("nvidia-smi")
    if not exe:
        out["reason"] = "nvidia-smi not found in PATH"
        return out
    try:
        r = subprocess.run(
            [exe, "--query-gpu=name,utilization.gpu,memory.used,memory.total",
             "--format=csv,noheader,nounits"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3, check=False)
        text = (r.stdout or b"").decode("utf-8", "replace").strip()
        if r.returncode != 0 or not text:
            out["reason"] = "nvidia-smi failed (rc=%s)" % r.returncode
            return out
        parts = [p.strip() for p in text.splitlines()[0].split(",")]
        if parts and parts[0]:
            out["name"] = parts[0]
        pct = _num(parts[1]) if len(parts) > 1 else None
        if pct is not None:
            out["percent"] = round(pct, 1)
            out["available"] = True
        if len(parts) > 3:
            mu, mt = _num(parts[2]), _num(parts[3])
            if mu is not None and mt is not None and mt > 0:
                out["memory_used_mib"] = mu
                out["memory_total_mib"] = mt
                out["memory_percent"] = round(mu / mt * 100.0, 1)
        if not out["available"]:
            out["reason"] = "nvidia-smi returned no utilization value"
        return out
    except Exception as e:  # noqa: BLE001 - 遥测失败只降级，不崩
        out["reason"] = "%s: %s" % (type(e).__name__, e)
        return out


def _system_telemetry():
    """CPU 负载% / 内存 used+total GiB / 数据盘用量 / GPU；任何一块失败只降级不崩。"""
    now = time.time()
    cached = _TELEMETRY_CACHE.get("data")
    if cached is not None and now - _TELEMETRY_CACHE.get("ts", 0.0) < _TELEMETRY_TTL_S:
        return cached
    out = {}
    try:
        import psutil  # 已在环境里；失败也不崩
    except Exception as e:  # noqa: BLE001
        psutil = None
        err = "%s: %s" % (type(e).__name__, e)
        for key in ("cpu", "memory", "disk"):
            out[key] = {"available": False, "error": err}
    if psutil is not None:
        try:
            pct = psutil.cpu_percent(interval=0.05)
            out["cpu"] = {"percent": round(float(pct), 1),
                          "cores": psutil.cpu_count(logical=True), "available": True}
        except Exception as e:  # noqa: BLE001
            out["cpu"] = {"percent": None, "available": False, "error": "%s: %s" % (type(e).__name__, e)}
        try:
            vm = psutil.virtual_memory()
            used = max(0, int(vm.total) - int(vm.available))
            out["memory"] = {"used_gib": _fmt_gib(used), "total_gib": _fmt_gib(vm.total),
                             "percent": round(float(vm.percent), 1), "available": True}
        except Exception as e:  # noqa: BLE001
            out["memory"] = {"used_gib": None, "total_gib": None, "available": False,
                             "error": "%s: %s" % (type(e).__name__, e)}
        try:
            drive = os.path.splitdrive(os.path.abspath(DATA_DIR or "."))[0]
            root = (drive if drive else "C:") + os.sep
            du = psutil.disk_usage(root)
            out["disk"] = {"path": root, "used_gib": _fmt_gib(du.used), "total_gib": _fmt_gib(du.total),
                           "free_gib": _fmt_gib(du.free), "percent": round(float(du.percent), 1),
                           "available": True}
        except Exception as e:  # noqa: BLE001
            out["disk"] = {"used_gib": None, "total_gib": None, "available": False,
                           "error": "%s: %s" % (type(e).__name__, e)}
        try:
            out["rss_mb"] = round(psutil.Process().memory_info().rss / 1048576.0, 1)
        except Exception:  # noqa: BLE001
            pass
    out["gpu"] = _probe_gpu()
    _TELEMETRY_CACHE["ts"] = now
    _TELEMETRY_CACHE["data"] = out
    return out


# ---- /api/sense/system：ear_sysinfo 的非阻塞缓存封装（规格 §二.2 / §七）----
# 首次 snapshot() 要等 PowerShell 首行（~3.8s），绝不能让 HTTP 请求阻塞在这里：
# 请求只读缓存并触发后台预热线程；1s 周期刷新，60s 无请求自停（worker 退出 → ear_sysinfo 内部采样器同步 idle 停）。
# 服务启动时 main() 调 _start_sysinfo_prewarm() 后台预热，首个请求直接读预热好的缓存；
# 预热后等首个真实请求期间不按 60s idle 自停，最多保持到 prewarm_until（_SYSINFO_WARM_TTL_S）。
_SYSINFO = {"data": None, "ts": 0.0, "last_req": 0.0, "thread": None, "prewarm_until": 0.0}
_SYSINFO_LOCK = threading.Lock()
_SYSINFO_IDLE_S = 60.0
_SYSINFO_WARM_TTL_S = 180.0


def _load_ear_sysinfo():
    """从 sidecar/ear/ear_sysinfo.py 加载模块（只依赖标准库；不拉起 ear 服务）。"""
    path = os.path.join(HERE, "ear", "ear_sysinfo.py")
    mod = sys.modules.get("_sense_ear_sysinfo")
    if mod is not None:
        return mod
    spec = importlib.util.spec_from_file_location("_sense_ear_sysinfo", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("cannot load ear_sysinfo: %s" % path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["_sense_ear_sysinfo"] = mod
    spec.loader.exec_module(mod)
    return mod


def _sysinfo_worker():
    mod = None
    try:
        mod = _load_ear_sysinfo()
    except Exception as e:  # noqa: BLE001
        try:
            sys.stderr.write("[our-sense] ear_sysinfo load failed: %s: %s\n" % (type(e).__name__, e))
            sys.stderr.flush()
        except Exception:
            pass
    while True:
        idle = False
        with _SYSINFO_LOCK:
            now_chk = time.time()
            # 预热后等首个请求期间不触发 idle 自停（有 prewarm_until 上限，超时后按原逻辑释放）
            if not (_SYSINFO["prewarm_until"] > now_chk) and now_chk - _SYSINFO["last_req"] > _SYSINFO_IDLE_S:
                _SYSINFO["thread"] = None
                _SYSINFO["data"] = None
                _SYSINFO["ts"] = 0.0
                _SYSINFO["prewarm_until"] = 0.0
                idle = True
        if idle:
            if mod is not None:
                try:
                    mod._shutdown()  # 让 ear_sysinfo 的内部采样线程 / 常驻 PowerShell 立即收工
                except Exception:
                    pass
            return
        if mod is not None:
            try:
                snap = mod.snapshot()
            except Exception:
                snap = None
            now = time.time()
            with _SYSINFO_LOCK:
                _SYSINFO["ts"] = now
                if isinstance(snap, dict):
                    _SYSINFO["data"] = snap
        time.sleep(1.0)


def _sysinfo_warming():
    note = "warming up: 后台正在预热系统遥测"
    return {
        "ok": True, "warming": True, "available": False, "ts": time.time(),
        "cpu": {"percent": None, "cores": os.cpu_count() or 0, "source": "GetSystemTimes", "note": note},
        "memory": {"total_gb": None, "used_gb": None, "available_gb": None, "percent": None, "note": note},
        "gpu": {"percent": None, "adapter": None, "source": "unavailable", "note": note},
        "disk": {"volumes": [], "io_percent": None, "source": "unavailable", "note": note},
    }


def _system_snapshot():
    """GET /api/sense/system 响应：非阻塞读缓存；首次触发后台预热并立即返回 warming。"""
    now = time.time()
    to_start = None
    with _SYSINFO_LOCK:
        _SYSINFO["last_req"] = now
        _SYSINFO["prewarm_until"] = 0.0  # 真实请求已到：结束启动预热保护，之后按 60s 无请求自停
        data = _SYSINFO["data"]
        ts = _SYSINFO["ts"]
        if _SYSINFO["thread"] is None:
            to_start = threading.Thread(target=_sysinfo_worker, name="sense-sysinfo", daemon=True)
            _SYSINFO["thread"] = to_start
    if to_start is not None:
        to_start.start()
    if isinstance(data, dict):
        out = dict(data)
        out["ok"] = True
        out["warming"] = False
        out["available"] = True
        out.setdefault("ts", ts)
        return out
    return _sysinfo_warming()


def _start_sysinfo_prewarm():
    """服务启动时在后台线程预热系统遥测（不阻塞 main 启动）；首个请求读缓存即得真值。

    worker 立刻采集（ear_sysinfo.snapshot() 首轮约 4s 等 PowerShell 首行），之后 1s 刷新。
    首个真实请求到达（_system_snapshot 清 prewarm_until）或超过 _SYSINFO_WARM_TTL_S 后，
    恢复原有「60s 无请求自停」语义。已在预热/运行则直接返回 False（避免重复起线程）。
    """
    with _SYSINFO_LOCK:
        if _SYSINFO["thread"] is not None:
            return False
        _SYSINFO["prewarm_until"] = time.time() + _SYSINFO_WARM_TTL_S
        t = threading.Thread(target=_sysinfo_worker, name="sense-sysinfo-prewarm", daemon=True)
        _SYSINFO["thread"] = t
        t.start()
        return True


# ---- 媒体列表 ----

def _judgment_stats(data_dir, mid, timeline):
    """has_relations / judgment_count：以落盘文件为主（media/<id>/relations.json、
    media/<id>/judgments/*.json），并兼容旧的 <data>/judgments/<mid>/ 与 timeline 内嵌字段。"""
    jcount = 0
    # 新落盘路径：<data>/media/<id>/judgments/*.json（每张卡一个文件，不覆盖）
    new_jdir = os.path.join(data_dir, "media", mid, "judgments")
    if os.path.isdir(new_jdir):
        try:
            jcount = sum(1 for n in os.listdir(new_jdir) if n.endswith(".json"))
        except OSError:
            jcount = 0
    jdir = os.path.join(data_dir, "judgments")
    cand_dir = os.path.join(jdir, mid)
    if os.path.isdir(cand_dir):
        try:
            jcount = max(jcount, sum(1 for n in os.listdir(cand_dir) if n.endswith(".json")))
        except OSError:
            pass
    for fn in (mid + ".json", mid + ".jsonl"):
        p = os.path.join(jdir, fn)
        if os.path.isfile(p):
            try:
                if fn.endswith(".jsonl"):
                    with open(p, "r", encoding="utf-8") as f:
                        jcount = max(jcount, sum(1 for line in f if line.strip()))
                else:
                    with open(p, "r", encoding="utf-8") as f:
                        obj = json.load(f)
                    if isinstance(obj, list):
                        jcount = max(jcount, len(obj))
                    elif isinstance(obj, dict):
                        jcount = max(jcount, 1)
            except Exception:
                pass
    if isinstance(timeline, dict):
        if isinstance(timeline.get("judgments"), list):
            jcount = max(jcount, len(timeline["judgments"]))
        jc = timeline.get("judgment_count")
        if isinstance(jc, int) and not isinstance(jc, bool) and jc > 0:
            jcount = max(jcount, jc)
    has_rel = False
    rdir = os.path.join(data_dir, "relations")
    if os.path.isfile(os.path.join(rdir, mid + ".json")):
        has_rel = True
    mdir = os.path.join(data_dir, "media", mid)
    if os.path.isfile(os.path.join(mdir, "relations.json")):
        has_rel = True
    if isinstance(timeline, dict):
        rel = timeline.get("relations")
        if isinstance(rel, (list, dict)) and len(rel) > 0:
            has_rel = True
    return bool(has_rel or jcount > 0), jcount


def _count_probe_results(data_dir, mid):
    """<data>/media/<id>/micro_probes/<probe_id>/result.json 的个数（真实落盘计数）。"""
    d = os.path.join(data_dir, "media", mid, "micro_probes")
    if not os.path.isdir(d):
        return 0
    n = 0
    try:
        for name in os.listdir(d):
            if os.path.isfile(os.path.join(d, name, "result.json")):
                n += 1
    except OSError:
        return 0
    return n


def _scan_media(data_dir):
    """扫描 <data>/media/*/sense_timeline.json → items（缺字段容错；坏 JSON 跳过）。"""
    items = []
    media_root = os.path.join(data_dir, "media")
    if not os.path.isdir(media_root):
        return items
    try:
        names = os.listdir(media_root)
    except OSError:
        return items
    for name in names:
        mdir = os.path.join(media_root, name)
        if not os.path.isdir(mdir):
            continue
        tl_path = os.path.join(mdir, "sense_timeline.json")
        if not os.path.isfile(tl_path):
            continue
        try:
            with open(tl_path, "r", encoding="utf-8") as f:
                tl = json.load(f)
        except Exception:
            continue
        if not isinstance(tl, dict):
            continue
        try:
            mtime = os.path.getmtime(tl_path)
        except OSError:
            mtime = 0.0
        mid = tl.get("media_id") if isinstance(tl.get("media_id"), str) and tl.get("media_id").strip() else name
        title = tl.get("title") if isinstance(tl.get("title"), str) and tl.get("title").strip() else None
        if not title:
            src = _resolve_source(mdir)
            title = os.path.basename(src) if src else None
        if not title:
            title = mid
        tracks = tl.get("tracks") if isinstance(tl.get("tracks"), dict) else {}
        visual = tracks.get("visual") if isinstance(tracks.get("visual"), dict) else {}
        objects_status = visual.get("objects_status")
        if not isinstance(objects_status, str) or not objects_status:
            objects_status = "unknown"
        warnings = tl.get("warnings") if isinstance(tl.get("warnings"), list) else []
        has_rel, jcount = _judgment_stats(data_dir, name, tl)
        probe_count = _count_probe_results(data_dir, name)
        created_at = tl.get("created_at") if isinstance(tl.get("created_at"), str) else None
        if not created_at:
            created_at = _iso(mtime)
        items.append({
            "id": name,
            "media_id": mid,
            "title": title,
            "duration_s": _num(tl.get("duration_s")),
            "quality": tl.get("quality") if isinstance(tl.get("quality"), dict) else None,
            "alignment_check": tl.get("alignment_check") if isinstance(tl.get("alignment_check"), dict) else None,
            "audio_track": tl.get("audio_track") if isinstance(tl.get("audio_track"), str) else "unknown",
            "objects_status": objects_status,
            "warnings": warnings,
            "has_relations": has_rel,
            "judgment_count": jcount,
            "probe_count": probe_count,
            "created_at": created_at,
            "_ts": mtime,
        })
    items.sort(key=lambda it: (-(it.get("_ts") or 0.0), it.get("id") or ""))
    for it in items:
        it.pop("_ts", None)
    return items


# ---- 异步任务注册表（内存态） ----

def _new_phases():
    return [
        {"id": "A+C", "label": "解封装 + 视觉（镜头/关键帧/OCR/画质/objects）",
         "state": "pending", "elapsed_ms": 0.0, "_t0": None, "steps": []},
        {"id": "B", "label": "侧耳音频合流（attach_ear_audio）",
         "state": "pending", "elapsed_ms": 0.0, "_t0": None, "steps": []},
        {"id": "E", "label": "收尾（重读时间轴 + 汇总）",
         "state": "pending", "elapsed_ms": 0.0, "_t0": None, "steps": []},
    ]


# 真实子步骤（只由 vision_proto.process_video 的 progress_cb / 音频分析的真实边界触发）：
# stage → (phase_id, 面向 UI 的中文标签)
_STEP_DEFS = {
    "demux": ("A+C", "单遍解码 / PTS / 帧特征"),
    "shots": ("A+C", "镜头切分"),
    "keyframes": ("A+C", "关键帧抽取"),
    "ocr": ("A+C", "RapidOCR"),
    "objects": ("A+C", "YOLOX-Nano 物体轨迹"),
    "assemble": ("A+C", "组装时间轴 / 写盘"),
    "audio": ("B", "侧耳音频分析（analyze_audio_file）"),
    # 侧耳 /pipeline 阶段（阶段 B 异步透传；key 与 ear_pipeline.ANALYZE_STAGES 一致）
    "probe": ("B", "侧耳 · 探测媒体"),
    "decode": ("B", "侧耳 · 解码 16k 单声道"),
    "vad": ("B", "侧耳 · 语音活动检测（VAD）"),
    "asr": ("B", "侧耳 · 语音转写（ASR）"),
    "dsp": ("B", "侧耳 · 声学特征（DSP）"),
    "speaker": ("B", "侧耳 · 说话人聚类"),
    "events": ("B", "侧耳 · 声音事件"),
    "anchors": ("B", "侧耳 · 锚点帧"),
    "merge": ("B", "侧耳 · 融合时间轴"),
}


def _apply_step_locked(task, stage, done, total, detail="", elapsed_ms=None):
    """调用方须持 _TASKS_LOCK：把 progress_cb(stage,done,total,detail[,elapsed_ms]) 记进对应 phase 的 steps。"""
    defn = _STEP_DEFS.get(stage)
    if not defn:
        return
    pid, label = defn
    phase = None
    for ph in task["phases"]:
        if ph["id"] == pid:
            phase = ph
            break
    if phase is None:
        return
    steps = phase.setdefault("steps", [])
    step = None
    for s in steps:
        if s.get("key") == stage:
            step = s
            break
    if step is None:
        step = {"id": label, "key": stage, "state": "pending", "elapsed_ms": 0.0,
                "summary": "", "_t0": None}
        steps.append(step)
    now = time.time()
    try:
        d = float(done)
        t = float(total)
    except (TypeError, ValueError):
        d, t = 0.0, 1.0
    if t <= 0:
        t = 1.0
    if detail:
        step["summary"] = str(detail)
    elapsed_given = None
    if elapsed_ms is not None:
        try:
            elapsed_given = round(float(elapsed_ms), 1)
            step["elapsed_ms"] = elapsed_given
        except (TypeError, ValueError):
            elapsed_given = None
    if d <= 0:
        step["state"] = "running"
        if step.get("_t0") is None and elapsed_given is None:
            step["_t0"] = now
    elif d >= t:
        step["state"] = "done"
        if step.get("_t0") is not None:
            if elapsed_given is None:
                step["elapsed_ms"] = round((now - step["_t0"]) * 1000.0, 1)
            step["_t0"] = None
        elif elapsed_given is None:
            step.setdefault("elapsed_ms", 0.0)
    else:
        step["state"] = "running"
        step["progress"] = round(d / t, 4)
    # running 时也刷新已耗时（调用方未显式给 elapsed_ms 时，按首次 running 的 _t0 起算），
    # 否则视觉 progress 4 参没有 elapsed，界面在 done 之前一直显示 0ms。
    # 调用方显式给了 elapsed_ms（如侧耳透传）→ 以调用方口径为准，停掉本地 _t0 计时，
    # 避免 _task_public 的 now-_t0 动态值把它覆盖掉。
    if step["state"] == "running":
        if elapsed_given is not None:
            step["_t0"] = None
        elif step.get("_t0") is not None:
            step["elapsed_ms"] = round((now - step["_t0"]) * 1000.0, 1)


def _prune_tasks_locked():
    """调用方须持 _TASKS_LOCK：清理过期终态任务，并在超出 MAX_TASKS 时淘汰最老终态任务。"""
    now = time.time()
    for tid in list(_TASKS.keys()):
        t = _TASKS[tid]
        if t["state"] in ("done", "error") and now - (t.get("finished_ts") or now) > TASK_TTL_S:
            del _TASKS[tid]
    if len(_TASKS) >= MAX_TASKS:
        terminal = [t for t in _TASKS.values() if t["state"] in ("done", "error")]
        terminal.sort(key=lambda t: t.get("finished_ts") or 0.0)
        for t in terminal:
            if len(_TASKS) < MAX_TASKS:
                break
            _TASKS.pop(t["task_id"], None)


def _create_task(media_id, kind="analyze"):
    """新建 queued 任务并入注册表；满且无可淘汰终态 → None。"""
    global _TASK_SEQ
    with _TASKS_LOCK:
        _prune_tasks_locked()
        if len(_TASKS) >= MAX_TASKS:
            return None
        _TASK_SEQ += 1
        tid = "t-%s-%04d" % (secrets.token_hex(6), _TASK_SEQ % 10000)
        task = {
            "task_id": tid,
            "kind": kind,
            "media_id": media_id,
            "state": "queued",
            "current_phase": None,
            "phases": _new_phases(),
            "warnings": [],
            "error": None,
            "result": None,
            "created_ts": time.time(),
            "finished_ts": None,
            "cancel": threading.Event(),
        }
        _TASKS[tid] = task
        return task


def _apply_phase_locked(task, pid, state, error=None, warnings=None):
    """调用方须持 _TASKS_LOCK：按真实阶段边界更新状态/耗时。"""
    now = time.time()
    for ph in task["phases"]:
        if ph["id"] != pid:
            continue
        if state == "running":
            ph["state"] = "running"
            ph["_t0"] = now
            task["current_phase"] = pid
        else:
            ph["state"] = state
            if ph.get("_t0") is not None:
                ph["elapsed_ms"] = round((now - ph["_t0"]) * 1000.0, 1)
                ph["_t0"] = None
            if error:
                ph["error"] = str(error)
            if isinstance(warnings, list) and warnings:
                ph["warnings"] = list(warnings)
            if state == "done":
                # 收尾：末次轮询之后不再透传 done，阶段已完成时把仍在 running 的 step 一并落定
                for st in ph.get("steps") or []:
                    if st.get("state") == "running":
                        st["state"] = "done"
                        if st.get("_t0") is not None:
                            st["elapsed_ms"] = round((now - st["_t0"]) * 1000.0, 1)
                            st["_t0"] = None
            if task["current_phase"] == pid:
                task["current_phase"] = None
        return


def _task_public(task):
    """任务对外视图（不含 Event/内部字段）；加 phase_order 与诚实顺序说明。"""
    now = time.time()
    phases = []
    for ph in task["phases"]:
        ph_elapsed = ph.get("elapsed_ms", 0.0)
        if ph.get("state") == "running" and ph.get("_t0") is not None:
            # 阶段在运行中动态算已耗时；只读视图，不改内部状态
            ph_elapsed = round((now - ph["_t0"]) * 1000.0, 1)
        out = {"id": ph["id"], "label": ph.get("label"), "state": ph["state"],
               "elapsed_ms": ph_elapsed}
        if ph.get("error"):
            out["error"] = ph["error"]
        if ph.get("warnings"):
            out["warnings"] = list(ph["warnings"])
        steps = []
        for st in ph.get("steps") or []:
            st_elapsed = st.get("elapsed_ms", 0.0)
            if st.get("state") == "running" and st.get("_t0") is not None:
                # 两次 progress 之间没有新事件时，轮询也看到增长（视觉 progress 4 参无 elapsed）
                st_elapsed = round((now - st["_t0"]) * 1000.0, 1)
            so = {"id": st.get("id"), "key": st.get("key"), "state": st.get("state"),
                  "elapsed_ms": st_elapsed}
            if st.get("summary"):
                so["summary"] = st["summary"]
            if st.get("progress") is not None:
                so["progress"] = st["progress"]
            steps.append(so)
        out["steps"] = steps
        phases.append(out)
    out = {
        "ok": True,
        "task_id": task["task_id"],
        "kind": task.get("kind") or "analyze",
        "state": task["state"],
        "media_id": task["media_id"],
        "current_phase": task.get("current_phase"),
        "phases": phases,
        "phase_order": ["A+C", "B", "E"],
        "warnings": list(task.get("warnings") or []),
    }
    if task.get("error"):
        out["error"] = task["error"]
    if task.get("result") is not None:
        out["result"] = task["result"]
    return out


def _count_active_tasks():
    with _TASKS_LOCK:
        return sum(1 for t in _TASKS.values() if t["state"] in ("queued", "running"))


# ---------------------------------------------------------------------------
# 实时轻型会话（live）：同一条流水线的另一种输入/档位（见 sidecar/live_engine.py）
# ---------------------------------------------------------------------------

def _live_task_hooks(task):
    """把 live 引擎的真实状态回灌到既有任务表（复用同一套 phases/steps 形状）。"""
    def on_phase(pid, state, error=None, warnings=None):
        with _TASKS_LOCK:
            _apply_phase_locked(task, pid, state, error=error, warnings=warnings)

    def on_step(stage, done, total, detail="", elapsed_ms=None):
        with _TASKS_LOCK:
            _apply_step_locked(task, stage, done, total, detail, elapsed_ms)

    def on_finished(res):
        with _TASKS_LOCK:
            ok = bool(isinstance(res, dict) and res.get("ok"))
            if isinstance(res, dict) and isinstance(res.get("summary"), dict):
                task["result"] = res["summary"]
            elif isinstance(res, dict):
                task["result"] = {k: res.get(k) for k in ("task_id", "media_id", "state") if k in res}
            task["warnings"] = list((res or {}).get("warnings") or []) if isinstance(res, dict) else []
            now = time.time()
            if ok:
                task["state"] = "done"
            else:
                task["state"] = "error"
                task["error"] = (res or {}).get("error") or "live failed"
                for ph in task["phases"]:
                    if ph["state"] == "running":
                        ph["state"] = "error"
                        ph["error"] = task["error"]
                        if ph.get("_t0") is not None:
                            ph["elapsed_ms"] = round((now - ph["_t0"]) * 1000.0, 1)
                            ph["_t0"] = None
            task["current_phase"] = None
            task["finished_ts"] = now

    return on_phase, on_step, on_finished


def _live_fail_task(task, msg):
    with _TASKS_LOCK:
        task["state"] = "error"
        task["error"] = msg
        task["current_phase"] = None
        task["finished_ts"] = time.time()
        for ph in task["phases"]:
            if ph["state"] == "running":
                ph["state"] = "error"
                ph["error"] = msg
                if ph.get("_t0") is not None:
                    ph["elapsed_ms"] = round((time.time() - ph["_t0"]) * 1000.0, 1)
                    ph["_t0"] = None


def _live_start(body):
    """POST /api/sense/live/start：显式启动一次实时会话（默认关；不自动开麦/屏幕）。

    body: {audio?:"mic"|"loopback", src?, speed?}
      * src 缺省/空串 → 原屏幕源（audio 校验不变）。
      * src 给了 → 本地视频文件源：须是存在的本地文件（绝对路径）；speed 允许 0.5–16，缺省 1.0；
        audio 忽略（声音来自文件音轨，不启 ear_live）。
    """
    raw_src = body.get("src") if isinstance(body, dict) else None
    if raw_src is not None and not isinstance(raw_src, str):
        raise SenseError(400, "src 需要是本地视频绝对路径字符串", "ERR_BAD_SRC")
    src = raw_src.strip() if isinstance(raw_src, str) else ""
    speed = 1.0
    if src:
        if not os.path.isabs(src):
            raise SenseError(400, "src 需要是绝对路径：%s" % src, "ERR_BAD_SRC")
        if not os.path.exists(src):
            raise SenseError(400, "src 文件不存在：%s" % src, "ERR_BAD_SRC")
        if os.path.isdir(src) or not os.path.isfile(src):
            raise SenseError(400, "src 不是文件：%s" % src, "ERR_BAD_SRC")
        raw_speed = body.get("speed") if isinstance(body, dict) else None
        sp = 1.0 if raw_speed is None else raw_speed
        if isinstance(sp, bool) or not isinstance(sp, (int, float)):
            raise SenseError(400, "speed 需要是 %.1f–%.0f 之间的数字（缺省 1.0）" % (
                live_engine.FILE_SPEED_MIN, live_engine.FILE_SPEED_MAX), "ERR_BAD_SPEED")
        speed = float(sp)
        if not (live_engine.FILE_SPEED_MIN <= speed <= live_engine.FILE_SPEED_MAX):
            raise SenseError(400, "speed 需要是 %.1f–%.0f 之间的数字（缺省 1.0）" % (
                live_engine.FILE_SPEED_MIN, live_engine.FILE_SPEED_MAX), "ERR_BAD_SPEED")
        audio = "loopback"      # 文件源忽略 audio；LiveSession 的 src 分支不启 ear_live
    else:
        src = None
        raw_audio = body.get("audio") if isinstance(body, dict) else None
        audio = "loopback" if raw_audio is None else raw_audio
        if not isinstance(audio, str) or audio not in ("mic", "loopback"):
            raise SenseError(400, "audio 只支持 mic 或 loopback（缺省 loopback）", "ERR_BAD_AUDIO")
    with _LIVE_LOCK:
        cur = _LIVE.get("session")
        if cur is not None and cur.state == "running":
            return {"ok": False, "code": "LIVE_ALREADY_RUNNING",
                    "error": "已有实时会话在运行（task_id=%s）；先 POST /api/sense/live/stop" % cur.task_id,
                    "task_id": cur.task_id, "media_id": cur.media_id}
        media_id = _new_media_id()
        task = _create_task(media_id, kind="live")
        if task is None:
            raise SenseError(503, "异步任务数已达上限（%d），请稍后再试" % MAX_TASKS, "ERR_TASK_LIMIT")
        with _TASKS_LOCK:
            task["state"] = "running"
        on_phase, on_step, on_finished = _live_task_hooks(task)
        sess = live_engine.LiveSession(
            task_id=task["task_id"], media_id=media_id, data_dir=DATA_DIR, audio=audio,
            src=src, speed=speed,
            on_phase=on_phase, on_step=on_step, on_finished=on_finished)
        try:
            sess.start()
        except live_engine.LiveError as e:
            msg = "%s: %s" % (e.code, e.message)
            _live_fail_task(task, msg)
            return {"ok": False, "code": e.code, "error": e.message,
                    "task_id": task["task_id"], "media_id": media_id}
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            msg = "live 启动异常（%s: %s）" % (type(e).__name__, e)
            _live_fail_task(task, msg)
            return {"ok": False, "code": "ERR_LIVE_START", "error": msg,
                    "task_id": task["task_id"], "media_id": media_id}
        _LIVE["session"] = sess
        _LIVE["exported_tid"] = None
        return {"ok": True, "task_id": task["task_id"], "media_id": media_id, "state": "running"}


def _live_get(since_seq=None):
    """GET /api/sense/live：当前（或最近）实时会话快照；since_seq 给定时 segments 只返 seq>N 的增量。"""
    sess = _LIVE.get("session")
    if sess is None:
        return {"ok": True, "active": False, "task": None}
    snap = sess.snapshot()
    with _TASKS_LOCK:
        task = _TASKS.get(sess.task_id)
        task_pub = _task_public(task) if isinstance(task, dict) else None
    out = {
        "ok": True,
        "active": bool(snap["active"]),
        "task_id": snap["task_id"],
        "media_id": snap["media_id"],
        "state": snap["state"],
        "elapsed_ms": snap["elapsed_ms"],
        "window": snap["window"],
        "source": snap.get("source") or {"type": "screen"},
        "segments": snap["segments"],
        "cues": snap["cues"],
        "task": task_pub,
    }
    if snap.get("warnings"):
        out["warnings"] = snap["warnings"]
    out["seq"] = snap.get("seq", 0)
    out["partial"] = snap.get("partial", "")
    try:
        out["subtitles"] = live_notes.subtitle_from_snapshot(snap)
        out["notes"] = live_notes.notes_from_snapshot(snap)
    except Exception:  # noqa: BLE001 - 字幕/纪要派生字段失败不影响实时状态本体
        traceback.print_exc()
    try:
        mins = live_minutes.build_minutes(snap)
        if isinstance(mins, dict):
            out["minutes"] = mins
    except Exception:  # noqa: BLE001
        traceback.print_exc()
    if snap.get("state") in ("done", "error"):
        done_tid = snap.get("task_id")
        if _LIVE.get("exported_tid") != done_tid:
            try:
                _write_live_exports(snap)
            except Exception:  # noqa: BLE001
                traceback.print_exc()
            _LIVE["exported_tid"] = done_tid
    if since_seq is not None:
        try:
            since_n = int(since_seq)
        except (TypeError, ValueError):
            since_n = 0
        out["segments"] = [x for x in out.get("segments", [])
                           if isinstance(x, dict) and (x.get("seq") or 0) > since_n]
        out["since_seq"] = since_n
    return out


def _live_minutes():
    out = _live_get()
    if out.get("active") is False and out.get("task") is None:
        return {"ok": True, "extractive": True, "generated": False, "sections": [],
                "note": "没有实时会话（先在面板开始实时，或 POST /api/sense/live/start）"}
    try:
        res = live_minutes.build_minutes(out)
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        return {"ok": False, "code": "ERR_MINUTES_FAILED",
                "error": "实时纪要生成异常（%s: %s）" % (type(e).__name__, e)}
    if isinstance(res, dict):
        res = dict(res)
        res.setdefault("ok", True)
    return res


def _live_export_body(body):
    if not isinstance(body, dict):
        body = {}
    fmt = body.get("format")
    if not isinstance(fmt, str) or fmt.strip().lower() not in ("srt", "vtt", "md"):
        raise SenseError(400, "format 需要是 srt / vtt / md", "ERR_BAD_FORMAT")
    fmt = fmt.strip().lower()
    mid = body.get("id")
    if mid is not None:
        if not isinstance(mid, str) or not SAFE_ID.match(mid.strip()):
            raise SenseError(400, "id 不合法", "ERR_BAD_ID")
        mid = mid.strip()
        timeline = _load_media_timeline(mid)
        source = timeline
    else:
        mid = None
        source = _live_get()
        if source.get("active") is False and source.get("task") is None:
            raise SenseError(404, "没有实时会话；请传 id 导出已落盘素材", "ERR_NO_LIVE")
    if fmt == "md":
        res = live_minutes.export_minutes(source, "md")
    else:
        res = live_minutes.export_subtitles(source, fmt, id=mid)
    return res


def _write_live_exports(snap):
    if not isinstance(snap, dict):
        return []
    mid = snap.get("media_id")
    if not isinstance(mid, str) or not SAFE_ID.match(mid):
        return []
    mdir = os.path.join(DATA_DIR, "media", mid)
    if not os.path.isdir(mdir):
        return []
    written = []
    jobs = (("subtitles.srt", lambda: live_minutes.export_subtitles(snap, "srt", id=mid)),
            ("subtitles.vtt", lambda: live_minutes.export_subtitles(snap, "vtt", id=mid)),
            ("minutes.md", lambda: live_minutes.export_minutes(snap, "md")))
    for name, fn in jobs:
        try:
            r = fn()
            if isinstance(r, dict) and r.get("ok") is not False and isinstance(r.get("content"), str):
                _atomic_write_text(os.path.join(mdir, name), r["content"])
                written.append(name)
        except Exception:  # noqa: BLE001
            traceback.print_exc()
    return written


def _live_stop(body):
    """POST /api/sense/live/stop：停采样 + 停侧耳 + 落盘；重复 stop 幂等返回同一结果。"""
    raw_tid = body.get("task_id") if isinstance(body, dict) else None
    if raw_tid is not None and (not isinstance(raw_tid, str) or not raw_tid.strip()):
        raise SenseError(400, "task_id 需要是非空字符串或省略", "ERR_BAD_ID")
    tid = raw_tid.strip() if isinstance(raw_tid, str) else None
    with _LIVE_LOCK:
        sess = _LIVE.get("session")
        if sess is None:
            return {"ok": False, "code": "LIVE_NOT_RUNNING",
                    "error": "没有可停止的实时会话（请先 POST /api/sense/live/start）"}
        if tid is not None and tid != sess.task_id:
            return {"ok": False, "code": "ERR_TASK_NOT_FOUND",
                    "error": "没有 task_id=%s 的实时会话（当前/最近：%s）" % (tid, sess.task_id)}
        if sess.state == "running":
            res = sess.stop(reason="manual")
        else:
            res = sess.last_result()
            if res is None:
                res = {"ok": True, "task_id": sess.task_id, "media_id": sess.media_id, "state": sess.state}
        try:
            written = _write_live_exports(sess.snapshot())
            if written and isinstance(res, dict):
                res = dict(res)
                res["exports"] = written
        except Exception:  # noqa: BLE001 - 导出失败不吞掉停止结果
            traceback.print_exc()
        return res


def _run_task(task, src_path, media_id, out_dir, cfg):
    """后台线程入口：执行 analyze 核心，按真实边界更新阶段；捕获全部异常。"""
    def on_phase(pid, state, error=None, warnings=None):
        if task["cancel"].is_set():
            raise _TaskCancelled()
        with _TASKS_LOCK:
            if task["cancel"].is_set():
                raise _TaskCancelled()
            _apply_phase_locked(task, pid, state, error=error, warnings=warnings)

    def on_progress(stage, done, total, detail="", elapsed_ms=None):
        if task["cancel"].is_set():
            raise _TaskCancelled()
        with _TASKS_LOCK:
            if task["cancel"].is_set():
                raise _TaskCancelled()
            _apply_step_locked(task, stage, done, total, detail, elapsed_ms)

    with _TASKS_LOCK:
        if task["cancel"].is_set():
            task["state"] = "error"
            task["error"] = "cancelled (cooperative)"
            task["current_phase"] = None
            task["finished_ts"] = time.time()
            return
        task["state"] = "running"
    try:
        status, body = _analyze_impl(src_path, media_id, out_dir, cfg, on_phase=on_phase,
                                     on_progress=on_progress, cancel_event=task["cancel"])
    except _TaskCancelled:
        with _TASKS_LOCK:
            task["state"] = "error"
            task["error"] = "cancelled (cooperative; in-flight kernel call cannot be killed)"
            task["current_phase"] = None
            task["finished_ts"] = time.time()
        return
    except Exception as e:  # noqa: BLE001 —— 后台线程兜底，绝不静默丢异常
        traceback.print_exc()
        with _TASKS_LOCK:
            msg = "internal error: %s: %s" % (type(e).__name__, e)
            task["state"] = "error"
            task["error"] = msg
            task["current_phase"] = None
            for ph in task["phases"]:
                if ph["state"] == "running":
                    ph["state"] = "error"
                    ph["error"] = msg
                    if ph.get("_t0") is not None:
                        ph["elapsed_ms"] = round((time.time() - ph["_t0"]) * 1000.0, 1)
                    ph["_t0"] = None
            task["finished_ts"] = time.time()
        return
    with _TASKS_LOCK:
        task["result"] = body
        task["warnings"] = body.get("warnings") if isinstance(body, dict) and isinstance(body.get("warnings"), list) else []
        if task["cancel"].is_set():
            task["state"] = "error"
            task["error"] = "cancelled (cooperative)"
        elif isinstance(body, dict) and body.get("ok") and status == 200:
            task["state"] = "done"
        else:
            task["state"] = "error"
            task["error"] = (body or {}).get("error") or "analyze failed"
        task["current_phase"] = None
        task["finished_ts"] = time.time()


def _emit_ear_progress(emit_step, info):
    """把侧耳 /pipeline 的 stages 透传成阶段 B 的 steps（真实状态；回调异常不冒泡）。"""
    try:
        stages = info.get("stages") if isinstance(info, dict) else None
        if not isinstance(stages, list) or not stages:
            return
        n = len(stages)
        for i, s in enumerate(stages):
            if not isinstance(s, dict):
                continue
            key = str(s.get("key") or "")
            if not key:
                continue
            st = s.get("state")
            detail = str(s.get("detail") or "")
            ems = s.get("elapsed_ms")
            if st == "done":
                emit_step(key, 100, 100, detail, ems)
            elif st == "running":
                emit_step(key, int((i + 0.5) * 100), int(n * 100), detail, ems)
    except Exception:
        pass


def _cancel_task(tid):
    """协作式取消一个任务：置位 cancel Event（幂等）。返回对外状态 dict。"""
    note = "协作式取消：正在等待当前步骤边界安全停止，不能强杀正在执行的内核调用"
    with _TASKS_LOCK:
        task = _TASKS.get(tid) if isinstance(tid, str) else None
        if task is None:
            raise SenseError(404, "未找到任务 %s（任务注册表只存内存；服务重启会丢失）" % tid,
                             "ERR_TASK_NOT_FOUND")
        task["cancel"].set()
        st = task["state"]
        err = task.get("error") or ""
        if st in ("queued", "running"):
            out_state = "cancelling"
        elif st == "error" and "cancelled" in err:
            out_state = "cancelled"
        else:
            out_state = st
        return {"ok": True, "task_id": tid, "state": out_state,
                "cancel_requested": True, "note": note}


def _run_attach_audio(task, mid, out_dir, src_path, duration_s):
    """后台线程：给已有视觉素材补合音频轨。

    顺序：复用 ear 已落盘的同一源 timeline → 若 ear 正在跑同一片源的 analyze 只等其完成
    （不重复提交）→ 否则 attach_ear_audio 重新提交（自适应超时 + 进度心跳）。
    成功后写回 sense_timeline.json 并更新任务状态；失败/取消进 task（不抛到线程外）。
    """
    t0 = time.perf_counter()
    cancel = task["cancel"]

    def on_phase(pid, state, error=None, warnings=None):
        if cancel.is_set():
            raise _TaskCancelled()
        with _TASKS_LOCK:
            if cancel.is_set():
                raise _TaskCancelled()
            _apply_phase_locked(task, pid, state, error=error, warnings=warnings)

    def on_progress(stage, done, total, detail="", elapsed_ms=None):
        if cancel.is_set():
            raise _TaskCancelled()
        with _TASKS_LOCK:
            if cancel.is_set():
                raise _TaskCancelled()
            _apply_step_locked(task, stage, done, total, detail, elapsed_ms)

    def on_audio_progress(info):
        _emit_ear_progress(on_progress, info)

    with _TASKS_LOCK:
        if cancel.is_set():
            task["state"] = "error"
            task["error"] = "cancelled (cooperative)"
            task["current_phase"] = None
            task["finished_ts"] = time.time()
            return
        task["state"] = "running"

    try:
        on_phase("A+C", "running")
        on_phase("A+C", "done", warnings=["attach_audio: 复用已有视觉产物"])
        on_phase("B", "running")
        timeline = _load_media_timeline(mid)
        tl_path = os.path.join(out_dir, "sense_timeline.json")
        found = None
        try:
            found = audio_merge.find_ear_timeline_for_src(
                src_path, data_dir=ear_client.ear_data_dir(), duration_s=duration_s)
        except Exception:
            found = None
        if found is None:
            try:
                outcome, snap = audio_merge.wait_ear_pipeline_for(
                    src_path, data_dir=ear_client.ear_data_dir(), duration_s=duration_s,
                    on_progress=on_audio_progress, cancel_event=cancel)
            except audio_merge.EarCancelled:
                raise _TaskCancelled()
            if outcome in ("done", "error"):
                for _ in range(10):
                    found = audio_merge.find_ear_timeline_for_src(
                        src_path, data_dir=ear_client.ear_data_dir(), duration_s=duration_s)
                    if found is not None:
                        break
                    time.sleep(0.3)
            if found is None and outcome == "error":
                raise audio_merge.EarAudioError(
                    "ERR_EAR_ANALYZE_FAILED",
                    "侧耳对该片源的现有分析失败：%s" % ((snap or {}).get("error") or "unknown error"))
        if found is not None:
            w = timeline.get("warnings")
            if isinstance(w, list):
                timeline["warnings"] = [x for x in w if not (
                    isinstance(x, str) and x.startswith("audio_track:missing"))]
            audio_result = audio_merge.apply_audio(
                timeline, found["timeline"], ear_version=found.get("ear_version"),
                ear_media_id=found.get("ear_media_id"), ear_source=found.get("source"))
            audio_result["ear_media_id"] = found.get("ear_media_id")
            audio_result["ear_version"] = found.get("ear_version")
            audio_result["elapsed_ms"] = round((time.perf_counter() - t0) * 1000.0, 1)
            audio_merge._persist(timeline, out_dir, audio_result)
        else:
            try:
                audio_result = audio_merge.attach_ear_audio(
                    timeline, src_path, out_dir=out_dir, duration_s=duration_s,
                    on_progress=on_audio_progress, cancel_event=cancel)
            except audio_merge.EarCancelled:
                raise _TaskCancelled()
        timeline = _reload_timeline(tl_path, timeline)
        w = timeline.get("warnings") if isinstance(timeline.get("warnings"), list) else []
        if audio_result.get("status") != audio_merge.AUDIO_TRACK_OK:
            msg = "%s: %s" % (audio_result.get("code") or "ERR_EAR_MERGE_FAILED",
                              audio_result.get("error") or "音频合流失败")
            on_phase("B", "error", error=msg, warnings=list(w))
            with _TASKS_LOCK:
                task["state"] = "error"
                task["error"] = msg
                task["result"] = audio_result
                task["warnings"] = list(w)
                task["current_phase"] = None
                task["finished_ts"] = time.time()
            return
        on_phase("B", "done", warnings=list(w))
        on_phase("E", "running")
        _atomic_write_json(tl_path, timeline)
        try:
            vp = load_vision_proto()
            vp.update_media_index(out_dir, timeline, tl_path)
        except Exception:
            pass
        _write_layers_safe(out_dir, timeline)
        on_phase("E", "done")
        with _TASKS_LOCK:
            task["state"] = "done"
            task["result"] = audio_result
            task["warnings"] = list(w)
            task["current_phase"] = None
            task["finished_ts"] = time.time()
    except _TaskCancelled:
        with _TASKS_LOCK:
            task["state"] = "error"
            task["error"] = "cancelled (cooperative)"
            task["current_phase"] = None
            task["finished_ts"] = time.time()
    except audio_merge.EarAudioError as e:
        with _TASKS_LOCK:
            task["state"] = "error"
            task["error"] = "%s: %s" % (e.code, e.message)
            task["current_phase"] = None
            for ph in task["phases"]:
                if ph["state"] == "running":
                    ph["state"] = "error"
                    ph["error"] = task["error"]
                    if ph.get("_t0") is not None:
                        ph["elapsed_ms"] = round((time.time() - ph["_t0"]) * 1000.0, 1)
                    ph["_t0"] = None
            task["finished_ts"] = time.time()
    except Exception as e:  # noqa: BLE001 — 后台线程兜底
        traceback.print_exc()
        with _TASKS_LOCK:
            msg = "internal error: %s: %s" % (type(e).__name__, e)
            task["state"] = "error"
            task["error"] = msg
            task["current_phase"] = None
            for ph in task["phases"]:
                if ph["state"] == "running":
                    ph["state"] = "error"
                    ph["error"] = msg
                    if ph.get("_t0") is not None:
                        ph["elapsed_ms"] = round((time.time() - ph["_t0"]) * 1000.0, 1)
                    ph["_t0"] = None
            task["finished_ts"] = time.time()


def _build_audio_only_timeline(media_id, meta, audio_result):
    """纯音频（无视频轨）→ schema 0.7 时间轴：tracks.audio 五键来自侧耳（或空五键 + missing）；
    visual 为空壳并标 not_applicable（media_kind=audio）；duration 取 ffprobe 的音频时长。"""
    dur = meta.get("fmt_duration_s") or (meta.get("audio") or {}).get("duration_s") or 0.0
    try:
        dur = round(float(dur), 3)
    except (TypeError, ValueError):
        dur = 0.0
    audio_src = audio_result.get("audio") if isinstance(audio_result.get("audio"), dict) else {}
    audio = {k: (list(audio_src.get(k)) if isinstance(audio_src.get(k), list) else [])
             for k in audio_merge.AUDIO_KEYS}
    track_ok = bool(audio_result.get("ok")) and audio_result.get("audio_track") == audio_merge.AUDIO_TRACK_OK
    warnings = ["无视频轨（纯音频）：视觉轻轨跳过（media_kind=audio，visual_track=not_applicable）；"
                "quality.visual / alignment_check.state 为 not_applicable 哨兵（未测视觉，不代表对齐结论）"]
    if not track_ok:
        warnings.append("audio_track:missing（%s: %s）" % (
            audio_result.get("code") or "ERR_EAR_OFFLINE",
            audio_result.get("error") or "侧耳音频分析失败"))
    return {
        "schema_version": "0.7",
        "media_id": media_id,
        "duration_s": dur,
        "media_kind": "audio",
        "has_video": False,
        "visual_track": "not_applicable",
        "stream_meta": {"fmt_start_s": 0.0, "a_start_s": 0.0, "v_start_s": None},
        "audio_offset_s": 0.0,
        "audio_track": audio_merge.AUDIO_TRACK_OK if track_ok else audio_merge.AUDIO_TRACK_MISSING,
        "warnings": warnings,
        "tracks": {
            "audio": audio,
            "visual": {"shots": [], "keyframes": [], "ocr": [], "scenes": [],
                       "objects": [], "objects_status": "not_applicable"},
        },
        "quality": {"visual": "not_applicable", "audio": "ok"},
        "quality_note": {
            "visual": "not_applicable: no video track",
            "audio": "heuristic: decodable audio (ffprobe ok); ear audio_track=%s" % ("ok" if track_ok else "missing"),
        },
        "alignment_check": {"state": "not_applicable", "offset_estimate": None, "residual_ms": None,
                            "clock_drift_ms": None, "event_lag_ms": None,
                            "source": "not_applicable_no_video", "measured": False},
        "provenance": {"audio_sidecar": "dsh-our-ear 0.2.4", "sense_version": "0.7",
                       "addon_api_version": "1",
                       "models": {"visual": "not_applicable (no video track)",
                                  "audio": {"name": "dsh-our-ear", "version": audio_result.get("ear_version")}}},
    }


def _analyze_audio_only(src_path, media_id, out_dir, meta, emit, emit_step, vp, cancel_event=None):
    """纯音频：A 只解封装（视觉跳过）→ B analyze_audio_file → E 写 timeline/bench。"""
    emit_step("demux", 1, 1, "ffprobe: 无视频轨（has_video=false），视觉轻轨跳过")
    skip_warn = "无视频轨（纯音频）：视觉轻轨跳过（media_kind=audio）"
    emit("A+C", "done", warnings=[skip_warn])

    emit("B", "running")
    emit_step("audio", 0, 1, "侧耳 audio_merge.analyze_audio_file")
    try:
        audio_result = audio_merge.try_analyze_audio_file(
            src_path, out_dir=out_dir,
            on_progress=lambda info: _emit_ear_progress(emit_step, info),
            cancel_event=cancel_event)
    except audio_merge.EarCancelled:
        raise _TaskCancelled()
    except _TaskCancelled:
        raise
    except Exception as e:  # try_analyze 基本不抛，兜底
        audio_result = {"ok": False, "audio_track": "missing", "code": "ERR_EAR_MERGE_FAILED",
                        "error": "%s: %s" % (type(e).__name__, e),
                        "audio": {k: [] for k in audio_merge.AUDIO_KEYS}}
    emit_step("audio", 1, 1, "audio_track=%s" % audio_result.get("audio_track"))

    timeline = _build_audio_only_timeline(media_id, meta, audio_result)
    errs = vp.validate_timeline(timeline)
    if errs:
        emit("B", "error", error="纯音频时间轴未通过 schema 校验: %s" % "; ".join(errs))
        return 200, {"ok": False, "code": "ERR_ANALYZE_FAILED",
                     "error": "纯音频时间轴未通过 schema 校验（%s）；本次未产出时间轴。" % "; ".join(errs)}
    w_now = timeline.get("warnings") or []
    emit("B", "done", warnings=list(w_now))

    emit("E", "running")
    os.makedirs(out_dir, exist_ok=True)
    tl_path = os.path.join(out_dir, "sense_timeline.json")
    try:
        _atomic_write_json(tl_path, timeline)
        _atomic_write_json(os.path.join(out_dir, "source.json"), {"src": os.path.abspath(src_path)})
        bench = {"name": media_id, "video": os.path.abspath(src_path), "media_id": media_id,
                 "timeline_path": tl_path, "audio_only": True,
                 "audio_track": timeline["audio_track"],
                 "audio_analyze": {k: v for k, v in audio_result.items() if k != "audio"},
                 "warnings": w_now, "bench_written_at": time.time()}
        _atomic_write_json(os.path.join(out_dir, "bench.json"), bench)
        try:
            vp.update_media_index(out_dir, timeline, tl_path)
        except Exception:
            pass
        _write_layers_safe(out_dir, timeline)
    except _TaskCancelled:
        raise
    except Exception as e:
        traceback.print_exc()
        emit("E", "error", error="纯音频时间轴落盘失败（%s: %s）" % (type(e).__name__, e))
        return 200, {"ok": False, "code": "ERR_ANALYZE_FAILED",
                     "error": "纯音频时间轴落盘失败（%s: %s）；本次未产出可用时间轴。" % (type(e).__name__, e)}
    audio_ms = audio_result.get("elapsed_ms") if isinstance(audio_result, dict) else None
    body = {
        "ok": True,
        "id": media_id,
        "media_id": media_id,
        "media_kind": "audio",
        "has_video": False,
        "summary": {
            "schema_version": timeline.get("schema_version"),
            "duration_s": timeline.get("duration_s"),
            "media_kind": "audio",
            "shots": 0,
            "keyframes": 0,
            "ocr": 0,
            "objects": 0,
            "objects_status": "not_applicable",
            "audio_track": timeline.get("audio_track", "missing"),
            "elapsed_ms": audio_ms,
        },
        "warnings": list(w_now),
        "quality": timeline.get("quality"),
        "alignment_check": timeline.get("alignment_check"),
        "timeline_path": tl_path,
        "out_dir": out_dir,
    }
    emit("E", "done")
    return 200, body


def _analyze_impl(src_path, media_id, out_dir, cfg, on_phase=None, on_progress=None,
                  cancel_event=None):
    """analyze 核心（同步/异步共用）。返回 (http_status, body)；on_phase 用于真实阶段边界上报，
    on_progress 是 vision_proto.process_video 的 progress_cb(stage,done,total,detail)。

    真实顺序：A+C（probe + process_video：解封装+镜头/关键帧/OCR/画质/objects）→ B（侧耳音频合流）→ E（收尾）。
    纯音频（无视频轨）：A 只解封装 → B audio_merge.analyze_audio_file → E 写 timeline/bench。
    """
    def emit(pid, state, error=None, warnings=None):
        if on_phase is not None:
            on_phase(pid, state, error=error, warnings=warnings)

    def emit_step(stage, done, total, detail="", elapsed_ms=None):
        if on_progress is not None:
            try:
                on_progress(stage, done, total, detail, elapsed_ms)
            except TypeError:
                on_progress(stage, done, total, detail)

    emit("A+C", "running")
    try:
        vp = load_vision_proto()
    except _TaskCancelled:
        raise
    except Exception as e:
        emit("A+C", "error", error="视觉原型加载失败（%s: %s）" % (type(e).__name__, e))
        return 200, {
            "ok": False,
            "code": "ERR_ANALYZE_ENGINE_UNAVAILABLE",
            "error": "视觉原型加载失败（%s: %s）；本次未产出时间轴。" % (type(e).__name__, e),
        }

    try:
        meta = vp.probe_format_and_streams(src_path)
    except _TaskCancelled:
        raise
    except Exception as e:
        emit("A+C", "error", error="解封装失败（%s: %s）" % (type(e).__name__, e))
        return 200, {
            "ok": False,
            "code": "ERR_ANALYZE_FAILED",
            "error": "解封装失败（%s: %s）；本次未产出可用时间轴。" % (type(e).__name__, e),
        }
    if not meta.get("has_video"):
        try:
            return _analyze_audio_only(src_path, media_id, out_dir, meta, emit, emit_step, vp,
                                       cancel_event=cancel_event)
        except _TaskCancelled:
            raise
        except Exception as e:
            traceback.print_exc()
            emit("A+C", "error", error="纯音频分析失败（%s: %s）" % (type(e).__name__, e))
            return 200, {
                "ok": False,
                "code": "ERR_ANALYZE_FAILED",
                "error": "纯音频分析失败（%s: %s）；本次未产出可用时间轴。" % (type(e).__name__, e),
            }

    try:
        os.makedirs(out_dir, exist_ok=True)
        timeline, bench = vp.process_video(
            src_path, out_dir, media_id=media_id, source="auto",
            run_ocr=bool(cfg.get("run_ocr", True)),
            run_objects=bool(cfg.get("objects_enabled", True)),
            objects_model=str(cfg.get("objects_model") or DEFAULT_CONFIG["objects_model"]),
            progress_cb=on_progress,
        )
    except _TaskCancelled:
        raise
    except Exception as e:
        emit("A+C", "error", error="视觉分析失败（%s: %s）" % (type(e).__name__, e))
        return 200, {
            "ok": False,
            "code": "ERR_ANALYZE_FAILED",
            "error": "视觉分析失败（%s: %s）；本次未产出可用时间轴。" % (type(e).__name__, e),
        }

    tl_path = os.path.join(out_dir, "sense_timeline.json")
    if not os.path.isfile(tl_path):
        emit("A+C", "error", error="视觉分析结束但没有写出 sense_timeline.json")
        return 200, {
            "ok": False,
            "code": "ERR_ANALYZE_FAILED",
            "error": "视觉分析结束但没有写出 sense_timeline.json，本次未产出时间轴。",
        }
    # 分析成功后记录源文件（供 /file 播放与波形降采样）；失败不写
    try:
        _atomic_write_json(os.path.join(out_dir, "source.json"), {"src": os.path.abspath(src_path)})
    except Exception:
        pass
    timeline = timeline or {}
    tracks = timeline.get("tracks") if isinstance(timeline.get("tracks"), dict) else {}
    visual = tracks.get("visual") if isinstance(tracks.get("visual"), dict) else {}

    def _n(key):
        lst = visual.get(key)
        return len(lst) if isinstance(lst, list) else 0

    emit("A+C", "done")

    # ---- 音频合流：先视觉 → 再试侧耳；离线/失败/超时只标 missing + warnings，不阻塞视觉结果 ----
    emit("B", "running")
    try:
        audio_result = audio_merge.attach_ear_audio(
            timeline, src_path, out_dir=out_dir, duration_s=timeline.get("duration_s"),
            on_progress=lambda info: _emit_ear_progress(emit_step, info),
            cancel_event=cancel_event)
        timeline = _reload_timeline(tl_path, timeline)
        visual = ((timeline.get("tracks") or {}).get("visual") or {})
    except audio_merge.EarCancelled:
        raise _TaskCancelled()
    except _TaskCancelled:
        raise
    except Exception as e:
        audio_result = {"status": audio_merge.AUDIO_TRACK_MISSING,
                        "code": "ERR_EAR_MERGE_FAILED",
                        "error": "%s: %s" % (type(e).__name__, e)}
        timeline["audio_track"] = audio_merge.AUDIO_TRACK_MISSING
        w = timeline.get("warnings") if isinstance(timeline.get("warnings"), list) else []
        timeline["warnings"] = list(w) + [
            "audio_track:missing（ERR_EAR_MERGE_FAILED: %s: %s）" % (type(e).__name__, e)]
        try:
            with open(tl_path, "w", encoding="utf-8") as f:
                json.dump(timeline, f, ensure_ascii=False, indent=2)
        except Exception:
            pass
    w_now = timeline.get("warnings") if isinstance(timeline.get("warnings"), list) else []
    emit("B", "done", warnings=list(w_now))

    emit("E", "running")
    stages = (bench or {}).get("stages_ms") if isinstance((bench or {}).get("stages_ms"), dict) else {}
    elapsed_ms = stages.get("total")
    audio_ms = audio_result.get("elapsed_ms") if isinstance(audio_result, dict) else None
    if isinstance(elapsed_ms, (int, float)) and isinstance(audio_ms, (int, float)):
        elapsed_ms = round(float(elapsed_ms) + float(audio_ms), 1)
    # v3：E 阶段生成 L0/L1/L2/L2.5 分层产物（失败只记 warning，不影响分析主流程）
    layer_warns = _write_layers_safe(out_dir, timeline)
    warnings = timeline.get("warnings") if isinstance(timeline.get("warnings"), list) else []
    if layer_warns:
        warnings = list(warnings) + layer_warns
    body = {
        "ok": True,
        "id": media_id,
        "media_id": media_id,
        "summary": {
            "schema_version": timeline.get("schema_version"),
            "duration_s": timeline.get("duration_s"),
            "shots": _n("shots"),
            "keyframes": _n("keyframes"),
            "ocr": _n("ocr"),
            "objects": _n("objects"),
            "objects_status": visual.get("objects_status", "disabled"),
            "audio_track": timeline.get("audio_track", "missing"),
            "elapsed_ms": elapsed_ms,
        },
        "warnings": warnings,
        "quality": timeline.get("quality"),
        "alignment_check": timeline.get("alignment_check"),
        "timeline_path": tl_path,
        "out_dir": out_dir,
    }
    emit("E", "done")
    return 200, body


# ---------------------------------------------------------------------------
# 显微探针（v0.6）：参数校验 / 结果裁剪 / 产物白名单
# ---------------------------------------------------------------------------

def _json_safe(obj):
    """numpy 标量等 → 原生 JSON 类型（default=str 兜底，不把异常对象写进产物）。"""
    return json.loads(json.dumps(obj, ensure_ascii=False, default=str))


def _parse_probe_fps(raw):
    if raw is None:
        return MICRO_PROBE_DEFAULT_FPS
    fps = _num(raw)
    if fps is None or fps != int(fps) or int(fps) not in MICRO_PROBE_FPS_ALLOWED:
        raise SenseError(400, "fps 只允许 15 / 30 / 60（默认 30）", "ERR_BAD_FPS")
    return int(fps)


def _parse_probe_roi(raw):
    if raw is None:
        return None
    if not isinstance(raw, (list, tuple)) or len(raw) != 4:
        raise SenseError(400, "roi 需要是 [x,y,w,h] 四元数组，或省略/为 null", "ERR_BAD_ROI")
    vals = [_num(v) for v in raw]
    if any(v is None for v in vals):
        raise SenseError(400, "roi 需要四个有限数字 [x,y,w,h]", "ERR_BAD_ROI")
    if any(v < 0 for v in vals) or vals[2] <= 0 or vals[3] <= 0:
        raise SenseError(400, "roi 需要非负 x/y、正数 w/h", "ERR_BAD_ROI")
    if any(v != int(v) for v in vals):
        raise SenseError(400, "roi 坐标需为整数像素", "ERR_BAD_ROI")
    return [int(v) for v in vals]


def _parse_probe_seed_points(raw):
    if raw is None:
        return None
    if not isinstance(raw, (list, tuple)) or len(raw) < 2 or len(raw) > 16:
        raise SenseError(400, "seed_points 需要至少 2 个 [x,y] 点（最多 16 个），或省略/为 null",
                         "ERR_BAD_SEED_POINTS")
    pts = []
    for p in raw:
        if not isinstance(p, (list, tuple)) or len(p) != 2:
            raise SenseError(400, "seed_points 的每一项都需要是 [x,y]", "ERR_BAD_SEED_POINTS")
        x, y = _num(p[0]), _num(p[1])
        if x is None or y is None:
            raise SenseError(400, "seed_points 的坐标需要是有限数字", "ERR_BAD_SEED_POINTS")
        pts.append([x, y])
    return pts


def _parse_probe_band(raw):
    if raw is None:
        return None
    if not isinstance(raw, (list, tuple)) or len(raw) != 2:
        raise SenseError(400, "band_hz 需要是 [lo, hi]（Hz），或省略/为 null", "ERR_BAD_BAND")
    lo, hi = _num(raw[0]), _num(raw[1])
    if lo is None or hi is None or lo < 0 or hi <= lo:
        raise SenseError(400, "band_hz 需要 0 <= lo < hi（Hz）", "ERR_BAD_BAND")
    return [lo, hi]


def _parse_probe_lip(raw):
    """lip：布尔，默认 false；非布尔 → 400 ERR_BAD_LIP。"""
    if raw is None:
        return False
    if isinstance(raw, bool):
        return raw
    raise SenseError(400, "lip 需要是布尔值 true / false（默认 false）", "ERR_BAD_LIP")


def _parse_probe_lip_roi(raw):
    """lip_roi：可选 [x,y,w,h] 四个有限数字（整数像素，x,y>=0, w,h>0）；非法 → 400 ERR_BAD_LIP_ROI。"""
    if raw is None:
        return None
    if not isinstance(raw, (list, tuple)) or len(raw) != 4:
        raise SenseError(400, "lip_roi 需要是 [x,y,w,h] 四元数组，或省略/为 null", "ERR_BAD_LIP_ROI")
    vals = [_num(v) for v in raw]
    if any(v is None for v in vals):
        raise SenseError(400, "lip_roi 需要四个有限数字 [x,y,w,h]", "ERR_BAD_LIP_ROI")
    if any(v < 0 for v in vals) or vals[2] <= 0 or vals[3] <= 0:
        raise SenseError(400, "lip_roi 需要非负 x/y、正数 w/h", "ERR_BAD_LIP_ROI")
    if any(v != int(v) for v in vals):
        raise SenseError(400, "lip_roi 坐标需为整数像素", "ERR_BAD_LIP_ROI")
    return [int(v) for v in vals]


def _parse_probe_pen_long(raw):
    """pen_long：布尔，默认 false；非布尔 → 400 ERR_BAD_PEN_LONG。"""
    if raw is None:
        return False
    if isinstance(raw, bool):
        return raw
    raise SenseError(400, "pen_long 需要是布尔值 true / false（默认 false）", "ERR_BAD_PEN_LONG")


def _parse_probe_pen_roi(raw):
    """pen_roi：可选 [x,y,w,h] 四个有限数字（整数像素，x,y>=0, w,h>0）；非法 → 400 ERR_BAD_PEN_ROI。"""
    if raw is None:
        return None
    if not isinstance(raw, (list, tuple)) or len(raw) != 4:
        raise SenseError(400, "pen_roi 需要是 [x,y,w,h] 四元数组，或省略/为 null", "ERR_BAD_PEN_ROI")
    vals = [_num(v) for v in raw]
    if any(v is None for v in vals):
        raise SenseError(400, "pen_roi 需要四个有限数字 [x,y,w,h]", "ERR_BAD_PEN_ROI")
    if any(v < 0 for v in vals) or vals[2] <= 0 or vals[3] <= 0:
        raise SenseError(400, "pen_roi 需要非负 x/y、正数 w/h", "ERR_BAD_PEN_ROI")
    if any(v != int(v) for v in vals):
        raise SenseError(400, "pen_roi 坐标需为整数像素", "ERR_BAD_PEN_ROI")
    return [int(v) for v in vals]


_PROBE_ALIGN_KEYS = ("lag_ms", "peak_corr", "second_corr", "sharpness", "reliable", "hop_ms",
                     "max_lag_ms", "reason", "thresholds", "sign_convention", "method", "warnings")
_PROBE_PROJ_KEYS = ("evidence_kind", "state", "point_count", "segment_count", "valid_candidates",
                    "active_frame_total", "rigid_ratio", "width", "height", "audio_band_h",
                    "active_intervals", "canvas_transform", "warnings", "notes")
_PROBE_LIP_KEYS = ("ok", "mode", "error", "message", "evidence_kind", "alignment_evidence_kind",
                   "not_speech_recognition", "roi", "roi_mode", "roi_local", "roi_offset",
                   "face_box", "t0", "t1", "frame_count", "fps_requested", "fps_effective",
                   "openness_mean", "mouth_active_frames", "mouth_active_frame_ratio",
                   "mouth_active_s", "mouth_active_ratio", "audio_available",
                   "audio_active_s", "audio_active_ratio", "overlap_s",
                   "mouth_without_audio_s", "audio_without_mouth_s", "overlap_jaccard",
                   "alignment", "confidence", "confidence_reason", "reason",
                   "thresholds", "warnings", "note")
_PROBE_PEN_LONG_KEYS = ("ok", "mode", "error", "message", "evidence_kind", "calibration_state",
                        "not_text_recognition", "t0", "t1", "coord_space", "roi_mode", "roi",
                        "roi_offset", "frame_count", "fps_effective", "tracked_frames",
                        "tracking_rate", "summary", "pen_down_total_s", "onset_peaks_count",
                        "onset_peaks_effective_count", "onset_peaks_voice_suppressed",
                        "flux_threshold", "audio_available", "audio_error", "visual_error",
                        "thresholds", "warnings", "note")
_PROBE_MAX_ONSETS = 200
_PROBE_MAX_INTERVALS = 200


def _probe_trim_result(full, mid):
    """micro_probe(track_project) 返回 → 可 JSON 化、无绝对路径、大小受控的摘要子集。

    必须包含：track 摘要（每 seed 有效/丢失点数）、audio 摘要（onset 计数 / active 区间）、
    align（lag_ms/peak_corr/reliable 或 null）、projection 摘要、frames 摘要与 warnings。
    大数组（逐帧路径 / 逐 seed samples / 逐帧 audio 曲线）只留计数。
    """
    full = _json_safe(full if isinstance(full, dict) else {})
    frames = full.get("frames") if isinstance(full.get("frames"), dict) else {}
    track = full.get("track") if isinstance(full.get("track"), dict) else {}
    audio = full.get("audio") if isinstance(full.get("audio"), dict) else {}
    proj = full.get("projection") if isinstance(full.get("projection"), dict) else {}
    align_in = full.get("align") if isinstance(full.get("align"), dict) else None

    seeds_out = []
    valid_total = 0
    sample_total = 0
    for s in track.get("seeds") or []:
        if not isinstance(s, dict):
            continue
        sm = s.get("samples") if isinstance(s.get("samples"), list) else []
        vf = s.get("valid_frames")
        if not isinstance(vf, int):
            vf = sum(1 for x in sm if isinstance(x, dict) and x.get("valid"))
        seeds_out.append({
            "id": s.get("id"), "x0": s.get("x0"), "y0": s.get("y0"),
            "sample_count": len(sm), "valid_frames": vf,
            "lost_frames": max(0, len(sm) - vf),
            "lost_at": s.get("lost_at"), "valid_ratio": s.get("valid_ratio"),
        })
        valid_total += vf
        sample_total += len(sm)

    onsets_all = audio.get("onset_times") if isinstance(audio.get("onset_times"), list) else []
    active_all = audio.get("active_intervals") if isinstance(audio.get("active_intervals"), list) else []
    onsets = onsets_all[:_PROBE_MAX_ONSETS]
    active = active_all[:_PROBE_MAX_INTERVALS]
    align = None
    if align_in is not None:
        align = {k: align_in.get(k) for k in _PROBE_ALIGN_KEYS if k in align_in}
        align.setdefault("lag_ms", None)
        align.setdefault("peak_corr", None)
        align.setdefault("reliable", False)
        if align_in.get("ok") is False:
            align["ok"] = False
            align["available"] = align_in.get("available", False)
    proj_out = {k: proj.get(k) for k in _PROBE_PROJ_KEYS if k in proj}
    warn_all = full.get("warnings") if isinstance(full.get("warnings"), list) else []
    audio_out = {
        "evidence_kind": audio.get("evidence_kind"),
        "sample_rate": audio.get("sample_rate"),
        "band_hz": audio.get("band_hz"),
        "hop_ms": audio.get("hop_ms"),
        "win_ms": audio.get("win_ms"),
        "frames": len(audio.get("t") or []),
        "peak_rms": audio.get("peak_rms"),
        "peak_t": audio.get("peak_t"),
        "onset_count": len(onsets_all),
        "onset_times": onsets,
        "onset_times_truncated": len(onsets_all) > len(onsets),
        "active_count": len(active_all),
        "active_intervals": active,
        "active_intervals_truncated": len(active_all) > len(active),
        "threshold": audio.get("threshold"),
        "truncated": audio.get("truncated"),
        "warnings": audio.get("warnings") or [],
    }
    if audio.get("ok") is False or audio.get("available") is False:
        audio_out["ok"] = False
        audio_out["available"] = False
        audio_out["error"] = audio.get("error")
        audio_out["reason"] = audio.get("reason") or audio.get("message")
    trimmed = {
        "mode": full.get("mode") or "track_project",
        "evidence_kind": full.get("evidence_kind") or "measured",
        "media_id": mid,
        "t0": full.get("t0"), "t1": full.get("t1"),
        "t0_req": full.get("t0_req"), "t1_req": full.get("t1_req"),
        "truncated": bool(full.get("truncated")),
        "fps_requested": full.get("fps_requested"),
        "roi": full.get("roi"),
        "rigid_ratio": full.get("rigid_ratio"),
        "limits": full.get("limits"),
        "frames": {
            "frame_count": frames.get("frame_count"),
            "source_fps": frames.get("source_fps"),
            "fps_requested": frames.get("fps_requested"),
            "fmt_start_s": frames.get("fmt_start_s"),
            "v_start_s": frames.get("v_start_s"),
            "truncated": frames.get("truncated"),
            "truncated_reason": frames.get("truncated_reason"),
            "pts_source": frames.get("pts_source"),
        },
        "track": {
            "seed_mode": track.get("seed_mode"),
            "method": track.get("method"),
            "coord_space": track.get("coord_space"),
            "image_size": track.get("image_size"),
            "frame_times_len": len(track.get("frame_times") or []),
            "sample_total": sample_total,
            "valid_frames_total": valid_total,
            "lost_frames_total": max(0, sample_total - valid_total),
            "seeds": seeds_out,
            "warnings": track.get("warnings") or [],
        },
        "audio": audio_out,
        "align": align,
        "projection": proj_out,
        "warnings": warn_all,
    }
    lip_in = full.get("lip") if isinstance(full.get("lip"), dict) else None
    if lip_in is not None:
        lip_out = {k: lip_in.get(k) for k in _PROBE_LIP_KEYS if k in lip_in}
        ivs = lip_in.get("mouth_active_intervals")
        if isinstance(ivs, list):
            lip_out["mouth_active_intervals"] = ivs[:_PROBE_MAX_INTERVALS]
            lip_out["mouth_active_intervals_truncated"] = len(ivs) > _PROBE_MAX_INTERVALS
        # 逐帧数组只留计数（result.json 大小受控；量测摘要与阈值完整保留）
        lip_out["per_frame"] = {
            "t": len(lip_in.get("t") or []),
            "openness": len(lip_in.get("openness") or []),
            "activity": len(lip_in.get("activity") or []),
            "mouth_active": len(lip_in.get("mouth_active") or []),
        }
        trimmed["lip"] = lip_out
    pen_in = full.get("pen_long") if isinstance(full.get("pen_long"), dict) else None
    if pen_in is not None:
        pen_out = {k: pen_in.get(k) for k in _PROBE_PEN_LONG_KEYS if k in pen_in}
        # 逐帧数组只留计数（result.json 大小受控；摘要/阈值/校准状态完整保留）
        frames_in = pen_in.get("frames")
        pen_out["frames_count"] = len(frames_in) if isinstance(frames_in, list) else 0
        spans = pen_in.get("pen_down_spans")
        if isinstance(spans, list):
            pen_out["pen_down_spans"] = spans[:_PROBE_MAX_INTERVALS]
            pen_out["pen_down_spans_truncated"] = len(spans) > _PROBE_MAX_INTERVALS
        peaks = pen_in.get("onset_peaks")
        if isinstance(peaks, list):
            pen_out["onset_peaks"] = peaks[:_PROBE_MAX_ONSETS]
            pen_out["onset_peaks_truncated"] = len(peaks) > _PROBE_MAX_ONSETS
        trimmed["pen_long"] = pen_out
    return trimmed


_PROBE_ARTIFACTS = (("projection.png", "projection"),)


def _probe_artifacts(mid, probe_id, probe_dir):
    """只列实际存在、在白名单里的产物（带同源相对 URL，不含绝对路径）。"""
    out = []
    for name, kind in _PROBE_ARTIFACTS:
        p = os.path.join(probe_dir, name)
        if not os.path.isfile(p):
            continue
        try:
            size = os.path.getsize(p)
        except OSError:
            size = None
        out.append({"name": name, "kind": kind, "content_type": "image/png", "bytes": size,
                    "url": "/api/sense/media/%s/micro_probe/%s/%s" % (mid, probe_id, name)})
    return out


class SenseHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "our-sense/" + VERSION
    sys_version = ""

    # ---- 基础设施 ----
    def log_message(self, fmt, *args):
        try:
            msg = fmt % args
            msg = re.sub(r"(?i)(token=)[^&\s\"]+", r"\1***", str(msg))
            sys.stderr.write("[our-sense] %s - %s\n" % (self.address_string(), msg))
            sys.stderr.flush()
        except Exception:
            pass

    def _send_json(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def _err(self, status, message, code=None):
        obj = {"ok": False, "error": str(message)}
        if code:
            obj["code"] = code
        self._send_json(status, obj)

    def _read_json(self, allow_empty=False):
        raw_len = self.headers.get("Content-Length")
        n = 0
        if raw_len:
            try:
                n = int(raw_len)
            except ValueError:
                raise SenseError(400, "invalid Content-Length", "ERR_BAD_REQUEST")
        if n < 0:
            raise SenseError(400, "invalid Content-Length", "ERR_BAD_REQUEST")
        if n > MAX_BODY:
            raise SenseError(413, "request body too large", "ERR_BODY_TOO_LARGE")
        if n == 0:
            if allow_empty:
                return {}
            raise SenseError(400, "empty request body (JSON object expected)", "ERR_BAD_REQUEST")
        raw = self.rfile.read(n)
        try:
            obj = json.loads(raw.decode("utf-8"))
        except Exception as e:
            raise SenseError(400, "invalid JSON body: %s" % e, "ERR_BAD_REQUEST")
        if not isinstance(obj, dict):
            raise SenseError(400, "JSON body must be an object", "ERR_BAD_REQUEST")
        return obj

    def _parse(self):
        return unquote(urlparse(self.path).path)

    def _query_token(self):
        try:
            vals = parse_qs(urlparse(self.path).query).get("token")
            return vals[0] if vals else None
        except Exception:
            return None

    @staticmethod
    def _is_media_asset_path(path):
        """仅 /api/sense/media/<id>/file、/frame/<name>、/micro_probe/<pid>/<name> 允许 query token。"""
        return re.match(r"^/api/sense/media/[^/]+/(file|frame/.+|micro_probe/[^/]+/[^/]+)$",
                        path or "") is not None

    @staticmethod
    def _is_ear_path(path):
        return path == EAR_PROXY_PREFIX or path.startswith(EAR_PROXY_PREFIX + "/")

    @staticmethod
    def _is_ear_query_token_path(path):
        return path in EAR_QUERY_TOKEN_PATHS

    def _proxy_ear(self, method, head_only=False):
        """把 /api/ear/* 转发到进程内 ear 服务（去掉 /api/ear 前缀；保留 query；流式回传响应）。
        补 X-Ear-Token: <内部 token>；绝不把内部 token 回传给客户端。"""
        svc = _EAR_SERVICE
        if not svc or not svc.get("port"):
            self._err(502, "embedded ear service is not available", "ERR_EAR_UNAVAILABLE")
            return
        raw = urlparse(self.path)
        path = unquote(raw.path)
        target = path[len(EAR_PROXY_PREFIX):] or "/"
        qpairs = [(k, v) for (k, v) in parse_qsl(raw.query, keep_blank_values=True) if k != "token"]
        if qpairs:
            target += "?" + urlencode(qpairs, doseq=True)
        body = None
        cl = self.headers.get("Content-Length")
        if cl is not None:
            try:
                n = int(cl)
            except ValueError:
                self._err(400, "invalid Content-Length", "ERR_BAD_REQUEST")
                return
            if n < 0:
                self._err(400, "invalid Content-Length", "ERR_BAD_REQUEST")
                return
            if n > EAR_PROXY_MAX_BODY:
                self._err(413, "request body too large", "ERR_BODY_TOO_LARGE")
                return
            body = self.rfile.read(n) if n else b""
        hdrs = {}
        for k in ("Accept", "Range", "Content-Type"):
            v = self.headers.get(k)
            if v:
                hdrs[k] = v
        if body is not None:
            hdrs["Content-Length"] = str(len(body))
        hdrs["X-Ear-Token"] = svc["token"]
        upstream_method = "GET" if method == "HEAD" else method
        timeout = EAR_PROXY_TIMEOUT_LONG_S if method == "POST" else EAR_PROXY_TIMEOUT_S
        conn = http.client.HTTPConnection("127.0.0.1", int(svc["port"]), timeout=timeout)
        try:
            try:
                conn.request(upstream_method, target, body=body, headers=hdrs)
                resp = conn.getresponse()
            except Exception as e:  # noqa: BLE001
                self._err(502, "embedded ear service unavailable (%s)" % type(e).__name__,
                          "ERR_EAR_UNAVAILABLE")
                return
            self.send_response(resp.status)
            for k, v in resp.getheaders():
                if k.lower() in EAR_PROXY_BAD_RESPONSE_HEADERS:
                    continue
                self.send_header(k, v)
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            if head_only or method == "HEAD":
                return
            try:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass
        finally:
            try:
                conn.close()
            except Exception:
                pass

    # ---- 鉴权 ----
    def _auth_ok(self, allow_query_token=False):
        tok = AUTH_TOKEN
        got = self.headers.get("X-Sense-Token")
        if not got and allow_query_token:
            got = self._query_token()
        if not tok or not got:
            return False
        try:
            return hmac.compare_digest(str(got), str(tok))
        except Exception:
            return False

    def _unauthorized(self):
        self.close_connection = True
        self._send_json(401, {"ok": False, "code": "UNAUTHORIZED",
                              "error": "missing or invalid X-Sense-Token"})

    # ---- OPTIONS（不发 CORS 头） ----
    def do_OPTIONS(self):
        path = self._parse()
        if self._is_ear_path(path):
            if not self._auth_ok(allow_query_token=False):
                self._unauthorized()
                return
            self._proxy_ear("OPTIONS")
            return
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()

    # ---- GET ----
    def do_GET(self):
        self._handle_get(head_only=False)

    def do_HEAD(self):
        self._handle_get(head_only=True)

    def _handle_get(self, head_only=False):
        try:
            path = self._parse()
            asset = self._is_media_asset_path(path)
            ear_asset = self._is_ear_path(path) and self._is_ear_query_token_path(path)
            stream_asset = path == "/api/sense/live/stream"
            if not self._auth_ok(allow_query_token=asset or ear_asset or stream_asset):
                self._unauthorized()
                return
            if self._is_ear_path(path):
                self._proxy_ear("HEAD" if head_only else "GET", head_only=head_only)
                return
            if head_only:
                m = re.match(r"^/api/sense/media/([^/]+)/file$", path)
                if m:
                    self._serve_media_file(m.group(1), head_only=True)
                    return
                m = re.match(r"^/api/sense/media/([^/]+)/frame/(.+)$", path)
                if m:
                    self._serve_frame(m.group(1), m.group(2), head_only=True)
                    return
                m = re.match(r"^/api/sense/media/([^/]+)/micro_probe/([^/]+)/([^/]+)$", path)
                if m:
                    self._serve_probe_artifact(m.group(1), m.group(2), m.group(3), head_only=True)
                    return
                self.send_response(405)
                body = json.dumps({"ok": False, "code": "ERR_METHOD_NOT_ALLOWED",
                                   "error": "HEAD 仅支持 /api/sense/media/<id>/file、/frame/<name> 与 /micro_probe/<pid>/<name>"},
                                  ensure_ascii=False).encode("utf-8")
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Allow", "GET")
                self.end_headers()
                return
            if path == "/health":
                self._send_json(200, {"ok": True, "name": NAME, "version": VERSION})
                return
            if path == "/status":
                self._send_json(200, self._status())
                return
            if path == "/api/sense/system":
                self._send_json(200, _system_snapshot())
                return
            if path == "/models":
                self._send_json(200, self._models())
                return
            if path == "/api/sense/media":
                self._send_json(200, {"ok": True, "items": _scan_media(DATA_DIR)})
                return
            if path == "/api/sense/config":
                self._send_json(200, {"ok": True, "config": _read_config()})
                return
            if path == "/api/sense/library":
                self._send_json(200, library_index.status(DATA_DIR))
                return
            if path == "/api/sense/library/search":
                self._handle_library_search()
                return
            if path == "/api/sense/live/minutes":
                self._send_json(200, _live_minutes())
                return
            if path == "/api/sense/live/stream":
                self._handle_live_stream()
                return
            m = re.match(r"^/api/sense/outline/([^/]+)$", path)
            if m:
                self._handle_outline(m.group(1))
                return
            m = re.match(r"^/api/sense/search/([^/]+)$", path)
            if m:
                self._handle_search(m.group(1))
                return
            m = re.match(r"^/api/sense/objects/([^/]+)$", path)
            if m:
                self._handle_objects(m.group(1))
                return
            m = re.match(r"^/api/sense/timeline/(.+)$", path)
            if m:
                self._handle_timeline(m.group(1))
                return
            m = re.match(r"^/api/sense/media/([^/]+)/file$", path)
            if m:
                self._serve_media_file(m.group(1), head_only=False)
                return
            m = re.match(r"^/api/sense/media/([^/]+)/frame/(.+)$", path)
            if m:
                self._serve_frame(m.group(1), m.group(2), head_only=False)
                return
            m = re.match(r"^/api/sense/media/([^/]+)/micro_probe/([^/]+)/([^/]+)$", path)
            if m:
                self._serve_probe_artifact(m.group(1), m.group(2), m.group(3), head_only=False)
                return
            m = re.match(r"^/api/sense/media/([^/]+)/highlights/export$", path)
            if m:
                self._handle_highlights_export(m.group(1))
                return
            m = re.match(r"^/api/sense/task/(.+)$", path)
            if m:
                self._handle_task_get(m.group(1))
                return
            if path == "/api/sense/live":
                _qs = parse_qs(urlparse(self.path).query)
                _ss = (_qs.get("since_seq") or [None])[0]
                self._send_json(200, _live_get(_ss))
                return
            if path == "/api/sense/tasks":
                self._handle_tasks_list()
                return
            self._err(404, "not found: GET %s" % path, "ERR_NOT_FOUND")
        except SenseError as e:
            self._err(e.status, e.message, e.code)
        except Exception as e:
            traceback.print_exc()
            self._err(500, "internal error: %s" % e, "ERR_INTERNAL")

    def _method_not_allowed(self, allow="GET, HEAD"):
        body = json.dumps({"ok": False, "code": "ERR_METHOD_NOT_ALLOWED",
                           "error": "method not allowed"}, ensure_ascii=False).encode("utf-8")
        self.send_response(405)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Allow", allow)
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def do_PUT(self):
        self._method_not_allowed()

    def do_DELETE(self):
        self._method_not_allowed()

    def do_PATCH(self):
        self._method_not_allowed()

    # ---- GET 处理器：timeline / task / 媒体文件 / 关键帧 ----
    def _handle_timeline(self, mid):
        if not isinstance(mid, str) or not SAFE_ID.match(mid):
            raise SenseError(400, "id 不合法：需为以字母数字开头的安全标识（不允许路径分隔符）", "ERR_BAD_ID")
        timeline = _load_media_timeline(mid)
        media_root = os.path.realpath(os.path.join(DATA_DIR, "media"))
        media_dir = os.path.realpath(os.path.join(media_root, mid))
        if media_dir != media_root and not media_dir.startswith(media_root + os.sep):
            raise SenseError(400, "id 不合法", "ERR_BAD_ID")
        peaks = _compute_waveform(media_dir)
        has_rel, jcount = _judgment_stats(DATA_DIR, mid, timeline)
        self._send_json(200, {
            "ok": True,
            "id": mid,
            "timeline": timeline,
            "waveform_peaks": peaks,
            "waveform_available": bool(peaks),
            "has_relations": has_rel,
            "judgment_count": jcount,
            "probe_count": _count_probe_results(DATA_DIR, mid),
        })

    # ---- v3 分层检索端点（GET；旧素材惰性补齐层文件）----

    def _handle_outline(self, mid):
        if not isinstance(mid, str) or not SAFE_ID.match(mid):
            raise SenseError(400, "id 不合法：需为以字母数字开头的安全标识（不允许路径分隔符）", "ERR_BAD_ID")
        timeline = _load_media_timeline(mid)
        media_dir, index, manifest, warnings = _ensure_layers(mid, timeline)
        l4 = index.get("l4") if isinstance(index.get("l4"), dict) else sense_layer.collect_l4(media_dir)
        out = sense_layer.build_outline(mid, timeline, index, l4=l4)
        if warnings:
            cand = dict(out)
            cand["warning"] = "；".join(warnings)
            if sense_layer._jlen(cand) <= sense_layer.OUTLINE_MAX_CHARS:
                out = cand
        self._send_json(200, out)

    def _handle_search(self, mid):
        if not isinstance(mid, str) or not SAFE_ID.match(mid):
            raise SenseError(400, "id 不合法：需为以字母数字开头的安全标识（不允许路径分隔符）", "ERR_BAD_ID")
        qs = parse_qs(urlparse(self.path).query)
        q = (qs.get("q") or [""])[0].strip()
        if not q:
            raise SenseError(400, "q 需要是非空关键词", "ERR_BAD_QUERY")
        if len(q) > 200:
            raise SenseError(400, "q 过长（最多 200 字）", "ERR_BAD_QUERY")
        limit = sense_layer.SEARCH_LIMIT_DEFAULT
        raw_limit = (qs.get("limit") or [None])[0]
        if raw_limit is not None and str(raw_limit).strip() != "":
            n = _num(raw_limit)
            if n is None or n != int(n) or int(n) < 1:
                raise SenseError(400, "limit 需要是正整数（默认 10，上限 50）", "ERR_BAD_LIMIT")
            limit = min(int(n), sense_layer.SEARCH_LIMIT_MAX)
        tracks = qs.get("tracks")
        tracks_v = None
        if tracks:
            tracks_v = [t.strip() for v in tracks for t in str(v).split(",") if t.strip()]
        timeline = _load_media_timeline(mid)
        media_dir, index, manifest, warnings = _ensure_layers(mid, timeline)
        out = sense_layer.search(timeline, index, q, tracks=tracks_v, limit=limit,
                                 max_chars=sense_layer.SEARCH_MAX_CHARS, mid=mid)
        self._send_json(200, out)

    def _handle_objects(self, mid):
        if not isinstance(mid, str) or not SAFE_ID.match(mid):
            raise SenseError(400, "id 不合法：需为以字母数字开头的安全标识（不允许路径分隔符）", "ERR_BAD_ID")
        qs = parse_qs(urlparse(self.path).query)
        raw_track = (qs.get("track_id") or [None])[0]
        track_id = raw_track.strip() if isinstance(raw_track, str) and raw_track.strip() else None
        raw_t0 = (qs.get("t0") or [None])[0]
        raw_t1 = (qs.get("t1") or [None])[0]
        t0 = _num(raw_t0) if raw_t0 not in (None, "") else None
        t1 = _num(raw_t1) if raw_t1 not in (None, "") else None
        if raw_t0 not in (None, "") and t0 is None:
            raise SenseError(400, "t0 需要是有限数字（单位：秒）", "ERR_BAD_RANGE")
        if raw_t1 not in (None, "") and t1 is None:
            raise SenseError(400, "t1 需要是有限数字（单位：秒）", "ERR_BAD_RANGE")
        if t0 is not None and t1 is not None and t1 < t0:
            raise SenseError(400, "区间不对：t1 必须 >= t0", "ERR_BAD_RANGE")
        limit = sense_layer.OBJECTS_LIMIT_DEFAULT
        raw_limit = (qs.get("limit") or [None])[0]
        if raw_limit is not None and str(raw_limit).strip() != "":
            n = _num(raw_limit)
            if n is None or n != int(n) or int(n) < 1:
                raise SenseError(400, "limit 需要是正整数（默认 15，上限 50）", "ERR_BAD_LIMIT")
            limit = min(int(n), sense_layer.OBJECTS_LIMIT_MAX)
        timeline = _load_media_timeline(mid)
        media_dir, index, manifest, warnings = _ensure_layers(mid, timeline)
        ot = None
        try:
            with open(os.path.join(media_dir, "tracks", "objects.json"), "r", encoding="utf-8") as f:
                ot = json.load(f)
        except Exception:
            ot = None
        if not isinstance(ot, dict) or not isinstance(ot.get("tracks"), list):
            ot = sense_layer.make_object_tracks(timeline)  # 写盘失败时内存兜底
        out = sense_layer.objects_view(mid, ot, t0=t0, t1=t1, track_id=track_id, limit=limit)
        self._send_json(200, out)

    def _handle_tasks_list(self):
        """GET /api/sense/tasks：活动与近期任务列表（供面板恢复/接管显示后台任务）。"""
        with _TASKS_LOCK:
            _prune_tasks_locked()
            ordered = sorted(_TASKS.values(), key=lambda t: t.get("created_ts") or 0.0, reverse=True)
            tasks = [_task_public(t) for t in ordered]
        active = sum(1 for t in tasks if t.get("state") in ("queued", "running"))
        self._send_json(200, {"ok": True, "tasks": tasks, "active": active})

    def _handle_task_get(self, tid):
        with _TASKS_LOCK:
            task = _TASKS.get(tid) if isinstance(tid, str) else None
            if task is None:
                raise SenseError(404, "未找到任务 %s（任务注册表只存内存；服务重启会丢失）" % tid,
                                 "ERR_TASK_NOT_FOUND")
            out = _task_public(task)
        self._send_json(200, out)

    def _serve_media_file(self, mid, head_only=False):
        if not isinstance(mid, str) or not SAFE_ID.match(mid):
            raise SenseError(400, "id 不合法：需为以字母数字开头的安全标识（不允许路径分隔符）", "ERR_BAD_ID")
        media_root = os.path.realpath(os.path.join(DATA_DIR, "media"))
        media_dir = os.path.realpath(os.path.join(media_root, mid))
        if media_dir != media_root and not media_dir.startswith(media_root + os.sep):
            raise SenseError(400, "id 不合法", "ERR_BAD_ID")
        if not os.path.isdir(media_dir):
            raise SenseError(404, "未找到媒体 %s" % mid, "ERR_MEDIA_NOT_FOUND")
        src = _resolve_source(media_dir)
        if not src:
            raise SenseError(404, "该媒体没有可用的源文件（缺少 source.json / media_meta.json 源路径 / audio16k.wav）",
                             "ERR_SOURCE_UNKNOWN")
        src = _preview_source(src, media_dir)
        try:
            size = os.path.getsize(src)
        except OSError:
            raise SenseError(404, "源文件不可读", "ERR_SOURCE_UNKNOWN")
        ctype = mimetypes.guess_type(src)[0] or "application/octet-stream"
        try:
            rng = parse_range_header(self.headers.get("Range"), size)
        except RangeNotSatisfiable:
            body = json.dumps({"ok": False, "code": "ERR_RANGE_NOT_SATISFIABLE",
                               "error": "Range 不可满足（文件大小 %d 字节）" % size},
                              ensure_ascii=False).encode("utf-8")
            self.send_response(416)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Content-Range", "bytes */%d" % size)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "no-store")
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass
            return
        if rng is None:
            start, end, status = 0, size - 1, 200
        else:
            start, end = rng
            status = 206
        length = 0 if size <= 0 else (end - start + 1)
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if status == 206:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.send_header("Cache-Control", "no-store")
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        if head_only or length <= 0:
            return
        try:
            with open(src, "rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def _serve_frame(self, mid, name, head_only=False):
        if not isinstance(mid, str) or not SAFE_ID.match(mid):
            raise SenseError(400, "id 不合法：需为以字母数字开头的安全标识（不允许路径分隔符）", "ERR_BAD_ID")
        if (not isinstance(name, str) or "/" in name or "\\" in name or ".." in name
                or not FRAME_NAME_RE.match(name)):
            raise SenseError(400, "frame name 不合法：仅允许 keyframes 下的安全文件名 k_*.jpg（不允许 .. / 斜杠）",
                             "ERR_BAD_FRAME_NAME")
        media_root = os.path.realpath(os.path.join(DATA_DIR, "media"))
        media_dir = os.path.realpath(os.path.join(media_root, mid))
        if media_dir != media_root and not media_dir.startswith(media_root + os.sep):
            raise SenseError(400, "id 不合法", "ERR_BAD_ID")
        kf_dir = os.path.realpath(os.path.join(media_dir, "keyframes"))
        path = os.path.realpath(os.path.join(kf_dir, name))
        if not path.startswith(kf_dir + os.sep):
            raise SenseError(400, "frame path 越界", "ERR_BAD_FRAME_NAME")
        if not os.path.isfile(path):
            raise SenseError(404, "未找到关键帧 %s" % name, "ERR_FRAME_NOT_FOUND")
        try:
            with open(path, "rb") as f:
                data = f.read()
        except OSError:
            raise SenseError(404, "关键帧不可读 %s" % name, "ERR_FRAME_NOT_FOUND")
        self.send_response(200)
        self.send_header("Content-Type", "image/jpeg")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        if head_only:
            return
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def _serve_probe_artifact(self, mid, probe_id, name, head_only=False):
        """GET/HEAD /api/sense/media/<id>/micro_probe/<probe_id>/<name>：
        白名单 .png 文件名 + 真实路径前缀校验 + 只认已生成文件；返回 image/png。"""
        if not isinstance(mid, str) or not SAFE_ID.match(mid):
            raise SenseError(400, "id 不合法：需为以字母数字开头的安全标识（不允许路径分隔符）", "ERR_BAD_ID")
        if not isinstance(probe_id, str) or not PROBE_ID_RE.match(probe_id):
            raise SenseError(400, "probe_id 不合法（形如 mp-<yyyyMMdd-HHmmss>-<8hex>）", "ERR_BAD_PROBE_ID")
        if (not isinstance(name, str) or "/" in name or "\\" in name or ".." in name
                or not PROBE_ARTIFACT_RE.match(name)):
            raise SenseError(400, "探针产物名不合法：仅允许安全命名的 .png（不允许 .. / 斜杠）",
                             "ERR_BAD_PROBE_ARTIFACT")
        media_root = os.path.realpath(os.path.join(DATA_DIR, "media"))
        media_dir = os.path.realpath(os.path.join(media_root, mid))
        if media_dir != media_root and not media_dir.startswith(media_root + os.sep):
            raise SenseError(400, "id 不合法", "ERR_BAD_ID")
        probe_dir = os.path.realpath(os.path.join(media_dir, "micro_probes", probe_id))
        if not probe_dir.startswith(media_dir + os.sep):
            raise SenseError(400, "probe 路径越界", "ERR_BAD_PROBE_ID")
        path = os.path.realpath(os.path.join(probe_dir, name))
        if not path.startswith(probe_dir + os.sep):
            raise SenseError(400, "探针产物路径越界", "ERR_BAD_PROBE_ARTIFACT")
        if not os.path.isfile(path):
            raise SenseError(404, "未找到探针产物 %s（probe_id=%s）" % (name, probe_id),
                             "ERR_PROBE_ARTIFACT_NOT_FOUND")
        try:
            with open(path, "rb") as f:
                data = f.read()
        except OSError:
            raise SenseError(404, "探针产物不可读 %s" % name, "ERR_PROBE_ARTIFACT_NOT_FOUND")
        self.send_response(200)
        self.send_header("Content-Type", "image/png")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        if head_only:
            return
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def _status(self):
        return {
            "ok": True,
            "name": NAME,
            "version": VERSION,
            "data_dir": DATA_DIR,
            "started_at": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(STARTED_AT or time.time())),
            "uptime_s": round(time.time() - (STARTED_AT or time.time()), 1),
            "ear": ear_client.check_ear(),
            "ear_merged": {"ok": _EAR_SERVICE is not None},
            "analysis_engine": "vision_proto + objects + ear audio merge (P1)",
            "not_implemented": [],
            "active_tasks": _count_active_tasks(),
            "task_count": len(_TASKS),
            "heavy_lock": heavy_lock.inspect_lock(data_dir=DATA_DIR),
            "system": _system_telemetry(),
        }

    def _models(self):
        """模型/侧耳/重模型锁的真实状态（只读，不启动推理）。"""
        return {
            "ok": True,
            "models": [self._vlm_model_entry()],
            "ear": ear_client.check_ear(),
            "heavy_lock": heavy_lock.inspect_lock(data_dir=DATA_DIR),
            "vlm_runtime": self._vlm_runtime(),
            "note": "本地 VLM 按需短命子进程（不常驻）；公开版默认深看仍由宿主 read_image 承担。",
        }

    @staticmethod
    def _vlm_model_entry():
        try:
            st = vlm_client.vlm_status()
        except Exception as e:
            return {"id": "vlm", "name": "Qwen3-VL-2B-Instruct", "kind": "vision-language",
                    "loaded": False, "on_demand": True, "available": False,
                    "error": "%s: %s" % (type(e).__name__, e)}
        return {
            "id": "vlm",
            "name": "Qwen3-VL-2B-Instruct-Q4_K_M",
            "kind": "vision-language",
            "loaded": False,
            "on_demand": True,
            "available": bool(st.get("available")),
            "missing": st.get("missing") or [],
            "model_path": (st.get("model") or {}).get("path"),
            "model_exists": bool((st.get("model") or {}).get("exists")),
            "model_size_bytes": (st.get("model") or {}).get("size_bytes"),
            "mmproj_path": (st.get("mmproj") or {}).get("path"),
            "mmproj_exists": bool((st.get("mmproj") or {}).get("exists")),
            "mmproj_size_bytes": (st.get("mmproj") or {}).get("size_bytes"),
            "llama_cli_path": (st.get("llama_cli") or {}).get("path"),
            "llama_cli_exists": bool((st.get("llama_cli") or {}).get("exists")),
            "evidence_kind": "model_inference",
            "confidence": "low",
        }

    @staticmethod
    def _vlm_runtime():
        try:
            st = vlm_client.vlm_status()
            ok_mem, avail_gib, need_gib = vlm_client.memory_gate()
            reasons = []
            if not st.get("available"):
                reasons.append("ERR_VLM_UNAVAILABLE")
            if not ok_mem:
                reasons.append("ERR_MEMORY_LOW")
            if vlm_client.is_running():
                reasons.append("ERR_HEAVY_LOCK_BUSY")
            return {
                "model_available": bool(st.get("available")),
                "min_available_gib": need_gib,
                "available_gib": avail_gib,
                "memory_ok": bool(ok_mem),
                "inference_running": vlm_client.is_running(),
                "timeout_s": st.get("timeout_s"),
                "max_frames": st.get("max_frames"),
                "max_tokens": st.get("max_tokens"),
                "can_run": not reasons,
                "blocked_by": reasons,
            }
        except Exception as e:
            return {"can_run": False, "blocked_by": ["ERR_VLM_UNAVAILABLE"],
                    "error": "%s: %s" % (type(e).__name__, e)}

    # ---- POST ----
    def do_POST(self):
        try:
            path = self._parse()
            asset = self._is_media_asset_path(path)
            ear_asset = self._is_ear_path(path) and self._is_ear_query_token_path(path)
            if not self._auth_ok(allow_query_token=asset or ear_asset):
                self._unauthorized()
                return
            if self._is_ear_path(path):
                self._proxy_ear("POST")
                return
            if asset:
                # 媒体/帧端点只读：非 GET/HEAD 一律 405
                self._method_not_allowed()
                return
            if path == "/release":
                body = self._read_json(allow_empty=True)
                self._send_json(200, self._release(body))
                return
            if path == "/api/sense/config":
                body = self._read_json()
                patch = _validate_config_patch(body)
                cfg = _read_config()
                cfg.update(patch)
                _write_config(cfg)
                self._send_json(200, {"ok": True, "config": cfg})
                return
            if path == "/api/sense/storage/clear":
                self._handle_storage_clear()
                return
            if path == "/api/sense/panic":
                self._handle_panic()
                return
            m = re.match(r"^/api/sense/task/([^/]+)/cancel$", path)
            if m:
                self._handle_task_cancel(m.group(1))
                return
            m = re.match(r"^/api/sense/media/([^/]+)/attach_audio$", path)
            if m:
                self._handle_attach_audio(m.group(1))
                return
            if path == "/api/sense/window":
                self._handle_window()
                return
            if path == "/api/sense/live/start":
                body = self._read_json(allow_empty=True)
                self._send_json(200, _live_start(body))
                return
            if path == "/api/sense/live/stop":
                body = self._read_json(allow_empty=True)
                self._send_json(200, _live_stop(body))
                return
            if path == "/api/sense/analyze":
                self._handle_analyze()
                return
            if path == "/api/sense/relations":
                self._handle_relations()
                return
            if path == "/api/sense/judge":
                self._handle_judge()
                return
            if path == "/api/sense/search":
                self._handle_search_all()
                return
            if path == "/api/sense/highlights":
                self._handle_highlights()
                return
            if path == "/api/sense/judge_review":
                self._handle_judge_review()
                return
            if path == "/api/sense/judge/review":
                self._handle_judge_review()
                return
            if path == "/api/sense/live/export":
                self._handle_live_export()
                return
            if path == "/api/sense/notes":
                self._handle_notes()
                return
            if path == "/api/sense/deep_look":
                self._handle_deep_look()
                return
            if path == "/api/sense/micro_probe":
                self._handle_micro_probe()
                return
            self._err(404, "not found: POST %s" % path, "ERR_NOT_FOUND")
        except SenseError as e:
            self._err(e.status, e.message, e.code)
        except Exception as e:
            traceback.print_exc()
            self._err(500, "internal error: %s" % e, "ERR_INTERNAL")

    def _handle_storage_clear(self):
        body = self._read_json()
        scope = body.get("scope")
        if not isinstance(scope, str) or not scope.strip():
            raise SenseError(400, "scope 需要是非空字符串（仅支持 public_cache）", "ERR_BAD_SCOPE")
        scope = scope.strip()
        if scope.startswith("private_"):
            # 私有数据不归公开 sidecar 管理
            self._send_json(200, {
                "ok": False, "code": "ERR_NOT_AVAILABLE",
                "error": "私有增强数据不归公开 sidecar 管理；scope=%s 不可用。" % scope,
            })
            return
        if scope != "public_cache":
            raise SenseError(400, "不支持的 scope：%s（仅支持 public_cache）" % scope, "ERR_BAD_SCOPE")
        data_root = os.path.realpath(DATA_DIR)
        freed = 0
        for sub in ("cache", "tmp"):
            d = os.path.realpath(os.path.join(data_root, sub))
            if d == data_root or not d.startswith(data_root + os.sep):
                continue
            if not os.path.isdir(d) or os.path.islink(d):
                continue
            for root, dirs, files in os.walk(d, followlinks=False):
                for fn in files:
                    p = os.path.join(root, fn)
                    try:
                        if os.path.islink(p):
                            continue
                        freed += os.path.getsize(p)
                    except OSError:
                        pass
            try:
                entries = os.listdir(d)
            except OSError:
                entries = []
            for name in entries:
                p = os.path.join(d, name)
                try:
                    if os.path.isdir(p) and not os.path.islink(p):
                        shutil.rmtree(p, ignore_errors=True)
                    else:
                        os.remove(p)
                except OSError:
                    pass
        self._send_json(200, {
            "ok": True, "scope": "public_cache", "freed_bytes": freed,
            "cleared": ["<data>/cache", "<data>/tmp"],
            "kept": ["media/<id>/sense_timeline.json", "media/<id>/keyframes",
                     "media/<id>/relations.json", "media/<id>/judgments",
                     "media/<id>/micro_probes"],
            "note": "public_cache 只清 <data>/cache 与 <data>/tmp；媒体时间轴/关键帧/关系/判断卡/探针产物保留",
        })

    def _handle_task_cancel(self, tid):
        self._read_json(allow_empty=True)
        self._send_json(200, _cancel_task(tid))

    def _handle_attach_audio(self, mid):
        """POST /api/sense/media/<id>/attach_audio：异步补合音频轨（返回 task_id 供轮询）。"""
        self._read_json(allow_empty=True)
        if not isinstance(mid, str) or not SAFE_ID.match(mid):
            raise SenseError(400, "id 不合法：需为以字母数字开头的安全标识（不允许路径分隔符）", "ERR_BAD_ID")
        media_root = os.path.realpath(os.path.join(DATA_DIR, "media"))
        out_dir = os.path.realpath(os.path.join(media_root, mid))
        if out_dir != media_root and not out_dir.startswith(media_root + os.sep):
            raise SenseError(400, "id 不合法", "ERR_BAD_ID")
        if not os.path.isdir(out_dir):
            raise SenseError(404, "未找到媒体 %s" % mid, "ERR_MEDIA_NOT_FOUND")
        timeline = _load_media_timeline(mid)
        if timeline.get("audio_track") == audio_merge.AUDIO_TRACK_OK:
            self._send_json(200, {"ok": True, "already": True, "state": "done",
                                  "media_id": mid, "audio_track": audio_merge.AUDIO_TRACK_OK})
            return
        src = _resolve_source(out_dir)
        if not src:
            raise SenseError(404, "该媒体没有可用的源文件（不能重新提交侧耳分析）", "ERR_SOURCE_UNKNOWN")

        def _find_active_locked():
            for t in _TASKS.values():
                if (t.get("kind") == "attach_audio" and t.get("media_id") == mid
                        and t["state"] in ("queued", "running")):
                    return t
            return None

        with _TASKS_LOCK:
            existing = _find_active_locked()
            existing_tid = existing["task_id"] if existing else None
        if existing_tid:
            self._send_json(200, {"ok": True, "task_id": existing_tid, "media_id": mid,
                                  "async": True, "already": True, "state": "running"})
            return
        task = _create_task(mid, kind="attach_audio")
        if task is None:
            raise SenseError(503, "异步任务数已达上限（%d），请稍后再试" % MAX_TASKS, "ERR_TASK_LIMIT")
        with _TASKS_LOCK:
            other = None
            for t in _TASKS.values():
                if (t.get("kind") == "attach_audio" and t.get("media_id") == mid
                        and t["state"] in ("queued", "running")
                        and t["task_id"] != task["task_id"]):
                    other = t
                    break
            if other is not None:
                _TASKS.pop(task["task_id"], None)
                dup_tid = other["task_id"]
            else:
                dup_tid = None
        if dup_tid is not None:
            self._send_json(200, {"ok": True, "task_id": dup_tid, "media_id": mid,
                                  "async": True, "already": True, "state": "running"})
            return
        dur = _num(timeline.get("duration_s"))
        th = threading.Thread(target=_run_attach_audio,
                              args=(task, mid, out_dir, src, dur),
                              name="sense-attach-" + task["task_id"], daemon=True)
        th.start()
        self._send_json(200, {"ok": True, "async": True, "task_id": task["task_id"],
                              "media_id": mid, "state": "queued"})

    def _handle_panic(self):
        """急停：协作式取消活跃 async 任务 + 清空任务注册表 + 尝试释放本进程持的重模型锁。

        不碰侧耳/摄像头（无权限）；无法杀线程、无法杀正在跑的视觉内核调用。
        """
        try:
            self._read_json(allow_empty=True)
        except SenseError:
            raise
        cancelled = 0
        with _TASKS_LOCK:
            for t in _TASKS.values():
                if t["state"] in ("queued", "running"):
                    cancelled += 1
                t["cancel"].set()
            cleared = len(_TASKS)
            _TASKS.clear()
        released = []
        note = ""
        try:
            if vlm_client.is_running():
                note = "深看推理进行中：未释放本进程正在使用的重模型锁（短命子进程无法从 panic 终止）。"
            else:
                released = heavy_lock.release_owned(pid=os.getpid(), data_dir=DATA_DIR)
        except heavy_lock.HeavyLockError as e:
            note = "释放重模型锁时遇到并发回收（%s），未强删。" % e.message
        except Exception as e:  # noqa: BLE001
            note = "释放重模型锁时异常（%s: %s）。" % (type(e).__name__, e)
        out = {
            "ok": True,
            "cancelled_tasks": cancelled,
            "released_lock": released,
            "cleared": cleared,
        }
        if note:
            out["note"] = note
        self._send_json(200, out)

    def _handle_window(self):
        body = self._read_json()
        mid = body.get("id")
        if not isinstance(mid, str):
            raise SenseError(400, "id 需要是字符串", "ERR_BAD_ID")
        mid = mid.strip()
        if not SAFE_ID.match(mid):
            raise SenseError(400, "id 不合法：需为以字母数字开头的安全标识（不允许路径分隔符）", "ERR_BAD_ID")
        t0 = _num(body.get("t0"))
        t1 = _num(body.get("t1"))
        if t0 is None or t1 is None:
            raise SenseError(400, "t0 和 t1 需要是有限数字（单位：秒）", "ERR_BAD_RANGE")
        if t1 < t0:
            raise SenseError(400, "区间不对：t1 必须 >= t0", "ERR_BAD_RANGE")

        media_root = os.path.realpath(os.path.join(DATA_DIR, "media"))
        media_dir = os.path.realpath(os.path.join(media_root, mid))
        if media_dir != media_root and not media_dir.startswith(media_root + os.sep):
            raise SenseError(400, "id 不合法", "ERR_BAD_ID")
        path = os.path.join(media_dir, "sense_timeline.json")
        if not os.path.isfile(path):
            raise SenseError(404, "未找到媒体 %s 的公开时间轴 sense_timeline.json（P1 仅支持查询已存在的公开时间轴）" % mid,
                             "ERR_NOT_FOUND")
        try:
            with open(path, "r", encoding="utf-8") as f:
                timeline = json.load(f)
        except Exception as e:
            raise SenseError(500, "读取时间轴失败：%s" % e, "ERR_BAD_TIMELINE")
        try:
            result = sense_core.window_query(timeline, t0, t1)
        except ValueError as e:
            raise SenseError(400, str(e), "ERR_BAD_RANGE")
        result["ok"] = True
        result["id"] = mid
        self._send_json(200, result)

    def _release(self, body):
        """释放本进程持有的重模型锁 + 清理过期/僵尸锁（不安全动作不做）。"""
        raw_model = body.get("model") if isinstance(body, dict) else None
        if raw_model is not None and not isinstance(raw_model, str):
            raise SenseError(400, "model 需要是字符串或省略", "ERR_BAD_REQUEST")
        requested = raw_model.strip() if isinstance(raw_model, str) and raw_model.strip() else None
        released = []
        cleaned = []
        note = ""
        # 推理在跑：不释放本进程正在用的锁（释放了别的进程就能抢进来顶爆内存）
        if vlm_client.is_running():
            note = "深看推理进行中：未释放本进程正在使用的锁（避免并发顶爆内存）；仅清理过期/僵尸锁。"
        else:
            try:
                released = heavy_lock.release_owned(pid=os.getpid(), model=requested, data_dir=DATA_DIR)
            except heavy_lock.HeavyLockError as e:
                note = "释放锁时遇到并发回收（%s），本次未强删。" % e.message
            if requested is not None and not released:
                note = (note + " " if note else "") + "本进程没有持有 model=%s 的锁。" % requested
        try:
            cleaned = heavy_lock.release_stale(data_dir=DATA_DIR)
        except heavy_lock.HeavyLockError as e:
            note = (note + " " if note else "") + "清理过期锁时遇到并发回收（%s）。" % e.message
        if not note:
            note = "只释放本进程持有的锁，并只清理已过期/僵尸锁；不会释放别的进程的活锁。VLM 是短命子进程，没有常驻模型需要卸载。"
        return {
            "ok": True,
            "released": released,
            "cleaned_stale": cleaned,
            "requested": requested,
            "heavy_lock": heavy_lock.inspect_lock(data_dir=DATA_DIR),
            "note": note,
        }

    def _handle_deep_look(self):
        """POST /api/sense/deep_look：参数校验 → vlm_client.deep_look；错误一律 JSON 不 500。"""
        body = self._read_json()
        mid = _body_media_id(body)
        raw_t0, raw_t1 = body.get("t0"), body.get("t1")
        t0, t1 = _num(raw_t0), _num(raw_t1)
        if raw_t0 is None or raw_t1 is None or t0 is None or t1 is None:
            raise SenseError(400, "t0 和 t1 需要是有限数字（单位：秒）", "ERR_BAD_RANGE")
        if t1 < t0:
            raise SenseError(400, "区间不对：t1 必须 >= t0", "ERR_BAD_RANGE")
        raw_q = body.get("question")
        if raw_q is not None and not isinstance(raw_q, str):
            raise SenseError(400, "question 需要是字符串或省略", "ERR_BAD_QUESTION")
        question = raw_q.strip() if isinstance(raw_q, str) and raw_q.strip() else None
        if question is not None and len(question) > 2000:
            raise SenseError(400, "question 过长（最多 2000 字）", "ERR_BAD_QUESTION")
        try:
            res = vlm_client.deep_look(mid, t0, t1, question=question, data_dir=DATA_DIR)
        except vlm_client.VlmError as e:
            out = e.to_dict()
            # 缺少时间轴仍用 404 语义（与 /api/sense/window 一致）；其余业务失败 200 + ok:false
            status = 404 if e.code == "ERR_MEDIA_NOT_FOUND" else 200
            self._send_json(status, out)
            return
        except heavy_lock.HeavyLockBusy as e:
            self._send_json(200, {"ok": False, "code": "ERR_HEAVY_LOCK_BUSY",
                                  "error": e.message, "holder": e.holder})
            return
        except Exception as e:
            traceback.print_exc()
            self._send_json(200, {
                "ok": False, "code": "ERR_DEEP_LOOK_FAILED",
                "error": "深看运行时异常（%s: %s）；本次没有产出深看结果。" % (type(e).__name__, e),
            })
            return
        self._send_json(200, res)

    # ---- P6：显微探针（v0.6 micro_probe 聚合入口） ----

    def _handle_micro_probe(self):
        """POST /api/sense/micro_probe：track_project → <data>/media/<id>/micro_probes/<probe_id>/。

        校验：id 必须已有公开时间轴（否则 404 ERR_MEDIA_NOT_FOUND）；0 <= t0 < t1 且窗口 <= 15s
        （超出 → 400 ERR_WINDOW_TOO_LONG）；fps 只允许 15/30/60（默认 30，否则 400 ERR_BAD_FPS）。
        运行期失败（如 ERR_NEED_TWO_SEEDS）→ 200 ok:false + code/error，并清掉半成品目录。
        落盘 result.json 不含绝对源路径（只留相对 URL 产物）；大数组只留摘要+计数。
        """
        body = self._read_json()
        mid = _body_media_id(body)
        raw_t0, raw_t1 = body.get("t0"), body.get("t1")
        t0, t1 = _num(raw_t0), _num(raw_t1)
        if raw_t0 is None or raw_t1 is None or t0 is None or t1 is None:
            raise SenseError(400, "t0 和 t1 需要是有限数字（单位：秒）", "ERR_BAD_RANGE")
        if t0 < 0 or t1 <= t0:
            raise SenseError(400, "窗口不对：需要 0 <= t0 < t1", "ERR_BAD_RANGE")
        if t1 - t0 > MICRO_PROBE_MAX_WINDOW_S + 1e-9:
            raise SenseError(400, "窗口过长：micro_probe 最多 %.0f 秒（请求 %.3f 秒）" % (
                MICRO_PROBE_MAX_WINDOW_S, t1 - t0), "ERR_WINDOW_TOO_LONG")
        fps = _parse_probe_fps(body.get("fps"))
        roi = _parse_probe_roi(body.get("roi"))
        seed_points = _parse_probe_seed_points(body.get("seed_points"))
        band_hz = _parse_probe_band(body.get("band_hz"))
        lip = _parse_probe_lip(body.get("lip"))
        lip_roi = _parse_probe_lip_roi(body.get("lip_roi"))
        pen_long = _parse_probe_pen_long(body.get("pen_long"))
        pen_roi = _parse_probe_pen_roi(body.get("pen_roi"))

        timeline = _load_media_timeline(mid)  # 未知媒体 → 404 ERR_MEDIA_NOT_FOUND
        if timeline.get("media_kind") == "audio":
            self._send_json(200, {"ok": False, "code": "ERR_NO_VIDEO_TRACK",
                                  "error": "纯音频时间轴没有视频轨，micro_probe 需要视频帧"})
            return
        media_root = os.path.realpath(os.path.join(DATA_DIR, "media"))
        media_dir = os.path.realpath(os.path.join(media_root, mid))
        if media_dir != media_root and not media_dir.startswith(media_root + os.sep):
            raise SenseError(400, "id 不合法", "ERR_BAD_ID")
        src = _resolve_source(media_dir)
        try:
            mp = load_micro_probe()
        except Exception as e:  # noqa: BLE001
            raise SenseError(500, "显微探针模块加载失败（%s: %s）" % (type(e).__name__, e),
                             "ERR_PROBE_UNAVAILABLE")
        if not src:
            try:
                src, _ = mp.resolve_source(mid, data_dir=DATA_DIR)
            except Exception as e:  # noqa: BLE001
                raise SenseError(404, "未找到媒体 %s 的可用源文件（%s）" % (mid, e), "ERR_SRC_NOT_FOUND")
        probe_id = "mp-%s-%s" % (time.strftime("%Y%m%d-%H%M%S"), secrets.token_hex(4))
        probe_dir = os.path.join(media_dir, "micro_probes", probe_id)
        try:
            os.makedirs(probe_dir, exist_ok=False)
        except OSError as e:
            raise SenseError(500, "无法创建探针产物目录（%s）" % e, "ERR_PROBE_PERSIST")
        try:
            probe_kw = dict(mode="track_project", fps=fps, roi=roi,
                            band_hz=band_hz, seed_points=seed_points,
                            out_dir=probe_dir, data_dir=DATA_DIR)
            if lip:
                probe_kw["lip"] = True
                probe_kw["lip_roi"] = lip_roi
            if pen_long:
                probe_kw["pen_long"] = True
                probe_kw["pen_roi"] = pen_roi
            full = mp.micro_probe(src, t0, t1, **probe_kw)
        except mp.MicroProbeError as e:
            shutil.rmtree(probe_dir, ignore_errors=True)
            self._send_json(200, {"ok": False,
                                  "code": getattr(e, "code", None) or "ERR_MICRO_PROBE_FAILED",
                                  "error": getattr(e, "message", None) or str(e) or "micro_probe 失败"})
            return
        except Exception as e:  # noqa: BLE001
            shutil.rmtree(probe_dir, ignore_errors=True)
            traceback.print_exc()
            self._send_json(200, {"ok": False, "code": "ERR_MICRO_PROBE_FAILED",
                                  "error": "micro_probe 运行异常（%s: %s）" % (type(e).__name__, e)})
            return
        trimmed = _probe_trim_result(full, mid)
        artifacts = _probe_artifacts(mid, probe_id, probe_dir)
        saved = {
            "ok": True, "id": mid, "probe_id": probe_id,
            "t0": round(t0, 6), "t1": round(t1, 6), "fps": fps,
            "created_at": _iso(time.time()),
            "result": trimmed, "artifacts": artifacts,
            "warnings": trimmed.get("warnings") or [],
        }
        try:
            _atomic_write_json(os.path.join(probe_dir, "result.json"), saved)
        except Exception as e:  # noqa: BLE001
            shutil.rmtree(probe_dir, ignore_errors=True)
            raise SenseError(500, "探针结果 result.json 落盘失败（%s: %s）" % (type(e).__name__, e),
                             "ERR_PROBE_PERSIST")
        self._send_json(200, saved)

    # ---- P3：离线关系 / 判断卡（judge_runtime 接线） ----

    def _handle_relations(self):
        body = self._read_json()
        mid = _body_media_id(body)
        timeline = _load_media_timeline(mid)
        win = _window_range(body, timeline)
        tl = timeline if win is None else _crop_timeline(timeline, win[0], win[1])
        try:
            events = judge_runtime.build_events(tl)
            rel = judge_runtime.build_relations(events)
        except Exception as e:
            traceback.print_exc()
            self._send_json(200, {
                "ok": False, "code": "ERR_RELATIONS_FAILED",
                "error": "关系层运行时异常（%s: %s）；本次没有产出关系结果。" % (type(e).__name__, e),
            })
            return
        links = rel.get("links") if isinstance(rel, dict) else None
        links_all = links if isinstance(links, list) else []
        total_links = len(links_all)
        rel_full = rel if isinstance(rel, dict) else {"links": [], "downgraded_count": 0, "gate_ok": False}
        # 可选分页：只有显式传 page/limit 才分页（默认仍返回全量 links，兼容旧前端/测试/落盘）
        raw_page, raw_limit = body.get("page"), body.get("limit")
        paged = raw_page is not None or raw_limit is not None
        page, page_limit, page_links = 1, 20, links_all
        if paged:
            if raw_page is not None:
                n = _num(raw_page)
                if n is None or n != int(n) or int(n) < 1:
                    raise SenseError(400, "page 需要是正整数（默认 1）", "ERR_BAD_PAGE")
                page = int(n)
            if raw_limit is not None:
                n = _num(raw_limit)
                if n is None or n != int(n) or int(n) < 1:
                    raise SenseError(400, "limit 需要是正整数（默认 20，上限 100）", "ERR_BAD_LIMIT")
                page_limit = min(int(n), 100)
            start = (page - 1) * page_limit
            page_links = links_all[start:start + page_limit]
        rel_out = dict(rel_full)
        rel_out["links"] = page_links
        out = {
            "ok": True,
            "id": mid,
            "window": [round(win[0], 3), round(win[1], 3)] if win is not None else None,
            "events": events if isinstance(events, list) else [],
            "relations": rel_out,
            "counts": {
                "events": len(events) if isinstance(events, list) else 0,
                "links": total_links,
                "returned": len(page_links),
                "downgraded": rel.get("downgraded_count", 0) if isinstance(rel, dict) else 0,
            },
        }
        if paged:
            out["page"] = page
            out["limit"] = page_limit
            out["total_links"] = total_links
            out["has_more"] = ((page - 1) * page_limit + len(page_links)) < total_links
            out["total_pages"] = (total_links + page_limit - 1) // page_limit
        # 落盘：<data>/media/<mid>/relations.json（原子写；含本次返回结构 + 时间戳；同名覆盖）
        media_root = os.path.realpath(os.path.join(DATA_DIR, "media"))
        media_dir = os.path.realpath(os.path.join(media_root, mid))
        saved = False
        save_warn = None
        try:
            if media_dir != media_root and not media_dir.startswith(media_root + os.sep):
                raise SenseError(400, "id 不合法", "ERR_BAD_ID")
            rec = dict(out)
            if paged:
                # 落盘始终保存全量 links（不把分页后的切片当成事实）
                rec["relations"] = rel_full
                rec["counts"] = {"events": out["counts"]["events"], "links": total_links,
                                 "downgraded": out["counts"]["downgraded"]}
                for k in ("page", "limit", "total_links", "has_more", "total_pages"):
                    rec.pop(k, None)
            rec["generated_at"] = _iso(time.time())
            rec["generated_ts"] = round(time.time(), 3)
            _atomic_write_json(os.path.join(media_dir, "relations.json"), rec)
            saved = True
            sense_layer.refresh_index_l4(media_dir)
        except Exception as e:  # noqa: BLE001 - 落盘失败不吞掉已算出的关系
            save_warn = "relations 落盘失败（%s: %s）" % (type(e).__name__, e)
        out["saved"] = saved
        if save_warn:
            out["warning"] = save_warn
        self._send_json(200, out)

    def _handle_judge(self):
        body = self._read_json()
        mid = _body_media_id(body)
        raw_q = body.get("question")
        if not isinstance(raw_q, str) or not raw_q.strip():
            raise SenseError(400, "question 需要是非空字符串", "ERR_BAD_QUESTION")
        question = raw_q.strip()
        raw_tpl = body.get("template")
        if raw_tpl is not None and not isinstance(raw_tpl, str):
            raise SenseError(400, "template 需要是字符串（如 T4），或省略", "ERR_BAD_REQUEST")
        template = raw_tpl.strip() if isinstance(raw_tpl, str) and raw_tpl.strip() else None
        timeline = _load_media_timeline(mid)
        win = _window_range(body, timeline)
        tl = timeline if win is None else _crop_timeline(timeline, win[0], win[1])
        try:
            if win is None:
                res = judge_runtime.judge_with_gate(question, tl, template=template)
            else:
                res = judge_runtime.judge_with_gate(question, tl, template=template, t0=win[0], t1=win[1])
        except Exception as e:
            traceback.print_exc()
            self._send_json(200, {
                "ok": False, "code": "ERR_JUDGE_FAILED",
                "error": "判断卡运行时异常（%s: %s）；本次没有产出判断卡。" % (type(e).__name__, e),
            })
            return
        card = res.get("card") if isinstance(res, dict) else None
        if not isinstance(card, dict):
            self._send_json(200, {"ok": False, "code": "ERR_JUDGE_FAILED",
                                  "error": "判断卡运行时没有返回 card 对象，本次没有产出判断卡。"})
            return
        # 离线兜底硬封顶（schema_gate 已验；这里再兜一层，防上游改坏）
        card["reviewed_by_agent"] = False
        claims = card.get("claims")
        if isinstance(claims, list):
            for c in claims:
                if isinstance(c, dict) and c.get("confidence") not in ("low", "medium"):
                    c["confidence"] = "low"
        gate = res.get("gate") if isinstance(res.get("gate"), dict) else {}
        out = {
            "ok": True,
            "id": mid,
            "judgment_id": "j-%s-%s" % (time.strftime("%Y%m%d-%H%M%S"), secrets.token_hex(4)),
            "card": card,
            "template": res.get("template"),
            "gate": {
                "ok": bool(gate.get("ok")),
                "needs_rewrite": bool(gate.get("needs_rewrite")),
                "violations": gate.get("violations") if isinstance(gate.get("violations"), list) else [],
                "changes": gate.get("changes") if isinstance(gate.get("changes"), list) else [],
                "downgraded_count": gate.get("downgraded_count", 0),
            },
        }
        # 落盘：<data>/media/<mid>/judgments/<judgment_id>.json（每张卡一个文件，不覆盖旧卡）
        media_root = os.path.realpath(os.path.join(DATA_DIR, "media"))
        media_dir = os.path.realpath(os.path.join(media_root, mid))
        saved = False
        save_warn = None
        try:
            if media_dir != media_root and not media_dir.startswith(media_root + os.sep):
                raise SenseError(400, "id 不合法", "ERR_BAD_ID")
            jid = out["judgment_id"]
            if not JUDGMENT_ID_RE.match(jid):
                raise ValueError("bad judgment_id: %s" % jid)
            jdir = os.path.realpath(os.path.join(media_dir, "judgments"))
            if not jdir.startswith(media_dir + os.sep):
                raise ValueError("judgments dir escapes media dir")
            rec = {"judgment_id": jid, "id": mid, "question": question,
                   "template": out["template"], "window": out["card"].get("window") if isinstance(out["card"], dict) else None,
                   "card": card, "gate": out["gate"],
                   "generated_at": _iso(time.time()), "generated_ts": round(time.time(), 3)}
            target = os.path.join(jdir, jid + ".json")
            if os.path.exists(target):
                raise FileExistsError(target)
            _atomic_write_json(target, rec)
            saved = True
            sense_layer.refresh_index_l4(media_dir)
        except Exception as e:  # noqa: BLE001 - 落盘失败不吞掉已生成的卡
            save_warn = "judgment 落盘失败（%s: %s）" % (type(e).__name__, e)
        out["saved"] = saved
        if save_warn:
            out["warning"] = save_warn
        self._send_json(200, out)

    def _handle_library_search(self):
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query, keep_blank_values=True)
        q = (qs.get("q") or [""])[0].strip()
        if not q:
            raise SenseError(400, "q 需要是非空关键词", "ERR_BAD_QUESTION")
        tracks = None
        for t in (qs.get("tracks") or []):
            if t and t.strip():
                tracks = t.strip()
                break
        limit = 20
        raw_limit = (qs.get("limit") or ["20"])[0]
        if str(raw_limit).strip() != "":
            n = _num(raw_limit)
            if n is None or n != int(n) or int(n) < 1:
                raise SenseError(400, "limit 需要是正整数（默认 20，上限 50）", "ERR_BAD_LIMIT")
            limit = min(int(n), 50)
        try:
            out = library_index.search(DATA_DIR, q, tracks=tracks, limit=limit)
        except ValueError as e:
            raise SenseError(400, str(e), "ERR_BAD_REQUEST")
        self._send_json(200, out)

    def _handle_highlights(self):
        body = self._read_json()
        mid = _body_media_id(body)
        timeline = _load_media_timeline(mid)
        raw_top = body.get("top_n")
        top_n = 8
        if raw_top is not None:
            n = _num(raw_top)
            if n is None or n != int(n) or n < 1:
                raise SenseError(400, "top_n 需要是正整数（默认 8，上限 50）", "ERR_BAD_TOP_N")
            top_n = min(int(n), 50)
        preset = body.get("preset", "general")
        if not isinstance(preset, str) or preset not in ("general", "speech", "action"):
            raise SenseError(400, "preset 需要是 general / speech / action", "ERR_BAD_PRESET")
        kw = {"top_n": top_n, "preset": preset}
        for k in ("min_clip_s", "max_clip_s"):
            if body.get(k) is not None:
                n = _num(body.get(k))
                if n is None or n <= 0:
                    raise SenseError(400, "%s 需要是正数（秒）" % k, "ERR_BAD_RANGE")
                kw[k] = float(n)
        if kw.get("min_clip_s") is not None and kw.get("max_clip_s") is not None and kw["max_clip_s"] < kw["min_clip_s"]:
            raise SenseError(400, "max_clip_s 需要 ≥ min_clip_s", "ERR_BAD_RANGE")
        try:
            res = highlights.analyze(timeline, **kw)
        except TypeError:
            res = highlights.analyze(timeline, top_n=top_n)
        except Exception as e:  # noqa: BLE001 - 算法异常不伪装成功
            traceback.print_exc()
            self._send_json(200, {"ok": False, "code": "ERR_HIGHLIGHTS_FAILED",
                                  "error": "高光分析异常（%s: %s）；本次没有产出结果。" % (type(e).__name__, e)})
            return
        if not isinstance(res, dict):
            res = {"ok": False, "code": "ERR_HIGHLIGHTS_FAILED", "error": "高光分析没有返回结果"}
        out = dict(res)
        out["id"] = mid
        if res.get("ok") is not False:
            try:
                _atomic_write_json(os.path.join(DATA_DIR, "media", mid, "highlights.json"), res)
                out["saved"] = True
            except Exception as e:  # noqa: BLE001
                out["saved"] = False
                out["warning"] = "highlights 落盘失败（%s: %s）" % (type(e).__name__, e)
        self._send_json(200, out)

    def _handle_notes(self):
        body = self._read_json()
        mid = _body_media_id(body)
        timeline = _load_media_timeline(mid)
        win = None
        raw_win = body.get("window")
        if raw_win is not None:
            if not isinstance(raw_win, (list, tuple)) or len(raw_win) != 2:
                raise SenseError(400, "window 需要是 [t0, t1] 两个数字", "ERR_BAD_WINDOW")
            w0, w1 = _num(raw_win[0]), _num(raw_win[1])
            if w0 is None or w1 is None or w1 < w0:
                raise SenseError(400, "window 需要是 [t0, t1] 且 t1 ≥ t0", "ERR_BAD_WINDOW")
            win = (w0, w1)
        elif body.get("t0") is not None or body.get("t1") is not None:
            rng = _window_range(body, timeline)
            if rng is not None:
                win = (rng[0], rng[1])
        max_points = 12
        raw_mp = body.get("max_points")
        if raw_mp is not None:
            n = _num(raw_mp)
            if n is None or n != int(n) or n < 1:
                raise SenseError(400, "max_points 需要是正整数（默认 12，上限 50）", "ERR_BAD_MAX_POINTS")
            max_points = min(int(n), 50)
        try:
            res = live_notes.notes_from_timeline(
                timeline, window=win if win is not None else (None, None), max_points=max_points)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            self._send_json(200, {"ok": False, "code": "ERR_NOTES_FAILED",
                                  "error": "纪要生成异常（%s: %s）；本次没有产出纪要。" % (type(e).__name__, e)})
            return
        if not isinstance(res, dict):
            res = {"ok": False, "code": "ERR_NOTES_FAILED", "error": "纪要生成没有返回结果"}
        out = dict(res)
        out["id"] = mid
        self._send_json(200, out)

    def _handle_judge_review(self):
        body = self._read_json()
        mid = _body_media_id(body)
        template = body.get("template")
        if template is not None and (not isinstance(template, str) or not template.strip()):
            raise SenseError(400, "template 需要是非空字符串（如 T4），或省略", "ERR_BAD_REQUEST")
        template = template.strip() if isinstance(template, str) else None
        max_frames = 3
        if body.get("max_frames") is not None:
            n = _num(body.get("max_frames"))
            if n is None or n != int(n) or int(n) < 1:
                raise SenseError(400, "max_frames 需要是正整数（默认 3，上限 4）", "ERR_BAD_MAX_FRAMES")
            max_frames = min(int(n), 4)
        jid = body.get("judgment_id")
        question = body.get("question")
        card = None
        if jid is not None:
            if not isinstance(jid, str) or not JUDGMENT_ID_RE.match(jid):
                raise SenseError(400, "judgment_id 不合法", "ERR_BAD_ID")
            jpath = os.path.join(DATA_DIR, "media", mid, "judgments", jid + ".json")
            try:
                with open(jpath, "r", encoding="utf-8") as f:
                    rec = json.load(f)
            except FileNotFoundError:
                raise SenseError(404, "没有找到判断卡 %s" % jid, "ERR_JUDGMENT_NOT_FOUND")
            except Exception as e:  # noqa: BLE001
                raise SenseError(500, "读取判断卡失败：%s" % e, "ERR_BAD_JUDGMENT")
            if isinstance(rec, dict) and isinstance(rec.get("card"), dict):
                card = rec["card"]
                if not (isinstance(question, str) and question.strip()):
                    question = rec.get("question")
                if template is None and isinstance(rec.get("template"), str) and rec.get("template").strip():
                    template = rec.get("template").strip()
        else:
            if not isinstance(question, str) or not question.strip():
                raise SenseError(400, "question 需要是非空字符串（或提供 judgment_id）", "ERR_BAD_QUESTION")
            question = question.strip()
            timeline = _load_media_timeline(mid)
            win = _window_range(body, timeline)
            tl = timeline if win is None else _crop_timeline(timeline, win[0], win[1])
            try:
                if win is None:
                    res = judge_runtime.judge_with_gate(question, tl, template=template)
                else:
                    res = judge_runtime.judge_with_gate(question, tl, template=template, t0=win[0], t1=win[1])
            except Exception as e:  # noqa: BLE001
                traceback.print_exc()
                self._send_json(200, {"ok": False, "code": "ERR_JUDGE_FAILED",
                                      "error": "判断卡运行时异常（%s: %s）；本次没有复核结果。" % (type(e).__name__, e)})
                return
            card = res.get("card") if isinstance(res, dict) else None
            if not isinstance(card, dict):
                self._send_json(200, {"ok": False, "code": "ERR_JUDGE_FAILED",
                                      "error": "判断卡运行时没有返回 card 对象，本次没有复核结果。"})
                return
            card["reviewed_by_agent"] = False
            claims = card.get("claims")
            if isinstance(claims, list):
                for c in claims:
                    if isinstance(c, dict) and c.get("confidence") not in ("low", "medium"):
                        c["confidence"] = "low"
        if card is None or not isinstance(question, str) or not question.strip():
            raise SenseError(400, "需要有效的判断卡与 question", "ERR_BAD_REQUEST")
        if body.get("t0") is not None or body.get("t1") is not None:
            timeline = _load_media_timeline(mid)
            win = _window_range(body, timeline)
            card2 = dict(card)
            card2["window"] = [win[0], win[1]] if win is not None else None
            card = card2
        try:
            r = judge_review.review_card(mid, card, question.strip(), data_dir=DATA_DIR, template=template,
                                         max_frames=max_frames)
        except Exception as e:  # noqa: BLE001 - 复核异常不伪装成功
            traceback.print_exc()
            self._send_json(200, {"ok": False, "code": "ERR_REVIEW_FAILED",
                                  "error": "VLM 复核异常（%s: %s）；本次没有复核结果。" % (type(e).__name__, e)})
            return
        if not isinstance(r, dict):
            r = {"ok": False, "code": "ERR_REVIEW_FAILED", "error": "VLM 复核没有返回结果"}
        out = dict(r)
        out["id"] = mid
        out["question"] = question.strip()
        if jid is not None:
            out["judgment_id"] = jid
        if isinstance(r.get("review"), dict) and r.get("ok"):
            out["vlm_review"] = r.get("review")
            if jid is not None and hasattr(judge_review, "append_vlm_review"):
                mdir = os.path.join(DATA_DIR, "media", mid)
                saved = judge_review.append_vlm_review(mdir, jid, r.get("review"))
                out["vlm_review_saved"] = bool(isinstance(saved, dict) and saved.get("ok"))
        self._send_json(200, out)

    def _handle_search_all(self):
        body = self._read_json()
        q = body.get("q")
        if not isinstance(q, str) or not q.strip():
            raise SenseError(400, "q 需要是非空字符串", "ERR_BAD_QUESTION")
        q = q.strip()
        if len(q) > 200:
            raise SenseError(400, "q 过长（最多 200 字）", "ERR_BAD_QUESTION")
        scope = body.get("scope", "all")
        if scope != "all":
            raise SenseError(400, "POST /api/sense/search 仅支持 scope=all（单素材检索用 GET /api/sense/search/<id>）", "ERR_BAD_SCOPE")
        raw_tracks = body.get("tracks")
        tracks = None
        if raw_tracks is not None:
            if isinstance(raw_tracks, str):
                tracks = raw_tracks
            elif isinstance(raw_tracks, list) and all(isinstance(x, str) for x in raw_tracks):
                tracks = raw_tracks
            else:
                raise SenseError(400, "tracks 需要是字符串数组或逗号分隔字符串", "ERR_BAD_TRACKS")
        ids = body.get("ids")
        if ids is not None and (not isinstance(ids, list) or not all(isinstance(x, str) for x in ids)):
            raise SenseError(400, "ids 需要是字符串数组", "ERR_BAD_IDS")
        limit = 20
        if body.get("limit") is not None:
            n = _num(body.get("limit"))
            if n is None or n != int(n) or n < 1:
                raise SenseError(400, "limit 需要是正整数（默认 20，上限 50）", "ERR_BAD_LIMIT")
            limit = min(int(n), 50)
        per_media_limit = 3
        if body.get("per_media_limit") is not None:
            n = _num(body.get("per_media_limit"))
            if n is None or n != int(n) or n < 1:
                raise SenseError(400, "per_media_limit 需要是正整数（默认 3）", "ERR_BAD_LIMIT")
            per_media_limit = min(int(n), 50)
        max_chars = 3500
        if body.get("max_chars") is not None:
            n = _num(body.get("max_chars"))
            if n is None or n != int(n) or n < 200:
                raise SenseError(400, "max_chars 需要是不小于 200 的整数（默认 3500）", "ERR_BAD_LIMIT")
            max_chars = min(int(n), 20000)
        import inspect as _inspect
        try:
            params = set(_inspect.signature(library_index.search).parameters.keys())
        except Exception:
            params = set()
        kwargs = {"tracks": tracks, "limit": limit}
        if "ids" in params:
            kwargs["ids"] = ids
        if "per_media_limit" in params:
            kwargs["per_media_limit"] = per_media_limit
        if "max_chars" in params:
            kwargs["max_chars"] = max_chars
        try:
            out = library_index.search(DATA_DIR, q, **kwargs)
        except ValueError as e:
            raise SenseError(400, str(e), "ERR_BAD_REQUEST")
        if ids is not None and "ids" not in params:
            wanted = set(ids)
            hits = [h for h in out.get("hits", []) if h.get("media_id") in wanted or h.get("id") in wanted]
            out["hits"] = hits[:limit]
            out["returned"] = len(out["hits"])
        self._send_json(200, out)

    def _handle_highlights_export(self, mid):
        if not isinstance(mid, str) or not SAFE_ID.match(mid):
            raise SenseError(400, "id 不合法", "ERR_BAD_ID")
        qs = parse_qs(urlparse(self.path).query)
        fmt = (qs.get("format") or ["md"])[0].strip().lower()
        if fmt not in ("edl", "srt", "md"):
            raise SenseError(400, "format 需要是 edl / srt / md", "ERR_BAD_FORMAT")
        timeline = _load_media_timeline(mid)
        hp = os.path.join(DATA_DIR, "media", mid, "highlights.json")
        result = None
        if os.path.isfile(hp):
            try:
                with open(hp, "r", encoding="utf-8") as f:
                    saved = json.load(f)
                if isinstance(saved, dict) and isinstance(saved.get("highlights"), list):
                    result = saved
            except Exception:  # noqa: BLE001
                result = None
        if result is None:
            result = highlights.analyze(timeline, top_n=8)
            if isinstance(result, dict) and result.get("ok") is not False:
                try:
                    _atomic_write_json(hp, result)
                except Exception:  # noqa: BLE001
                    pass
        if not hasattr(highlights, "export_highlights"):
            raise SenseError(501, "highlights 导出模块尚未就绪", "ERR_EXPORT_UNAVAILABLE")
        try:
            fps = int(_num(timeline.get("fps")) or 30)
            res = highlights.export_highlights(result, fmt, id=mid, fps=fps)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            self._send_json(200, {"ok": False, "code": "ERR_EXPORT_FAILED",
                                  "error": "高光导出异常（%s: %s）" % (type(e).__name__, e)})
            return
        if isinstance(res, dict):
            res = dict(res)
            res["id"] = mid
        self._send_json(200, res if isinstance(res, dict) else {"ok": False, "code": "ERR_EXPORT_FAILED", "error": "导出没有返回结果"})

    def _handle_live_export(self):
        body = self._read_json(allow_empty=True)
        if not isinstance(body, dict):
            body = {}
        try:
            res = _live_export_body(body)
        except SenseError:
            raise
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            self._send_json(200, {"ok": False, "code": "ERR_EXPORT_FAILED",
                                  "error": "纪要/字幕导出异常（%s: %s）" % (type(e).__name__, e)})
            return
        if isinstance(res, dict):
            res = dict(res)
            if "ok" not in res:
                res["ok"] = True
        self._send_json(200, res if isinstance(res, dict) else {"ok": False, "code": "ERR_EXPORT_FAILED", "error": "导出没有返回结果"})

    def _handle_live_stream(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            last_seq = -1
            deadline = time.time() + 1800.0
            while time.time() < deadline:
                out = _live_get()
                if out.get("active") is False and out.get("task") is None:
                    payload = {"ok": True, "active": False, "done": True}
                    self.wfile.write(("event: done\ndata: " + json.dumps(payload, ensure_ascii=False) + "\n\n").encode("utf-8"))
                    self.wfile.flush()
                    return
                seq = out.get("seq", -1)
                if seq != last_seq:
                    last_seq = seq
                    self.wfile.write(("event: update\ndata: " + json.dumps(out, ensure_ascii=False) + "\n\n").encode("utf-8"))
                    self.wfile.flush()
                if out.get("active") is False:
                    payload = {"ok": True, "done": True, "media_id": out.get("media_id")}
                    self.wfile.write(("event: done\ndata: " + json.dumps(payload, ensure_ascii=False) + "\n\n").encode("utf-8"))
                    self.wfile.flush()
                    return
                time.sleep(0.5)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            return
        try:
            self.wfile.write(("event: done\ndata: " + json.dumps({"ok": True, "done": True, "timeout": True}, ensure_ascii=False) + "\n\n").encode("utf-8"))
            self.wfile.flush()
        except Exception:  # noqa: BLE001
            pass

    def _handle_analyze(self):
        body = self._read_json()
        src = body.get("src")
        if not isinstance(src, str) or not src.strip():
            raise SenseError(400, "src 需要是非空的本地文件路径", "ERR_BAD_REQUEST")
        src_path = os.path.abspath(src.strip())
        if not os.path.exists(src_path):
            raise SenseError(404, "src 不存在：%s" % src_path, "ERR_SRC_NOT_FOUND")
        if not os.path.isfile(src_path):
            raise SenseError(400, "src 不是文件（不接受目录或特殊文件）：%s" % src_path, "ERR_SRC_NOT_FILE")

        raw_mid = body.get("media_id")
        if raw_mid is None or (isinstance(raw_mid, str) and not raw_mid.strip()):
            media_id = _new_media_id()
        elif not isinstance(raw_mid, str) or not SAFE_ID.match(raw_mid.strip()):
            raise SenseError(400, "media_id 不合法：需为以字母数字开头的安全标识（不允许路径分隔符）", "ERR_BAD_ID")
        else:
            media_id = raw_mid.strip()

        media_root = os.path.realpath(os.path.join(DATA_DIR, "media"))
        out_dir = os.path.realpath(os.path.join(media_root, media_id))
        if out_dir != media_root and not out_dir.startswith(media_root + os.sep):
            raise SenseError(400, "media_id 不合法", "ERR_BAD_ID")

        raw_async = body.get("async", False)
        if not isinstance(raw_async, bool):
            raise SenseError(400, "async 需要是布尔值（true 走任务式，默认同步）", "ERR_BAD_REQUEST")
        cfg = _read_config()

        if not raw_async:
            status, out = _analyze_impl(src_path, media_id, out_dir, cfg)
            self._send_json(status, out)
            return

        task = _create_task(media_id)
        if task is None:
            raise SenseError(503, "异步任务数已达上限（%d），请稍后再试" % MAX_TASKS, "ERR_TASK_LIMIT")
        t = threading.Thread(target=_run_task, args=(task, src_path, media_id, out_dir, cfg),
                             name="sense-task-" + task["task_id"], daemon=True)
        t.start()
        self._send_json(200, {"ok": True, "async": True, "task_id": task["task_id"],
                              "media_id": media_id})


def main(argv=None):
    global AUTH_TOKEN, DATA_DIR, STARTED_AT
    ap = argparse.ArgumentParser(description="dsh-our-sense sidecar (P1 skeleton)")
    ap.add_argument("--port", type=int, default=None,
                    help="listen port (default: env SENSE_PORT or 18770)")
    ap.add_argument("--data-dir", default=None,
                    help="data dir (default: env SENSE_DATA_DIR or <pkg>/data)")
    args = ap.parse_args(argv)
    port = args.port if args.port is not None else default_port()
    if not (0 < port < 65536):
        ap.error("port must be in 1..65535")
    DATA_DIR = (os.path.normpath(os.path.abspath(args.data_dir))
                if args.data_dir else default_data_dir())
    os.makedirs(DATA_DIR, exist_ok=True)
    AUTH_TOKEN = load_or_create_token(DATA_DIR)
    STARTED_AT = time.time()
    httpd = ThreadingHTTPServer((HOST, port), SenseHandler)
    start_internal_ear(DATA_DIR)
    try:
        try:
            _start_sysinfo_prewarm()  # 启动即后台预热系统遥测，不阻塞 serve_forever
        except Exception as e:  # noqa: BLE001 - 预热失败不影响服务启动
            sys.stderr.write("[our-sense] sysinfo prewarm failed: %s: %s\n" % (type(e).__name__, e))
            sys.stderr.flush()
        sys.stderr.write("[our-sense] listening on http://%s:%d (data: %s)\n" % (HOST, port, DATA_DIR))
        sys.stderr.flush()
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop_internal_ear()
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
