#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
redact.py —— 本地文档脱敏工具（第一层：只读脱敏 / 查表还原）

    mask   <input> [--out <masked.txt|masked.docx>] [--map <map.json>] [--terms <terms.txt>] [--hits <hits.json>]
    unmask <masked.txt> --map <map.json> [--out <restored.txt>]

  PDF（2026-12-01 加）：200dpi 逐页渲染 → 先 page.get_text() 取文字层，空了才 rapidocr；
  每页前置「--- 第 N 页（文字层 / OCR / OCR 失败）---」段落；产物是 .docx（2.已脱密），映射表照旧。

铁律（改代码的人先看）：
  * 只读输入文件，绝不写回；输出路径 == 输入路径 → 直接退出
  * 四个固定目录（工作区外、不进备份；配置见下）：
      1.未脱密 / 2.已脱密 / 3.处理还原后的涉密材料 / 4.映射表
  * 默认输出：脱敏文本 → 2.已脱密\\<原文件名>.masked.txt
             映射表   → 4.映射表\\<原文件名>.map.json（长期保留，不删）
             还原文本 → 3.处理还原后的涉密材料\\<原文件名>.restored.txt
  * 写文件 UTF-8 **无 BOM**
  * unmask 纯查表；表里没有的代称 → 报错退出，不静默跳过
  * 总开关在 memory\\inner\\redact-settings.json（面板写）；enabled=false 时任何命令都 exit 4
"""

import argparse
import datetime
import hashlib
import io
import json
import os
import re
import sys

SETTINGS = os.environ.get("DSH_REDACT_SETTINGS") or os.path.join(
    os.path.expanduser("~"), ".dsh", "redact-panel", "redact-settings.json"
)

# Default working directories (the panel reads/writes the same settings file;
# you can point dirs to other absolute paths in the settings JSON).
_HOME = os.path.expanduser("~")
_DEFAULT_BASE = os.path.join(_HOME, "RedactPanel")
DEFAULT_DIRS = {
    "pending": os.path.join(_DEFAULT_BASE, "1.未脱密"),
    "masked": os.path.join(_DEFAULT_BASE, "2.已脱密"),
    "restored": os.path.join(_DEFAULT_BASE, "3.处理还原后的材料"),
    "maps": os.path.join(_DEFAULT_BASE, "4.映射表"),
}


def read_settings():
    """读面板写的配置。读不到 / 坏 JSON / 不是对象 → {}（开关当开着，目录用默认值）。"""
    try:
        with io.open(SETTINGS, "r", encoding="utf-8-sig") as f:
            v = json.load(f)
        return v if isinstance(v, dict) else {}
    except Exception:
        return {}


def settings_dirs():
    """四个目录：配置里有就用配置的，没有/空串就用 DEFAULT_DIRS。"""
    s = read_settings()
    d = s.get("dirs") if isinstance(s.get("dirs"), dict) else {}
    out = {}
    for k, dv in DEFAULT_DIRS.items():
        v = d.get(k)
        out[k] = v.strip() if isinstance(v, str) and v.strip() else dv
    return out


def settings_custom_terms():
    """面板「自定义脱敏词」：字符串数组；去空、去重、单条 ≤40 字、最多 50 条。读不到 → []。"""
    s = read_settings()
    v = s.get("customTerms")
    out = []
    if isinstance(v, list):
        for x in v:
            if not isinstance(x, str):
                continue
            t = x.strip()
            if not t or len(t) > 40 or t in out:
                continue
            out.append(t)
            if len(out) >= 50:
                break
    return out

TYPE_LABEL = {
    "person": "人名",
    "org": "机构",
    "idcard": "身份证",
    "tel": "手机",
    "bank": "银行卡",
}

# ---------------------------------------------------------------- 规则层
# 顺序 = 优先级：身份证必须先于银行卡（18 位身份证同时满足 16-19 位数字）
RULES = [
    ("idcard", re.compile(
        r"(?<!\d)(?:"
        r"[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]"
        r"|[1-9]\d{5}\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}"
        r")(?!\d)")),
    ("tel", re.compile(
        r"(?<!\d)1[3-9]\d(?:[ -]?\d{4}){2}(?!\d)")),
    ("bank", re.compile(
        r"(?<!\d)(?:\d{4}(?:[ -]?\d{4}){3,4}|\d{16,19})(?!\d)")),
]

DESIG_RX = re.compile(
    r"甲方[甲乙丙丁戊己庚辛壬癸A-Z]+"
    r"|[甲乙丙丁戊己庚辛壬癸]公司"
    r"|\[(?:ID|TEL|BANK|AMT|ADDR)-\d+\]"
)

CN_NUM = "甲乙丙丁戊己庚辛壬癸"


def alpha_code(i):
    """0->A 25->Z 26->AA"""
    s = ""
    i += 1
    while i > 0:
        i, r = divmod(i - 1, 26)
        s = chr(65 + r) + s
    return s


def make_desig(kind, i):
    if kind == "person":
        return "甲方" + alpha_code(i)
    if kind == "org":
        if i < len(CN_NUM):
            return CN_NUM[i] + "公司"
        return CN_NUM[i % len(CN_NUM)] + str(i // len(CN_NUM) + 1) + "公司"
    return "[%s-%d]" % ({"idcard": "ID", "tel": "TEL", "bank": "BANK"}[kind], i + 1)


# ---------------------------------------------------------------- 读文件
def read_docx(path):
    from docx import Document
    doc = Document(path)
    lines = [p.text for p in doc.paragraphs]
    for ti, table in enumerate(doc.tables, 1):
        lines.append("")
        lines.append("[表%d]" % ti)
        for row in table.rows:
            lines.append(" | ".join(c.text.replace("\n", " ").strip() for c in row.cells))
    for sec in doc.sections:
        for name, part in (("页眉", sec.header), ("页脚", sec.footer)):
            txt = " ".join(p.text for p in part.paragraphs).strip()
            if txt:
                lines.append("[%s] %s" % (name, txt))
    return lines


def read_xlsx(path):
    from openpyxl import load_workbook
    wb = load_workbook(path, data_only=False, read_only=True)
    lines = []
    try:
        for ws in wb.worksheets:
            lines.append("")
            lines.append("[工作表] %s" % ws.title)
            for row in ws.iter_rows(values_only=True):
                if row is None:
                    continue
                vals = ["" if v is None else str(v) for v in row]
                if not any(v.strip() for v in vals):
                    continue
                lines.append(" | ".join(vals))
    finally:
        wb.close()
    return lines


def read_txt(path):
    raw = open(path, "rb").read()
    for enc in ("utf-8-sig", "gb18030", "utf-8"):
        try:
            return raw.decode(enc).splitlines()
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "replace").splitlines()


def read_pdf(path, page_cb=None):
    """200dpi 逐页：先文字层，空了才 OCR。返回带页标记的行。"""
    try:
        import pymupdf as fitz  # PyMuPDF ≥1.24 的新名字
    except ImportError:
        try:
            import fitz  # 老名字（2.x 里只是别名的空壳，会打 FutureWarning）
        except ImportError:
            die("没装 pymupdf，PDF 分支跑不了。装法：py.cmd -m pip install pymupdf rapidocr_onnxruntime")

    doc = fitz.open(path)
    n = doc.page_count
    lines = []
    ocr = None
    ocr_err = None
    try:
        for i in range(n):
            if page_cb:
                try:
                    page_cb(i + 1, n)
                except Exception:
                    pass
            page = doc[i]
            txt = ""
            try:
                txt = page.get_text() or ""
            except Exception:
                txt = ""
            if txt.strip():
                lines.append("--- 第 %d 页（文字层）---" % (i + 1))
                lines.extend(txt.rstrip("\n").splitlines() or [""])
                continue

            # 没有文字层 → 渲染成图再 OCR
            page_lines = []
            err = None
            try:
                if ocr is None and ocr_err is None:
                    from rapidocr_onnxruntime import RapidOCR
                    ocr = RapidOCR()
                if ocr is None:
                    raise RuntimeError(ocr_err or "OCR 初始化失败")
                pix = page.get_pixmap(dpi=200)
                png = pix.tobytes("png")
                try:
                    res, _elapse = ocr(png)
                except Exception:
                    # 有些 rapidocr 版本不收 bytes，落临时文件再喂一次
                    import tempfile
                    tmp = os.path.join(tempfile.gettempdir(), "redact_ocr_%d.png" % os.getpid())
                    with open(tmp, "wb") as f:
                        f.write(png)
                    try:
                        res, _elapse = ocr(tmp)
                    finally:
                        try:
                            os.remove(tmp)
                        except OSError:
                            pass
                if res:
                    # res: [[box(4 points), text, score], ...]；按纵坐标排一下
                    def _top(item):
                        try:
                            ys = [float(p[1]) for p in item[0]]
                            xs = [float(p[0]) for p in item[0]]
                            return (round(min(ys) / 10.0), min(xs))
                        except Exception:
                            return (0.0, 0.0)
                    for item in sorted(res, key=_top):
                        t = str(item[1]).strip()
                        if t:
                            page_lines.append(t)
            except Exception as e:
                err = e
            if err is not None:
                lines.append("--- 第 %d 页（OCR 失败）---" % (i + 1))
                lines.append("（OCR 失败：%s）" % str(err)[:200])
            elif page_lines:
                lines.append("--- 第 %d 页（OCR）---" % (i + 1))
                lines.extend(page_lines)
            else:
                lines.append("--- 第 %d 页（OCR）---" % (i + 1))
                lines.append("（这一页 OCR 没认出文字）")
    finally:
        doc.close()
    return lines


def read_txt_docx(path):
    """unmask 用：只读段落（PDF 产物就是纯段落 + 页码标记），不加 [表] 之类的标记。"""
    from docx import Document
    doc = Document(path)
    return [p.text for p in doc.paragraphs]


def read_input(path, page_cb=None):
    ext = os.path.splitext(path)[1].lower()
    if ext == ".docx":
        return read_docx(path)
    if ext == ".xlsx":
        return read_xlsx(path)
    if ext in (".txt", ".md", ".csv"):
        return read_txt(path)
    if ext == ".pdf":
        return read_pdf(path, page_cb)
    if ext == ".doc":
        die("不支持 .doc（老格式）。请先另存为 .docx。")
    die("不支持的文件类型：%s" % ext)


# ---------------------------------------------------------------- 词表
TYPE_ALIAS = {
    "人名": "person", "person": "person", "姓名": "person", "人": "person",
    "机构": "org", "org": "org", "公司": "org", "单位": "org",
}
ORG_SUFFIX = ("公司", "集团", "银行", "大学", "学院", "学校", "医院", "研究院",
              "研究所", "事务所", "中心", "协会", "商会", "基金会", "工厂", "厂",
              "局", "委员会", "办公室", "部", "社", "所", "行", "店")


def load_terms(path):
    """一行一个；支持 '人名\\t张三' / '机构\\tXX公司'，不给类型就按后缀猜"""
    terms = {}
    with io.open(path, "r", encoding="utf-8-sig") as f:
        for ln in f:
            s = ln.strip()
            if not s or s.startswith("#"):
                continue
            ttype = None
            if "\t" in s:
                head, tail = s.split("\t", 1)
                if head.strip() in TYPE_ALIAS:
                    ttype = TYPE_ALIAS[head.strip()]
                    s = tail.strip()
            if ttype is None:
                m = re.match(r"^(人名|机构|公司|单位|person|org)[:：](.+)$", s)
                if m:
                    ttype = TYPE_ALIAS[m.group(1)]
                    s = m.group(2).strip()
            if not s:
                continue
            if ttype is None:
                ttype = "org" if s.endswith(ORG_SUFFIX) else "person"
            terms[s] = ttype
    return terms


# ---------------------------------------------------------------- 核心
def mask_text(text, terms, custom=None):
    """terms: 词表（含自定义词合并后的全部）；custom: 自定义词集合，用于单独统计命中数。
    返回 (脱敏文本, 实体表, 自定义词命中 {词: 次数})。"""
    custom = custom or set()
    spans = []  # (start, end, prio, kind, original, origin)
    for prio, (kind, rx) in enumerate(RULES):
        for m in rx.finditer(text):
            spans.append((m.start(), m.end(), prio, kind, m.group(0), "rule"))
    for term, ttype in terms.items():
        start = 0
        while True:
            idx = text.find(term, start)
            if idx < 0:
                break
            spans.append((idx, idx + len(term), 10, ttype, term, "term"))
            start = idx + 1

    spans.sort(key=lambda s: (s[0], -s[1], s[2]))
    chosen = []
    last = 0
    for s in spans:
        if s[0] >= last:
            chosen.append(s)
            last = s[1]

    registry = {}
    counters = {"person": 0, "org": 0, "idcard": 0, "tel": 0, "bank": 0}
    order = []
    hits = {}
    custom_hits = {}
    out = []
    pos = 0
    for start, end, _prio, kind, orig, origin in chosen:
        key = (kind, orig)
        desig = registry.get(key)
        if desig is None:
            desig = make_desig(kind, counters[kind])
            counters[kind] += 1
            registry[key] = desig
            order.append({"designation": desig, "original": orig,
                          "type": kind, "label": TYPE_LABEL[kind], "count": 0})
        hits[desig] = hits.get(desig, 0) + 1
        if origin == "term" and orig in custom:
            custom_hits[orig] = custom_hits.get(orig, 0) + 1
        out.append(text[pos:start])
        out.append(desig)
        pos = end
    out.append(text[pos:])
    for e in order:
        e["count"] = hits.get(e["designation"], 0)
    return "".join(out), order, custom_hits


# ---------------------------------------------------------------- 未识别清单
SPLIT_CHARS = set(
    "的了着过是在有和与及或而并等对把被将为于从向由以给跟同按据经由本该公司"
    "年月日时分秒号条第款项份个次元点"
    "上中下前后其间内外的地得都也就还又再很更最不没无未非可应能需须要会想该"
    "此其这那他她它我你您咱谁哪什么怎样如此因故即使但由于所以并且然后另外"
    "同时一起进行实现做好成为认为觉得表示提出需要要求规定明确内容方式方法"
    "负责签署参加提供付收送寄出入来去做用使叫称男女岁龄角张只台件套批期届级"
)

NUMERAL_RX = re.compile(r"^[零一二三四五六七八九十百千万亿两]+$")

COMMON = set("""
合同 协议 甲方 乙方 丙方 双方 三方 多方 公司 有限 责任 科技 贸易 发展 集团 实业 投资
日期 金额 签订 签署 签字 盖章 有效 期限 付款 收款 银行 账号 开户 地址 电话 联系
项目 名称 编号 备注 说明 附件 条款 违约 责任 权利 义务 履行 变更 解除 争议 仲裁
法院 诉讼 法律 法规 依据 按照 根据 约定 确认 同意 授权 代表 法定 负责 承办 经办
审核 批准 备案 存档 原件 复印 电子 文本 内容 以下 上述 如下 本人 双方 各自 共同
人民币 大写 小写 合计 总计 单价 数量 规格 型号 服务 产品 质量 交付 验收 运输 保险
税费 发票 结算 支付 转账 现金 支票 汇款 到期 续签 终止 通知 书面 口头 方式 时间
地点 人员 单位 部门 经理 董事 监事 股东 员工 客户 供应 采购 销售 市场 技术 研发
生产 管理 财务 人事 行政 办公 中心 分公 子公 总部 分部 院校 医院 学校 大学 研究
院所 政府 机关 全体 有关 相关 其他 其余 主要 重要 一般 具体 详细 简要 基本 原则
情况 事项 事宜 工作 过程 结果 目标 计划 方案 办法 措施 标准 规范 制度 流程 步骤
阶段 周期 年度 季度 月度 每周 每月 每年 当天 次日 之前 之后 以内 以外 以上 以下
鉴于 因此 但是 而且 如果 虽然 除非 否则 根据 依 照 适用 参照 附件 附表 图 表 页
签订地 履行地 管辖 送达 邮寄 快递 传真 邮件 网址 邮编 省份 城市 区县 街道 门牌
联系人 负责人 见证人 代表人 委托人 代理人 签订人 责任人 经办人 收件人 发件人
意向 合作 技术 服务 条款 文本 正式 副本 正本 一式 两份 三方 未尽 事宜 协商 解决
""".split())

HAN_RUN = re.compile(r"[\u4e00-\u9fff]+")


def unrecognized(masked, terms, designations):
    skip = set(terms) | set(designations)
    counts = {}
    for run in HAN_RUN.findall(masked):
        chunks = []
        cur = []
        for ch in run:
            if ch in SPLIT_CHARS:
                if cur:
                    chunks.append("".join(cur))
                cur = []
            else:
                cur.append(ch)
        if cur:
            chunks.append("".join(cur))
        for ck in chunks:
            # 只认整段 2-4 个汉字，不再在长句里滑窗（否则全是碎片噪声）
            if 2 <= len(ck) <= 4:
                _bump(counts, ck, skip)
    items = sorted(counts.items(), key=lambda kv: (-kv[1], -len(kv[0]), kv[0]))
    return items


def _bump(counts, word, skip):
    if word in skip or word in COMMON or len(set(word)) == 1:
        return
    if NUMERAL_RX.match(word):
        return
    counts[word] = counts.get(word, 0) + 1


# ---------------------------------------------------------------- 还原
DESIG_KEYS_RX = DESIG_RX


def unmask_text(text, entities, allow_unknown=False):
    rev = {e["designation"]: e["original"] for e in entities}
    by_first = {}
    for k in sorted(rev, key=len, reverse=True):
        by_first.setdefault(k[0], []).append(k)
    out = []
    unknown = []
    i = 0
    n = len(text)
    while i < n:
        hit = None
        for k in by_first.get(text[i], ()):
            if text.startswith(k, i):
                hit = k
                break
        if hit:
            out.append(rev[hit])
            i += len(hit)
            continue
        m = DESIG_KEYS_RX.match(text, i)
        if m:
            unknown.append(m.group(0))
            out.append(m.group(0))
            i = m.end()
            continue
        out.append(text[i])
        i += 1
    if unknown:
        uniq = sorted(set(unknown))
        msg = "映射表里找不到这些代称：%s（共 %d 处）" % ("、".join(uniq[:20]), len(unknown))
        if allow_unknown:
            sys.stderr.write("[warn] %s；--allow-unknown 已跳过\n" % msg)
        else:
            sys.stderr.write("[error] %s\n" % msg)
            sys.stderr.write("[error] 拒绝输出，退出码 2。\n")
            sys.exit(2)
    return "".join(out)


# ---------------------------------------------------------------- 杂项
def die(msg, code=2):
    sys.stderr.write("[error] %s\n" % msg)
    sys.exit(code)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def stat_sig(path):
    st = os.stat(path)
    return (st.st_mtime_ns, st.st_size, sha256(path))


def write_utf8(path, text):
    d = os.path.dirname(os.path.abspath(path))
    if d and not os.path.isdir(d):
        os.makedirs(d)
    with io.open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)


def write_json(path, obj):
    d = os.path.dirname(os.path.abspath(path))
    if d and not os.path.isdir(d):
        os.makedirs(d)
    with io.open(path, "w", encoding="utf-8", newline="") as f:
        f.write(json.dumps(obj, ensure_ascii=False, indent=2))


def write_docx(path, lines):
    """PDF 产物：每行一个独立段落（页码标记也是段落），UTF-8 无 BOM 由 docx 自身保证。"""
    from docx import Document
    from docx.oxml.ns import qn
    from docx.shared import Pt

    d = os.path.dirname(os.path.abspath(path))
    if d and not os.path.isdir(d):
        os.makedirs(d)
    doc = Document()
    st = doc.styles["Normal"]
    st.font.name = "宋体"
    st.font.size = Pt(10.5)
    try:
        st.element.rPr.rFonts.set(qn("w:eastAsia"), "宋体")
    except Exception:
        pass
    for ln in lines:
        doc.add_paragraph(ln)
    doc.save(path)


def default_map_path(src):
    """不传 --map 时：4.映射表\\<原文件名>.map.json（原名带扩展名，a.docx / a.xlsx 不会撞）"""
    return os.path.join(settings_dirs()["maps"], os.path.basename(src) + ".map.json")


def default_out_path(src):
    """不传 --out 时：2.已脱密\\<原文件名>.masked.txt；PDF 的产物是 .masked.docx。"""
    if os.path.splitext(src)[1].lower() == ".pdf":
        return os.path.join(settings_dirs()["masked"], os.path.basename(src) + ".masked.docx")
    return os.path.join(settings_dirs()["masked"], os.path.basename(src) + ".masked.txt")


def default_restore_path(src):
    """unmask 不传 --out 时：3.处理还原后的涉密材料\\<原文件名>.restored.txt"""
    name = os.path.basename(src)
    if name.lower().endswith(".masked.txt"):
        name = name[: -len(".masked.txt")]
    return os.path.join(settings_dirs()["restored"], name + ".restored.txt")


def guard_out(src, out):
    if os.path.abspath(src) == os.path.abspath(out):
        die("输出路径和输入文件相同，拒绝执行（原始文件只读）。")


# ---------------------------------------------------------------- 子命令
def cmd_mask(args):
    src = args.input
    if not os.path.isfile(src):
        die("输入文件不存在：%s" % src)
    is_pdf = os.path.splitext(src)[1].lower() == ".pdf"
    out = args.out or default_out_path(src)
    if is_pdf and not out.lower().endswith(".docx"):
        out = os.path.splitext(out)[0] + ".masked.docx"
        sys.stderr.write("[warn] PDF 的产物是 .docx，输出路径改成：%s\n" % out)
    guard_out(src, out)

    before = stat_sig(src)
    terms = load_terms(args.terms) if args.terms else {}
    custom = settings_custom_terms()
    for t in custom:  # 叠加在 --terms 之上，不覆盖显式类型
        if t not in terms:
            terms[t] = "org" if t.endswith(ORG_SUFFIX) else "person"

    def _page(p, n):
        # 面板按行解析：只给数字，文件名它自己知道
        print("PROGRESS page %d %d" % (p, n))
        try:
            sys.stdout.flush()
        except Exception:
            pass

    lines = read_input(src, _page if is_pdf else None)
    text = "\n".join(lines)
    # 原文里已存在形似代称的串 → unmask 会把它们也还原掉（污染）。至少喊一声。
    collisions = sorted({m.group(0) for m in DESIG_RX.finditer(text)})
    masked, entities, custom_hits = mask_text(text, terms, set(custom))

    if is_pdf:
        write_docx(out, masked.split("\n"))
    else:
        write_utf8(out, masked)

    map_path = args.map or default_map_path(src)
    guard_out(src, map_path)
    write_json(map_path, {
        "version": 1,
        "created": datetime.datetime.now().isoformat(timespec="seconds"),
        "source": os.path.abspath(src),
        "source_sha256": before[2],
        "terms_file": os.path.abspath(args.terms) if args.terms else None,
        "custom_terms": custom,
        "masked_out": os.path.abspath(out),
        "designation_collisions": collisions,
        "entities": entities,
    })

    if args.hits:
        write_json(args.hits, custom_hits)

    # 未识别清单：供人工核对，落文件；默认不把词打到控制台（防真名进上下文）
    unrec_path = args.unrecognized or (os.path.splitext(out)[0] + "-unrecognized.txt")
    items = unrecognized(masked, terms, [e["designation"] for e in entities])
    body = ["# 未识别清单（启发式，供人工核对）",
            "# 源：%s → %s" % (os.path.abspath(src), os.path.abspath(out)),
            "# 生成：%s" % datetime.datetime.now().isoformat(timespec="seconds"),
            "# 格式：出现次数<TAB>候选词",
            ""]
    body += ["%d\t%s" % (c, w) for w, c in items]
    write_utf8(unrec_path, "\n".join(body) + "\n")

    after = stat_sig(src)
    if before != after:
        die("原文件在过程中发生了变化（哈希/时间戳不一致），立刻停下。", 3)

    kinds = {}
    for e in entities:
        kinds[e["type"]] = kinds.get(e["type"], 0) + 1
    print("mask   : %s" % os.path.abspath(out))
    print("map    : %s" % os.path.abspath(map_path))
    print("源文件 : %s (sha256 %s…, 未改动)" % (os.path.abspath(src), before[2][:12]))
    print("实体   : %s" % ("，".join("%s %d" % (TYPE_LABEL[k], v) for k, v in sorted(kinds.items())) or "无"))
    print("替换   : %d 处 / %d 个不同实体" % (sum(e["count"] for e in entities), len(entities)))
    if custom:
        print("自定义 : %d 个词，命中 %d 处" % (len(custom), sum(custom_hits.values())))
    print("待核对 : %d 个候选 → %s" % (len(items), os.path.abspath(unrec_path)))
    if collisions:
        sys.stderr.write("[warn] 原文本来就有 %d 种形似代称的串：%s\n"
                         "       这些串 unmask 时会被当成代称还原掉（污染正文），请人工确认。\n"
                         % (len(collisions), "、".join(collisions[:10])))


def cmd_unmask(args):
    src = args.input
    if not os.path.isfile(src):
        die("输入文件不存在：%s" % src)
    if not os.path.isfile(args.map):
        die("映射表不存在：%s" % args.map)
    out = args.out or default_restore_path(src)
    guard_out(src, out)

    with io.open(args.map, "r", encoding="utf-8-sig") as f:
        mp = json.load(f)
    entities = mp.get("entities") or []
    if not entities:
        die("映射表里没有 entities。")

    text = "\n".join(read_txt_docx(src) if src.lower().endswith(".docx") else read_txt(src))
    restored = unmask_text(text, entities, allow_unknown=args.allow_unknown)
    write_utf8(out, restored)
    print("unmask : %s" % os.path.abspath(out))
    print("查表   : %d 个实体" % len(entities))


def build_parser():
    p = argparse.ArgumentParser(prog="redact.py", description="本地文档脱敏工具（只读层）")
    sub = p.add_subparsers(dest="cmd")

    m = sub.add_parser("mask", help="生成脱敏文本 + 映射表")
    m.add_argument("input")
    m.add_argument("--out", help="脱敏后的 txt（默认 <2.已脱密>\\<原文件名>.masked.txt）")
    m.add_argument("--map", help="映射 json（默认 <4.映射表>\\<原文件名>.map.json）")
    m.add_argument("--terms", help="词表：一行一个，可选 '人名\\t张三'（和面板里的自定义词叠加）")
    m.add_argument("--hits", help="自定义词命中数写入这个 json（面板统计用）")
    m.add_argument("--unrecognized", help="未识别清单输出路径（默认 <out>-unrecognized.txt）")
    m.set_defaults(func=cmd_mask)

    u = sub.add_parser("unmask", help="按映射表还原")
    u.add_argument("input")
    u.add_argument("--map", required=True)
    u.add_argument("--out", help="还原后的 txt（默认 <3.处理还原后的涉密材料>\\<原文件名>.restored.txt）")
    u.add_argument("--allow-unknown", action="store_true",
                   help="表里找不到的代称只警告不退出（默认严格报错）")
    u.set_defaults(func=cmd_unmask)
    return p


def main(argv):
    # 面板总开关：配置在 ~/.dsh/redact-panel/redact-settings.json（或 DSH_REDACT_SETTINGS 指定的文件，插件 dsh-redact-panel 写）。
    # 关了 → 所有子命令一律不执行；读不到 / 坏 JSON → 当作开着。
    if read_settings().get("enabled") is False:
        print("脱敏开关是关的（面板里打开）")
        sys.exit(4)

    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    p = build_parser()
    args = p.parse_args(argv)
    if not getattr(args, "cmd", None):
        p.print_help()
        return 1
    args.func(args)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
