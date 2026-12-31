# -*- coding: utf-8 -*-
"""ear_fetch.py - "侧耳" M3 互联网视频入口 (ear-sidecar)

POST /fetch {"url": "http(s)://..."}
  SSRF: only http/https; host resolved via socket.getaddrinfo; any loopback/private/link-local/
        unspecified/multicast/reserved address -> {"ok":false,"code":"URL_NOT_ALLOWED",...}
        (applies to the initial URL and to redirect targets on the direct-download path)
  1) 下载到 <EAR_DATA_DIR>/downloads/<sha1(url)[:12]>.<ext>（不复制到 media 目录；同 URL 缓存复用）
     - yt-dlp 优先: -f "bv*[height<=480]+ba/b[height<=480]/b" --no-playlist --no-part
       （二进制: tools\\our-ear\\bin\\yt-dlp.exe 或 tools\\bin\\yt-dlp.exe，或 python -m yt_dlp；不传任何 cookie/登录）
     - yt-dlp 失败/不可用且 URL 是直接媒体链接（后缀 mp4/mp3/wav/m4a/webm/flac/ogg/mov/mkv）-> urllib 直下
     - 都不行 -> {"ok":false,"code":"DOWNLOAD_FAILED","error":...}
  2) 调 analyze_fn(下载文件)（= ear_core.analyze，同 /analyze 管线）-> 返回整卡 + source_url
失败一律 {"ok":false,"code":"...","error":"..."}（HTTP 200；url 缺失由 /fetch 层走 400）。
"""
import hashlib
import importlib.util
import ipaddress
import os
import re
import socket
import subprocess
import sys
import urllib.parse
import urllib.request

import ear_pipeline as pipeline

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import ear_paths as P  # noqa: E402

DIRECT_EXTS = (".mp4", ".mp3", ".wav", ".m4a", ".webm", ".flac", ".ogg", ".mov", ".mkv")
MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024
YTDLP_TIMEOUT = 180
HTTP_TIMEOUT = 30
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) our-ear-fetch/0.4"
SSRF_MSG = "不允许本机或内网地址（URL_NOT_ALLOWED）"


class UrlNotAllowed(Exception):
    """URL 被 SSRF 防护拒绝（code=URL_NOT_ALLOWED）。"""

    def __init__(self, message=SSRF_MSG):
        Exception.__init__(self, message)
        self.message = message


_BLOCKED_NETS_V4 = [ipaddress.ip_network(n) for n in
                    ("127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
                     "169.254.0.0/16", "0.0.0.0/8")]
_BLOCKED_NETS_V6 = [ipaddress.ip_network(n) for n in ("::1/128", "fc00::/7", "fe80::/10", "::/128")]


def _ip_forbidden(addr):
    """回环/私有/链路本地/未指定（按明确网段清单）-> True（含 IPv4-mapped IPv6）。
    不用 ip.is_private 整包判断：本机 fake-ip 代理会把公网域名解析到 198.18.0.0/15
    （ipaddress 里 is_private=True），整包判断会误杀正常公网直链。"""
    try:
        ip = ipaddress.ip_address(str(addr).split("%")[0])
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if ip.is_multicast or ip.is_reserved or ip.is_loopback or ip.is_link_local or ip.is_unspecified:
        return True
    nets = _BLOCKED_NETS_V4 if ip.version == 4 else _BLOCKED_NETS_V6
    return any(ip in n for n in nets)


def check_url_allowed(url):
    """SSRF 防护：仅 http/https；socket.getaddrinfo 解析 host，任一地址为
    回环/私有/链路本地/未指定 -> 抛 UrlNotAllowed。解析失败不在此拦（后续下载会失败）。
    localhost 等名字、十进制/0x/点分变体与普通域名都走同一 getaddrinfo 解析。"""
    try:
        parts = urllib.parse.urlsplit(url)
    except Exception:
        raise UrlNotAllowed()
    scheme = (parts.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise UrlNotAllowed()
    host = parts.hostname
    if not host:
        raise UrlNotAllowed()
    # 数字/十六进制/八进制/缩写点分等 IP 字面量变体（如 2130706433、0x7f000001、127.1）：
    # getaddrinfo 在部分系统不解析，这里用 inet_aton 解读后再判（127.0.0.0/8 等照样拦）。
    try:
        if _ip_forbidden(socket.inet_ntoa(socket.inet_aton(host))):
            raise UrlNotAllowed()
    except UrlNotAllowed:
        raise
    except (OSError, ValueError, UnicodeError):
        pass
    try:
        port = parts.port or (443 if scheme == "https" else 80)
    except ValueError:
        raise UrlNotAllowed()
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except Exception:
        return True
    for info in infos:
        try:
            addr = info[4][0]
        except Exception:
            continue
        if addr and _ip_forbidden(addr):
            raise UrlNotAllowed()
    return True


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """直链下载跟随重定向前复检目标 URL（防止公网 -> 内网的 302 绕过）。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        check_url_allowed(newurl)  # UrlNotAllowed propagates
        return urllib.request.HTTPRedirectHandler.redirect_request(self, req, fp, code, msg, headers, newurl)


def data_dir():
    return P.data_dir()


def downloads_dir():
    return P.downloads_dir()


def ytdlp_cmd():
    """yt-dlp 命令前缀（list）或 None。优先 tools\\our-ear\\bin\\yt-dlp.exe，再到 tools\\bin，再到 python -m yt_dlp。"""
    cands = [os.path.join(P.ear_home(), "bin", "yt-dlp.exe")]
    lr = P.legacy_root()
    if lr:
        cands += [os.path.join(lr, "tools", "our-ear", "bin", "yt-dlp.exe"),
                  os.path.join(lr, "tools", "bin", "yt-dlp.exe")]
    for p in cands:
        if os.path.isfile(p):
            return [p]
    try:
        if importlib.util.find_spec("yt_dlp") is not None:
            return [sys.executable, "-m", "yt_dlp"]
    except Exception:
        pass
    return None


def ytdlp_version():
    cmd = ytdlp_cmd()
    if not cmd:
        return None
    try:
        r = subprocess.run(cmd + ["--version"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.STDOUT, timeout=30,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if r.returncode == 0 and r.stdout:
            lines = r.stdout.decode("utf-8", "replace").strip().splitlines()
            return lines[-1].strip() if lines else None
    except Exception:
        pass
    return None


def _hash12(url):
    return hashlib.sha1(url.encode("utf-8")).hexdigest()[:12]


def _tail(b, n=400):
    if isinstance(b, (bytes, bytearray)):
        s = b.decode("utf-8", "replace")
    else:
        s = str(b or "")
    return " ".join(s.split())[-n:]


def _find_cached(dl, h):
    """downloads 里该 hash 的完整文件（排除 .part/.ytdl/.tmp 和 yt-dlp 的 .fNNN. 片段）；取最新。"""
    best = None
    try:
        names = os.listdir(dl)
    except OSError:
        return None
    for fn in names:
        if not fn.startswith(h + "."):
            continue
        low = fn.lower()
        if low.endswith(".part") or low.endswith(".ytdl") or low.endswith(".tmp"):
            continue
        if re.search(r"\.f\d+\.", fn):
            continue
        p = os.path.join(dl, fn)
        try:
            if os.path.isfile(p) and os.path.getsize(p) > 0:
                if best is None or os.path.getmtime(p) > os.path.getmtime(best):
                    best = p
        except OSError:
            continue
    return best


def _ytdlp_download(url, dl, h, errors):
    check_url_allowed(url)  # SSRF：yt-dlp 路径也先校验初始 URL（UrlNotAllowed 由 fetch 转成 URL_NOT_ALLOWED）
    cmd = ytdlp_cmd()
    if not cmd:
        return None
    out_tpl = os.path.join(dl, h + ".%(ext)s")
    args = cmd + [
        "-f", "bv*[height<=480]+ba/b[height<=480]/b",
        "--no-playlist", "--no-part", "--no-progress", "--no-warnings",
        "--restrict-filenames", "--socket-timeout", "30",
        "-o", out_tpl, "--", url,
    ]
    try:
        r = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           timeout=YTDLP_TIMEOUT, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except subprocess.TimeoutExpired:
        errors.append("yt-dlp timeout after %ss" % YTDLP_TIMEOUT)
        return None
    except Exception as e:
        errors.append("yt-dlp start failed: %s: %s" % (type(e).__name__, e))
        return None
    if r.returncode != 0:
        errors.append("yt-dlp rc=%s: %s" % (r.returncode, _tail(r.stderr) or _tail(r.stdout)))
        return None
    got = _find_cached(dl, h)
    if not got:
        errors.append("yt-dlp rc=0 but no complete output file found (%s.*)" % h)
    return got


def _direct_download(url, dest, errors):
    check_url_allowed(url)  # SSRF：直链下载前再校验一次（UrlNotAllowed 向上传播）
    part = dest + ".part"
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "*/*"})
    try:
        opener = urllib.request.build_opener(_SafeRedirectHandler())
        with opener.open(req, timeout=HTTP_TIMEOUT) as resp:
            status = getattr(resp, "status", 200) or 200
            if status != 200:
                errors.append("direct: HTTP %s" % status)
                return None
            n = 0
            with open(part, "wb") as f:
                while True:
                    buf = resp.read(65536)
                    if not buf:
                        break
                    n += len(buf)
                    if n > MAX_DOWNLOAD_BYTES:
                        raise RuntimeError("file exceeds %d MB cap" % (MAX_DOWNLOAD_BYTES // (1024 * 1024)))
                    f.write(buf)
        if n <= 0:
            errors.append("direct: empty response")
            try:
                os.remove(part)
            except OSError:
                pass
            return None
        os.replace(part, dest)
        return dest
    except UrlNotAllowed:
        try:
            if os.path.isfile(part):
                os.remove(part)
        except OSError:
            pass
        raise
    except Exception as e:
        errors.append("direct: %s: %s" % (type(e).__name__, e))
        try:
            if os.path.isfile(part):
                os.remove(part)
        except OSError:
            pass
        return None


def fetch(url, analyze_fn):
    """/fetch 响应体。analyze_fn(path) -> /analyze 整卡 dict（同管线）。"""
    if not isinstance(url, str) or not url.strip():
        return {"ok": False, "code": "INVALID_URL", "error": "url (http:// or https://) is required"}
    url = url.strip()
    pipeline.begin("fetch", src=url, stages=pipeline.FETCH_STAGES)
    try:
        check_url_allowed(url)  # SSRF：仅 http/https；本机/内网地址 -> URL_NOT_ALLOWED
    except UrlNotAllowed as e:
        pipeline.enter("download", detail="URL_NOT_ALLOWED")
        pipeline.error(e.message)
        return {"ok": False, "code": "URL_NOT_ALLOWED", "error": e.message}
    try:
        u = urllib.parse.urlparse(url)
    except Exception:
        u = None
    if u is None or u.scheme not in ("http", "https") or not u.netloc:
        msg = "only http(s):// URLs are supported"
        pipeline.enter("download", detail="invalid URL")
        pipeline.error(msg)
        return {"ok": False, "code": "INVALID_URL", "error": msg}
    dl = downloads_dir()
    try:
        os.makedirs(dl, exist_ok=True)
    except Exception as e:
        msg = "cannot create downloads dir: %s: %s" % (type(e).__name__, e)
        pipeline.enter("download", detail="mkdir failed")
        pipeline.error(msg)
        return {"ok": False, "code": "DOWNLOAD_FAILED", "error": msg}
    h = _hash12(url)
    ext = os.path.splitext(u.path)[1].lower()
    if ext not in DIRECT_EXTS:
        ext = ""
    pipeline.enter("download", detail="cache check")
    file_path = _find_cached(dl, h)
    errors = []
    if file_path is not None:
        pipeline.done(detail="cache hit: %s" % os.path.basename(file_path))
    else:
        how = "yt-dlp"
        pipeline.detail("download", "yt-dlp (480p cap, no cookies)")
        try:
            file_path = _ytdlp_download(url, dl, h, errors)
        except UrlNotAllowed as e:
            pipeline.error(e.message)
            return {"ok": False, "code": "URL_NOT_ALLOWED", "error": e.message}
        if file_path is None and ext:
            how = "HTTP direct"
            pipeline.detail("download", "HTTP direct (yt-dlp failed/unavailable)")
            try:
                file_path = _direct_download(url, os.path.join(dl, h + ext), errors)
            except UrlNotAllowed as e:
                pipeline.error(e.message)
                return {"ok": False, "code": "URL_NOT_ALLOWED", "error": e.message}
        if file_path is None:
            msg = "; ".join(errors) if errors else "no downloader available (yt-dlp missing and URL is not a direct media link)"
            pipeline.error(msg)
            return {"ok": False, "code": "DOWNLOAD_FAILED", "error": msg}
        pipeline.done(detail="%s -> %s (%d bytes)" % (how, os.path.basename(file_path), os.path.getsize(file_path)))
    try:
        res = analyze_fn(file_path)
    except Exception as e:
        err = "%s: %s" % (type(e).__name__, getattr(e, "message", str(e)))
        pipeline.error(err)
        return {"ok": False, "code": "ANALYZE_FAILED", "error": err}
    if not isinstance(res, dict) or res.get("ok") is False:
        err = res.get("error", "analyze failed") if isinstance(res, dict) else "analyze failed"
        pipeline.error(err)
        return {"ok": False, "code": "ANALYZE_FAILED", "error": err}
    res["source_url"] = url
    return res
