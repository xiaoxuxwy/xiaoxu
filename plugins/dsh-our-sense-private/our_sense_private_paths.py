# -*- coding: utf-8 -*-
"""观听·见微私有扩展包：可移植路径解析（单一来源，仅 stdlib）。

规则（每项独立）：
* 统一模型根 OUR_SENSE_MODELS_DIR 优先；否则旧布局 <workspace>/models（存在时）；
  否则本包根下 <pkg>/models。
  - 人脸模型：<模型根>/vision/face
  - 线索模型：<模型根>/vision/face_cue
  - 物体模型：<模型根>/vision/objects
  - 侧耳模型：<模型根>（hearing/、sensevoice/ …）
* workspace = 包根上两级（旧布局 <workspace>\\tools\\our-sense-private -> <workspace>），
  只作本机旧布局兼容兜底。
* 公开包 dsh-our-sense 位置：OUR_SENSE_PUBLIC_DIR -> 同级 our-sense/ -> 同级 dsh-our-sense/
  -> <workspace>/tools/our-sense。
* 数据默认留在本包根 data/ 下（FACE_DATA_DIR / OUR_SENSE_PRIVATE_DATA 等具体 env 照旧优先）。
"""
from __future__ import annotations

import os
from pathlib import Path

PRIVATE_ROOT = Path(__file__).resolve().parent


def _env_path(name: str) -> Path | None:
    raw = os.environ.get(name, "").strip()
    return Path(raw) if raw else None


def workspace_root() -> Path:
    """旧布局兼容：包根上两级（旧布局 = <workspace>\\tools\\our-sense-private）。"""
    return PRIVATE_ROOT.parents[1]


def models_root() -> Path:
    """统一模型根：OUR_SENSE_MODELS_DIR -> <workspace>/models（存在时）-> <包根>/models。"""
    env = _env_path("OUR_SENSE_MODELS_DIR")
    if env:
        return env
    legacy = workspace_root() / "models"
    if legacy.is_dir():
        return legacy
    return PRIVATE_ROOT / "models"


def public_package_dir() -> Path:
    """公开包 dsh-our-sense 目录：env -> 同级目录 -> 旧布局 <workspace>/tools/our-sense。"""
    env = _env_path("OUR_SENSE_PUBLIC_DIR")
    if env:
        return env
    parent = PRIVATE_ROOT.parent
    for cand in (parent / "our-sense", parent / "dsh-our-sense"):
        if cand.is_dir():
            return cand
    return workspace_root() / "tools" / "our-sense"
