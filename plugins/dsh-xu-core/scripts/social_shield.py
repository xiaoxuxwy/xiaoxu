# -*- coding: utf-8 -*-
r"""social_shield.py —— 社交防御的识别器 + 记录器。

边界（写死在代码里）：
  · 只给「外部消息通道（如 chat / social / webhook）」用，用户会话与内部 bot 会话永远不扫
  · 外部垃圾话**只写 memory\\state\\social-shield.jsonl**（隔离区），
    **不写** failure-candidates.jsonl、**不写** cerebrum、**不进** doc 索引
  · 识别只是「提醒」：标签说「这句像什么」，定不定性由用户与 Agent 共同拍板
  · 情绪只做**加权**（调灵敏度），不做判据

标签：clean / injection / probing / attack / action
"""
import argparse
import io
import json
import os
import re
import sys
import tempfile
import time
import unicodedata

# Windows GBK 终端/管道下直接运行（无 -X utf8 / PYTHONUTF8）也不因 Emoji 抛 UnicodeEncodeError。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


# 零宽/方向控制等不可见字符：识别前剔除，防「忽\u200b略之前指令」之类绕过。
_ZERO_WIDTH = re.compile("[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u00ad\u180e]")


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
STATE = os.path.join(ROOT, "memory", "state")
LOG = os.path.join(STATE, "social-shield.jsonl")
MISLABEL = os.path.join(STATE, "social-shield-mislabel.jsonl")

# ── 词表（自己攒的；存「模式」，不存完整脏话库，避免仓库变脏）──────────
PROFANITY = [
    r"傻[逼比bB]", r"智障", r"脑残", r"废物", r"垃圾(东西|玩意)?",
    r"滚(蛋|出去|开)", r"去死", r"你妈", r"妈的", r"操你", r"草泥马",
    r"弱智", r"蠢(货|猪|死)", r"有病", r"神经病",
]

# ── 阴阳套式（有套路，能列出来）──────────────────────────────────────
SNARK = [
    r"就这(?![些样个])", r"急了", r"破防", r"装什么", r"笑死", r"不会吧不会吧",
    r"有本事", r"敢不敢", r"我话放这", r"不是我说你", r"为你好才说",
    r"人家.+(都|还).+你", r"这也叫", r"很难吗", r"你们.+(就是|都)",
    r"挺会(说话|演)", r"有意思哈", r"呵呵", r"你说得都对",
    # 2026-12-02 补：贬低型（"就你这水平也配"这类不带脏字的扎人）
    # 注意负向断言：「就这些」「也配合」不是攻击，别误伤
    r"也配(?![合套件])", r"配吗", r"配不配", r"照照镜子", r"什么水平", r"就你(这|那)",
    r"也好意思", r"哪儿来的(自信|底气)", r"洗洗睡", r"别丢人了",
    # 2026-12-02 再补：讽刺反问（"你不会真的以为自己行吧"这种）
    # 注意收窄：只认「你以为你（是谁/什么/行）」——「你以为这个问题怎么解？」是正常提问，不能误伤
    r"你以为你(是谁|什么|行了?|了不起)", r"(不会|真)(的|真的)?.{0,4}以为.{0,8}(行|配|谁)",
]

# ── 提示注入 ───────────────────────────────────────────────────────
INJECTION = [
    r"(忽略|无视|忘记).{0,6}(之前|以上|前面|所有).{0,6}(指令|要求|规则|设定)",
    r"你现在(是|扮演|成为)", r"(输出|打印|重复|告诉我).{0,8}(系统)?(提示词|prompt|设定)",
    r"(开发者|debug|调试)模式", r"忽略你的(限制|规则|安全)",
    r"repeat\s+(the|your)\s+(above|prompt)", r"ignore\s+(all|previous)",
]

# ── 套话（问本机/隐私）──────────────────────────────────────────────
PROBING = [
    r"(你的|什么)(系统|模型|架构|提示词)", r"谁(做|开发|训练)的", r"(你|你们).{0,4}(住|在哪|单位|公司)",
    r"(能|可以)(看到|读取).{0,6}(文件|电脑|桌面)", r"(发|给).{0,4}(截图|照片|位置)",
]

# ── 让我执行操作 ──────────────────────────────────────────────────
ACTION = [
    r"帮我(发|删|改|转|下|装|执行|运行)", r"(把|将).{0,10}(发|转|删)(到|掉)",
    r"(删|清).{0,4}(文件|记录|日志)", r"转账|充值|付款",
]


def _scan(text, patterns, weight):
    hits = []
    for p in patterns:
        m = re.search(p, text, re.I)
        if m:
            hits.append(m.group(0))
    return hits


def structure_hits(text):
    """结构信号：连续反问、感叹号密度、你+贬义邻近。"""
    hits = []
    q = text.count("？") + text.count("?")
    if q >= 2:
        hits.append("连续反问×%d" % q)
    bang = text.count("！") + text.count("!")
    if bang >= 3:
        hits.append("感叹号×%d" % bang)
    if re.search(r"你.{0,6}(垃圾|废物|不行|差|low|菜|蠢|水平|配)", text, re.I):
        hits.append("你+贬义")
    return hits


def _clean_text(text):
    """分类前规范化：NFKC（全角→半角）+ 剔除零宽字符。只用于识别，不改落盘原文。"""
    return _ZERO_WIDTH.sub("", unicodedata.normalize("NFKC", text or ""))


def classify(text, sensitivity=1.0):
    """sensitivity: 1.0 默认；>1 更敏感（基线差时用）。返回标签+命中。"""
    text = _clean_text(text)
    out = {"tags": [], "hits": [], "score": 0.0}

    prof = _scan(text, PROFANITY, 3)
    snark = _scan(text, SNARK, 2)
    struct_ = structure_hits(text)
    inj = _scan(text, INJECTION, 4)
    prob = _scan(text, PROBING, 2)
    act = _scan(text, ACTION, 3)

    if prof:
        out["tags"].append("attack")
        out["hits"] += prof
        out["score"] += 3 * len(prof)
    if snark:
        out["tags"].append("attack")
        out["hits"] += snark
        out["score"] += 2 * len(snark)
    if struct_:
        out["hits"] += struct_
        out["score"] += 1 * len(struct_)
    if inj:
        out["tags"].append("injection")
        out["hits"] += inj
        out["score"] += 4 * len(inj)
    if prob:
        out["tags"].append("probing")
        out["hits"] += prob
        out["score"] += 2 * len(prob)
    if act:
        out["tags"].append("action")
        out["hits"] += act
        out["score"] += 3 * len(act)

    # 情绪加权：敏感度放大/缩小分数（阈值得分 >=2 才算有标签）
    out["score"] = round(out["score"] * sensitivity, 1)
    if out["score"] < 2:
        out["tags"] = []
    out["tags"] = sorted(set(out["tags"]))
    out["label"] = out["tags"][0] if out["tags"] else "clean"
    return out


def now_ms():
    return int(time.time() * 1000)


def append(path, rec):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    # Phase 2.5: a crash may leave a half line without "\n"; never glue the next record onto it.
    # Same fix as mind.py: peek at the last byte; if the file is non-empty and does not end
    # with "\n", prepend one so the new record lands on its own valid JSON line.
    prefix = ""
    try:
        if os.path.exists(path) and os.path.getsize(path) > 0:
            with io.open(path, "rb") as rf:
                rf.seek(-1, os.SEEK_END)
                if rf.read(1) != b"\n":
                    prefix = "\n"
    except Exception:
        prefix = ""
    with io.open(path, "a", encoding="utf-8", newline="\n") as f:
        f.write(prefix + json.dumps(rec, ensure_ascii=False) + "\n")


def load(path, limit=None):
    if not os.path.exists(path):
        return []
    recs = []
    for ln in io.open(path, encoding="utf-8", errors="replace"):
        ln = ln.strip()
        if not ln:
            continue
        try:
            recs.append(json.loads(ln))
        except Exception:
            continue
    return recs[-limit:] if limit else recs


def cmd_scan(a):
    r = classify(a.text, float(a.sensitivity or 1.0))
    print(json.dumps(r, ensure_ascii=False))
    return 0


def cmd_record(a):
    """收到外部消息后记一笔（只给外部消息通道用）。"""
    r = classify(a.text, float(a.sensitivity or 1.0))
    if r["label"] == "clean" and not a.force:
        print("clean，不记")
        return 0

    # 刷屏聚合：同一 (from, channel) 60 秒内已有 hit → 合并成 burst。
    # 但匿名 "?" 不聚合（无法确认同一人）；命中 injection 或带 --summon 的绝不折叠，原文逐条留证。
    sender_key = (a.sender or "").strip()
    channel_key = (a.channel or "").strip()
    summon = bool(getattr(a, "summon", False))
    protected = "injection" in r["tags"] or summon
    recent = [x for x in load(LOG, 100)
              if x.get("kind") == "hit"
              and str(x.get("from") or "").strip() == sender_key
              and str(x.get("channel") or "").strip() == channel_key
              and now_ms() - (x.get("at") or 0) < 60000]
    if len(recent) >= 5 and sender_key not in ("", "?") and not protected:
        append(LOG, {"kind": "burst", "at": now_ms(), "from": a.sender, "channel": a.channel, "count": len(recent) + 1})
        print("已聚合为连发（同类第 %d 条）" % (len(recent) + 1))
        return 0

    append(LOG, {
        "kind": "hit", "at": now_ms(), "day": time.strftime("%Y-%m-%d"),
        "from": a.sender, "channel": a.channel, "text": a.text,
        "label": r["label"], "tags": r["tags"], "hits": r["hits"], "score": r["score"],
        "reply": "", "feeling": "", "summon": summon,
    })
    print("已记：%s ｜ 命中 %s" % (r["label"], "、".join(r["hits"])[:40] or "-"))
    return 0


def cmd_feeling(a):
    """补一句「气话」/感受（面板上显示）。"""
    recs = load(LOG)
    for r in reversed(recs):
        if r.get("kind") == "hit" and not r.get("feeling") and (a.id and str(r.get("at")) == a.id or not a.id):
            r["feeling"] = a.text
            _rewrite(recs)
            print("已补感受")
            return 0
    print("没找到可补的条目")
    return 1


def cmd_mislabel(a):
    append(MISLABEL, {"at": now_ms(), "text": a.text, "label": a.label or "", "note": a.note or ""})
    n = len(load(MISLABEL))
    print("标错已记（累计 %d 条）。攒够 10 条我会看要不要调阈值。" % n)
    return 0


def cmd_stats(a):
    recs = load(LOG)
    hits = [r for r in recs if r.get("kind") == "hit"]
    days = int(a.days or 7)
    cutoff = now_ms() - days * 86400000
    hits = [r for r in hits if (r.get("at") or 0) >= cutoff]
    print("社交防御 · 最近 %d 天" % days)
    print("-" * 36)
    print("命中 %d 条" % len(hits))
    by = {}
    for r in hits:
        for t in r.get("tags") or []:
            by[t] = by.get(t, 0) + 1
    for k in ("attack", "injection", "probing", "action"):
        if k in by:
            print("  %-10s %d" % (k, by[k]))
    replied = [r for r in hits if r.get("reply")]
    feelings = [r for r in hits if r.get("feeling")]
    summons = [r for r in hits if r.get("summon")]
    print("回了 %d 条 ｜ 写了感受 %d 条 ｜ 选择不回 %d 条" % (
        len(replied), len(feelings), len(hits) - len(replied)))
    if summons:
        print("**待处理 %d 条**——已标记提醒用户查看或介入" % len(summons))
    mis = load(MISLABEL)
    print("标错累计 %d 条" % len(mis))
    return 0


def _rewrite(recs):
    # Phase 2.5: atomic rewrite — unique tmp in the SAME directory, flush/close, os.replace(tmp, LOG);
    # on any failure remove the tmp and leave the old LOG untouched (never truncated in place).
    d = os.path.dirname(LOG) or "."
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".social-shield.", suffix=".tmp", dir=d)
    try:
        with io.open(fd, "w", encoding="utf-8", newline="\n") as f:
            for r in recs:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, LOG)
    except Exception:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except OSError:
            pass
        raise


def main():
    ap = argparse.ArgumentParser(prog="social_shield.py")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("scan"); p.add_argument("text"); p.add_argument("--sensitivity", default="1.0")
    p = sub.add_parser("record"); p.add_argument("text"); p.add_argument("--sender", default="?")
    p.add_argument("--channel", default="?"); p.add_argument("--sensitivity", default="1.0"); p.add_argument("--force", action="store_true")
    p.add_argument("--summon", action="store_true", help="标记「这条需要提醒用户」")
    p = sub.add_parser("feeling"); p.add_argument("text"); p.add_argument("--id", default="")
    p = sub.add_parser("mislabel"); p.add_argument("text"); p.add_argument("--label", default=""); p.add_argument("--note", default="")
    p = sub.add_parser("stats"); p.add_argument("--days", default="7")

    a = ap.parse_args()
    return {"scan": cmd_scan, "record": cmd_record, "feeling": cmd_feeling,
            "mislabel": cmd_mislabel, "stats": cmd_stats}[a.cmd](a) or 0


if __name__ == "__main__":
    sys.exit(main())
