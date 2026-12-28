# -*- coding: utf-8 -*-
r"""deferred.py — 「明说延后」的事必须落到这里，否则不算延后，算没说。

为什么要有这个：
    避免口头承诺「延后处理」后没有落地记录而遗漏。用户要求：明说延后可以，
    但延后的东西要在整理流程里被归纳出来，并在开工时可见。

三个入口：
    python -X utf8 scripts\deferred.py add "要做的事" [--why "为什么延后"] [--when "打算何时"]
    python -X utf8 scripts\deferred.py list
    python -X utf8 scripts\deferred.py digest        # 生成整理清单
    python -X utf8 scripts\deferred.py done <序号>    # 做完了从清单里划掉

落点：
    memory/pending/deferred.md          条目（一行一条，可手工编辑）
    memory/pending/digest-latest.md     整理出来的「待办先做」

格式（2026-11-25 修，沙盒验证后改的）：
    字段分隔符 `|`、换行、回车、`&`，写入时转义成 &#124; &#10; &#13; &amp;，读出时还原。
    所以内容里带竖线、带换行，都不会再挤错字段，也不会把一条记录断成两行。
    故意不用反斜杠转义：老文件里 `tmp\\ocw` 这种路径必须原样保留。
    老文件（没转义过的）照旧能读：正常行解析结果和以前一模一样；
    真被竖线挤成五段以上的老记录，尽力拼回去（多出来的段并进「为什么延后」，
    最后一段当「打算何时」），不丢字。
    读文件用 utf-8-sig：Notepad 存成「UTF-8 带 BOM」也不会让首条待办凭空消失。
"""
import os
import json
import re
import sys
import datetime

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
PENDING_DIR = os.path.join(ROOT, "memory", "pending")
DEFERRED = os.path.join(PENDING_DIR, "deferred.md")
DIGEST = os.path.join(PENDING_DIR, "digest-latest.md")

OVERDUE_DAYS = 3

HEADER = """# 延后清单（我明说要做、但当时没做的事）

> 规矩：**说「延后」的那一刻就必须在这儿落一条**，否则不算延后。
> 睡眠流程会整理它；`startup.py` 开工时会把它摆出来。
> 一行一条：`- [ ] 日期 | 内容 | 为什么延后 | 打算何时`

"""

USAGE_ADD = '用法：python -X utf8 deferred.py add "要做的事" [--why "为什么"] [--when "何时"]'
USAGE_DONE = "用法：python -X utf8 deferred.py done <序号>（序号看 list）"


def ensure_dir():
    os.makedirs(PENDING_DIR, exist_ok=True)


def today():
    return datetime.date.today().isoformat()


# ---------- 转义：内容里的 | 和换行不许打断记录结构 ----------
# 用 HTML 实体，不用反斜杠：老文件里 `tmp\ocw`、`C:\new` 这类路径完全不受影响，
# 因为解码只认下面四个串，反斜杠原样保留。
ENT_PIPE = "&#124;"
ENT_LF = "&#10;"
ENT_CR = "&#13;"
ENT_AMP = "&amp;"


def esc(value):
    """写进 md 之前转义。`&` 先转，否则实体会被二次转义。"""
    return (value.replace("&", ENT_AMP)
                 .replace("|", ENT_PIPE)
                 .replace("\r", ENT_CR)
                 .replace("\n", ENT_LF))


def unesc(value):
    """还原。`&amp;` 放最后，否则 `&#124;` 会被提前拆坏。"""
    return (value.replace(ENT_PIPE, "|")
                 .replace(ENT_LF, "\n")
                 .replace(ENT_CR, "\r")
                 .replace(ENT_AMP, "&"))


def display(value):
    """终端 / markdown 里一行显示：换行压成符号，别把一条撑成两行。"""
    return value.replace("\r", "").replace("\n", " ⏎ ")


# ---------- 读写 ----------

def read_text():
    if not os.path.exists(DEFERRED):
        return None
    with open(DEFERRED, "r", encoding="utf-8-sig", newline="") as f:
        return f.read()


def newline_of(text):
    return "\r\n" if text and "\r\n" in text else "\n"


def load_lines():
    text = read_text()
    if text is None:
        return []
    return text.splitlines()


def load_items():
    """解析出未完成的条目：[(行号, 日期, 内容, 原因, 计划)]。"""
    items = []
    for index, line in enumerate(load_lines()):
        text = line.strip()
        if not text.startswith("- [ ]"):   # 已划掉的（- [x]）自动跳过
            continue
        body = text[5:].strip()
        if not body:                       # 只有 `- [ ]` 的空壳行：跳过，不当条目
            continue
        parts = [unesc(p).strip() for p in body.split("|")]
        if len(parts) > 4:
            # 老版本没转义时被竖线挤出来的记录：最后一段当「打算何时」，
            # 中间多出来的并进原因，宁可丑，不丢字。
            parts = [parts[0], parts[1], " | ".join(parts[2:-1]), parts[-1]]
        created = parts[0] if len(parts) > 0 else ""
        what = parts[1] if len(parts) > 1 else ""
        why = parts[2] if len(parts) > 2 else ""
        when = parts[3] if len(parts) > 3 else ""
        # 2026-12-02 兼容：老条目把计划写成 `--plan X` 塞在正文里（当年 add 不认这个参数）。
        # 这里就地捞出来当计划，并从正文去掉——**只读兼容，不改用户数据**。
        if not when or when.strip() in ('', '-'):
            m_plan = re.search(r"\s*--(?:plan|when)\s+(\S.*?)\s*$", what)
            if m_plan:
                when = m_plan.group(1).strip()
                what = what[:m_plan.start()].rstrip()
        if not any([created, what, why, when]):
            continue                       # 全空字段的壳行：跳过，别把 `| | |` 当内容
        if not what:
            what = body                    # 只有一段的老格式（如 `- [ ] 2026-11-25`）：整行当内容
        items.append((index, created, what, why, when))
    return items


# ---------- 命令 ----------

def take_flag(args, name):
    """取出 --why / --when：摘掉所有出现，后出现的覆盖先出现的。"""
    value = ""
    while name in args:
        i = args.index(name)
        if i + 1 < len(args):
            value = args[i + 1]
            del args[i:i + 2]
        else:
            del args[i:i + 1]
    return value


def cmd_add(argv):
    ensure_dir()
    args = list(argv)
    why = take_flag(args, "--why")
    when = take_flag(args, "--when") or take_flag(args, "--plan")
    what = " ".join(args).strip()
    if not what:
        print(USAGE_ADD)
        return 2

    existing = read_text() or ""
    nl = newline_of(existing)
    if not existing.strip():
        with open(DEFERRED, "w", encoding="utf-8", newline="") as f:
            f.write(HEADER.replace("\n", nl))

    line = "- [ ] %s | %s | %s | %s" % (today(), esc(what), esc(why) or "-", esc(when) or "-")
    with open(DEFERRED, "a", encoding="utf-8", newline="") as f:
        f.write(line + nl)
    print("已记入延后清单：%s" % display(line))
    print("文件：%s" % DEFERRED)
    return 0


def cmd_list(argv):
    items = load_items()
    if not items:
        print("延后清单是空的。")
        return 0
    print("延后清单（未完成 %d 条）：" % len(items))
    for n, (_, created, what, why, when) in enumerate(items, 1):
        print("  %2d. [%s] %s" % (n, display(created), display(what)))
        if why and why != "-":
            print("      为什么延后：%s" % display(why))
        if when and when != "-":
            print("      打算何时做：%s" % display(when))
    return 0


def cmd_done(argv):
    if not argv:
        print(USAGE_DONE)
        return 2
    try:
        seq = int(argv[0])
    except ValueError:
        print("序号要是数字")
        return 2
    items = load_items()
    if not 1 <= seq <= len(items):
        print("序号超范围（共 %d 条）" % len(items))
        return 2
    target_index = items[seq - 1][0]
    text = read_text() or ""
    nl = newline_of(text)
    lines = text.splitlines()
    lines[target_index] = lines[target_index].replace("- [ ]", "- [x]", 1)
    with open(DEFERRED, "w", encoding="utf-8", newline="") as f:
        f.write(nl.join(lines).rstrip("\r\n") + nl)
    print("已划掉：%s" % display(items[seq - 1][2]))
    return 0


def classify(what):
    if re.search(r"写|记|存|备份|文档|wiki|改", what):
        return "写 / 改"
    if re.search(r"查|验|测|看|试|核", what):
        return "查 / 验"
    if re.search(r"问|说|确认|跟|商量", what):
        return "待确认"
    return "其他"


def days_since(created, today=None):
    try:
        d = datetime.date.fromisoformat(created)
        return ((today or datetime.date.today()) - d).days
    except Exception:
        return None


# ---------- 「打算何时」→ 日期（2026-12-20 D07 改） ----------
# 以前：只有 YYYY-MM-DD 算日期；其余一律 return None = 静默豁免（条件型）。
# 于是「明天开工看」「12-19 与中期检查一起」「下周」这类写法的条目过了期也永远不触发。
# 现在：
#   · 完整日期（YYYY-MM-DD / YYYY/MM/DD）→ 取最晚的那个当截止日（「A 或 B 前」= 到 B 之前做完都不晚）
#   · 月-日简写（12-19 / 12-26 / 12月19日）→ 年份取**加入那一年**；若算出来比加入日期早 180 天以上，
#     视为跨年（12 月里写的「01-05」是明年）→ 年份 +1
#   · 相对说法（今天/明天/后天/大后天/本周/下周）→ 以**加入日期**为基准（「明天」= 写这条的第二天）；
#     「下周」= 下一周的周日（整周内做完都不算逾期，所以不会提前催）
#   · 条件句（等…/下次…/哪天…/…之后/…以后/…时/…后再定）→ 仍然不算逾期（原意保留）
#   · 解析不了、又不像条件句的 → **不再静默豁免**，overdue_days 回退按加入日期算（挂了多久就报多久）
# 多日期取最晚，是为了宁可晚催、不要误催；但只要有可解析的日期，就不会被当成条件型放过。
_FULL_DATE_RE = re.compile(r"(?<!\d)(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?!\d)")
_SHORT_DATE_RE = re.compile(r"(?<![\d年/.\-])(\d{1,2})[-/月](\d{1,2})日?(?![\d/])")
_REL_RE = re.compile(r"(大后天|后天|明天|今天|下周|下个周|下星期|本周|这周|这星期)")
# 条件化的信号词：整句是「等…/下次…/…之后/…时/…后」这类条件说法。
_COND_RE = re.compile(r"(等|下次|哪天|之后|以后|过后|时|再)")


def _valid_date(y, m, d):
    try:
        return datetime.date(y, m, d)
    except ValueError:
        return None


def _base_date(created, today=None):
    try:
        return datetime.date.fromisoformat(str(created or "").strip())
    except Exception:
        return today or datetime.date.today()


def parse_plan(when, created, today=None):
    """把「打算何时」解析成 (kind, target_date)。

    kind:
      dated       有明确日期（target 是截止日）
      relative    相对说法（target 是归一化后的日期）
      conditional 明确的条件句 → 不算逾期，只是挂着
      unparsed    写了计划但解析不出、也不像条件句 → 调用方按加入日期兜底（不静默豁免）
      none        没写（空 / '-'）→ 调用方按加入日期兜底
    """
    w = (when or "").strip()
    if not w or w == "-":
        return ("none", None)
    base = _base_date(created, today)

    # 1) 完整日期：取最晚的合法日期
    full = []
    for y, m, d in _FULL_DATE_RE.findall(w):
        dt = _valid_date(int(y), int(m), int(d))
        if dt:
            full.append(dt)
    if full:
        return ("dated", max(full))

    # 2) 月-日简写（没有年份）
    short = []
    for m, d in _SHORT_DATE_RE.findall(w):
        mi, di = int(m), int(d)
        if not (1 <= mi <= 12 and 1 <= di <= 31):
            continue
        y = base.year
        dt = _valid_date(y, mi, di)
        if not dt:
            continue
        if (base - dt).days > 180:      # 早于加入日期半年以上 → 跨年（写的是明年）
            dt = _valid_date(y + 1, mi, di) or dt
        short.append(dt)
    if short:
        return ("dated", max(short))

    # 3) 相对说法：若同时带条件词（如「他明天谈完…之后」）→ 条件句，不算日期
    rel = _REL_RE.search(w)
    if rel and not _COND_RE.search(w):
        word = rel.group(1)
        if word == "今天":
            return ("relative", base)
        if word == "明天":
            return ("relative", base + datetime.timedelta(days=1))
        if word == "后天":
            return ("relative", base + datetime.timedelta(days=2))
        if word == "大后天":
            return ("relative", base + datetime.timedelta(days=3))
        sunday = base + datetime.timedelta(days=(6 - base.weekday()))   # 本周日
        if word in ("本周", "这周", "这星期"):
            return ("relative", sunday)
        return ("relative", sunday + datetime.timedelta(days=7))        # 下周/下个周/下星期 → 下周日

    # 4) 条件句（保留原意：等…/下次…/哪天…/…之后/…时/…后/再定）
    if _COND_RE.search(w) or w.endswith("后"):
        return ("conditional", None)

    # 5) 解析不了：不静默豁免
    return ("unparsed", None)


def overdue_days(created, when, today=None):
    """逾期天数。

    规则（2026-12-20 D07 修，和 health_check 共用这一份）：
      · 能解析出日期（dated/relative）→ 按计划日期算（过了才算逾期，负数=还没到）
      · 明确条件型 → 不算逾期（None），只是挂着
      · 没写计划 / 写了解析不了的 → 退回按加入日期算（不静默豁免）
    """
    today = today or datetime.date.today()
    kind, target = parse_plan(when, created, today=today)
    if kind in ("dated", "relative") and target is not None:
        return (today - target).days
    if kind == "conditional":
        return None
    return days_since(created, today=today)


def cmd_digest(argv):
    """睡眠流程调这个：生成「明天先做」清单，逾期在前。"""
    ensure_dir()
    items = load_items()
    stamp = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    overdue = []
    groups = {}
    for _, created, what, why, when in items:
        age = overdue_days(created, when)
        (overdue if age is not None and age >= OVERDUE_DAYS else groups.setdefault(classify(what), [])).append(
            (created, what, why, when, age)
        )

    lines = ["# 延后清单 · 睡眠整理（%s）" % stamp, ""]
    if not items:
        lines.append("没有未完成的延后条目。")
    else:
        lines.append("共 **%d** 条未完成。" % len(items))
        lines.append("")
        if overdue:
            lines.append("## ⏰ 逾期 %d 天以上，明天先做" % OVERDUE_DAYS)
            for created, what, why, when, age in sorted(overdue, key=lambda x: -(x[4] or 0)):
                tail = ("| 原因：" + display(why)) if (why and why != "-") else ""
                lines.append("- [ ] %s（逾期 %d 天）%s" % (display(what), age, tail))
            lines.append("")
        for kind in ["写 / 改", "查 / 验", "待确认", "其他"]:
            if kind not in groups:
                continue
            lines.append("## %s" % kind)
            for created, what, why, when, age in groups[kind]:
                extra = []
                if when and when != "-":
                    extra.append("计划：" + display(when))
                if why and why != "-":
                    extra.append("原因：" + display(why))
                lines.append("- [ ] %s%s" % (display(what), ("（" + "；".join(extra) + "）") if extra else ""))
            lines.append("")
        lines.append("---")
        lines.append("做完一条：用 deferred.py done <序号>（序号见 deferred.py list）")

    text = "\n".join(lines) + "\n"
    with open(DIGEST, "w", encoding="utf-8", newline="") as f:
        f.write(text)
    print(text)
    print("已写：%s" % DIGEST)
    return 0


def main(argv):
    if not argv:
        print(__doc__)
        return 0
    cmd = argv[0]
    rest = argv[1:]
    if cmd == "add":
        return cmd_add(rest)
    if cmd == "list":
        return cmd_list(rest)
    if cmd == "done":
        return cmd_done(rest)
    if cmd == "digest":
        return cmd_digest(rest)
    print("未知命令：%s" % cmd)
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
