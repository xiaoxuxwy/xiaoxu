# -*- coding: utf-8 -*-
"""sense_paths.py - 「观听·见微」统一路径解析（公开包可移植化）。

统一模型根解析顺序（所有模块共用）：
  1) OUR_SENSE_MODELS_DIR（显式指定，最高优先）
  2) 包根上两级 workspace\\models（兼容旧布局：tools/our-sense -> 工作区根，如 <workspace>）
  3) <包根>\\models（包内自带/相邻）

各具体 env（SENSE_VLM_DIR / SENSE_VLM_MODEL / SENSE_VLM_MMPROJ / SENSE_LLAMA_CLI /
EAR_MODELS_DIR / EAR_LLAMA_DIR / EAR_HOME / EAR_DATA_DIR ...）在各自模块里仍最优先，
本模块只提供默认根、二进制与临时目录查找。
"""
from __future__ import annotations

import os
import shutil
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
PKG_ROOT = os.path.dirname(HERE)


def _env(name):
    v = os.environ.get(name)
    return v.strip() if v and v.strip() else None


def _norm(p):
    return os.path.normpath(os.path.abspath(p))


def workspace_root():
    """兼容旧布局：包根上两级（tools/our-sense -> 工作区根，如 <workspace>）。"""
    return os.path.dirname(os.path.dirname(PKG_ROOT))


def models_root():
    """统一模型根：OUR_SENSE_MODELS_DIR > 旧布局 workspace\\models（存在时）> <包根>\\models。"""
    v = _env("OUR_SENSE_MODELS_DIR")
    if v:
        return _norm(v)
    ws = workspace_root()
    cand = os.path.join(ws, "models")
    if os.path.isdir(cand):
        return cand
    return os.path.join(PKG_ROOT, "models")


def tmp_root():
    """运行/开发临时根：SENSE_TMP_DIR > workspace\\tmp（存在时）> <包根>\\tmp（存在时）> 系统临时目录。"""
    v = _env("SENSE_TMP_DIR")
    if v:
        return _norm(v)
    ws = os.path.join(workspace_root(), "tmp")
    if os.path.isdir(ws):
        return ws
    pt = os.path.join(PKG_ROOT, "tmp")
    if os.path.isdir(pt):
        return pt
    return tempfile.gettempdir()


def _exe_name(name):
    return name + ".exe" if os.name == "nt" else name


def find_bin(name, env_names=()):
    """二进制查找：显式 env -> PATH -> <workspace>\\tools\\bin -> <包根>\\bin。
    name 传不带扩展名（如 "ffmpeg"）；返回存在的路径，都没有返回 None。"""
    fname = _exe_name(name)
    for e in env_names:
        v = _env(e)
        if v and os.path.isfile(v):
            return _norm(v)
    w = shutil.which(fname)
    if w:
        return _norm(w)
    for cand in (
        os.path.join(workspace_root(), "tools", "bin", fname),
        os.path.join(PKG_ROOT, "bin", fname),
    ):
        if os.path.isfile(cand):
            return cand
    return None


def ffmpeg():
    """ffmpeg 路径（SENSE_FFMPEG -> PATH -> 旧布局 tools\\bin -> 包根\\bin）。"""
    return find_bin("ffmpeg", ("SENSE_FFMPEG",))


def ffprobe():
    """ffprobe 路径（SENSE_FFPROBE -> PATH -> 旧布局 tools\\bin -> 包根\\bin）。"""
    return find_bin("ffprobe", ("SENSE_FFPROBE",))


def llama_candidates():
    """llama-cli 默认候选（调用方先看 SENSE_LLAMA_CLI / EAR_LLM_BIN / EAR_LLAMA_DIR 等显式 env）。"""
    ws = workspace_root()
    mr = models_root()
    mr_parent = os.path.dirname(mr)
    return [
        os.path.join(ws, "tools", "llama-midasheng", "build-vulkan", "bin", "llama-cli.exe"),
        os.path.join(ws, "tools", "llama-midasheng", "build-cpu", "bin", "llama-cli.exe"),
        os.path.join(mr_parent, "tools", "llama-midasheng", "build-vulkan", "bin", "llama-cli.exe"),
        os.path.join(mr_parent, "tools", "llama-midasheng", "build-cpu", "bin", "llama-cli.exe"),
        os.path.join(mr, "llama", "vulkan", "llama-cli.exe"),
        os.path.join(mr, "llama", "cpu", "llama-cli.exe"),
        os.path.join(mr, "llama", "llama-cli.exe"),
        os.path.join(mr, "llama-midasheng", "build-vulkan", "bin", "llama-cli.exe"),
    ]


def llama_cli_default():
    """默认 llama-cli：旧布局 workspace\\tools\\llama-midasheng 优先，其次 <模型根>\\llama\\...，再 PATH。"""
    for c in llama_candidates():
        if os.path.isfile(c):
            return c
    w = shutil.which("llama-cli.exe" if os.name == "nt" else "llama-cli")
    if w:
        return _norm(w)
    return llama_candidates()[0]


def vlm_dir_default():
    return os.path.join(models_root(), "vision", "vlm", "Qwen3-VL-2B-Instruct")


def objects_dir_default():
    return os.path.join(models_root(), "vision", "objects")


def describe():
    return {
        "pkg_root": PKG_ROOT,
        "workspace_root": workspace_root(),
        "models_root": models_root(),
        "tmp_root": tmp_root(),
        "ffmpeg": ffmpeg(),
        "ffprobe": ffprobe(),
        "vlm_dir": vlm_dir_default(),
        "objects_dir": objects_dir_default(),
        "llama_cli": llama_cli_default(),
    }


if __name__ == "__main__":
    import json
    print(json.dumps(describe(), ensure_ascii=False, indent=1))
