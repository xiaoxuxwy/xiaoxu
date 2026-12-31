# -*- coding: utf-8 -*-
r"""ear_server.py - "侧耳" M0 sidecar HTTP 服务 (ear-sidecar)

启动:
  python -X utf8 sidecar\ear_server.py [--port 18760]

绑定 127.0.0.1 回环；端口优先级: --port > env EAR_PORT > 18760。
数据目录: <EAR_DATA_DIR 或默认 data>/media/<id>/（隔离用 env EAR_DATA_DIR）。
安全: 所有 HTTP 请求须带头 X-Ear-Token（启动时 secrets.token_hex(24) 写入 <data_dir>/.auth-token）；不发 CORS 头。
端点与字段见 docs/CONTRACT.md §1。错误一律 {"ok":false,"error":"..."}。
"""
import argparse
import hmac
import json
import mimetypes
import os
import re
import secrets
import sys
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import ear_core as core  # noqa: E402
import ear_paths  # noqa: E402

HOST = "127.0.0.1"
DEFAULT_PORT = 18760
MAX_BODY = 2 * 1024 * 1024
CHUNK = 256 * 1024
AUTH_TOKEN = None  # 启动时（main）生成并写 <data_dir>/.auth-token


def write_auth_token():
    """每次启动生成新 token 写入 <data_dir>/.auth-token（UTF-8 无 BOM；覆盖）。返回 token。"""
    d = ear_paths.data_dir()
    os.makedirs(d, exist_ok=True)
    token = secrets.token_hex(24)
    p = os.path.join(d, ".auth-token")
    with open(p, "w", encoding="utf-8", newline="") as f:
        f.write(token)
    return token

MIME_EXTRA = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".flac": "audio/flac",
    ".ogg": "audio/ogg",
    ".mp4": "video/mp4",
    ".mkv": "video/x-matroska",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
}


class EarHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "our-ear/" + core.VERSION
    sys_version = ""

    # ---- 基础设施 ----
    def log_message(self, fmt, *args):
        # 简洁日志到 stderr
        try:
            sys.stderr.write("[our-ear] %s - %s\n" % (self.address_string(), fmt % args))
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

    def _err(self, status, message):
        self._send_json(status, {"ok": False, "error": str(message)})

    def _read_json(self, allow_empty=False):
        n = 0
        raw_len = self.headers.get("Content-Length")
        if raw_len:
            try:
                n = int(raw_len)
            except ValueError:
                raise core.EarError(400, "invalid Content-Length")
        if n <= 0:
            if allow_empty:
                return {}
            raise core.EarError(400, "empty request body (JSON object expected)")
        if n > MAX_BODY:
            raise core.EarError(413, "request body too large")
        raw = self.rfile.read(n)
        try:
            obj = json.loads(raw.decode("utf-8"))
        except Exception as e:
            raise core.EarError(400, "invalid JSON body: %s" % e)
        if not isinstance(obj, dict):
            raise core.EarError(400, "JSON body must be an object")
        return obj

    def _parse(self):
        u = urlparse(self.path)
        return u.path, parse_qs(u.query, keep_blank_values=True)

    @staticmethod
    def _q1(q, key):
        v = q.get(key)
        return v[0] if v else None

    # ---- auth ----
    def _auth_ok(self):
        tok = AUTH_TOKEN
        got = self.headers.get("X-Ear-Token")
        if not tok or not got:
            return False
        try:
            return hmac.compare_digest(str(got), str(tok))
        except Exception:
            return False

    def _unauthorized(self):
        self.close_connection = True
        self._send_json(401, {"ok": False, "code": "UNAUTHORIZED",
                              "error": "missing or invalid X-Ear-Token"})

    # ---- OPTIONS (no CORS headers; not an authenticated API route) ----
    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()

    # ---- GET ----
    def do_GET(self):
        try:
            if not self._auth_ok():
                self._unauthorized()
                return
            path, q = self._parse()
            if path == "/health":
                self._send_json(200, {
                    "ok": True, "version": core.VERSION,
                    "notes": [
                        "M0+M1+M2 sidecar (ear-sidecar %s); loopback only" % core.VERSION,
                        "ASR: SenseVoice int8 via sherpa-onnx; timestamps from token timestamps merged into sentences",
                        "DSP: numpy rms/peak/f0/slope/speech_rate/pause_before + VAD-based vad_speech_ratio/voice_bg_ratio_db (approximation)",
                        "M1: VAD silero_vad_v5 (sherpa-onnx), speakers CAM++ global average-linkage clustering, events CED-mini via onnxruntime",
                        "M2: POST /ask runs MiDashengLM 0.6B Q4 on [t0,t1] via a short-lived llama-cli child (Vulkan preferred, CPU fallback; -c 4096; admission: >=3.0GiB free -> vulkan, 2.0-3.0GiB -> cpu, <2.0GiB -> INSUFFICIENT_MEMORY)",
                        "semantic answers are model inference (rough, may be wrong; Chinese questions weak; not a transcript) and are not written to timeline.semantic",
                        "env: EAR_LLM_BACKEND=auto|cpu|vulkan, EAR_LLM_BIN (override llama-cli.exe path)",
                        "M3: GET /live, POST /live/start {source:mic|loopback} (default off, single instance, idle auto-stop after EAR_LIVE_IDLE_S=120s, streaming zipformer zh-int8, relative time, in-memory only), POST /live/stop",
                        "M3: POST /fetch {url} downloads (yt-dlp 480p cap preferred if installed, else direct media URL) into data/downloads then runs the analyze pipeline (+source_url)",
                        "M4: GET /system = CPU/memory/GPU/disk overhead snapshot (lazy 1s sampler, 60s idle auto-stop; GPU/disk via resident PowerShell Get-Counter); GET /pipeline = stage-level progress (percent = (done+0.5*running)/total)",
                        "M5: plugin master switch GET/POST /switch (persisted in <data>/switch.json, default enabled=true); when disabled /analyze /ask /fetch /live/start -> HTTP 200 {ok:false, code:PLUGIN_DISABLED}; running live is stopped, in-flight tasks finish; read-only/monitoring endpoints stay up",
                        "M6: paths via ear_paths (EAR_HOME default %USERPROFILE%\\.dsh\\our-ear; env EAR_* override; legacy layout fallback supported); resource budget GET/POST /limits (data/limits.json; pre-load gate for /ask CPU≈1500MB & Vulkan≈2200MB, /live≈400MB; BUDGET_EXCEEDED; not an OS hard limit)",
                        "security: every HTTP request needs header X-Ear-Token (token written to <data>/.auth-token at startup); CORS disabled",
                    ],
                })
                return
            if path == "/live":
                self._send_json(200, core.live_status())
                return
            if path == "/system":
                self._send_json(200, core.system_status())
                return
            if path == "/pipeline":
                self._send_json(200, core.pipeline_status())
                return
            if path == "/switch":
                self._send_json(200, core.switch_get())
                return
            if path == "/limits":
                self._send_json(200, core.limits_get())
                return
            if path == "/models":
                self._send_json(200, core.models_payload())
                return
            if path == "/media":
                self._send_json(200, core.list_media())
                return
            if path == "/file":
                self._handle_file(q)
                return
            self._err(404, "not found: GET %s" % path)
        except core.EarError as e:
            self._err(e.status, e.message)
        except Exception as e:
            traceback.print_exc()
            self._err(500, "internal error: %s" % e)

    def _handle_file(self, q):
        media_id = self._q1(q, "id")
        name = self._q1(q, "name") or "source"
        t_raw = self._q1(q, "t")
        path, _display = core.resolve_file(media_id, name, t_raw)
        try:
            size = os.path.getsize(path)
        except OSError as e:
            raise core.EarError(404, "file not readable: %s" % e)
        ctype = MIME_EXTRA.get(os.path.splitext(path)[1].lower()) or mimetypes.guess_type(path)[0] or "application/octet-stream"

        rng = self.headers.get("Range")
        status = 200
        start, end = 0, size - 1
        content_range = None
        if rng:
            m = re.match(r"^\s*bytes=(\d*)-(\d*)\s*$", rng)
            if not m or (m.group(1) == "" and m.group(2) == "") or size <= 0:
                self._send_range_not_satisfiable(size)
                return
            s, e = m.group(1), m.group(2)
            if s == "":
                suffix = int(e)
                if suffix <= 0:
                    self._send_range_not_satisfiable(size)
                    return
                start = max(0, size - suffix)
                end = size - 1
            else:
                start = int(s)
                end = int(e) if e != "" else size - 1
            if start >= size or start > end:
                self._send_range_not_satisfiable(size)
                return
            end = min(end, size - 1)
            status = 206
            content_range = "bytes %d-%d/%d" % (start, end, size)
        length = (end - start + 1) if size > 0 else 0

        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-cache")
        if content_range:
            self.send_header("Content-Range", content_range)
        self.end_headers()
        if length <= 0:
            return
        try:
            with open(path, "rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    buf = f.read(min(CHUNK, remaining))
                    if not buf:
                        break
                    self.wfile.write(buf)
                    remaining -= len(buf)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass  # 客户端 seek 中断连接是正常现象

    def _send_range_not_satisfiable(self, size):
        body = json.dumps({"ok": False, "error": "range not satisfiable"}, ensure_ascii=False).encode("utf-8")
        self.send_response(416)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Range", "bytes */%d" % size)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    # ---- POST ----
    def do_POST(self):
        try:
            if not self._auth_ok():
                self._unauthorized()
                return
            path, _q = self._parse()
            if path in ("/analyze", "/ask", "/fetch", "/live/start") and not core.switch_enabled():
                # M5 总开关：关闭时拦截会触发重活的入口（在途任务不杀）；只读/监控端点照常
                try:
                    self._read_json(allow_empty=True)
                except core.EarError:
                    pass
                self._send_json(200, {"ok": False, "code": "PLUGIN_DISABLED",
                                      "error": "侧耳已关闭（后台设置 → 总开关）"})
                return
            if path == "/switch":
                body = self._read_json()
                res = core.switch_set(body.get("enabled"))
                self._send_json(200, res)
                return
            if path == "/limits":
                body = self._read_json()
                res = core.limits_set(body.get("max_background_mb"), body.get("max_total_mem_percent"))
                self._send_json(200, res)
                return
            if path == "/analyze":
                body = self._read_json()
                src = body.get("src")
                res = core.analyze(src)
                self._send_json(200, res)
                return
            if path == "/window":
                body = self._read_json()
                res = core.window(body.get("id"), body.get("t0"), body.get("t1"))
                self._send_json(200, res)
                return
            if path == "/frames":
                body = self._read_json()
                k = body.get("k", 1)
                res = core.frames_for(body.get("id"), body.get("t"), k)
                self._send_json(200, res)
                return
            if path == "/live/start":
                body = self._read_json()
                res = core.live_start(body.get("source"))
                self._send_json(200, res)
                return
            if path == "/live/stop":
                try:
                    self._read_json(allow_empty=True)
                except core.EarError:
                    pass
                self._send_json(200, core.live_stop())
                return
            if path == "/fetch":
                body = self._read_json()
                res = core.fetch(body.get("url"))
                self._send_json(200, res)
                return
            if path == "/ask":
                # M2: on-demand MiDashengLM (short-lived llama-cli child); business failures come back
                # as {"ok":false,"code":...,"error":...} with HTTP 200 (same convention as the M0 stub).
                body = self._read_json()
                res = core.ask(body.get("id"), body.get("t0"), body.get("t1"), body.get("question"))
                self._send_json(200, res)
                return
            if path == "/release":
                try:
                    self._read_json(allow_empty=True)
                except core.EarError:
                    pass
                self._send_json(200, {"ok": True, "released": []})
                return
            self._err(404, "not found: POST %s" % path)
        except core.EarError as e:
            self._err(e.status, e.message)
        except Exception as e:
            traceback.print_exc()
            self._err(500, "internal error: %s" % e)


class EarServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False  # Windows 上防第二个实例同端口静默共存


def make_server(port):
    return EarServer((HOST, port), EarHandler)


def main(argv=None):
    ap = argparse.ArgumentParser(description="our-ear M0 sidecar (127.0.0.1 only)")
    ap.add_argument("--port", type=int, default=None, help="listen port (default: env EAR_PORT or 18760)")
    args = ap.parse_args(argv)
    if args.port is not None:
        port = args.port
    else:
        env_port = os.environ.get("EAR_PORT")
        try:
            port = int(env_port) if env_port else DEFAULT_PORT
        except ValueError:
            print("[our-ear] invalid EAR_PORT=%r, falling back to %d" % (env_port, DEFAULT_PORT), file=sys.stderr)
            port = DEFAULT_PORT
    if port < 1 or port > 65535:
        print("[our-ear] invalid port: %r" % port, file=sys.stderr)
        return 2
    try:
        srv = make_server(port)
    except OSError as e:
        print("[our-ear] cannot bind %s:%d (%s) - is another sidecar already running on this port?" % (HOST, port, e), file=sys.stderr)
        return 2
    global AUTH_TOKEN
    AUTH_TOKEN = write_auth_token()
    print("[our-ear] sidecar %s listening on http://%s:%d" % (core.VERSION, HOST, port), flush=True)
    try:
        srv.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
