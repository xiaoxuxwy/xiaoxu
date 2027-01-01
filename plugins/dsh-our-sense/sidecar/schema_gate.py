# -*- coding: utf-8 -*-
"""观听·见微 判断层 Schema Gate 校验器。

依据 docs/av-sense-design.md v0.6 §5.4 / §6.1 / §6.3 / §6.5。
纯标准库、确定性；不修改调用方传入对象（内部 deepcopy）。

公开接口
--------
validate_relations(relations: dict) -> dict
    返回 {ok, relations, changes, downgraded_count}。
    对 links 中每条 relation == "likely_contributes" 的边：
      - alternatives 缺失 / 非 list / 空（或全是空白字符串）
        -> 降级，reason code: missing_or_empty_alternatives
      - evidence 缺失 / 非 list / 没有任何一条带数值时间码（t 或 t0）
        -> 降级，reason code: missing_timecode_evidence
    缺任一项即降级为 "co-occurs"（统一规则，见下），并写：
      relation="co-occurs", downgraded=True, downgrade_reason=<codes>,
      original_relation="likely_contributes"。不补造 alternatives / evidence。
    ok 语义：ok=True 仅当没有任何条目被降级；降级是"已处理"，另计
    downgraded_count（= len(changes)）。不是错误，但调用方应看 changes。
    links 缺失或非 list -> ok=False 且 changes 里一条结构说明；不计降级。

    为什么统一降级为 co-occurs 而不是 precedes：
    缺替代解释/时间码时，连"谁在谁之前"都缺足够的时序证据锚点；
    precedes 本身也是方向性断言，不该凭空断言先后，co-occurs 最保守。

validate_judgment(card: dict, *, context: dict | None = None,
                  strict: bool = False) -> dict
    返回 {ok, card, changes, violations, needs_rewrite,
          suggested_answer, downgraded_count}。
    处理顺序固定：a) high 门槛 -> b) 离线封顶 -> c) 禁用断言词
    -> d) unsure 前缀 -> e) missing_evidence 默认 []。
    ok 语义：ok=True 表示"无需重写"（violations 为空且
    needs_rewrite=False）；自动降级/自动补默认值不算不通过，另计
    downgraded_count / changes。
    strict=True 且 ok=False -> 抛 SchemaGateError（异常 .report 带完整报告）。
    suggested_answer 仅在 unsure 缺前缀时给出（str），否则为 None；
    原文 answer 不会被悄悄改写。

context 可用键（全部可选；缺失 = 未知，按"无法证明干净"保守处理）：
    quality: "ok" | "low_res"（含子串 "low" 视为低画质）
    alignment_state: "ok" | "aligned" | "clean" | "none" 视为干净；
                     含 "suspect"/"misalign"/"unknown" 或其他值 -> 不干净
    core_conflict: False 才视为无核心冲突；True/缺失 -> 不干净
    reviewed_by_agent: True 表示宿主已复核（仅当 card 自己不是 True 时补位）

已知边界（详见 p0/gate/REPORT.md）：
    - 证据通道归类规则保守：evidence 项优先 source_group -> channel ->
      项级 modality/modalities 的第一个 -> claim.modalities[0] -> "unknown"；
      带 same_source: true 的证据全部并入同一组；claim 级 same_source: true
      直接整体算 1 组。仅靠 claim.modalities 多值而 evidence 无来源键时，
      不回退扩成多通道（避免把声明当独立证据）。
    - 禁用词豁免基于"邻近否定词 + 引号引用线索"的启发式，可能误杀/误豁免。
    - 负向/引用豁免只对同一小句内的前后窗口生效，不跨小句。
"""

from __future__ import annotations

import copy
import math
import re

# ---------------------------------------------------------------------------
# 常量（接口稳定，改动需同步 REPORT.md 与测试）
# ---------------------------------------------------------------------------

BANNED_PHRASES = ("说谎", "一定生气", "确诊", "必然导致", "绝对是")
UNSURE_PREFIXES = ("拿不准", "证据不足")
DOWNGRADE_RELATION = "co-occurs"

# 禁用词豁免：小句内命中位置前 10 / 后 8 字符的窗口里出现否定词
# （先剔除"别人 / 特别"等非否定用法）
_NEGATION_WINDOW_BEFORE = 10
_NEGATION_WINDOW_AFTER = 8
_NEGATION_WORDS = (
    "不是", "并非", "不可", "不要", "不能", "不得", "不必", "不用",
    "无需", "无须", "没有", "未", "没", "无", "非", "不", "别",
)
_NEGATION_EXCEPTIONS = (
    "别人", "特别", "区别", "分别", "类别", "告别", "别的",
    "级别", "性别", "个别", "识别", "鉴别", "辨别",
)
_NEGATION_RE = re.compile("|".join(re.escape(w) for w in _NEGATION_WORDS))

# 引用语境：命中词被成对引号包住，且引号前 12 字符内出现引用动词线索
_QUOTE_PAIRS = (("“", "”"), ("「", "」"), ("『", "』"), ('"', '"'), ("'", "'"))
_QUOTE_CUES = (
    "说", "称", "问", "答", "写道", "提到", "引用", "原话", "所谓",
    "表示", "表述", "声称", "台词",
)
_QUOTE_CUE_WINDOW = 12

# 小句分隔符（用于把否定/引用限定在同一小句内）
_CLAUSE_SEPARATORS = "，,、；;。！？!?\n"
_CLAUSE_MAX_LOOKBEHIND = 80  # 防止超长无标点文本导致窗口退化；仅用于回看再截前 10 字


# ---------------------------------------------------------------------------
# 公共异常
# ---------------------------------------------------------------------------

class SchemaGateError(ValueError):
    """strict=True 且判定卡存在需要重写的违规时抛出；.report 为完整报告。"""

    def __init__(self, report: dict):
        self.report = report
        n = len(report.get("violations") or [])
        super().__init__("schema gate: %d violation(s) require rewrite" % n)


# ---------------------------------------------------------------------------
# 通用小工具
# ---------------------------------------------------------------------------

def _is_timecode(value) -> bool:
    """有效的数值时间码：int/float（非 bool）且有限。"""
    if isinstance(value, bool):
        return False
    if not isinstance(value, (int, float)):
        return False
    return math.isfinite(value)


def _has_timecode(item) -> bool:
    """证据条目是否带数值 t 或 t0 时间码。"""
    if not isinstance(item, dict):
        return False
    return _is_timecode(item.get("t")) or _is_timecode(item.get("t0"))


def _valid_alternatives(alt) -> bool:
    """≥1 条非空替代解释（必须是 list，元素里至少一个非空白字符串）。"""
    if not isinstance(alt, list):
        return False
    for x in alt:
        if isinstance(x, str) and x.strip():
            return True
    return False


# ---------------------------------------------------------------------------
# L5：关系层校验
# ---------------------------------------------------------------------------

def validate_relations(relations: dict) -> dict:
    """校验 likely_contributes 的硬规则；见模块 docstring。返回 report。"""
    if not isinstance(relations, dict):
        raise TypeError("relations must be a dict")

    out = copy.deepcopy(relations)
    changes = []

    links = out.get("links")
    if not isinstance(links, list):
        return {
            "ok": False,
            "relations": out,
            "changes": [{
                "index": None,
                "kind": "structure",
                "reason": "'links' is missing or not a list",
            }],
            "downgraded_count": 0,
        }

    downgraded = 0
    for i, link in enumerate(links):
        if not isinstance(link, dict):
            continue
        if link.get("relation") != "likely_contributes":
            continue

        reasons = []
        if not _valid_alternatives(link.get("alternatives")):
            reasons.append("missing_or_empty_alternatives")
        if not (isinstance(link.get("evidence"), list)
                and any(_has_timecode(e) for e in link.get("evidence"))):
            reasons.append("missing_timecode_evidence")

        if not reasons:
            # 规则全满足：保持原样（不因本函数添加任何字段）
            continue

        original = link["relation"]
        reason = ";".join(reasons)
        link["relation"] = DOWNGRADE_RELATION
        link["downgraded"] = True
        link["downgrade_reason"] = reason
        link["original_relation"] = original
        downgraded += 1
        changes.append({
            "index": i,
            "kind": "relation_downgrade",
            "from_event": link.get("from"),
            "to_event": link.get("to"),
            "from": original,
            "to": DOWNGRADE_RELATION,
            "original_relation": original,
            "reason": reason,
            "reasons": reasons,
        })

    return {
        "ok": downgraded == 0,
        "relations": out,
        "changes": changes,
        "downgraded_count": downgraded,
    }


# ---------------------------------------------------------------------------
# L6：判断卡校验
# ---------------------------------------------------------------------------

def _claim_modalities(claim: dict) -> list:
    """取 claim.modalities 里非空字符串列表（保持原顺序）。"""
    mods = claim.get("modalities")
    if isinstance(mods, str):
        return [mods.strip()] if mods.strip() else []
    if isinstance(mods, (list, tuple)):
        return [m.strip() for m in mods if isinstance(m, str) and m.strip()]
    return []


def _item_modalities(item: dict) -> list:
    """取 evidence 项自带的 modality/modalities（非空字符串列表）。"""
    out = []
    v = item.get("modality")
    if isinstance(v, str) and v.strip():
        out.append(v.strip())
    for key in ("modalities",):
        mv = item.get(key)
        if isinstance(mv, str) and mv.strip():
            out.append(mv.strip())
        elif isinstance(mv, (list, tuple)):
            out.extend(m.strip() for m in mv if isinstance(m, str) and m.strip())
    return out


def _first_nonempty_str(*values) -> str | None:
    for v in values:
        if isinstance(v, str) and v.strip():
            return v.strip()
    return None


def _channel_groups(claim: dict) -> set:
    """计算 claim 的独立信息通道集合。

    规则（保守，详见模块 docstring）：
      1. claim.same_source is True -> 整体只算 1 组；
      2. 逐条 evidence：
         source_group > channel > 项级 modality/modalities 第一个
         > claim.modalities 第一个 > "unknown"；
         任一项 same_source is True -> 归入同一组 "__same_source__"（合计 1 组）；
      3. 无 evidence（缺失/非 list/空）时，回退 claim.modalities 去重计数。
    """
    if claim.get("same_source") is True:
        return {"__same_source__"}

    ev = claim.get("evidence")
    groups = set()
    if isinstance(ev, list) and ev:
        claim_mods = _claim_modalities(claim)
        for item in ev:
            if not isinstance(item, dict):
                continue
            if item.get("same_source") is True:
                groups.add("__same_source__")
                continue
            key = _first_nonempty_str(item.get("source_group"), item.get("channel"))
            if key is None:
                item_mods = _item_modalities(item)
                if item_mods:
                    key = item_mods[0]
                elif claim_mods:
                    key = claim_mods[0]
                else:
                    key = "unknown"
            groups.add(key)
        return groups

    return set(_claim_modalities(claim))


def _quality_is_low(context) -> bool:
    """质量明确为低画质（quality 含 "low"，如 "low_res"）-> low 档。"""
    if not isinstance(context, dict):
        return False
    q = context.get("quality")
    return isinstance(q, str) and "low" in q.lower()


def _quality_ok(context) -> bool:
    if not isinstance(context, dict):
        return False
    return context.get("quality") == "ok"


def _alignment_clean(context) -> bool:
    if not isinstance(context, dict):
        return False
    a = context.get("alignment_state")
    if not isinstance(a, str):
        return False
    a_low = a.strip().lower()
    if not a_low:
        return False
    if "suspect" in a_low or "misalign" in a_low or "unknown" in a_low:
        return False
    return a_low in ("ok", "aligned", "clean", "none")


def _core_conflict_clean(context) -> bool:
    if not isinstance(context, dict):
        return False
    return context.get("core_conflict") is False


def _context_clean(context) -> bool:
    """high 干净门槛：quality==ok 且 alignment 干净 且 core_conflict is False。

    缺 context / 缺任一键 = 未知 -> 不认为满足（保守不升 high）。
    """
    return (_quality_ok(context) and _alignment_clean(context)
            and _core_conflict_clean(context))


def _context_missing_reasons(context) -> list:
    """返回 high 干净门槛不满足的原因码列表（空列表 = 干净）。"""
    if not isinstance(context, dict) or not context:
        return ["context_missing"]
    reasons = []
    if not _quality_ok(context):
        reasons.append("quality_low_res" if _quality_is_low(context)
                       else "quality_not_ok")
    if not _alignment_clean(context):
        reasons.append("alignment_suspect_or_unknown")
    if not _core_conflict_clean(context):
        reasons.append("core_conflict_or_unknown")
    return reasons


# ---- 禁用断言词扫描（带否定 / 引用语境豁免） ------------------------------

def _clause_bounds(text: str, start: int, end: int) -> tuple:
    """返回命中位置所在小句的 [left, right)（以中文/英文标点分隔）。"""
    left = start
    low = max(0, start - _CLAUSE_MAX_LOOKBEHIND)
    while left > low and text[left - 1] not in _CLAUSE_SEPARATORS:
        left -= 1
    right = end
    while right < len(text) and text[right] not in _CLAUSE_SEPARATORS:
        right += 1
    return left, right


def _is_quoted(text: str, pos: int, phrase: str) -> bool:
    """命中词是否落在成对引号内且引号外邻近出现引用动词线索。"""
    hit_end = pos + len(phrase)
    for opener, closer in _QUOTE_PAIRS:
        open_pos = text.rfind(opener, 0, hit_end)
        if open_pos == -1 or open_pos >= pos:
            # 近引号必须在命中词之前；若没有则试更早一个（rfind 已取最近）
            continue
        # 必须存在紧跟命中之后的配对闭引号
        close_pos = text.find(closer, hit_end)
        if close_pos == -1:
            continue
        cue_window = text[max(0, open_pos - _QUOTE_CUE_WINDOW):open_pos]
        if any(cue in cue_window for cue in _QUOTE_CUES):
            return True
    return False


def _is_exempt(text: str, pos: int, phrase: str) -> tuple:
    """判断命中是否为否定/引用豁免语境。返回 (exempt: bool, reason: str|None)。"""
    hit_end = pos + len(phrase)
    left, right = _clause_bounds(text, pos, hit_end)
    before = text[max(left, pos - _NEGATION_WINDOW_BEFORE):pos]
    after = text[hit_end:min(right, hit_end + _NEGATION_WINDOW_AFTER)]
    window = before + "\u3000" + after
    for ex in _NEGATION_EXCEPTIONS:
        window = window.replace(ex, "\u3000")
    if _NEGATION_RE.search(window):
        return True, "negation"
    if _is_quoted(text, pos, phrase):
        return True, "quotation"
    return False, None


def _scan_banned(text) -> list:
    """返回未豁免的禁用词命中：[{"phrase","position","index"}...]（按位置排序）。"""
    hits = []
    if not isinstance(text, str) or not text:
        return hits
    for phrase in BANNED_PHRASES:
        start = 0
        while True:
            idx = text.find(phrase, start)
            if idx == -1:
                break
            start = idx + len(phrase)
            exempt, _reason = _is_exempt(text, idx, phrase)
            if not exempt:
                hits.append({"phrase": phrase, "position": idx, "index": len(hits)})
    hits.sort(key=lambda h: h["position"])
    return hits


def validate_judgment(card: dict, *, context: dict | None = None,
                      strict: bool = False) -> dict:
    """校验判断卡；见模块 docstring 的规则与返回结构。"""
    if not isinstance(card, dict):
        raise TypeError("card must be a dict")

    out = copy.deepcopy(card)
    changes = []
    violations = []
    needs_rewrite = False
    suggested_answer = None

    # -- 0) claims 结构 ------------------------------------------------------
    claims = out.get("claims")
    if not isinstance(claims, list):
        violations.append({
            "type": "claims_not_list",
            "scope": "card",
            "detail": "'claims' is missing or not a list",
            "action": "needs_rewrite",
        })
        needs_rewrite = True
        claims = []
    elif claims:
        pass

    # -- a) high 门槛 ---------------------------------------------------------
    for i, claim in enumerate(claims):
        if not isinstance(claim, dict):
            continue
        if claim.get("confidence") != "high":
            continue

        groups = _channel_groups(claim)
        reasons = []
        if len(groups) < 2:
            reasons.append("independent_channels=%d<2" % len(groups))
        reasons.extend(_context_missing_reasons(context))
        if not reasons:
            continue

        new_conf = "low" if _quality_is_low(context) else "medium"
        claim["confidence"] = new_conf
        changes.append({
            "type": "confidence",
            "claim_index": i,
            "from": "high",
            "to": new_conf,
            "reason": ";".join(reasons),
            "rule": "high_gate",
        })

    # -- b) 离线兜底硬封顶 ----------------------------------------------------
    card_reviewed = out.get("reviewed_by_agent") is True
    ctx_reviewed = isinstance(context, dict) and context.get("reviewed_by_agent") is True
    if card_reviewed:
        reviewed = True
    elif ctx_reviewed:
        reviewed = True
        # 宿主通过 context 声明已复核：卡面补标 true，保持自洽
        out["reviewed_by_agent"] = True
        changes.append({
            "type": "reviewed_by_agent",
            "from": card.get("reviewed_by_agent"),
            "to": True,
            "reason": "context declares host review",
            "rule": "offline_cap",
        })
    else:
        reviewed = False
        if out.get("reviewed_by_agent") is not False:
            changes.append({
                "type": "reviewed_by_agent",
                "from": card.get("reviewed_by_agent"),
                "to": False,
                "reason": "offline fallback: not reviewed by agent",
                "rule": "offline_cap",
            })
        out["reviewed_by_agent"] = False

    if not reviewed:
        for i, claim in enumerate(claims):
            if not isinstance(claim, dict):
                continue
            if claim.get("confidence") == "high":
                claim["confidence"] = "medium"
                changes.append({
                    "type": "confidence",
                    "claim_index": i,
                    "from": "high",
                    "to": "medium",
                    "reason": "offline_cap: not reviewed by agent",
                    "rule": "offline_cap",
                })

    # -- c) 禁用绝对断言词 ----------------------------------------------------
    answer_text = out.get("answer")
    answer_hits = _scan_banned(answer_text)
    if answer_hits:
        needs_rewrite = True
        violations.append({
            "type": "banned_phrase",
            "scope": "answer",
            "phrases": [h["phrase"] for h in answer_hits],
            "positions": [h["position"] for h in answer_hits],
            "exempt": False,
            "action": "needs_rewrite",
        })

    for i, claim in enumerate(claims):
        if not isinstance(claim, dict):
            continue
        hits = _scan_banned(claim.get("claim"))
        if not hits:
            continue
        needs_rewrite = True
        old_conf = claim.get("confidence")
        if old_conf in ("high", "medium"):
            new_conf = "medium" if old_conf == "high" else "low"
            claim["confidence"] = new_conf
            changes.append({
                "type": "confidence",
                "claim_index": i,
                "from": old_conf,
                "to": new_conf,
                "reason": "banned_phrase: " + ",".join(h["phrase"] for h in hits),
                "rule": "banned_phrase",
            })
            action = "confidence %s->%s and needs_rewrite" % (old_conf, new_conf)
        else:
            # low 已在底 / 缺失：不再降，只打回重写
            action = "needs_rewrite"
        violations.append({
            "type": "banned_phrase",
            "scope": "claim",
            "claim_index": i,
            "phrases": [h["phrase"] for h in hits],
            "positions": [h["position"] for h in hits],
            "exempt": False,
            "action": action,
        })

    # -- d) unsure 联动前缀 ---------------------------------------------------
    unsure = out.get("unsure")
    unsure_nonempty = isinstance(unsure, list) and len(unsure) > 0
    if unsure_nonempty:
        stripped = answer_text.strip() if isinstance(answer_text, str) else ""
        if not stripped.startswith(UNSURE_PREFIXES):
            needs_rewrite = True
            suffix = stripped if stripped else ""
            suggested_answer = "拿不准。" + suffix
            violations.append({
                "type": "unsure_prefix_missing",
                "scope": "answer",
                "unsure_count": len(unsure),
                "expected_prefixes": list(UNSURE_PREFIXES),
                "answer_present": isinstance(answer_text, str),
                "action": "needs_rewrite",
                "suggested_prefix": "拿不准。",
            })

    # -- e) missing_evidence 默认 [] ------------------------------------------
    if "missing_evidence" not in out or out.get("missing_evidence") is None:
        out["missing_evidence"] = []
        changes.append({
            "type": "default",
            "field": "missing_evidence",
            "value": [],
            "reason": "missing_evidence defaults to []",
            "rule": "structure",
        })
    elif not isinstance(out.get("missing_evidence"), list):
        needs_rewrite = True
        violations.append({
            "type": "missing_evidence_not_list",
            "scope": "card",
            "detail": "missing_evidence must be a list",
            "action": "needs_rewrite",
        })

    # -- 汇总 ----------------------------------------------------------------
    report = {
        "ok": len(violations) == 0 and not needs_rewrite,
        "card": out,
        "changes": changes,
        "violations": violations,
        "needs_rewrite": needs_rewrite,
        "suggested_answer": suggested_answer,
        "downgraded_count": sum(1 for c in changes if c.get("type") == "confidence"),
    }

    if strict and not report["ok"]:
        raise SchemaGateError(report)
    return report


# ---------------------------------------------------------------------------
# VLM 复核结果校验（0.3.0 新增；不改动本文件已有函数的任何行为）
# ---------------------------------------------------------------------------
def validate_vlm_review(review: dict) -> dict:
    """校验/降级一次本地 VLM 复核结果；纯确定性、不修改入参（deepcopy）。

    返回 {"ok": bool, "review": dict, "violations": [dict]}。
      ok=True 仅当输入无需任何降级/归一（violations 为空）；ok=False 表示发生过
      拦截或降级——返回的 review 已是降级后可安全使用的版本，不抛异常。

    规则（按顺序）：
      1) 非 dict 输入 -> ok=False，review={}，violations 记录 review_not_dict。
      2) confidence 一律封顶为 "low"（绝不出现 high/medium；原值非 low 时记
         violation type=confidence_capped，from=原值）。
      3) evidence_kind 固定为 "model_inference"（原值不同则归一，记
         evidence_kind_fixed）。
      4) claim_checks 必须是 list；否则置 [] 并记 claim_checks_not_list。
         对每个 check（非 dict 则替换成 visual_insufficient 的占位条目）：
           a. verdict 必须是三态之一：visual_consistent / visual_conflict /
              visual_insufficient；否则降级为 visual_insufficient
              （violation type=bad_verdict）。
           b. visible_basis 必须是非空字符串；缺失/None/空串/纯空白 -> 降级为
              visual_insufficient，并补安全占位文本（violation
              type=missing_visible_basis）。
           c. visible_basis 命中越权断言词（心理/真实情绪/身份核实/情绪词等，
              见下越权词表）-> 降级为 visual_insufficient，并把 visible_basis
              替换为安全占位文本（violation type=forbidden_assertion，带
              phrases 命中词）。
           d. frame_t 应为有限数值或 None；非数值（含 bool/NaN/字符串）归一为
              None（violation type=bad_frame_t）；缺键补 None。
      越权词表（子串匹配，保守拦截；宁可降级不放过）：
        真实情绪、情绪、心理、内心、动机、性格、人格、精神状态、身份、姓名、
        名叫、说谎、撒谎、欺骗、生气、愤怒、开心、高兴、难过、悲伤、紧张、
        害怕、恐惧、焦虑、抑郁、确诊、故意。
      注：answer 为 VLM 原文留档字段，不在此校验范围内（只校验 claim_checks
      的可采信依据 visible_basis）；校验后 review 幂等——再校验一次 ok=True。
    """
    verdicts = ("visual_consistent", "visual_conflict", "visual_insufficient")
    forbidden = ("真实情绪", "情绪", "心理", "内心", "动机", "性格", "人格",
                 "精神状态", "身份", "姓名", "名叫", "说谎", "撒谎", "欺骗",
                 "生气", "愤怒", "开心", "高兴", "难过", "悲伤", "紧张",
                 "害怕", "恐惧", "焦虑", "抑郁", "确诊", "故意")
    placeholder = "（越权断言已拦截，仅保留为视觉证据不足）"
    no_basis = "（VLM 未提供可见依据）"
    if not isinstance(review, dict):
        return {
            "ok": False,
            "review": {},
            "violations": [{
                "type": "review_not_dict",
                "scope": "review",
                "detail": "review must be a dict",
                "action": "reject",
            }],
        }
    out = copy.deepcopy(review)
    violations = []
    if out.get("confidence") != "low":
        violations.append({
            "type": "confidence_capped", "scope": "review",
            "from": out.get("confidence"), "to": "low",
            "rule": "vlm_review_confidence_cap", "action": "downgrade",
        })
        out["confidence"] = "low"
    if out.get("evidence_kind") != "model_inference":
        violations.append({
            "type": "evidence_kind_fixed", "scope": "review",
            "from": out.get("evidence_kind"), "to": "model_inference",
            "rule": "vlm_review_evidence_kind", "action": "normalize",
        })
        out["evidence_kind"] = "model_inference"
    checks = out.get("claim_checks")
    if not isinstance(checks, list):
        violations.append({
            "type": "claim_checks_not_list", "scope": "review",
            "detail": "claim_checks must be a list", "action": "set_empty",
        })
        checks = []
        out["claim_checks"] = checks
    for i, chk in enumerate(checks):
        if not isinstance(chk, dict):
            violations.append({
                "type": "claim_check_not_dict", "scope": "claim_check",
                "claim_check_index": i, "action": "downgrade",
            })
            checks[i] = {
                "claim_index": i, "verdict": "visual_insufficient",
                "visible_basis": no_basis, "frame_t": None,
            }
            continue
        verdict = chk.get("verdict")
        if verdict not in verdicts:
            violations.append({
                "type": "bad_verdict", "scope": "claim_check",
                "claim_check_index": i, "claim_index": chk.get("claim_index"),
                "from": verdict, "to": "visual_insufficient",
                "rule": "vlm_review_verdict", "action": "downgrade",
            })
            chk["verdict"] = "visual_insufficient"
        basis = chk.get("visible_basis")
        if not (isinstance(basis, str) and basis.strip() != ""):
            violations.append({
                "type": "missing_visible_basis", "scope": "claim_check",
                "claim_check_index": i, "claim_index": chk.get("claim_index"),
                "rule": "vlm_review_visible_basis", "action": "downgrade",
            })
            chk["verdict"] = "visual_insufficient"
            chk["visible_basis"] = no_basis
        else:
            hits = [w for w in forbidden if w in basis]
            if hits:
                violations.append({
                    "type": "forbidden_assertion", "scope": "claim_check",
                    "claim_check_index": i, "claim_index": chk.get("claim_index"),
                    "phrases": hits, "rule": "vlm_review_no_person_claims",
                    "action": "downgrade",
                })
                chk["verdict"] = "visual_insufficient"
                chk["visible_basis"] = placeholder
        ft = chk.get("frame_t")
        if ft is None:
            chk["frame_t"] = None
        elif not (isinstance(ft, (int, float)) and not isinstance(ft, bool)
                  and math.isfinite(float(ft))):
            violations.append({
                "type": "bad_frame_t", "scope": "claim_check",
                "claim_check_index": i, "claim_index": chk.get("claim_index"),
                "from": ft, "to": None, "rule": "vlm_review_frame_t",
                "action": "normalize",
            })
            chk["frame_t"] = None
    return {"ok": len(violations) == 0, "review": out, "violations": violations}
