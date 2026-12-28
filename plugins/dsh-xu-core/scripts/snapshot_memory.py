# -*- coding: utf-8 -*-
r"""snapshot_memory — 每小时给「记忆四处」拍一张快照，只留最近 24 份

为什么写它（2026-11-15）：
  现在的备份是「收工打一次 zip」，白天几小时没有保护——改坏了只能靠我当场发现。
  快照不是备份：它只管「退回一小时前」，小、快、留在本机。

快照什么：memory\wiki、diary（含 raw）、memory\cerebrum  —— 四处的实际内容。
不快照什么：代码（tools 等）→ 那靠 git / 备份包；快照只救「记忆」。

放在哪：memory\snapshots\snapshot-YYYYMMDD-HH.zip（同一个工作区，**同一块盘**）
  → 所以它防「改坏 / 误删」，**不防整机没**。那是 U 盘/离线介质的事。

保留：最近 24 份（按文件名倒序删更老的）。
  只认严格命名的 `snapshot-YYYYMMDD-HH.zip`；`snapshot-manual-*.zip`、`snapshot.log`
  等其它文件不删、也不占保留名额。

原子写（2026-12-26，K1）：先写同目录唯一临时文件 `.tmp-<目标名>-<pid>-<ns>` → 关闭后
  重新打开做 `testzip()` 与 `namelist` 非空校验 → `os.replace(tmp, target)`。
  任何一步失败：删临时文件、**不动旧档**、打印错误、返回 1（同小时重跑失败不再把
  旧档截成半成品）。

用法：python -X utf8 scripts\snapshot_memory.py
退出码：0 成功（或空工作区跳过）；1 失败
"""
import os
import json
import re
import sys
import time
import zipfile

# Windows GBK 终端/管道下直接运行（无 -X utf8 / PYTHONUTF8）也不因 Emoji 抛 UnicodeEncodeError。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def _default_root():
    v = os.environ.get("XU_CORE_HOME", "").strip()
    if v:
        return v
    dh = os.environ.get("DSH_HOME", "").strip() or os.path.join(os.path.expanduser("~"), ".dsh")
    # 2026-12-28 修：与 lib/shared/paths.js defaultWorkspaceRoot() 同规则——若
    # $DSH_HOME/cerebrum/config.json 的 dataDir 指向 <root>/memory/cerebrum/<store>，
    # 回推 <root>（否则 CLI 在无 XU_CORE_HOME 时读空工作区 xu-core-workspace）。
    try:
        cfg = os.path.join(dh, "cerebrum", "config.json")
        if os.path.isfile(cfg):
            with open(cfg, encoding="utf-8") as fh:
                j = json.load(fh)
            raw = (j.get("dataDir") or "").strip() if isinstance(j, dict) else ""
            if raw:
                _p = os.path.abspath(raw)
                m = re.match(r"^(.*)[\\/]memory[\\/]cerebrum[\\/][^\\/]+[\\/]?$", _p, re.I)
                if m and m.group(1):
                    cand = os.path.abspath(m.group(1))
                    if os.path.isdir(cand):
                        return cand
    except Exception:
        pass
    return os.path.join(dh, "xu-core-workspace")


ROOT = _default_root()
OUT = os.path.join(ROOT, "memory", "snapshots")
KEEP = 24
# 只有严格这个命名的文件才纳入「保留 / 清理」集合
SNAP_RE = re.compile(r"^snapshot-\d{8}-\d{2}\.zip$")
TARGETS = [
    ("wiki", os.path.join(ROOT, "memory", "wiki")),
    ("cerebrum", os.path.join(ROOT, "memory", "cerebrum")),
    ("diary", os.path.join(ROOT, "diary")),
]


def _has_any_files(targets):
    """检查待备份目录中是否存在至少一个真实文件。"""
    for _label, base in targets:
        if not os.path.isdir(base):
            continue
        for _dirpath, _dirs, files in os.walk(base):
            if files:
                return True
    return False


def _remove_tmp(tmp_path):
    """删临时文件；失败只告警（不掩盖原始错误）。"""
    try:
        os.remove(tmp_path)
    except FileNotFoundError:
        pass
    except OSError as e:
        print("⚠️ 清理临时文件失败：%s（%s）" % (os.path.basename(tmp_path), e))


def _write_zip(tmp_path, targets, root):
    """把 targets 写进 tmp_path；返回成功写入的条目数。

    单个文件 OSError（读不了）沿用原行为：打印「跳过」后继续；但若因此把 zip 流写坏，
    后面的校验会兜底失败 → 删 tmp、不替换旧档。
    """
    total = 0
    with zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for _label, base in targets:
            if not os.path.isdir(base):
                continue
            for dirpath, _dirs, files in os.walk(base):
                # 跳过快照目录自身（万一放在里面）与巨大的 raw 缓存
                for f in files:
                    p = os.path.join(dirpath, f)
                    rel = os.path.relpath(p, root)
                    try:
                        z.write(p, rel)
                        total += 1
                    except OSError as e:
                        print("跳过（读不了）：%s（%s）" % (rel, e))
    return total


def _verify_zip(tmp_path):
    """关闭后重新打开校验：CRC 全过（testzip() is None）且 namelist 非空。返回 namelist。"""
    with zipfile.ZipFile(tmp_path, "r") as zf:
        bad = zf.testzip()
        if bad is not None:
            raise ValueError("zip 校验失败：条目损坏 %r" % (bad,))
        names = zf.namelist()
    if not names:
        raise ValueError("zip 校验失败：没有任何文件（namelist 为空）")
    return names


def _prune(out_dir, keep):
    """只清理严格命名的快照；返回被删文件名列表。"""
    try:
        names = sorted(f for f in os.listdir(out_dir) if SNAP_RE.match(f))
    except OSError as e:
        print("⚠️ 清理旧快照失败：读不了 %s（%s）" % (out_dir, e))
        return []
    stale = names[:-keep] if keep > 0 else list(names)
    removed = []
    for old in stale:
        try:
            os.remove(os.path.join(out_dir, old))
            removed.append(old)
            print("   清掉旧快照:", old)
        except OSError as e:
            print("   清理失败：%s（%s）" % (old, e))
    return removed


def main():
    if not _has_any_files(TARGETS):
        print("skip: workspace has no memory files yet")
        return 0

    try:
        os.makedirs(OUT, exist_ok=True)
    except OSError as e:
        print("❌ 快照失败：", e)
        return 1

    stamp = time.strftime("%Y%m%d-%H")
    path = os.path.join(OUT, "snapshot-%s.zip" % stamp)
    tmp = os.path.join(
        OUT, ".tmp-%s-%d-%d" % (os.path.basename(path), os.getpid(), time.time_ns())
    )

    try:
        _write_zip(tmp, TARGETS, ROOT)
        names = _verify_zip(tmp)
        os.replace(tmp, path)
    except Exception as e:
        # 任何失败：删临时文件、不动旧档、返回非零
        _remove_tmp(tmp)
        print("❌ 快照失败：", e)
        return 1

    mb = os.path.getsize(path) / 1048576.0
    print("✅ 快照 %s：%d 个文件，%.1f MB" % (os.path.basename(path), len(names), mb))

    # 清理：只留最近 KEEP 份严格命名的快照；manual / 非匹配文件一律不碰
    _prune(OUT, KEEP)
    snaps = sorted(f for f in os.listdir(OUT) if SNAP_RE.match(f))
    print("   现有 %d 份（上限 %d）" % (len(snaps), KEEP))
    return 0


if __name__ == "__main__":
    sys.exit(main())
