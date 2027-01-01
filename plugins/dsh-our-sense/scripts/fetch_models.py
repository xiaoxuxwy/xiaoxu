#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""fetch_models.py — 观听·见微（dsh-our-sense）模型清单下载与校验（纯 stdlib：urllib + hashlib）。

用法：
  python scripts/fetch_models.py --models-root <dir> [--package public|private|all]
                                 [--only id1,id2] [--verify-only] [--force]
                                 [--manifest <path>] [--llama-dir <dir>]

行为：
  - 清单默认取本脚本上一级目录的 models.manifest.json；--manifest 可指定别的（例如私有包清单）。
  - 模型根 <models_root>：--models-root 显式给出 > 环境变量 OUR_SENSE_MODELS_DIR > <workspace>/models
    （<workspace> = 脚本上三级，即包位于 <workspace>/tools/our-sense 时）。
  - 逐条处理：目标文件 <models_root>/<models_dir>/<file> 已存在 → 校验大小与 sha256；通过则跳过、
    不覆盖；不符则报错，不改动已有文件（除非 --force）。
  - 目标不存在 → 仅当 source_verified=true 且 urls 非空才下载：先写 <target>.part，校验大小/sha256
    通过后原子改名到目标。source_verified=false 或没有 url → 打印 [MANUAL] 继续，列入汇总的「手动」，
    不算失败。
  - streaming zipformer 条目带 archive 字段：文件在 sherpa-onnx 官方 tar.bz2 归档内。脚本把归档下载/
    缓存到 <models_root>/.cache/<archive id>.tar.bz2（同样校验归档大小与 sha256），用标准库 tarfile
    只取出清单点名的那个成员写 .part，校验成员大小/sha256 后改名。--only 选其中任一成员都会用到归档。
  - 不删除用户数据、不覆盖已有文件（除 --force）。校验失败的 .part 会保留便于排查，不自动删除；
    再次运行且不带 --force 时遇到坏 .part 会报错不覆盖（用 --force 重下）。
  - runtimes（llama-cli.exe）不随包、不在模型根下：脚本只报告就绪/缺失（看 --llama-dir、环境变量
    SENSE_LLAMA_CLI、或默认 <workspace>/tools/llama-midasheng/...），永远计入「手动」，不影响返回码。
    llama.cpp 官方 release 解压到 <workspace>/tools/llama-midasheng/，或用 SENSE_LLAMA_CLI 指过去。
  - --verify-only：只校验不下载；缺失/不符计为失败（返回码 1）。

返回码：0 = 全部符合预期（手动项不算失败）；1 = 有失败（含 --verify-only 下的缺失/哈希不符）；
        2 = 用法或清单错误。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import tarfile
import time
import urllib.request
from pathlib import Path

CHUNK = 1024 * 1024
SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_MANIFEST = SCRIPT_DIR.parent / "models.manifest.json"
# <workspace>/tools/our-sense/scripts/fetch_models.py -> parents[2] == <workspace>
WORKSPACE_ROOT = SCRIPT_DIR.parents[2]
USER_AGENT = "dsh-our-sense-fetch/1.0"


def human_size(n):
    if n is None:
        return "?"
    try:
        n = int(n)
    except Exception:
        return "?"
    units = ("B", "KiB", "MiB", "GiB", "TiB")
    v = float(n)
    i = 0
    while v >= 1024.0 and i < len(units) - 1:
        v /= 1024.0
        i += 1
    if i == 0:
        return "%d B" % n
    return "%.1f %s" % (v, units[i])


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            buf = fh.read(CHUNK)
            if not buf:
                break
            h.update(buf)
    return h.hexdigest()


def inspect_file(path, size, sha):
    """返回 (state, got_size, what)。state: ok | missing | mismatch | not-a-file。"""
    if not path.exists():
        return "missing", None, None
    if not path.is_file():
        return "not-a-file", None, None
    try:
        got_size = path.stat().st_size
    except OSError:
        return "not-a-file", None, None
    if size is not None and got_size != int(size):
        return "mismatch", got_size, "size"
    want = (sha or "").strip().lower()
    if want:
        try:
            got = sha256_of(path)
        except OSError:
            return "not-a-file", got_size, None
        if got != want:
            return "mismatch", got_size, "sha256"
    return "ok", got_size, "sha256"


def download_url(url, dest_part, expected_size=None, label=""):
    """下载 url 到 dest_part（覆盖写）。失败抛异常。不做校验（调用方做）。"""
    dest_part.parent.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=60) as resp, open(dest_part, "wb") as out:
        cl = resp.headers.get("Content-Length")
        total = int(cl) if (cl and cl.isdigit()) else (int(expected_size) if expected_size else None)
        done = 0
        t0 = time.time()
        step = max(16 * CHUNK, (total // 10) if total else (256 * CHUNK))
        nxt = step
        while True:
            buf = resp.read(CHUNK)
            if not buf:
                break
            out.write(buf)
            done += len(buf)
            if done >= nxt:
                pct = ("%.0f%%" % (100.0 * done / total)) if total else ""
                rate = (done / max(1e-6, time.time() - t0)) / CHUNK
                print("    %s %s / %s  (%.1f MiB/s)" % (pct, human_size(done), human_size(total), rate),
                      flush=True)
                nxt = done + step
        print("    下载完成: %s（%.1f 秒）" % (human_size(done), time.time() - t0), flush=True)


def _select(manifest, package, only):
    models = list(manifest.get("models") or [])
    runtimes = list(manifest.get("runtimes") or [])
    if only:
        known = {m.get("id") for m in models} | {r.get("id") for r in runtimes}
        unknown = [i for i in only if i not in known]
        if unknown:
            return None, None, unknown
        models = [m for m in models if m.get("id") in only]
        runtimes = [r for r in runtimes if r.get("id") in only]
    if package != "all":
        models = [m for m in models if m.get("package", "public") == package]
        runtimes = [r for r in runtimes if r.get("package", "public") == package]
    return models, runtimes, []


def _entry_target(models_root, entry):
    """返回目标 Path；清单路径非法时抛 ValueError。"""
    models_dir = str(entry.get("models_dir") or "")
    file_name = str(entry.get("file") or "")
    parts = [p for p in models_dir.replace("\\", "/").split("/") if p]
    if not parts or not file_name:
        raise ValueError("清单条目缺少 models_dir/file")
    if any(p in (".", "..") for p in parts) or Path(file_name).name != file_name or "/" in file_name or "\\" in file_name:
        raise ValueError("清单条目路径非法: %r / %r" % (models_dir, file_name))
    if ":" in file_name or ":" in models_dir:
        raise ValueError("清单条目路径含冒号: %r / %r" % (models_dir, file_name))
    return models_root.joinpath(*parts) / file_name


def _fetch_simple(entry, target, force):
    """普通单文件下载。返回 (status, where, detail)。status: downloaded | failed | manual。"""
    urls = [u for u in (entry.get("urls") or []) if u]
    size = entry.get("size_bytes")
    sha = entry.get("sha256")
    if not entry.get("source_verified") or not urls:
        return "manual", str(target), "清单无已核来源/URL，需人工补链接或手动放置"
    part = target.with_name(target.name + ".part")
    if part.exists():
        st, got, what = inspect_file(part, size, sha)
        if st == "ok":
            os.replace(part, target)
            return "downloaded", str(target), "复用已校验的 .part 改名"
        if not force:
            return "failed", str(part), "已有 .part 校验不符（%s, size=%s）且未 --force，不覆盖" % (
                what or st, got if got is not None else "?")
    errors = []
    for url in urls:
        try:
            print("[下载] %s  %s  <- %s" % (entry.get("id"), human_size(size), url), flush=True)
            download_url(url, part, size, entry.get("id") or "")
            st, got, what = inspect_file(part, size, sha)
            if st == "ok":
                os.replace(part, target)
                return "downloaded", str(target), ""
            errors.append("%s: 下载后校验不符（%s, size=%s）" % (url, what or st, got if got is not None else "?"))
        except Exception as exc:  # noqa: BLE001
            errors.append("%s: %s: %s" % (url, type(exc).__name__, exc))
    return "failed", str(part), "；".join(errors)


def _ensure_archive(arch, models_root, force):
    """下载/校验归档缓存。返回 (state, cache_path, detail)。state: ok | failed。"""
    cache_dir = models_root / ".cache"
    aid = arch.get("id") or "archive"
    cache = cache_dir / (aid + ".tar.bz2")
    size = arch.get("size_bytes")
    sha = arch.get("sha256")
    st, got, what = inspect_file(cache, size, sha)
    if st == "ok":
        return "ok", cache, ""
    if st not in ("missing",):
        if not force:
            return "failed", cache, "缓存归档校验不符（%s, size=%s）且未 --force，不覆盖" % (
                what or st, got if got is not None else "?")
    url = arch.get("url")
    if not url:
        return "manual", cache, "清单无归档 URL"
    part = cache.with_name(cache.name + ".part")
    if part.exists():
        pst, pgot, pwhat = inspect_file(part, size, sha)
        if pst == "ok":
            os.replace(part, cache)
            return "ok", cache, ""
        if not force:
            return "failed", part, "已有归档 .part 校验不符（%s, size=%s）且未 --force，不覆盖" % (
                pwhat or pst, pgot if pgot is not None else "?")
    try:
        print("[下载] 归档 %s  %s  <- %s" % (aid, human_size(size), url), flush=True)
        download_url(url, part, size, aid)
        pst, pgot, pwhat = inspect_file(part, size, sha)
        if pst != "ok":
            return "failed", part, "归档下载后校验不符（%s, size=%s）" % (
                pwhat or pst, pgot if pgot is not None else "?")
        os.replace(part, cache)
        return "ok", cache, ""
    except Exception as exc:  # noqa: BLE001
        return "failed", part, "归档下载失败: %s: %s" % (type(exc).__name__, exc)


def _fetch_from_archive(entry, target, models_root, force):
    """archive 成员下载。返回 (status, where, detail)。status: downloaded | failed | manual。"""
    arch = entry.get("archive") or {}
    state, cache, detail = _ensure_archive(arch, models_root, force)
    if state != "ok":
        return state, str(cache), detail
    member = arch.get("member")
    if not member:
        return "failed", str(cache), "清单条目缺少 archive.member"
    part = target.with_name(target.name + ".part")
    if part.exists():
        pst, pgot, pwhat = inspect_file(part, entry.get("size_bytes"), entry.get("sha256"))
        if pst == "ok":
            os.replace(part, target)
            return "downloaded", str(target), "复用已校验的 .part 改名"
        if not force:
            return "failed", str(part), "已有 .part 校验不符（%s, size=%s）且未 --force，不覆盖" % (
                pwhat or pst, pgot if pgot is not None else "?")
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        with tarfile.open(cache, "r:bz2") as tf:
            try:
                ti = tf.getmember(member)
            except KeyError:
                return "failed", str(target), "归档内找不到成员 %s（归档: %s）" % (member, cache)
            src = tf.extractfile(ti)
            if src is None:
                return "failed", str(target), "归档成员不是普通文件: %s" % member
            with src, open(part, "wb") as out:
                shutil.copyfileobj(src, out, CHUNK)
    except Exception as exc:  # noqa: BLE001
        return "failed", str(part), "解档失败: %s: %s" % (type(exc).__name__, exc)
    st, got, what = inspect_file(part, entry.get("size_bytes"), entry.get("sha256"))
    if st != "ok":
        return "failed", str(part), "归档成员校验不符（%s, size=%s）" % (what or st, got if got is not None else "?")
    os.replace(part, target)
    return "downloaded", str(target), ""


def _find_runtime(rt, llama_dir, env):
    """返回 (path or None, how)。只报告，不复制/不下载。"""
    binary = rt.get("binary") or "llama-cli.exe"
    if llama_dir:
        d = Path(llama_dir).expanduser()
        for p in (d / binary, d / "bin" / binary):
            if p.is_file():
                return p, "--llama-dir"
        return None, None
    env_cli = env.get("SENSE_LLAMA_CLI")
    if env_cli:
        p = Path(env_cli).expanduser()
        if p.is_file():
            return p, "SENSE_LLAMA_CLI"
    rel = rt.get("default_path")
    if rel:
        p = WORKSPACE_ROOT / rel
        if p.is_file():
            return p, "默认位置"
    return None, None


def main(argv=None):
    try:
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    ap = argparse.ArgumentParser(
        prog="fetch_models.py",
        description="观听·见微 模型清单下载与校验（纯 stdlib：urllib + hashlib）；不下载大文件到包内，只写目标 models 根。",
        epilog="例：python scripts/fetch_models.py --verify-only --models-root <models>；"
               "python scripts/fetch_models.py --models-root <models> --package public；"
               "llama-cli 见清单 runtimes：解压 llama.cpp release 到 <workspace>/tools/llama-midasheng/ "
               "或设 SENSE_LLAMA_CLI。",
    )
    ap.add_argument("--models-root", default=None,
                    help="模型根目录（默认取环境变量 OUR_SENSE_MODELS_DIR；未设用 <workspace>/models）")
    ap.add_argument("--package", choices=("public", "private", "all"), default="public",
                    help="按 package 字段筛选条目（默认 public）")
    ap.add_argument("--only", default=None, help="只处理这些 id（逗号分隔，如 id1,id2；runtime id 也算）")
    ap.add_argument("--verify-only", action="store_true", help="只校验，不下载、不写文件")
    ap.add_argument("--force", action="store_true",
                    help="允许覆盖校验不符的目标文件/缓存/坏 .part（匹配的文件仍跳过）")
    ap.add_argument("--manifest", default=None, help="清单路径（默认 <包根>/models.manifest.json）")
    ap.add_argument("--llama-dir", default=None,
                    help="llama.cpp release 解压目录（里面直接有 llama-cli.exe 或 bin/llama-cli.exe）；只用于 runtime 就绪报告")
    args = ap.parse_args(argv)

    models_root = args.models_root or os.environ.get("OUR_SENSE_MODELS_DIR") or str(WORKSPACE_ROOT / "models")
    models_root = Path(models_root).expanduser().resolve()
    manifest_path = Path(args.manifest).expanduser().resolve() if args.manifest else DEFAULT_MANIFEST

    try:
        # utf-8-sig：兼容 Windows PowerShell 5.1 / 记事本保存时可能带的 UTF-8 BOM
        with open(manifest_path, "r", encoding="utf-8-sig") as fh:
            manifest = json.load(fh)
    except FileNotFoundError:
        print("[错误] 找不到模型清单: %s" % manifest_path)
        return 2
    except Exception as exc:  # noqa: BLE001
        print("[错误] 模型清单不是合法 JSON: %s（%s: %s）" % (manifest_path, type(exc).__name__, exc))
        return 2

    only = [x.strip() for x in args.only.split(",") if x.strip()] if args.only else None
    sel_models, sel_runtimes, unknown = _select(manifest, args.package, only)
    if unknown:
        print("[错误] --only 里有未知 id: %s（可选 id 见清单 models/runtimes）" % ", ".join(unknown))
        return 2
    if not sel_models and not sel_runtimes:
        print("[提示] --package=%s%s 没有选中任何条目：请检查 --only/--package 组合" % (
            args.package, (" 与 --only=%s" % ",".join(only)) if only else ""))

    print("清单    : %s" % manifest_path)
    print("模型根  : %s" % models_root)
    print("模式    : %s%s%s" % (
        "--verify-only（只校验，不下载）" if args.verify_only else "下载/校验",
        "  --force" if args.force else "",
        ("  --package=%s" % args.package)))
    print("")

    counts = {"exists": 0, "downloaded": 0, "manual": 0, "failed": 0, "missing": 0, "mismatch": 0}
    rt_counts = {"present": 0, "missing": 0}
    manual_list = []

    # ---- 模型条目 ----
    for entry in sel_models:
        eid = entry.get("id") or "?"
        try:
            target = _entry_target(models_root, entry)
        except ValueError as exc:
            print("[FAILED]   %-48s %s" % (eid, exc))
            counts["failed"] += 1
            continue
        size = entry.get("size_bytes")
        sha = entry.get("sha256")
        state, got, what = inspect_file(target, size, sha)

        if state == "ok":
            print("[OK]       %-48s %s" % (eid, target))
            counts["exists"] += 1
            continue

        if args.verify_only:
            if state == "missing":
                print("[MISSING]  %-48s %s" % (eid, target))
                counts["missing"] += 1
            else:
                print("[MISMATCH] %-48s 本地校验不符（%s, size=%s）-> %s" % (
                    eid, what or state, got if got is not None else "?", target))
                counts["mismatch"] += 1
            continue

        if state != "missing":
            if not args.force:
                print("[MISMATCH] %-48s 校验不符（%s, size=%s），未覆盖；可用 --force 重下 -> %s" % (
                    eid, what or state, got if got is not None else "?", target))
                counts["failed"] += 1
                continue
            print("[覆盖]     %-48s 本地校验不符，--force 重下 -> %s" % (eid, target))

        # 来源门：只有 source_verified=true 且有 urls 才下载
        if not entry.get("source_verified") or not (entry.get("urls") or []):
            print("[MANUAL]   %-48s 需人工补链接/手动放置 -> %s" % (eid, target))
            counts["manual"] += 1
            manual_list.append((eid, entry.get("note") or entry.get("license_note") or ""))
            continue

        try:
            if entry.get("archive"):
                status, where, detail = _fetch_from_archive(entry, target, models_root, args.force)
            else:
                status, where, detail = _fetch_simple(entry, target, args.force)
        except Exception as exc:  # noqa: BLE001
            status, where, detail = "failed", str(target), "%s: %s" % (type(exc).__name__, exc)

        if status == "downloaded":
            print("[DOWNLOADED] %-47s %s%s" % (eid, target, ("（%s）" % detail) if detail else ""))
            counts["downloaded"] += 1
        elif status == "manual":
            print("[MANUAL]   %-48s %s" % (eid, detail))
            counts["manual"] += 1
            manual_list.append((eid, detail))
        else:
            print("[FAILED]   %-48s %s" % (eid, detail))
            counts["failed"] += 1

    # ---- runtimes（manual，不影响返回码）----
    for rt in sel_runtimes:
        rid = rt.get("id") or "?"
        hit, how = _find_runtime(rt, args.llama_dir, os.environ)
        if hit:
            print("[MANUAL]   %-48s 运行时已就位（%s）: %s" % (rid, how, hit))
            rt_counts["present"] += 1
        else:
            hint = ("官方 release 解压到 <workspace>/tools/llama-midasheng/，或用 SENSE_LLAMA_CLI 指向 llama-cli.exe")
            print("[MANUAL]   %-48s 运行时缺失（不随包、不自动下载）：%s" % (rid, hint))
            rt_counts["missing"] += 1

    # ---- 汇总 ----
    print("")
    print("== 汇总 ==")
    if args.verify_only:
        print("模型条目: 选中 %d；OK %d；缺 %d；哈希不符 %d；手动 %d；失败 %d" % (
            len(sel_models), counts["exists"], counts["missing"], counts["mismatch"], counts["manual"], counts["failed"]))
    else:
        print("模型条目: 选中 %d；已存在通过 %d；新下载 %d；手动 %d；失败 %d；缺失 %d；哈希不符 %d" % (
            len(sel_models), counts["exists"], counts["downloaded"], counts["manual"], counts["failed"],
            counts["missing"], counts["mismatch"]))
    print("运行时（manual）: 选中 %d；已就位 %d；缺失 %d（不随包、不影响返回码）" % (
        len(sel_runtimes), rt_counts["present"], rt_counts["missing"]))

    if manual_list:
        print("")
        print("需手动处理的条目：")
        for eid, note in manual_list:
            print("  - %s: %s" % (eid, note))

    if args.verify_only:
        bad = counts["missing"] + counts["mismatch"] + counts["failed"]
    else:
        bad = counts["failed"]
    if bad:
        print("")
        print("结果: 有 %d 个问题项（返回码 1）" % bad)
        return 1
    print("")
    print("结果: 全部符合预期（返回码 0）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
