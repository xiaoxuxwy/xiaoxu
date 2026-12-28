# -*- coding: utf-8 -*-
r"""mind.py —— 心智流水账的记账工（不碰核心）。

一本账：memory\\logs\\failure-candidates.jsonl（kind 多态日志）
四种 kind：
  rpe-expect   任务前：我预期几分、打算用什么工具
  rpe-settle   任务后：工具成败 → actual → rpe
  curious      遇到意外：原来以为什么、要查什么
  found        查到了：现在知道什么

用法：
  python -X utf8 scripts\mind.py expect "把 decisions 切块" 8 pwsh,read,edit
  python -X utf8 scripts\mind.py settle e-xxxx --results pwsh:ok,read:ok,edit:fail
  python -X utf8 scripts\mind.py curious "现象与预期不符" --expected "原本预期" --check "核查方式"
  python -X utf8 scripts\mind.py found c-xxxx --got "核查结论"
  python -X utf8 scripts\mind.py report --days 7

规则：
  · 不进待办、不设过期、不写 skills.json
  · actual 由工具成败算出，不靠主观打分
"""
import argparse
import io
import json
import os
import re
import random
import string
import sys
import time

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
LOG = os.environ.get("MIND_LOG") or os.path.join(ROOT, "memory", "logs", "failure-candidates.jsonl")


def now_ms():
    return int(time.time() * 1000)


def day_str(ts=None):
    return time.strftime("%Y-%m-%d", time.localtime((ts or now_ms()) / 1000))


def new_id(prefix):
    rnd = ''.join(random.choice(string.ascii_lowercase + string.digits) for _ in range(4))
    return "%s-%s%s" % (prefix, time.strftime("%H%M%S"), rnd)


def append(rec, dry=False):
    if dry:
        print("[dry] " + json.dumps(rec, ensure_ascii=False))
        return
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    # Phase 2: a crash may leave a half line without "\n"; never glue the next record onto it.
    prefix = ""
    try:
        if os.path.exists(LOG) and os.path.getsize(LOG) > 0:
            with io.open(LOG, "rb") as rf:
                rf.seek(-1, os.SEEK_END)
                if rf.read(1) != b"\n":
                    prefix = "\n"
    except Exception:
        prefix = ""
    with io.open(LOG, "a", encoding="utf-8", newline="\n") as f:
        f.write(prefix + json.dumps(rec, ensure_ascii=False) + "\n")


def load(days=None):
    recs = []
    if not os.path.exists(LOG):
        return recs
    cutoff = None
    if days:
        cutoff = now_ms() - days * 86400000
    for ln in io.open(LOG, encoding="utf-8", errors="ignore"):
        ln = ln.strip()
        if not ln:
            continue
        try:
            r = json.loads(ln)
        except Exception:
            continue
        if r.get("kind") not in ("rpe-expect", "rpe-settle", "curious", "found"):
            continue
        at = r.get("at") or 0
        if cutoff and at < cutoff:
            continue
        recs.append(r)
    return recs


def parse_results(s):
    """'pwsh:ok,read:ok,edit:fail' → (ok, total, list)"""
    items = [x.strip() for x in str(s or "").split(",") if x.strip()]
    ok = 0
    for it in items:
        if ":ok" in it.lower():
            ok += 1
    return ok, len(items), items


def cmd_expect(a):
    eid = a.id or new_id("e")
    tools = [t.strip() for t in (a.tools or "").split(",") if t.strip()]
    append({
        "kind": "rpe-expect", "at": now_ms(), "day": day_str(), "id": eid,
        "task": a.task.strip(), "score": max(1, min(10, int(a.score))), "tools": tools,
    }, a.dry)
    print("expect id=%s  score=%d  tools=%s" % (eid, a.score, ",".join(tools) or "-"))


def cmd_settle(a):
    ok, total, items = parse_results(a.results)
    if total == 0:
        print("没有 results，settle 需要 --results pwsh:ok,read:fail")
        return 1
    actual = round(1 + 8.0 * ok / total, 2)
    # 查重：同一个 id 只结算一次（防重复账）；要重算用 --force
    if not a.force:
        for r in load():
            if r.get("kind") == "rpe-settle" and r.get("ref") == a.id:
                print("⚠ %s 已经结算过（%s 那次），不重复记；要重算加 --force" % (a.id, r.get("day", "?")))
                return 1
    # 找预期
    expect = None
    for r in reversed(load()):
        if r.get("kind") == "rpe-expect" and r.get("id") == a.id:
            expect = r
            break
    score = float(expect["score"]) if expect else None
    rpe = round(actual - score, 2) if score is not None else None
    append({
        "kind": "rpe-settle", "at": now_ms(), "day": day_str(), "ref": a.id,
        "results": items, "ok": ok, "total": total, "actual": actual, "rpe": rpe,
    }, a.dry)
    if score is None:
        print("⚠ 没找到 id=%s 的预期，只记了 actual=%s" % (a.id, actual))
    else:
        print("settle %s  actual=%.2f  expect=%.1f  rpe=%+.2f  %s" % (
            a.id, actual, score, rpe, "高估" if rpe < 0 else ("低估" if rpe > 0 else "准")))
    return 0


def cmd_curious(a):
    cid = a.id or new_id("c")
    append({
        "kind": "curious", "at": now_ms(), "day": day_str(), "id": cid,
        "what": a.what.strip(), "expected": (a.expected or "").strip(), "check": (a.check or "").strip(),
    }, a.dry)
    print("curious id=%s" % cid)
    if a.check:
        print("→ 当场查：%s" % a.check.strip())
    return 0


def cmd_found(a):
    if not a.got or not a.got.strip():
        print("found 必须带 --got（一句人话：原来以为 X，现在知道 Y）")
        return 1
    append({"kind": "found", "at": now_ms(), "day": day_str(), "ref": a.id, "got": a.got.strip()}, a.dry)
    print("found %s：%s" % (a.id, a.got.strip()))
    return 0


def cmd_report(a):
    recs = load(a.days)
    ex = [r for r in recs if r.get("kind") == "rpe-expect"]
    se = [r for r in recs if r.get("kind") == "rpe-settle" and r.get("rpe") is not None]
    cu = [r for r in recs if r.get("kind") == "curious"]
    fo = [r for r in recs if r.get("kind") == "found"]
    print("心智账本 · 最近 %s 天" % (a.days or "全部"))
    print("-" * 40)
    print("RPE")
    print("  预期 %d 条 ｜ 结算 %d 条" % (len(ex), len(se)))
    if se:
        devs = [abs(r["rpe"]) for r in se]
        over = sum(1 for r in se if r["rpe"] < -0.01)
        under = sum(1 for r in se if r["rpe"] > 0.01)
        exact = len(se) - over - under
        pos = sum(1 for r in se if r["rpe"] > 0.01)
        print("  预期偏差均值 %.2f 分（<2 算准）" % (sum(devs) / len(devs)))
        print("  高估 %d ｜ 低估 %d ｜ 准 %d" % (over, under, exact))
        print("  RPE 为正（超预期）%d / %d" % (pos, len(se)))
    print("好奇")
    print("  记了 %d 条 ｜ 查到（found）%d 条 ｜ 消化率 %s" % (
        len(cu), len(fo), ("%.0f%%" % (100.0 * len(fo) / len(cu))) if cu else "-"))
    if cu:
        undone = [c for c in cu if not any(f.get("ref") == c.get("id") for f in fo)]
        if undone:
            print("  没查的（只报，不催）：")
            for c in undone[-3:]:
                print("    · %s" % c.get("what", "")[:40])
    return 0


def main():
    ap = argparse.ArgumentParser(prog="mind.py")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("expect"); p.add_argument("task"); p.add_argument("score", type=int); p.add_argument("tools", nargs="?", default="")
    p.add_argument("--id"); p.add_argument("--dry", action="store_true")

    p = sub.add_parser("settle"); p.add_argument("id"); p.add_argument("--results", required=True)
    p.add_argument("--force", action="store_true"); p.add_argument("--dry", action="store_true")

    p = sub.add_parser("curious"); p.add_argument("what"); p.add_argument("--expected", default=""); p.add_argument("--check", default="")
    p.add_argument("--id"); p.add_argument("--dry", action="store_true")

    p = sub.add_parser("found"); p.add_argument("id"); p.add_argument("--got", required=True); p.add_argument("--dry", action="store_true")

    p = sub.add_parser("report"); p.add_argument("--days", type=int, default=7)

    a = ap.parse_args()
    return {"expect": cmd_expect, "settle": cmd_settle, "curious": cmd_curious,
            "found": cmd_found, "report": cmd_report}[a.cmd](a) or 0


if __name__ == "__main__":
    sys.exit(main())
