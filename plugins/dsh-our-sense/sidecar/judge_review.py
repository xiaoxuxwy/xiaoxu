# -*- coding: utf-8 -*-
"""judge_review.py - 对离线判断卡做本地 VLM 低置信复核（0.3.0 升级版，纯模块）。

定位：给 judge_runtime 产出的离线判断卡（reviewed_by_agent=false，claims 置信度只
low|medium）加一层"VLM 复核意见"。复核只基于判断卡窗口内的关键帧；结果仍是
model_inference、confidence="low"、reviewed_by="vlm_local"。不改原卡事实、不把
置信度升到 high、不冒充人工或 Agent 已复核。

0.3.0 复核结果字段（review）：
  {model, memory_tier, frames_used, reviewed_at,
   evidence_kind: "model_inference", confidence: "low",
   claim_checks: [{claim_index, verdict: "visual_consistent"|"visual_conflict"
                   |"visual_insufficient", visible_basis, frame_t}],
   caveat}
  caveat 固定注明「2B 小 VLM 视觉推断，文字以 OCR 为准，不作身份/情绪结论」。
  另保留旧键兼容：verdict（三态整体结论）、verdict_raw（旧四态）、answer（VLM
  原文留档）、frames、t0、t1、elapsed_ms、reviewed_by。

公开接口
--------
ReviewError(message, code=None)
    .code 为机器可读错误码，str(e) 为 message。
verify_window(card, *, t0=None, t1=None, timeline=None) -> tuple[float, float]
    窗口解析：显式 t0/t1 优先；否则 card["window"] 的 [t0,t1]；再否则 timeline
    的 duration_s 回退 [0, duration]；都没有 raise ReviewError("no window",
    code="ERR_NO_WINDOW")。解析后 t1 必须 > t0，否则 raise ReviewError(
    "t1 must be > t0", code="ERR_BAD_WINDOW")。
verdict_from_answer(answer: str) -> str
    VLM 原文回答 -> 旧四态 "insufficient" / "contradicts" / "supports" / "unclear"
    （保留兼容；中文关键词 + 英文三态 token）。
verdict3_from_answer(answer: str) -> str
    三态："visual_consistent" / "visual_conflict" / "visual_insufficient"
    （supports->consistent, contradicts->conflict, insufficient/unclear->insufficient）。
build_claim_checks(card, answer, frames=None, overall3=None) -> list[dict]
    由 VLM 回答生成逐条复核：优先解析回答里的 `编号|结论|可见依据|帧时间` 行
    （编号从 1 起，对应 claims 下标 0 起）；未覆盖的条目回退用整段 answer 三态映射。
    frame_t：VLM 写的帧时间优先，否则取最接近该 claim 首个证据时间点的实际返回帧 t
    （无帧信息 -> None）。
build_review_prompt(card, question="", *, template=None, focus_times=None,
                    max_frames=DEFAULT_MAX_FRAMES) -> str
    中文复核 prompt：指令约束（只基于所给关键帧、能确认/不能确认/证据不足、
    不判断人物身份/情绪）+ 逐条核对输出格式 + 重点帧时间 + 原卡摘要（≤600 字）。
review_card(mid, card, question, *, data_dir=None, template=None,
            max_frames=DEFAULT_MAX_FRAMES) -> dict
    窗口解析后，按原卡 claims 引用的时间点去重均匀抽帧（max_frames 默认 3；内存
    tight 档 1 帧），走模块级 `vlm_client.deep_look(mid, t0, t1, question=prompt,
    data_dir=data_dir)`（vlm_client 不支持 max_frames 参数，不传；改在 prompt 的
    重点时间点上适配）。deep_look 自带内存门 6.0/6–7 tight 单帧/重模型锁/侧耳忙检。
    成功返回：
      {"ok": True, "id": mid, "review": {...见上 0.3.0 字段...}}
    结果再经 schema_gate.validate_vlm_review 拦截越权断言/降级。
    deep_look 抛 VlmError -> {"ok": False, "code": e.code, "error": str(e)}（不抛）；
    其他异常 -> {"ok": False, "code": "ERR_REVIEW_FAILED", "error": "..."}；
    窗口缺失/非法 -> {"ok": False, "code": "ERR_NO_WINDOW"|"ERR_BAD_WINDOW", ...}。
    绝不修改传入的 card。
append_vlm_review(media_dir, judgment_id, vlm_review) -> dict
    原子写回 <media_dir>/judgments/<judgment_id>.json 的顶层独立字段 vlm_review；
    不改原离线字段/alternatives/旧证据；vlm_review 缺 reviewed_at 时补 UTC 时间。
    返回 {"ok": True} 或 {"ok": False, "error": "..."}；失败不抛。

只用标准库；不写盘（除 append_vlm_review）、不联网、不真跑 VLM（由 vlm_client 负责）。
"""
from __future__ import annotations

import copy
import json
import math
import os
import re
import sys
import tempfile
from datetime import datetime, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import schema_gate  # noqa: E402
import vlm_client  # noqa: E402

__all__ = [
    "ReviewError", "verify_window", "verdict_from_answer", "verdict3_from_answer",
    "review_card", "build_review_prompt", "build_claim_checks",
    "append_vlm_review", "CAVEAT", "DEFAULT_MAX_FRAMES", "VERDICTS_3",
    "MAX_CARD_TEXT",
]

CAVEAT = (
    "低置信：2B 小 VLM 视觉推断，文字以 OCR 为准，不作身份/情绪结论；"
    "不是新的事实证据，不可当作已核准结论"
)
MAX_CARD_TEXT = 600      # 原卡结论 + 证据要点的压缩上限（字）
MAX_QUESTION_TEXT = 200  # 复核问题进 prompt 前的截断（字）
MAX_CLAIMS_IN_DIGEST = 8
DEFAULT_MAX_FRAMES = 3
VERDICTS_3 = ("visual_consistent", "visual_conflict", "visual_insufficient")

# 0.3.1：模态守卫 / 保守兜底的固定可见依据（不含越权词）
AUDIO_ONLY_BASIS = "该条主张为音频模态（本次复核只输入关键帧、无音频输入），无法视觉核验"
NO_VERDICT_BASIS = "模型未给出该条逐条复核（输出可能被截断），按证据不足处理"


def _claim_modalities(claim):
    """claim 的 modalities 归一为小写字符串列表；缺失/非列表 -> []。"""
    if not isinstance(claim, dict):
        return []
    mods = claim.get("modalities")
    if not isinstance(mods, list):
        return []
    out = []
    for m in mods:
        if isinstance(m, str) and m.strip():
            out.append(m.strip().lower())
    return out


def _is_audio_only_claim(claim):
    """显式 modalities 非空且不含 visual -> 纯音频/非视觉主张，VLM 看不到。"""
    mods = _claim_modalities(claim)
    return bool(mods) and "visual" not in mods


def _sanitize_answer(answer):
    """去掉模型输出里混入的提示词回显/截断残片行（0.3.1）。"""
    if not isinstance(answer, str):
        return answer
    s = answer.replace("\r\n", "\n").replace("\r", "\n")
    kept = []
    for ln in s.split("\n"):
        t = ln.strip()
        if "(truncated)" in t or t.startswith("请只基于所给关"):
            continue
        kept.append(ln)
    return "\n".join(kept).strip()

# 旧四态 -> 0.3.0 三态
_THREE_STATE = {
    "supports": "visual_consistent",
    "contradicts": "visual_conflict",
    "insufficient": "visual_insufficient",
    "unclear": "visual_insufficient",
}

# verdict_from_answer 判定顺序：insufficient -> contradicts -> supports -> unclear
# （保守优先）。先查"不支持/不一致"再查"支持/一致"，避免子串把否定判成肯定。
# 中文关键词 + 英文三态 token 合并成同一优先级组。
_INSUFFICIENT_WORDS = (
    "证据不足", "依据不足", "信息不足", "不足以", "不够充分",
    "看不到", "看不见", "看不清", "不清楚",
    "不确定", "无法判断", "无法确认", "无法确定", "无法证实",
    "不能确认", "不能判断", "不能确定", "难以判断", "难以确认",
    "未确认", "没有确认",
)
_CONTRADICT_WORDS = (
    "不支持", "不成立", "矛盾", "相反", "相悖", "不一致", "不完全一致",
    "不符合", "不是", "没有", "不对", "不属实", "否认",
)
_SUPPORT_WORDS = (
    "可以确认", "能够确认", "能确认", "确认", "支持", "符合",
    "一致", "确实", "能看到", "可见", "证实",
)
_INSUFFICIENT_EN = (
    "visual_insufficient", "insufficient", "not enough evidence",
    "cannot confirm", "can't confirm", "unable to confirm", "unclear", "uncertain",
)
_CONTRADICT_EN = (
    "visual_conflict", "inconsistent", "inconsistency", "contradicts",
    "contradiction", "contradictory", "conflict",
)
_SUPPORT_EN = (
    "visual_consistent", "consistent", "supports", "supported", "confirmed",
)

# 逐条结论的"精确结论词"（用于从 `编号|结论|依据|帧时间` 分段里识别结论段）
_CONCLUSION_EXACT = {
    "visual_consistent", "visual_conflict", "visual_insufficient",
    "consistent", "conflict", "insufficient",
    "一致", "吻合", "符合", "能确认", "可以确认", "确认",
    "矛盾", "不一致", "冲突", "不符合", "不符",
    "证据不足", "无法确认", "不能确认", "不确定", "看不到", "看不清",
    "无法判断", "不足以判断",
}
_VERDICT_ORDER = (
    ("visual_insufficient", ("visual_insufficient", "insufficient") + (
        "证据不足", "无法确认", "不能确认", "不确定", "看不到", "看不清",
        "无法判断", "不足以判断")),
    ("visual_conflict", ("visual_conflict", "conflict", "inconsistent",
                         "contradicts", "矛盾", "不一致", "冲突", "不符合", "不符")),
    ("visual_consistent", ("visual_consistent", "consistent", "supports",
                           "一致", "吻合", "符合", "能确认")),
)

_JID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_LINE_RE = re.compile(
    r"^\s*(?:[-*•]\s*)?(?:第\s*)?(\d+)\s*(?:条|号)?\s*[\.、\)）:：\|｜\-—]\s*(.*)$"
)
_TIME_SEG_RE = re.compile(r"^(?:帧时间[:：]?\s*)?(\d+(?:\.\d+)?)\s*(?:s|秒)?$")
_TRAIL_TIME_RE = re.compile(r"(\d+(?:\.\d+)?)\s*(?:s|秒)\s*$")


class ReviewError(Exception):
    """复核前置/窗口错误。.code 可选（如 ERR_NO_WINDOW / ERR_BAD_WINDOW）。"""

    def __init__(self, message, code=None):
        super().__init__(message)
        self.message = message
        self.code = code


def _num(value):
    """有限数值 -> float；bool / None / 非数字 / 非有限 -> None。"""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        f = float(value)
    elif isinstance(value, str):
        s = value.strip()
        if not s:
            return None
        try:
            f = float(s)
        except ValueError:
            return None
    else:
        return None
    return f if math.isfinite(f) else None


def _now_iso():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _window_from_card(card):
    """取 card.window 的 (t0, t1)；兼容 [t0,t1] / (t0,t1) / {"t0":..,"t1":..}。"""
    if not isinstance(card, dict):
        return None, None
    w = card.get("window")
    if isinstance(w, (list, tuple)) and len(w) >= 2:
        return _num(w[0]), _num(w[1])
    if isinstance(w, dict):
        return _num(w.get("t0")), _num(w.get("t1"))
    return None, None


def verify_window(card, *, t0=None, t1=None, timeline=None):
    """解析并校验复核窗口，返回 (float(t0), float(t1))；见模块 docstring。"""
    a = _num(t0)
    b = _num(t1)
    cw0, cw1 = _window_from_card(card)
    if a is None:
        a = cw0
    if b is None:
        b = cw1
    if a is None or b is None:
        dur = None
        if isinstance(timeline, dict):
            dur = _num(timeline.get("duration_s"))
        if dur is not None:
            if a is None:
                a = 0.0
            if b is None:
                b = dur
    if a is None or b is None:
        raise ReviewError("no window", code="ERR_NO_WINDOW")
    if not (b > a):
        raise ReviewError("t1 must be > t0", code="ERR_BAD_WINDOW")
    return (float(a), float(b))


def verdict_from_answer(answer: str) -> str:
    """把 VLM 原文回答映射成旧四态：insufficient / contradicts / supports / unclear。

    规则（子串匹配，先命中先返回；保守优先）：
      1) insufficient：含"证据不足/看不到/不确定/无法判断/不能确认/看不清/..."等
         或英文 insufficient / visual_insufficient / cannot confirm / unclear 等；
      2) contradicts：含否定性结论（"不支持/不成立/矛盾/不一致/不是/没有/..."）
         或英文 visual_conflict / conflict / inconsistent / contradicts 等；
      3) supports：含确认性表述（"可以确认/能确认/支持/符合/一致/确实/能看到/..."）
         或英文 visual_consistent / consistent / supports 等；
      4) 其余（含空串 / 非字符串 / 纯描述）-> "unclear"。
    说明：这是低置信复核用的粗粒度规则映射，不做复杂语义解析；同时含多种信号时
    按上述顺序取更保守的一档（例如"看不到……不支持"判 insufficient）。否定词
    "不支持/不一致"在"支持/一致"之前检查，避免子串误判为肯定。
    """
    if not isinstance(answer, str):
        return "unclear"
    s = answer.strip()
    if not s:
        return "unclear"
    low = s.lower()
    groups = (
        ("insufficient", _INSUFFICIENT_WORDS, _INSUFFICIENT_EN),
        ("contradicts", _CONTRADICT_WORDS, _CONTRADICT_EN),
        ("supports", _SUPPORT_WORDS, _SUPPORT_EN),
    )
    for label, words_cn, words_en in groups:
        if any(w in s for w in words_cn):
            return label
        if any(w in low for w in words_en):
            return label
    return "unclear"


def verdict3_from_answer(answer: str) -> str:
    """旧四态结果映射到 0.3.0 三态（unclear -> visual_insufficient）。"""
    return _THREE_STATE.get(verdict_from_answer(answer), "visual_insufficient")


def _resolve_memory_tier():
    """当前内存档位（normal/tight/low）：借 vlm_client 的内存门判定；异常按 normal。"""
    try:
        ok, avail, need = vlm_client.memory_gate()
        return vlm_client.memory_tier(avail, need)
    except Exception:
        return "normal"


def _effective_max_frames(max_frames, tier):
    """请求的 max_frames（默认 3）与内存档位 -> 选点的帧数上限（tight 档 1）。"""
    n = DEFAULT_MAX_FRAMES if max_frames is None else _num(max_frames)
    try:
        n_int = int(n)
    except Exception:
        n_int = DEFAULT_MAX_FRAMES
    if n_int <= 0:
        n_int = DEFAULT_MAX_FRAMES
    if tier == "tight":
        return 1
    return n_int


def _spread(items, n):
    """从有序列表均匀取 n 个（含首尾；n >= len 全取；n == 1 取中位）。"""
    items = list(items)
    if not items or n <= 0:
        return []
    if len(items) <= n:
        return items
    if n == 1:
        return [items[len(items) // 2]]
    idx = sorted({int(i * (len(items) - 1) / (n - 1) + 0.5) for i in range(n)})
    return [items[i] for i in idx]


def _claim_evidence_times(claim):
    """一条 claim 引用的数值时间点（evidence[].t0/t1；无 evidence 时看 review.t）。"""
    pts = []
    if isinstance(claim, dict):
        ev = claim.get("evidence")
        if isinstance(ev, list):
            for e in ev:
                if isinstance(e, dict):
                    for k in ("t0", "t1"):
                        n = _num(e.get(k))
                        if n is not None:
                            pts.append(n)
        if not pts:
            rv = claim.get("review")
            if isinstance(rv, dict):
                n = _num(rv.get("t"))
                if n is not None:
                    pts.append(n)
    return pts


def _pick_focus_times(card, max_frames=DEFAULT_MAX_FRAMES, tier=None):
    """按原卡 claims 引用的时间点去重（round 2）并均匀取 ≤n 个；tight 档 1 帧。"""
    if tier is None:
        tier = _resolve_memory_tier()
    n = _effective_max_frames(max_frames, tier)
    pts = []
    if isinstance(card, dict) and isinstance(card.get("claims"), list):
        for c in card["claims"]:
            pts.extend(_claim_evidence_times(c))
    uniq = sorted({round(p, 2) for p in pts})
    return _spread(uniq, n)


def _clip(text, limit):
    """压空白并截到 ≤ limit 字（超长补省略号）。"""
    s = " ".join(str(text or "").split())
    if limit <= 0:
        return ""
    if len(s) <= limit:
        return s
    return s[:limit - 1] + "…"


def _card_summary(card, question, limit=MAX_CARD_TEXT):
    """把原卡结论与证据要点压成 ≤ limit 字的复核摘要（只读，不修改 card）。"""
    lines = []
    q = ""
    if isinstance(question, str) and question.strip():
        q = question.strip()
    elif isinstance(card, dict) and isinstance(card.get("question"), str):
        q = card["question"].strip()
    if q:
        lines.append("待复核问题：" + _clip(q, MAX_QUESTION_TEXT))
    if isinstance(card, dict):
        claims = card.get("claims")
        if isinstance(claims, list) and claims:
            items = []
            for k, c in enumerate(claims):
                t = c.get("claim") if isinstance(c, dict) else (c if isinstance(c, str) else None)
                txt = t.strip() if isinstance(t, str) and t.strip() else "（无文本）"
                mods = _claim_modalities(c)
                tag = ("[%s] " % "/".join(mods)) if mods else ""
                items.append("%d) %s%s" % (k + 1, tag, txt))
                if len(items) >= MAX_CLAIMS_IN_DIGEST:
                    break
            if items:
                lines.append("原卡主张（编号从 1 开始）：" + "；".join(items))
        # 0.3.1：结论只留摘要（充分性靠逐条主张），避免 600 字上限把后几条主张挤掉
        ans = card.get("answer")
        if isinstance(ans, str) and ans.strip():
            lines.append("离线卡结论：" + _clip(ans.strip(), 120))
        unsure = card.get("unsure")
        if isinstance(unsure, list):
            u = [str(x).strip() for x in unsure if isinstance(x, str) and x.strip()]
            if u:
                lines.append("不确定项：" + "；".join(u[:4]))
        missing = card.get("missing_evidence")
        if isinstance(missing, list):
            m = [str(x).strip() for x in missing if isinstance(x, str) and x.strip()]
            if m:
                lines.append("缺失证据：" + "；".join(m[:4]))
    text = "\n".join(lines).strip()
    if not text:
        return ""
    return _clip(text, limit)


def build_review_prompt(card, question="", *, template=None,
                        focus_times=None, max_frames=DEFAULT_MAX_FRAMES):
    """组装中文复核 prompt：指令约束 + 逐条输出格式 + 重点帧时间 + 原卡摘要。"""
    tpl = template.strip() if isinstance(template, str) and template.strip() else ""
    lines = [
        "这是对一张离线规则判断卡的低置信复核，不是重新生成判断卡。",
        "请只基于所给关键帧回答：能确认 / 不能确认 / 证据不足，并用一两句话说明画面里看到了什么。",
        "约束：不做身份结论，不判断人物身份，不判断情绪，不猜测画外信息；看不清或缺帧就回答证据不足。",
        "模态：你看不到音频、只能看关键帧。原卡主张里标 [audio] 的声音/说话人/转写/VAD 内容无法视觉核验，"
        "结论一律写 visual_insufficient，依据写「无音频输入，无法视觉核验」；只有标 [visual] 的主张才按画面核对。",
        "复核意见只代表本地 VLM 的模型推断，不是已核准结论，不改写原卡事实。",
    ]
    if tpl:
        lines.append("判断模板：" + _clip(tpl, 40))
    lines.extend([
        "【逐条核对格式】每条原卡主张一行：编号|结论|可见依据|帧时间",
        "  结论只能是 visual_consistent（画面一致）/ visual_conflict（画面矛盾）/ "
        "visual_insufficient（证据不足）；",
        "  可见依据只写画面里能看到什么（≤40字）；帧时间写最接近的帧秒数（如 3.0s），"
        "不确定写 none；编号从 1 开始。",
    ])
    ft = []
    for x in (focus_times or []):
        v = _num(x)
        if v is not None:
            ft.append(round(v, 2))
    if ft:
        lines.append(
            "【重点帧时间】按原卡 claims 引用时间去重后均匀选出 %d 个时间点（最多看 %d 帧）：%s"
            % (len(ft), len(ft), "、".join("%.1fs" % x for x in ft))
        )
    summary = _card_summary(card, question, limit=MAX_CARD_TEXT)
    if summary:
        lines.append("---- 待复核的离线判断卡（节选，已限长）----")
        lines.append(summary)
    return "\n".join(lines)


def _verdict_in_line(rest):
    """一行逐条回答里的结论词 -> 三态；没有 -> None。保守顺序。"""
    if not isinstance(rest, str):
        return None
    low = rest.lower()
    for verdict, tokens in _VERDICT_ORDER:
        for tok in tokens:
            if tok.isascii():
                if tok in low:
                    return verdict
            elif tok in rest:
                return verdict
    return None


def _is_verdict_segment(seg):
    t = seg.strip()
    if not t:
        return False
    tl = t.lower()
    if tl in _CONCLUSION_EXACT:
        return True
    if re.match(r"^(visual_consistent|visual_conflict|visual_insufficient)\s*[（(].*[）)]\s*$", tl):
        return True
    return False


def _split_check_body(rest, verdict):
    """从逐条行的剩余部分拆出 (visible_basis, frame_t)。"""
    s = rest.strip() if isinstance(rest, str) else ""
    if ("|" in s) or ("｜" in s):
        segs = [p.strip() for p in re.split(r"[|｜]", s)]
        basis_segs = []
        frame_t = None
        for seg in segs:
            if not seg:
                continue
            if _is_verdict_segment(seg):
                continue
            low = seg.lower()
            if low in ("none", "无", "未知", "—", "-", "/", "n/a", "无帧"):
                continue
            m = _TIME_SEG_RE.match(seg)
            if m and frame_t is None:
                frame_t = float(m.group(1))
                continue
            basis_segs.append(seg)
        return " ".join(basis_segs).strip(), frame_t
    # 无分隔符：只删命中的结论词本身，保留依据原文
    token_hit = None
    low = s.lower()
    for tok in ("visual_insufficient", "visual_conflict", "visual_consistent"):
        if tok in low:
            token_hit = tok
            break
    if token_hit is None:
        for w in ("证据不足", "无法确认", "不能确认", "不确定", "看不到", "看不清",
                  "不一致", "矛盾", "冲突", "不符合", "不符", "一致", "吻合", "符合", "能确认"):
            if w in s:
                token_hit = w
                break
    if token_hit:
        if token_hit.isascii():
            s2 = re.sub(re.escape(token_hit), " ", s, count=1, flags=re.IGNORECASE)
        else:
            s2 = s.replace(token_hit, " ", 1)
    else:
        s2 = s
    frame_t = None
    m = _TRAIL_TIME_RE.search(s2)
    if m:
        frame_t = float(m.group(1))
        s2 = s2[:m.start()]
    return s2.strip(), frame_t


def _parse_answer_checks(answer, n_claims):
    """从 answer 解析逐条复核行 -> {claim_index0: {verdict, visible_basis, frame_t}}。"""
    out = {}
    if not isinstance(answer, str) or n_claims <= 0:
        return out
    for line in answer.splitlines():
        line = line.strip()
        if not line:
            continue
        m = _LINE_RE.match(line)
        if not m:
            continue
        idx1 = int(m.group(1))
        rest = m.group(2).strip()
        if not (1 <= idx1 <= n_claims):
            continue
        verdict = _verdict_in_line(rest)
        if verdict is None:
            continue
        basis, frame_t = _split_check_body(rest, verdict)
        out[idx1 - 1] = {
            "verdict": verdict,
            "visible_basis": basis,
            "frame_t": frame_t,
        }
    return out


def _frame_times(frames):
    ts = []
    if isinstance(frames, list):
        for f in frames:
            if isinstance(f, dict):
                n = _num(f.get("t"))
                if n is not None:
                    ts.append(n)
    return ts


def _nearest_frame_t(ts, target):
    """最近帧时间；等距时取较早（较小 t）的那一帧。"""
    if not ts or target is None:
        return None
    return min(ts, key=lambda x: (abs(x - target), x))


def _first_claim_time(claim):
    if not isinstance(claim, dict):
        return None
    ev = claim.get("evidence")
    if isinstance(ev, list):
        for e in ev:
            if isinstance(e, dict):
                for k in ("t0", "t"):
                    n = _num(e.get(k))
                    if n is not None:
                        return n
    rv = claim.get("review")
    if isinstance(rv, dict):
        return _num(rv.get("t"))
    return None


def _frames_used(frames):
    if isinstance(frames, list):
        return len(frames)
    if isinstance(frames, int) and not isinstance(frames, bool) and frames >= 0:
        return frames
    return 0


def build_claim_checks(card, answer, frames=None, overall3=None):
    """由 VLM 回答生成逐条复核 claim_checks；规则见模块 docstring。

    0.3.1：
      - 显式 modalities 非空且不含 visual 的主张（纯音频），视觉复核无法核验，
        强制 visual_insufficient + 固定依据，不看模型给的结论；
      - 行解析不到的：单条卡沿用整体结论（整段回答就是针对这一条）；
        多条卡一律 visual_insufficient + 固定依据，不再把整体结论/整段 answer
        复制给缺失条目；
      - frame_t 只给落在实际输入帧上的时间（取最近帧），不保留模型报的幻觉时间。
    """
    if not isinstance(card, dict):
        return []
    claims = card.get("claims")
    if not isinstance(claims, list) or not claims:
        return []
    n = len(claims)
    if overall3 not in VERDICTS_3:
        overall3 = verdict3_from_answer(answer)
    parsed = _parse_answer_checks(answer, n)
    frame_ts = _frame_times(frames)
    fallback_basis = _clip(answer if isinstance(answer, str) else "", 120)
    single = (n == 1)
    checks = []
    for i, c in enumerate(claims):
        audio_only = _is_audio_only_claim(c)
        got = parsed.get(i)
        if audio_only:
            verdict = "visual_insufficient"
            basis = AUDIO_ONLY_BASIS
            ft = None
        elif got is not None:
            verdict = got["verdict"]
            basis = got["visible_basis"]
            ft = got["frame_t"]
        elif single:
            verdict = overall3
            basis = fallback_basis
            ft = None
        else:
            verdict = "visual_insufficient"
            basis = NO_VERDICT_BASIS
            ft = None
        if not audio_only:
            target = ft if ft is not None else _first_claim_time(c)
            ft = _nearest_frame_t(frame_ts, target)
        checks.append({
            "claim_index": i,
            "verdict": verdict,
            "visible_basis": basis if isinstance(basis, str) else "",
            "frame_t": ft,
        })
    return checks


def review_card(mid, card, question, *, data_dir=None, template=None,
                max_frames=DEFAULT_MAX_FRAMES):
    """对离线判断卡做一次 VLM 低置信复核；契约见模块 docstring。"""
    try:
        t0, t1 = verify_window(card)
    except ReviewError as e:
        return {"ok": False, "code": e.code or "ERR_NO_WINDOW", "error": str(e)}
    except Exception as e:  # 防御：窗口解析的意外异常也收口成错误字典
        return {"ok": False, "code": "ERR_REVIEW_FAILED", "error": str(e)}
    try:
        tier = _resolve_memory_tier()
        focus_times = _pick_focus_times(card, max_frames, tier=tier)
        prompt = build_review_prompt(card, question, template=template,
                                     focus_times=focus_times, max_frames=max_frames)
    except Exception as e:
        return {"ok": False, "code": "ERR_REVIEW_FAILED", "error": str(e)}
    # 0.3.1：逐条输出要够长（8 条 × ~60 token）；按 claim 数给输出预算，ctx 由 vlm_client 配平
    claims_raw = card.get("claims") if isinstance(card, dict) else None
    n_claims = len(claims_raw) if isinstance(claims_raw, list) else 0
    max_out = min(1536, max(384, 160 + 90 * n_claims))
    try:
        res = vlm_client.deep_look(mid, t0, t1, question=prompt, data_dir=data_dir,
                                   max_out=max_out)
    except vlm_client.VlmError as e:
        return {"ok": False, "code": e.code, "error": str(e)}
    except Exception as e:
        return {"ok": False, "code": "ERR_REVIEW_FAILED", "error": str(e)}
    if not isinstance(res, dict):
        return {"ok": False, "code": "ERR_REVIEW_FAILED",
                "error": "deep_look 返回格式异常（需为 dict）"}
    if res.get("ok") is False:
        return {"ok": False, "code": res.get("code") or "ERR_REVIEW_FAILED",
                "error": str(res.get("error") or res.get("message") or "deep_look 返回未成功")}
    try:
        answer = res.get("answer")
        if not isinstance(answer, str):
            answer = "" if answer is None else str(answer)
        answer = _sanitize_answer(answer)
        frames = res.get("frames")
        if frames is None:
            frames = []
        overall4 = verdict_from_answer(answer)
        overall3 = _THREE_STATE.get(overall4, "visual_insufficient")
        checks = build_claim_checks(card, answer, frames=frames, overall3=overall3)
        review = {
            # 0.3.0 复核字段
            "model": res.get("model"),
            "memory_tier": res.get("memory_tier") or tier,
            "degraded": res.get("degraded"),
            "frames_used": _frames_used(frames),
            "reviewed_at": _now_iso(),
            "evidence_kind": "model_inference",
            "confidence": "low",
            "claim_checks": checks,
            "caveat": CAVEAT,
            # 旧键兼容（answer 为 VLM 原文留档；verdict 已映射为三态）
            "verdict": overall3,
            "verdict_raw": overall4,
            "answer": answer,
            "frames": frames,
            "t0": t0,
            "t1": t1,
            "elapsed_ms": res.get("elapsed_ms"),
            "reviewed_by": "vlm_local",
        }
        gate = schema_gate.validate_vlm_review(review)
        filtered = gate.get("review") if isinstance(gate, dict) else None
        if isinstance(filtered, dict):
            review = filtered
        # 0.3.1：整体 verdict 由逐条 claim_checks 汇总（保守顺序：不足 > 冲突 > 一致），
        # 不再只看回答全文的子串。
        checks_after = [ch for ch in (review.get("claim_checks") or [])
                        if isinstance(ch, dict)]
        if checks_after:
            vs = [ch.get("verdict") for ch in checks_after]
            if any(v == "visual_insufficient" for v in vs):
                review["verdict"] = "visual_insufficient"
            elif any(v == "visual_conflict" for v in vs):
                review["verdict"] = "visual_conflict"
            else:
                review["verdict"] = "visual_consistent"
        return {"ok": True, "id": mid, "review": review}
    except Exception as e:
        return {"ok": False, "code": "ERR_REVIEW_FAILED", "error": str(e)}


def _atomic_write_json(path, obj):
    """同目录临时文件 -> flush+fsync -> os.replace；失败清理临时文件。"""
    d = os.path.dirname(os.path.abspath(path))
    base = os.path.basename(path)
    tmp = None
    fd, tmp = tempfile.mkstemp(prefix="." + base + ".", suffix=".tmp", dir=d)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
        tmp = None
    finally:
        if tmp:
            try:
                os.remove(tmp)
            except OSError:
                pass


def append_vlm_review(media_dir, judgment_id, vlm_review):
    """原子写回 <media_dir>/judgments/<judgment_id>.json 的顶层独立字段 vlm_review。

    规则：
      - judgment_id 需匹配安全标识（字母数字开头，含 . _ -，≤128，不含 ".."）；
      - 目标文件必须已存在且是 JSON 对象（离线判断卡）；不存在/损坏/非对象 -> 不写；
      - 保留原 JSON 全部字段（claims/alternatives/旧证据/answer 等），只新增或更新顶层
        "vlm_review"；
      - vlm_review 必须是 dict；拷贝后写入，调用方对象不被修改；缺 reviewed_at 时补
        UTC 时间；
      - 原子写：同目录临时文件 -> flush+fsync -> os.replace；失败清理临时文件、原文件不动；
      - 任何异常都收口成 {"ok": False, "error": "..."}，不向调用方抛。
    返回 {"ok": True} 或 {"ok": False, "error": "..."}。
    """
    try:
        if not isinstance(media_dir, str) or not media_dir.strip():
            return {"ok": False, "error": "media_dir must be a non-empty path string"}
        if not isinstance(judgment_id, str):
            return {"ok": False, "error": "invalid judgment_id"}
        jid = judgment_id.strip()
        if not _JID_RE.match(jid) or ".." in jid:
            return {"ok": False, "error": "invalid judgment_id: %r" % (judgment_id,)}
        if not isinstance(vlm_review, dict):
            return {"ok": False, "error": "vlm_review must be a dict"}
        path = os.path.join(media_dir, "judgments", jid + ".json")
        if not os.path.isfile(path):
            return {"ok": False, "error": "judgment not found: %s" % path}
        try:
            with open(path, "r", encoding="utf-8") as f:
                doc = json.load(f)
        except Exception as e:
            return {"ok": False, "error": "read judgment failed: %s" % e}
        if not isinstance(doc, dict):
            return {"ok": False, "error": "judgment json is not an object"}
        rv = copy.deepcopy(vlm_review)
        ra = rv.get("reviewed_at")
        if not isinstance(ra, str) or not ra.strip():
            rv["reviewed_at"] = _now_iso()
        doc["vlm_review"] = rv
        _atomic_write_json(path, doc)
        return {"ok": True}
    except Exception as e:
        return {"ok": False, "error": str(e)}
