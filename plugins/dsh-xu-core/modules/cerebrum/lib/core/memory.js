/**
 * Memory v2: hippocampal episodes + cortical concepts + a plastic directed graph,
 * with three additions over v1 that are directly motivated by the neuroscience:
 *
 *   1. Temporal context (TCM, Howard & Kahana 2002). Every episode stores a
 *      drifting context code c_t = ρ·c_{t-1} + β·f_t; retrieval matches both
 *      content and context, and a successful recall reinstates the retrieved
 *      context. This produces contiguity (neighbouring events come back
 *      together) and a recency gradient that pure cosine similarity lacks.
 *
 *   2. CA3 pattern completion (modern Hopfield, Ramsauer et al. 2021). A partial
 *      cue is settled by ξ ← X·softmax(β·Xᵀξ) restricted to a candidate set and
 *      followed by k-WTA. Recall scores the *completed* code, so a cue sharing
 *      only part of an assembly still retrieves it.
 *
 *   3. Plastic directed associations (STDP + BCM + fan normalization + synaptic
 *      scaling). Co-activation writes a→b and a weaker b→a; events close in time
 *      potentiate a forward association through an exponential STDP kernel; a
 *      sliding BCM threshold and fan gain stop a few hubs from owning the graph.
 *
 * Consolidation now runs a NREM pass (prioritized replay → schema extraction)
 * and a REM pass (loose associative edges + emotional decoupling), and
 * `reconsolidate()` lets a contradicted memory be updated rather than duplicated.
 */

import fs from 'node:fs'

/**
 * 闲聊判定（2026-11-18 挡板）
 * 闲聊 = 在场，不是查询：短、无疑问词、无时间指代、无记忆指令、无实体。
 * 实测（20 句闲聊 / 23 道检索题）：闲聊 16/20 判中，检索题 0 误伤。
 */
export function isCasualQuery(text) {
  const s = String(text ?? '').trim()
  if (!s) return false
  if (s.length > 8) return false
  if (/哪|什么|为什么|怎么|是否|多少|几|谁|何时|多久|记得/.test(s)) return false
  if (/那次|当时|那天|昨天|前天|早上|凌晨|以前|之前|后来|上次|第一次|几号|几点/.test(s)) return false
  if (/记得|回想|回忆|查一下|找找|翻一下/.test(s)) return false
  if (/[A-Za-z0-9]/.test(s)) return false
  return true
}
import crypto from 'node:crypto'
import path from 'node:path'
import { AttractorMemory, codeDot } from './assembly.js'
import { Bm25Index } from './bm25.js'
// 2026-11-18 首飞：派生层（可丢弃的索引）——只用来扩大候选池，不参与排序
import { loadConsolidated } from './consolidated.js'
import { isJunkConcept } from './sdr.js'
import { clamp, gaussian, makeRng } from './math.js'
import {
  bcmTheta,
  decoupleAffect,
  fanGain,
  reinstateContext,
  replayPriority,
  stdpDelta,
  synapticScaling,
  updateContext,
} from './plasticity.js'
import {
  captureBoost,
  growStability,
  initialDifficulty,
  initialStability,
  interferenceFactor,
  lapseStability,
  retrievability,
  updateDifficulty,
} from './retention.js'
import { atomicWrite, ensureDir, JsonlLog, readJson, readJsonl, withFileLock, writeJson } from './storage.js'

const DAY = 24 * 60 * 60 * 1000

// 检索门槛里的词面下限（2026-11-08 提取成常量，便于离线 A/B）
const LEX_FLOOR = Number(process.env.CEREBRUM_LEX_FLOOR ?? 0.05)

let counter = 0
// 2026-12-20 CA-06: pid + random suffix. Two processes encoding in the same
// millisecond used to get the exact same id (`ep_<at36>_0`). Old ids still load.
const nextId = (now) => `ep_${now.toString(36)}_${process.pid.toString(36)}${(counter++).toString(36)}${crypto.randomBytes(3).toString('hex')}`

const round3 = (x) => Math.round(x * 1000) / 1000
const truncate = (text, limit) => (text.length <= limit ? text : `${text.slice(0, limit - 1)}…`)

/**
 * Concept handles should be phrases, not single characters: a bigram such as
 * “迁移” or “对比度” is a far better graph node than “用”. Fall back to unigrams
 * only when a text has almost no multi-character tokens.
 */
// 2026-12: 概念噪声判据统一走 sdr.js 的 isJunkConcept（单一事实源）。
// 这里原先另有一套 NOISE_ASCII_OK/虚字表，与 isJunkConcept 互相矛盾
// （node/pwsh 在这边算正常概念、在孤儿清理里算垃圾）。中文虚字碎片规则已并入 isJunkConcept。
const isNoiseConcept = isJunkConcept

const selectConcepts = (encoder, text, limit = 8) => {
  const tokens = encoder.topTokens(text, limit * 3)
  // 2026-11-16：噪声词在抽取这一步就丢掉（原来全靠事后迁移，且会被巩固加回来）
  const picked = tokens.filter((token) => token.length >= 2 && !isNoiseConcept(token)).slice(0, limit)
  if (picked.length < Math.min(3, limit)) {
    for (const token of tokens) {
      if (picked.length >= limit) break
      if (!picked.includes(token) && !isNoiseConcept(token)) picked.push(token)
    }
  }
  return picked
}

// ---- 2026-12-20 merge helpers (CA-10) -------------------------------------
const cloneJson = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/**
 * Validate a persisted sparse code (idx/w parallel arrays). Returns null when the
 * shape or any number is invalid, so the caller can rebuild it from the text
 * instead of crashing the load or feeding NaN into the attractor.
 */
const hydrateCode = (raw, encoder) => {
  if (!raw || typeof raw !== 'object') return null
  const { idx, w } = raw
  if (!Array.isArray(idx) || !Array.isArray(w) || idx.length === 0 || idx.length !== w.length) return null
  const dimLimit = Number(encoder?.dim)
  const kLimit = Number(encoder?.k)
  if (Number.isFinite(kLimit) && kLimit > 0 && idx.length > kLimit) return null
  const outIdx = []
  const outW = []
  for (let i = 0; i < idx.length; i++) {
    const dim = Number(idx[i])
    const weight = Number(w[i])
    if (!Number.isFinite(dim) || !Number.isInteger(dim) || dim < 0) return null
    if (Number.isFinite(dimLimit) && dimLimit > 0 && dim >= dimLimit) return null
    if (!Number.isFinite(weight) || weight < 0) return null
    outIdx.push(dim)
    outW.push(weight)
  }
  return { idx: outIdx, w: outW, norm: 1, size: outIdx.length }
}

const DEFAULT_CONCEPT_NODE = (at) => ({
  strength: 0.35, count: 0, lastAt: at, gist: '', lessons: [], theta: 0.25, hot: 0, history: [], schema: false,
})

/**
 * Field-level merge of one concept node (local vs on disk). Used when two
 * processes both persisted concepts.json: strength/count/hot take the max,
 * lessons/history are unioned, gist/theta come from the newer lastAt side.
 * Deletions are NOT propagated across processes (merge is monotone).
 */
const mergeConceptNode = (local, disk, base) => {
  const a = local && typeof local === 'object' ? local : {}
  const b = disk && typeof disk === 'object' ? disk : {}
  const hasBase = base && typeof base === 'object'
  const newer = Number(b.lastAt ?? 0) > Number(a.lastAt ?? 0) ? b : a
  const merged = { ...a }
  // Direction-aware merge of levels that can decay (strength/hot). Without a base
  // this is the original monotone max; with a base, a one-sided change wins (so a
  // decay is not undone by an unchanged old value) and if both sides moved, both
  // up → max, both down → min, mixed → the more recently updated side.
  const mergeLevel = (key) => {
    const rawA = Number(a[key] ?? 0)
    const rawB = Number(b[key] ?? 0)
    const av = Number.isFinite(rawA) ? rawA : 0
    const bv = Number.isFinite(rawB) ? rawB : 0
    if (!hasBase) return Math.max(av, bv)
    const rawBase = Number(base[key] ?? 0)
    const baseV = Number.isFinite(rawBase) ? rawBase : 0
    const aChanged = av !== baseV
    const bChanged = bv !== baseV
    if (aChanged && !bChanged) return av
    if (!aChanged && bChanged) return bv
    if (!aChanged && !bChanged) return av
    if (av >= baseV && bv >= baseV) return Math.max(av, bv)
    if (av <= baseV && bv <= baseV) return Math.min(av, bv)
    return newer === a ? av : bv
  }
  merged.strength = clamp(mergeLevel('strength'))
  merged.count = Math.max(Number(a.count ?? 0), Number(b.count ?? 0))
  merged.lastAt = Math.max(Number(a.lastAt ?? 0), Number(b.lastAt ?? 0))
  merged.theta = Number.isFinite(Number(newer.theta)) ? Number(newer.theta) : Number(a.theta ?? 0.25)
  merged.hot = clamp(mergeLevel('hot'))
  merged.gist = (typeof newer.gist === 'string' && newer.gist) || a.gist || b.gist || ''
  const lessons = []
  for (const list of [newer.lessons, newer === a ? b.lessons : a.lessons]) {
    if (!Array.isArray(list)) continue
    for (const lesson of list) {
      if (typeof lesson === 'string' && lesson && !lessons.includes(lesson) && lessons.length < 5) lessons.push(lesson)
    }
  }
  merged.lessons = lessons
  const history = []
  const seen = new Set()
  for (const list of [a.history, b.history]) {
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue
      const key = `${entry.at}::${entry.gist}`
      if (seen.has(key)) continue
      seen.add(key)
      history.push({ at: entry.at, gist: entry.gist })
    }
  }
  history.sort((x, y) => (Number(x.at) || 0) - (Number(y.at) || 0))
  merged.history = history.slice(-20)
  merged.schema = a.schema === true || b.schema === true
  const other = newer === a ? b : a
  if (Number.isFinite(Number(newer.toneV ?? other.toneV)) || newer.toneN !== undefined || other.toneN !== undefined) {
    const toneV = newer.toneV ?? other.toneV
    const toneA = newer.toneA ?? other.toneA
    const toneN = newer.toneN ?? other.toneN
    if (toneV !== undefined) merged.toneV = toneV
    if (toneA !== undefined) merged.toneA = toneA
    if (toneN !== undefined) merged.toneN = toneN
  }
  return merged
}

/** Field-level merge of one skill rule (local vs on disk, optional last-synced base). */
const mergeSkill = (local, disk, base) => {
  const a = local && typeof local === 'object' ? local : {}
  const b = disk && typeof disk === 'object' ? disk : {}
  // "newer" = most recently USED (lastUsedAt), then created/touched (at).
  const aUsed = Number(a.lastUsedAt ?? 0)
  const bUsed = Number(b.lastUsedAt ?? 0)
  const newer = bUsed > aUsed || (bUsed === aUsed && Number(b.at ?? 0) > Number(a.at ?? 0)) ? b : a
  const merged = { ...a }
  for (const key of ['when', 'strong']) {
    const list = []
    for (const src of [a[key], b[key]]) {
      if (!Array.isArray(src)) continue
      for (const item of src) if (item != null && !list.includes(item)) list.push(item)
    }
    if (list.length > 0) merged[key] = list.slice(0, key === 'strong' ? 64 : 8)
  }
  // strength: never blindly Math.max — a failure deduction / decay must survive the merge.
  //   with a base: one-sided change wins; both changed → the more recently used side;
  //   without a base: the more recently used side.
  const strengthOf = (s) => {
    if (!s || typeof s !== 'object') return null
    const n = Number(s.strength)
    return Number.isFinite(n) ? n : null
  }
  const localS = strengthOf(a)
  const diskS = strengthOf(b)
  const baseS = strengthOf(base)
  let chosen
  if (baseS !== null && localS !== null && diskS !== null) {
    const localChanged = localS !== baseS
    const diskChanged = diskS !== baseS
    if (localChanged && !diskChanged) chosen = localS
    else if (!localChanged && diskChanged) chosen = diskS
    else if (localChanged && diskChanged) chosen = strengthOf(newer) ?? Math.min(localS, diskS)
    else chosen = localS
  } else {
    chosen = strengthOf(newer) ?? localS ?? diskS
  }
  merged.strength = clamp(chosen ?? 0.4, 0.05, 1)
  for (const key of ['uses', 'successes', 'failures']) {
    const av = Number(a[key] ?? 0)
    const bv = Number(b[key] ?? 0)
    if (av || bv) merged[key] = Math.max(av, bv)
  }
  for (const key of ['lastUsedAt', 'at']) {
    if (a[key] !== undefined || b[key] !== undefined) merged[key] = Math.max(Number(a[key] ?? 0), Number(b[key] ?? 0))
  }
  const statusA = a.status ?? 'approved'
  const statusB = b.status ?? 'approved'
  merged.status = statusA === 'pending' && statusB === 'pending' ? 'pending' : 'approved'
  if (newer.successRate !== undefined) merged.successRate = newer.successRate
  return merged
}

export class MemoryStore {
  constructor({ dir, encoder, maxEpisodes = 4000, baseLevelDecay = 0.5, attractor, now = Date.now() } = {}) {
    if (!dir) throw new Error('MemoryStore requires a directory')
    if (!encoder) throw new Error('MemoryStore requires an SdrEncoder')
    this.dir = dir
    this.encoder = encoder
    this.maxEpisodes = maxEpisodes
    this.baseLevelDecay = baseLevelDecay
    this.now = now
    // 2026-12-14：规则强化倍率，由 service 按 affect.learningRate 注入（0.85..1.15）。
    // 只缩放「成功让规则变强多少」；失败惩罚不缩放。
    this.skillLearnRate = 1
    // Phase 2.5 (C1): ids removed by prune() in this process must never be re-adopted from disk
    // by a later flush. Cleared after a successful compaction rewrite.
    this._prunedIds = new Set()
    this.episodes = []
    this.byId = new Map()
    this.conceptIndex = new Map()
    this.concepts = new Map()
    this.edges = new Map() // "a\u0001b" -> { w, count, at } (directed)
    this.adjacency = new Map() // concept -> Map<neighbor, weight> (directed)
    this.episodeLog = new JsonlLog(path.join(dir, 'episodes.jsonl'))
    // 派生层：文件不存在就是 null（删文件＝回滚），永不影响原件写入
    this.consolidated = loadConsolidated(dir)
    this.reviewLog = new JsonlLog(path.join(dir, 'reviews.jsonl'))
    this.receiptLog = new JsonlLog(path.join(dir, 'receipts.jsonl'))
    this.forgetLog = new JsonlLog(path.join(dir, 'forgot.jsonl'))
    const skillsRaw = readJson(path.join(dir, 'skills.json'), [])
    this.skills = Array.isArray(skillsRaw) ? skillsRaw : []
    // 2026-12: baseline of what is on disk right now (deep copy, taken BEFORE the
    // reject/extra/strong mutations below) for the three-way merge in _syncSkills.
    this._syncBase = {
      skills: Array.isArray(skillsRaw) ? cloneJson(skillsRaw) : [],
      concepts: undefined,
      edges: undefined,
    }
    // 2026-11-28：启动时剔除「被驳回的 pending」。
    // skills.json 里那 169 条是凝练自动造的统计描述（「“助手”相关经历 6 次」），不是规则；
    // 驳回名单在 skill_rejections.json。在加载时过滤，**文件里写回多少都不会再进内存**——
    // 这是 pitfalls「运行中的 store 文件不能直接改」那条的正解法（走"启动时读外部输入"）。
    // 回滚：删 skill_rejections.json，或把 id 从里面移除。
    try {
      const rejPath = path.join(dir, 'skill_rejections.json')
      if (fs.existsSync(rejPath)) {
        const rej = new Set(readJson(rejPath, []))
        const before = this.skills.length
        // Phase 2.5 (5): rejection beats BOTH pending and approved ids.
        this.skills = this.skills.filter((sk) => !rej.has(sk.id))
        if (before !== this.skills.length) {
          this._skillsPurged = before - this.skills.length // 日志用，不写盘
        }
      }
    } catch { /* 名单读不出来就不过滤，行为回到旧版 */ }
    // 2026-11-24 加（#29 规则层）：外部规则文件在启动时并入，按 do 去重、只增不删。
    // 为什么不在运行时改 skills.json：插件启动/保存时会按内存写回，运行中的手改会被覆盖
    // （01:27 写进去 30 条，01:29 重启后变回 114，mtime 就是证据）。
    // 规则文件不存在＝无事发生；删掉它＝回滚。
    try {
      const extraPath = path.join(dir, 'rules-extra.jsonl')
      if (fs.existsSync(extraPath)) {
        const have = new Set(this.skills.map((sk) => String(sk.do || '')))
        let added = 0
        for (const line of fs.readFileSync(extraPath, 'utf8').split('\n')) {
          if (!line.trim()) continue
          let r
          try { r = JSON.parse(line) } catch { continue }
          const doText = String(r.do || '').trim()
          if (!doText || have.has(doText)) continue
          this.skills.push({
            id: r.id || 'sk_extra_' + Date.now().toString(36) + '_' + added,
            when: Array.isArray(r.when) ? r.when : [],
            do: doText,
            strength: typeof r.strength === 'number' ? r.strength : 0.6,
            uses: 0,
            successRate: null,
            at: r.at || Date.now(),
            source: r.source || 'model',
            evidence: r.evidence || [],
          })
          have.add(doText)
          added++
        }
        if (added > 0) console.log('[cerebrum] 外部规则并入 %d 条（rules-extra.jsonl）', added)
      }
    } catch (error) {
      console.error('[cerebrum] 外部规则并入失败（不影响其余功能）：', error?.message ?? error)
    }
    // 2026-12-01：强触发词表（外部文件 rule-strong.json，启动时读；删文件=回滚）。
    // 为什么独立文件：skills.json 是内存副本、运行中手改会被写回；这个文件只在启动时读。
    // 作用：命中任一强词就播（1 个词够），其余仍要 ≥2 词。防漏报。
    try {
      const strongPath = path.join(dir, 'rule-strong.json')
      if (fs.existsSync(strongPath)) {
        const table = readJson(strongPath, {})
        let withStrong = 0
        for (const sk of this.skills) {
          const list = table[sk.id]
          if (Array.isArray(list) && list.length > 0) {
            sk.strong = list
            withStrong++
          }
        }
        if (withStrong > 0) console.log('[cerebrum] 强触发词并入 %d 条（rule-strong.json）', withStrong)
      }
    } catch (error) {
      console.error('[cerebrum] 强触发词读失败（不影响其余功能）：', error?.message ?? error)
    }
    this.dirty = false
    this.prevContext = null
    this.attractor = new AttractorMemory({ beta: attractor?.beta ?? 12, iterations: attractor?.iterations ?? 2, k: encoder.k })
    this.bm25 = new Bm25Index()
    this.transitions = new Map() // concept -> Map<nextConcept, count> (HTM temporal memory)
    this.lastConcepts = []
    this.stats = { encoded: 0, recalls: 0, consolidated: 0, pruned: 0, completions: 0, reconsolidations: 0, captures: 0, interferences: 0, forgotten: 0, receipts: this.receiptLog.items.length }
  }

  // ---- lifecycle -----------------------------------------------------------

  /** 2026-11-16 一次性清理：历史情节摘要里的 `→ 给出了回应 … → 给出了回应` 尾巴 */
  _migrateJunkSummaries() {
    // 幂等：不写标记文件——万一改了内存却没落盘，标记会让它永远修不回来（2026-11-16 修）
    const tail = /\s*→\s*(给出了回应|执行了操作)/g
    let n = 0
    for (const ep of this.episodes) {
      const before = String(ep.summary || '')
      // 2026-11-16：入口判据不能只认“→ 给出了回应”——也有“给出了回应（0 个工具调用）”这种没有箭头的
      if (!/给出了回应|执行了操作/.test(before)) continue
      tail.lastIndex = 0
      let after = before.replace(tail, '').replace(/\s*…\s*(?=→|$)/g, '').replace(/\s+/g, ' ').trim()
      // 多段合并后可能变成 "A … B"，保留前半段（后半段往往是同一件事的重复）
      // 2026-11-16：还有一种是 “给出了回应（0 个工具调用）” 整句占位，一并清掉
      after = after
        .replace(/给出了回应（\d+\s*个工具调用）/g, '')
        .replace(/^[\s…，、]+|[\s…，、]+$/g, '')
        .trim()
      const dots = after.split(' … ')
      if (dots.length > 1) after = dots[0].trim()
      if (after.length < 6) {
        // 太短就用它自己的正文兜底（正文里通常有真内容），不编造
        const t = String(ep.text || '')
          .replace(/^(用户|助手|工具)：/gm, ' ')
          .replace(/\s+/g, ' ')
          .trim()
        if (t.length >= 6) after = t.slice(0, 40)
      }
      if (after.length < 6) after = before.replace(tail, '').trim()
      // 实在提不出来就置空——宁可为空，也不留占位串（空摘要不会进提示词）
      if (after.length < 6) after = ''
      if (after !== before) {
        ep.summary = after.slice(0, 80)
        this._touch(ep)
        n++
      }
    }
    // 2026-11-16：垃圾技能（do 里就是占位串）一并扔掉——它们没有任何可用信息
    const beforeSkills = this.skills.length
    this.skills = this.skills.filter((sk) => !/给出了回应|执行了操作/.test(String(sk.do || '')))
    const dropped = beforeSkills - this.skills.length
    if (dropped > 0) {
      this.dirty = true
      n += dropped
    }
    if (n > 0) this.dirty = true
    return n
  }

  /** 2026-11-16：清概念噪声（加载时跑，幂等）。只看“又弱又像碎片”的，
   *  有 gist 或出现次数多的不动——那是“名字丑但有内容”。 */
  _migrateNoiseConcepts() {
    const noise = isNoiseConcept
    let removed = 0
    for (const [name, node] of [...this.concepts]) {
      if (node.schema) continue
      if ((node.gist || '').trim()) continue
      if ((node.count ?? 0) > 2) continue
      if (!noise(name)) continue
      this.concepts.delete(name)
      removed++
    }
    if (removed > 0) {
      for (const key of [...this.edges.keys()]) {
        const [a, b] = key.split('\u0001')
        // Phase 2.5 (C2): either endpoint missing → dangling edge, delete it.
        if (!this.concepts.has(a) || !this.concepts.has(b)) this.edges.delete(key)
      }
      this._rebuildAdjacency?.()
      this.dirty = true
    }
    return removed
  }

  load() {
    const concepts = readJson(path.join(this.dir, 'concepts.json'), {})
    const conceptsBase = {}
    for (const [name, value] of Object.entries(concepts ?? {})) {
      const node = {
        strength: clamp(Number(value?.strength ?? 0.5)),
        count: Number(value?.count ?? 1),
        lastAt: Number(value?.lastAt ?? Date.now()),
        gist: typeof value?.gist === 'string' ? value.gist : '',
        lessons: Array.isArray(value?.lessons) ? value.lessons.slice(0, 5) : [],
        theta: clamp(Number(value?.theta ?? 0.25)),
        hot: clamp(Number(value?.hot ?? 0)),
        history: Array.isArray(value?.history) ? value.history.slice(-20) : [],
        schema: value?.schema === true,
      }
      this.concepts.set(name, node)
      conceptsBase[name] = cloneJson(node)
    }
    // Baseline = what the disk file holds as loaded (normalized), taken BEFORE any
    // migration / orphan cleanup so local deletions and decay stay deletions.
    this._syncBase.concepts = conceptsBase
    const edges = readJson(path.join(this.dir, 'edges.json'), {})
    const edgesBase = {}
    for (const [key, value] of Object.entries(edges ?? {})) {
      const [a, b] = key.split('\u0001')
      if (!a || !b) continue
      const edge = { w: clamp(Number(value?.w ?? 0.2), 0, 1), count: Number(value?.count ?? 1), at: Number(value?.at ?? Date.now()) }
      this.edges.set(key, edge)
      edgesBase[key] = cloneJson(edge)
    }
    this._syncBase.edges = edgesBase
    this._migrateUndirectedEdges()
    this._rebuildAdjacency()

    // 2026-12-20：已遗忘（forgot.jsonl 有墓碑）的不再读回来；有残留就置 dirty，下次 flush 清盘。
    const forgotten = this._forgottenIds()
    const loaded = this.episodeLog.items.filter((raw) => !forgotten.has(String(raw?.id ?? '')))
    if (loaded.length !== this.episodeLog.items.length) this.dirty = true
    this.episodes = loaded.map((raw) => this._hydrate(raw)).filter(Boolean)
    // 2026-12-20 CA-13: keep the canonical chronological order after load (old
    // prune() used to leave pinned/high-scored tails out of order).
    this.episodes.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    this.byId = new Map(this.episodes.map((ep) => [ep.id, ep]))
    for (const ep of this.episodes) this.bm25.add(ep.id, ep.text)
    this._rebuildConceptIndex()
    this._replayReviews()
    // Rebuild the temporal-memory transitions from the chronological episode order.
    let prev = []
    for (const ep of this.episodes) {
      this.learnTransition(prev, ep.concepts)
      prev = ep.concepts
    }
    this.lastConcepts = this.episodes.at(-1)?.concepts ?? []
    const latest = this.episodes.at(-1)
    this.prevContext = latest?.context ?? latest?.code ?? null
    // 2026-11-16：先清概念噪声，再清摘要尾巴
    this._migrateNoiseConcepts()
    // 2026-11-16：清掉历史摘要里的垃圾尾巴（只做一次）
    this._migrateJunkSummaries()

    return this
  }

  /**
   * Reviews (retrieval practice, lapses, interference, capture) are append-only
   * events, not rewrites of the episode log: a recall at 2 a.m. must survive a
   * restart without rewriting 4000 episodes.
   */
  _replayReviews() {
    for (const record of this.reviewLog.items) {
      const ep = this.byId.get(record?.id)
      if (!ep) continue
      if (Number.isFinite(record.S)) {
        ep.stability = Math.max(0.25, Number(record.S))
        // keep strength consistent with the replayed stability (recall / suppression
        // change stability without rewriting the whole episode log).
        ep.strength = clamp(0.3 + 0.7 * Math.min(1, Math.log1p(ep.stability) / Math.log1p(365)))
      }
      if (Number.isFinite(record.D)) ep.difficulty = clamp(Number(record.D))
      if (Number.isFinite(record.last)) ep.lastReviewAt = Number(record.last)
      if (Number.isFinite(record.n)) ep.retrievals = Number(record.n)
      if (Number.isFinite(record.last) && !ep.accesses.includes(Number(record.last))) ep.accesses.push(Number(record.last))
      if (Number.isFinite(record.lapses)) ep.lapses = Number(record.lapses)
      if (record.schema === true) ep.schema = true
      if (record.tagged === true) ep.tagged = true
    }
  }

  _recordReview(ep, reason, now = Date.now()) {
    this.reviewLog.append({
      id: ep.id,
      at: now,
      S: round3(ep.stability),
      D: round3(ep.difficulty),
      last: ep.lastReviewAt,
      lapses: ep.lapses,
      n: ep.retrievals,
      ...(ep.schema ? { schema: true } : {}),
      ...(ep.tagged ? { tagged: true } : {}),
      reason,
    })
  }

  /** v1 stored one undirected key per pair; v2 reads it as a→b and adds b→a weaker. */
  _migrateUndirectedEdges() {
    let migrated = 0
    for (const [key, edge] of [...this.edges]) {
      const [a, b] = key.split('\u0001')
      const reverse = `${b}\u0001${a}`
      if (this.edges.has(reverse)) continue
      this.edges.set(reverse, { w: edge.w * 0.6, count: edge.count, at: edge.at })
      migrated++
    }
    if (migrated > 0) this.dirty = true
  }

  _hydrate(raw) {
    if (!raw || typeof raw.text !== 'string') return null
    const rev0 = Number.isFinite(Number(raw.rev)) ? Math.max(0, Math.floor(Number(raw.rev))) : 0
    // 2026-12: validate persisted codes (idx/w same length, finite/in-range); a
    // malformed code falls back to re-encoding the text instead of crashing or NaN.
    const code = hydrateCode(raw.code, this.encoder) ?? this.encoder.encode(raw.text)
    const context = hydrateCode(raw.context, this.encoder) ?? code
    const ep = {
      id: String(raw.id ?? nextId(Number(raw.at) || Date.now())),
      at: Number(raw.at) || Date.now(),
      sessionId: raw.sessionId ? String(raw.sessionId) : null,
      turn: Number.isFinite(raw.turn) ? raw.turn : null,
      segments: Array.isArray(raw.segments) ? raw.segments.map(Number) : [],
      kind: raw.kind === 'semantic' || raw.kind === 'explicit' ? raw.kind : 'episodic',
      text: raw.text,
      summary: typeof raw.summary === 'string' && raw.summary.length > 0 ? raw.summary : truncate(raw.text, 160),
      concepts: Array.isArray(raw.concepts) ? raw.concepts.filter((c) => typeof c === 'string').slice(0, 16) : [],
      tags: Array.isArray(raw.tags) ? raw.tags.filter((t) => typeof t === 'string').slice(0, 12) : [],
      affect: {
        v: clamp(Number(raw.affect?.v ?? 0), -1, 1),
        a: clamp(Number(raw.affect?.a ?? 0.3)),
        d: clamp(Number(raw.affect?.d ?? 0)),
      },
      importance: clamp(Number(raw.importance ?? 0.3)),
      salience: clamp(Number(raw.salience ?? 0.3)),
      strength: clamp(Number(raw.strength ?? 0.5)),
      accesses: Array.isArray(raw.accesses) && raw.accesses.length > 0 ? raw.accesses.map(Number).slice(-20) : [Number(raw.at) || Date.now()],
      retrievals: Number(raw.retrievals ?? 0),
      lastAccess: Number(raw.lastAccess ?? raw.at) || Date.now(),
      consolidated: raw.consolidated === true,
      source: typeof raw.source === 'string' ? raw.source : 'turn',
      links: Array.isArray(raw.links) ? raw.links.filter((id) => typeof id === 'string').slice(0, 8) : [],
      outcome: raw.outcome && typeof raw.outcome === 'object' ? { success: raw.outcome.success === true, errors: Number(raw.outcome.errors ?? 0) } : null,
      schema: raw.schema === true,
      replayCount: Number(raw.replayCount ?? 0),
      reconsolidations: Number(raw.reconsolidations ?? 0),
      stability: Number.isFinite(raw.stability)
        ? Math.max(0.25, Number(raw.stability))
        : initialStability({ importance: Number(raw.importance ?? 0.3), salience: Number(raw.salience ?? 0.3) }),
      // 2026-11-29 加：读回写入留档。旧记录没有 → undefined，不当它不存在（兼容旧数据）。
      s0: Number.isFinite(raw.s0) ? Number(raw.s0) : undefined,
      modsAtWrite: raw.modsAtWrite && typeof raw.modsAtWrite === 'object' ? raw.modsAtWrite : undefined,
      difficulty: clamp(Number(raw.difficulty ?? initialDifficulty({ importance: Number(raw.importance ?? 0.3) }))),
      vividness: clamp(Number(raw.vividness ?? raw.salience ?? 0.3)),
      lapses: Number(raw.lapses ?? 0),
      interferences: Number(raw.interferences ?? 0),
      lastReviewAt: Number(raw.lastReviewAt ?? raw.lastAccess ?? raw.at) || Date.now(),
      tagged: raw.tagged === true,
      resident: raw.resident === true,
      // 2026-12-20 CA-22: labile used to live only in memory (never serialized).
      labile: raw.labile === true,
      // 2026-12-20 CA-02: per-record revision for cross-process merge.
      // Old records have no rev/updatedAt → 0 (compatible).
      rev: rev0,
      updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
      _baseRev: rev0,
      rawSeqs: Array.isArray(raw.rawSeqs) ? raw.rawSeqs.map(Number).filter(Number.isFinite).slice(0, 8) : [],
      context,
      code,
    }
    // 2026-12-20 CA-02: snapshot of the copy we loaded/synced, used for the
    // three-way field merge in _adoptDiskEpisodes (not serialized to disk).
    ep._baseSnap = JSON.stringify(this._serialize(ep))
    return ep
  }

  _serialize(ep) {
    return {
      id: ep.id,
      at: ep.at,
      sessionId: ep.sessionId,
      turn: ep.turn,
      segments: ep.segments,
      kind: ep.kind,
      text: ep.text,
      summary: ep.summary,
      concepts: ep.concepts,
      tags: ep.tags,
      affect: ep.affect,
      importance: ep.importance,
      salience: ep.salience,
      strength: ep.strength,
      accesses: ep.accesses,
      retrievals: ep.retrievals,
      lastAccess: ep.lastAccess,
      consolidated: ep.consolidated,
      source: ep.source,
      links: ep.links,
      outcome: ep.outcome,
      schema: ep.schema,
      replayCount: ep.replayCount,
      reconsolidations: ep.reconsolidations,
      stability: round3(ep.stability),
      // 2026-11-29 加：写入留档。旧记录没有这两个字段，用条件 spread 不写 null，省体积。
      ...(ep.s0 != null ? { s0: round3(ep.s0) } : {}),
      ...(ep.modsAtWrite ? { modsAtWrite: ep.modsAtWrite } : {}),
      difficulty: round3(ep.difficulty),
      vividness: round3(ep.vividness),
      lapses: ep.lapses,
      interferences: ep.interferences,
      lastReviewAt: ep.lastReviewAt,
      tagged: ep.tagged,
      resident: ep.resident,
      labile: ep.labile === true,
      rev: Number(ep.rev) || 0,
      updatedAt: Number(ep.updatedAt) || 0,
      rawSeqs: ep.rawSeqs,
      context: { idx: ep.context.idx, w: ep.context.w.map((x) => round3(x)) },
      code: { idx: ep.code.idx, w: ep.code.w.map((x) => round3(x)) },
    }
  }

  _rebuildConceptIndex() {
    this.conceptIndex = new Map()
    for (const ep of this.episodes) {
      for (const concept of ep.concepts) {
        let bucket = this.conceptIndex.get(concept)
        if (!bucket) this.conceptIndex.set(concept, (bucket = new Set()))
        bucket.add(ep.id)
      }
    }
    // 2026-11-08 加：孤儿清理。删掉的记忆会在 concepts.json 里留下没人引用的节点
    // （实测 435 个概念里 151 个是孤儿，只剩噪音，且 cerebrum_consolidate 不清它们）。
    // 默认开启；设 CEREBRUM_PRUNE_ORPHANS=0 可关。
    // 保护：有 lessons 或 count>=5 的节点不删（它们可能承载了经验）。
    // 实测（ab_recall，44 条情节）：清 149 个孤儿前后 命中完全一样（top1 4/10 · top3 5/10）。
    if (process.env.CEREBRUM_PRUNE_ORPHANS !== '0' && this.concepts && this.concepts.size > 0) {
      // 2026-11-08 修：原来的保护规则是「有 lessons 或 count>=5 就不删」。
      // 但假概念（pwsh/node/2026-1）恰恰是**高频噪音**——count 反而很高
      // （实测 pwsh=19），于是被"保护"下来了，清完 episodes 后变成一堆孤儿。
      // 现在：命中假概念判据的，**不管 count 多少、有没有 lessons，一律删**。
      // 判据本身来自 sdr.js 的 isJunkConcept（**单一来源**：之前三份判据不一致，清了 47 还剩 11）。
      let removed = 0
      for (const [key, node] of [...this.concepts]) {
        // Phase 2.5 (C2): one shared judgment with _syncConcepts.
        if (this._isProtectedConcept(key, node)) continue
        this.concepts.delete(key)
        removed++
      }
      if (removed > 0) {
        this.dirty = true
        this.stats.pruned = (this.stats.pruned || 0) + removed
        // Phase 2.5 (C2): a removed concept must not leave dangling edges behind.
        let edgesRemoved = 0
        for (const key of [...this.edges.keys()]) {
          const [a, b] = key.split('\u0001')
          if (!this.concepts.has(a) || !this.concepts.has(b)) { this.edges.delete(key); edgesRemoved++ }
        }
        if (edgesRemoved > 0) this._rebuildAdjacency()
      }
      if (process.env.CEREBRUM_ORPHAN_LOG === '1') {
        // eslint-disable-next-line no-console
        console.error(`[cerebrum] 孤儿概念已清理 ${removed} 个，剩 ${this.concepts.size} 个`)
      }
    }
  }

  _rebuildAdjacency() {
    this.adjacency = new Map()
    for (const [key, edge] of this.edges) {
      const [a, b] = key.split('\u0001')
      if (!a || !b) continue
      if (!this.adjacency.has(a)) this.adjacency.set(a, new Map())
      this.adjacency.get(a).set(b, edge.w)
    }
  }

  /**
   * Phase 2.5 (C2): one shared judgment for "must this UNREFERENCED concept node survive?".
   * Kept: referenced by a live episode (conceptIndex), schema-backed, non-junk with lessons,
   * non-junk with count>=5. Everything else is a discardable orphan. Used by both
   * _rebuildConceptIndex (deleting) and _syncConcepts (not re-adopting from disk).
   */
  _isProtectedConcept(name, node) {
    if (this.conceptIndex.has(name)) return true
    if (node?.schema === true) return true
    if (isJunkConcept(name)) return false
    if (Array.isArray(node?.lessons) && node.lessons.length > 0) return true
    if ((node?.count ?? 0) >= 5) return true
    return false
  }

  /**
   * 把"别的进程写进磁盘、我还没见过"的情节并进来（2026-11-08）。
   *
   * 为什么要有：多个会话进程可以同时开，各自持一份内存副本，flush 时
   * 整份重写 episodes.jsonl —— 后写的会把先写的**悄悄盖掉**（不是报错，是丢数据）。
   * 所以重写之前先读盘，把不认识的 id 收进来。
   */
  /**
   * 2026-12-20：墓碑 id 集合（被明确遗忘的）。每次读盘，别的进程刚写的也认。
   * 来源三合一（CA-04）：forgot.json 原子镜像 + forgot.jsonl 完整行 + 坏行里还能抠出的 id。
   * 截断的末行不再让遗忘静默失效；读不出的行会告警（不静默）。
   */
  _forgottenIds() {
    const ids = new Set()
    try {
      const mirror = JSON.parse(fs.readFileSync(path.join(this.dir, 'forgot.json'), 'utf8'))
      const list = Array.isArray(mirror) ? mirror : (Array.isArray(mirror?.ids) ? mirror.ids : [])
      for (const id of list) if (id != null && String(id).length > 0) ids.add(String(id))
    } catch { /* no mirror yet */ }
    let raw = null
    try { raw = fs.readFileSync(path.join(this.dir, 'forgot.jsonl'), 'utf8') } catch { raw = null }
    if (raw !== null) {
      let bad = 0
      for (const line of raw.split('\n')) {
        const s = line.trim()
        if (!s) continue
        try {
          const rec = JSON.parse(s)
          if (rec && rec.id) ids.add(String(rec.id))
        } catch {
          bad++
          const m = /"id"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(s)
          if (m) {
            try { ids.add(String(JSON.parse(`"${m[1]}"`))) } catch { /* id itself was torn */ }
          }
        }
      }
      if (bad > 0) {
        this._forgetLogSkipped = bad
        try { console.error(`[memory] forgot.jsonl 有 ${bad} 行损坏：已从镜像/残缺行尽量恢复墓碑（不静默丢弃）`) } catch { /* ignore */ }
      } else {
        this._forgetLogSkipped = 0
      }
    }
    return ids
  }

  /**
   * 2026-12-20 CA-04: canonical tombstone write. Rewrites forgot.jsonl atomically
   * from valid rows + recovered ids (so a torn tail is repaired, never extended),
   * and refreshes the atomic mirror forgot.json.
   */
  _appendTombstone(record) {
    ensureDir(this.dir)
    const file = path.join(this.dir, 'forgot.jsonl')
    withFileLock(file, () => {
      const existing = readJsonl(file)
      const byId = new Map()
      for (const rec of existing) if (rec && rec.id) byId.set(String(rec.id), rec)
      // ids recovered from the mirror / torn lines stay tombstones even when their
      // row was unreadable: write them back as minimal records.
      for (const id of this._forgottenIds()) {
        if (!byId.has(id)) byId.set(id, { id, recovered: true, at: Date.now() })
      }
      byId.set(String(record.id), record)
      const rows = [...byId.values()]
      atomicWrite(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
      writeJson(path.join(this.dir, 'forgot.json'), { ids: rows.map((r) => String(r.id)), updatedAt: Date.now() })
      this.forgetLog.items = rows
    })
    return record
  }

  /** bump revision/updatedAt on a local edit (CA-02). */
  _touch(ep, at = Date.now()) {
    if (!ep) return ep
    ep.rev = (Number(ep.rev) || 0) + 1
    const t = Number(at)
    ep.updatedAt = Math.max(Number.isFinite(t) ? t : Date.now(), Number(ep.updatedAt) || 0, 0)
    return ep
  }

  _deriveConcepts(text) {
    return selectConcepts(this.encoder, text, 8)
      .map((c) => String(c).toLowerCase())
      .filter((c) => c.length > 1 || /[\p{Script=Han}]/u.test(c))
      .slice(0, 10)
  }

  /** Remove forgotten ids from every in-memory structure (CA-03 / CA-21). */
  _applyTombstones(forgotten) {
    if (!forgotten || forgotten.size === 0) return 0
    const before = this.episodes.length
    const gone = this.episodes.filter((ep) => forgotten.has(String(ep.id)))
    if (gone.length > 0) {
      this.episodes = this.episodes.filter((ep) => !forgotten.has(String(ep.id)))
      for (const ep of gone) {
        this.byId.delete(ep.id)
        this.bm25.remove(ep.id)
      }
      if (this.consolidated?.dropEpisodes) this.consolidated.dropEpisodes(gone.map((ep) => ep.id))
      this._rebuildConceptIndex() // note: may set dirty via orphan cleanup
      this.dirty = true
    }
    // dangling links in surviving episodes
    for (const ep of this.episodes) {
      if (!Array.isArray(ep.links) || ep.links.length === 0) continue
      if (!ep.links.some((id) => forgotten.has(String(id)))) continue
      ep.links = ep.links.filter((id) => !forgotten.has(String(id)))
      this._touch(ep)
    }
    if (gone.length > 0) {
      try { console.error(`[memory] 按墓碑从本进程内存清掉 ${gone.length} 条已忘情节（跨进程遗忘生效）`) } catch { /* ignore */ }
    }
    return before - this.episodes.length
  }

  /** Add one adopted episode to bm25 + conceptIndex + concept nodes (CA-11). */
  _indexAdoptedEpisode(ep) {
    this.bm25.add(ep.id, ep.text)
    for (const concept of ep.concepts ?? []) {
      let bucket = this.conceptIndex.get(concept)
      if (!bucket) this.conceptIndex.set(concept, (bucket = new Set()))
      bucket.add(ep.id)
      if (isNoiseConcept(concept)) continue
      const node = this.concepts.get(concept) ?? { ...DEFAULT_CONCEPT_NODE(ep.at), count: 0 }
      node.count += 1
      node.strength = clamp(Number(node.strength ?? 0.35) + 0.12 * (0.5 + (Number(ep.importance) || 0.3)))
      node.lastAt = Math.max(Number(node.lastAt) || 0, Number(ep.at) || 0)
      node.theta = bcmTheta(Number(node.theta ?? 0.25), clamp(0.35 + 0.5 * (Number(ep.importance) || 0.3) + 0.2 * (Number(ep.salience) || 0.3)), { tau: 20 })
      this.concepts.set(concept, node)
    }
  }

  /**
   * 2026-12-20 CA-02: three-way field merge of one episode.
   * base = the snapshot we loaded/synced (_baseSnap), local = in-memory copy,
   * disk = what another process wrote. A field changed only on one side takes
   * that side; a field changed on both sides (or arrays that diverged) takes the
   * newer updatedAt side (tie: disk). rev becomes max(local, disk)+1.
   */
  _mergeEpisodeVersions(localEp, diskEp) {
    let base = {}
    try { base = localEp._baseSnap ? JSON.parse(localEp._baseSnap) : {} } catch { base = {} }
    const L = this._serialize(localEp)
    const D = this._serialize(diskEp)
    const diskNewer = (Number(D.updatedAt) || 0) > (Number(L.updatedAt) || 0)
    const merged = { ...L }
    const keys = new Set([...Object.keys(L), ...Object.keys(D), ...Object.keys(base)])
    for (const key of keys) {
      if (key === 'rev' || key === 'updatedAt' || key === 'id' || key === 'at') continue
      const l = JSON.stringify(L[key] ?? null)
      const d = JSON.stringify(D[key] ?? null)
      const b = JSON.stringify(base[key] ?? null)
      if (l === d) { merged[key] = L[key]; continue }
      const lChanged = l !== b
      const dChanged = d !== b
      if (lChanged && !dChanged) merged[key] = L[key]
      else if (!lChanged && dChanged) merged[key] = D[key]
      else merged[key] = diskNewer ? D[key] : L[key]
    }
    merged.rev = Math.max(Number(L.rev) || 0, Number(D.rev) || 0) + 1
    merged.updatedAt = Math.max(Number(L.updatedAt) || 0, Number(D.updatedAt) || 0, Date.now())
    const out = this._hydrate(merged)
    if (!out) return null
    out._baseRev = Number(out.rev) || 0
    return out
  }

  /**
   * 把别的进程写进磁盘、我还没见过（或更新过）的情节并进来（2026-11-08；2026-12-20 重写）。
   *
   * CA-01: 全程在 withFileLock(episodes.jsonl) 里（重入；flush 已持锁时嵌套无碍）。
   * CA-02: 已有 id 按 rev/updatedAt 合并：磁盘版本较新 → 以磁盘为准。
   * CA-03: 墓碑先作用于本进程已加载的条目。
   * CA-11: 收养的条目同时补 bm25 / conceptIndex / concepts 节点。
   */
  _adoptDiskEpisodes() {
    const file = path.join(this.dir, 'episodes.jsonl')
    return withFileLock(file, () => {
      if (!fs.existsSync(file)) return 0
      let disk
      try {
        disk = readJsonl(file)
      } catch {
        return 0
      }
      const forgotten = this._forgottenIds()
      this._applyTombstones(forgotten)
      let adopted = 0
      let replaced = 0
      const seen = new Set()
      for (const raw of disk) {
        if (!raw || !raw.id) continue
        // duplicate lines: keep the first row for an id (never silent last-wins)
        const id = String(raw.id)
        if (seen.has(id)) continue
        seen.add(id)
        if (forgotten.has(id)) continue
        // Phase 2.5 (C1): pruned in this process → never re-adopt as an external write.
        if (this._prunedIds && this._prunedIds.has(id)) continue
        const ep = this.byId.get(id)
        if (!ep) {
          let fresh = null
          try { fresh = this._hydrate(raw) } catch { fresh = null }
          if (!fresh) continue
          fresh._baseRev = fresh.rev
          this.episodes.push(fresh)
          this.byId.set(fresh.id, fresh)
          this._indexAdoptedEpisode(fresh)
          adopted++
          continue
        }
        // ---- existing id: three-way merge (base vs local vs disk) ----
        const diskRev = Number.isFinite(Number(raw.rev)) ? Math.max(0, Math.floor(Number(raw.rev))) : 0
        const diskUpdatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0
        const localRev = Number(ep.rev) || 0
        const baseRev = Number(ep._baseRev) || 0
        const localModified = localRev > baseRev
        // fast path: untouched locally and the disk reports the same revision
        if (!localModified && diskRev === localRev && diskUpdatedAt === (Number(ep.updatedAt) || 0)) continue
        let fresh = null
        try { fresh = this._hydrate(raw) } catch { fresh = null }
        if (!fresh) continue
        const localJson = JSON.stringify(this._serialize(ep))
        const diskJson = JSON.stringify(this._serialize(fresh))
        let decision = null // 'disk' | 'merge' | null (local wins)
        if (diskJson === localJson) decision = null
        else if (!ep._baseSnap) decision = (diskRev > localRev || (diskRev === localRev && !localModified)) ? 'disk' : null
        else if (localJson === ep._baseSnap) decision = 'disk' // local untouched → disk
        else if (diskJson === ep._baseSnap) decision = null // disk untouched → local
        else decision = 'merge' // both changed → field-level merge
        if (!decision) continue
        let next = null
        if (decision === 'disk') {
          next = fresh
        } else {
          next = this._mergeEpisodeVersions(ep, fresh)
          if (!next) continue
          this.dirty = true // the merged version must be written back
        }
        next._baseRev = Number(next.rev) || 0
        const oldConcepts = Array.isArray(ep.concepts) ? ep.concepts.slice() : []
        const idx = this.episodes.indexOf(ep)
        if (idx >= 0) this.episodes[idx] = next
        this.byId.set(id, next)
        // re-attach derived indexes for the replaced record
        this.bm25.remove(id)
        this.bm25.add(id, next.text)
        for (const concept of oldConcepts) {
          const bucket = this.conceptIndex.get(concept)
          if (!bucket) continue
          bucket.delete(id)
          if (bucket.size === 0) this.conceptIndex.delete(concept)
        }
        for (const concept of next.concepts ?? []) {
          let bucket = this.conceptIndex.get(concept)
          if (!bucket) this.conceptIndex.set(concept, (bucket = new Set()))
          bucket.add(id)
          if (!this.concepts.has(concept) && !isNoiseConcept(concept)) this.concepts.set(concept, { ...DEFAULT_CONCEPT_NODE(next.at) })
        }
        replaced++
      }
      // Phase 2.5 (C1): the disk log is the authority on the surviving set. A local episode
      // missing from a non-empty disk log was removed/pruned by another process — drop it
      // locally instead of resurrecting it on the next rewrite.
      // 2026-12: a torn/bad line no longer switches eviction sync off completely. A bad line
      // whose id is recoverable only exempts that id; bad lines without a recoverable id can
      // hide at most `unknownBad` local traces (keep the newest, most likely a torn tail).
      let droppedMissing = 0
      if (disk.length > 0) {
        const missing = this.episodes.filter((ep) => !seen.has(ep.id))
        if (missing.length > 0) {
          const badLines = Array.isArray(disk.badLines) ? disk.badLines : []
          const badIds = new Set()
          let unknownBad = 0
          for (const line of badLines) {
            const m = /"id"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(line)
            if (!m) { unknownBad++; continue }
            try { badIds.add(String(JSON.parse(`"${m[1]}"`))) } catch { unknownBad++ }
          }
          const keep = new Set(missing.filter((ep) => badIds.has(ep.id)).map((ep) => ep.id))
          if (unknownBad > 0) {
            const undecided = missing
              .filter((ep) => !keep.has(ep.id))
              .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
              .slice(0, unknownBad)
            for (const ep of undecided) keep.add(ep.id)
          }
          const dropped = missing.filter((ep) => !keep.has(ep.id))
          droppedMissing = dropped.length
          if (droppedMissing > 0) {
            const gone = new Set(dropped.map((ep) => ep.id))
            this.episodes = this.episodes.filter((ep) => !gone.has(ep.id))
            this.byId = new Map(this.episodes.map((ep) => [ep.id, ep]))
            this.bm25 = new Bm25Index()
            for (const ep of this.episodes) this.bm25.add(ep.id, ep.text)
            this._rebuildConceptIndex()
            this.dirty = true
            console.error(`[memory] 同步磁盘：移除 ${droppedMissing} 条本地多出的情节（已被其他进程/上次压缩淘汰）`)
          }
        }
      }
      if (adopted > 0) {
        this.episodes.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
      }
      if (adopted > 0 || replaced > 0 || droppedMissing > 0) {
        this.episodeLog.items = this.episodes.map((ep) => this._serialize(ep))
        if (replaced > 0) console.error(`[memory] 合并磁盘较新版本 ${replaced} 条；收养新情节 ${adopted} 条（没丢）`)
        else if (adopted > 0) console.error(`[memory] 合并了 ${adopted} 条其他会话写入的情节（没丢）`)
      }
      return adopted
    })
  }

  /** write episodes + merge metadata under per-file locks (CA-01/02/10). */
  flush() {
    ensureDir(this.dir)
    const episodeFile = path.join(this.dir, 'episodes.jsonl')
    withFileLock(episodeFile, () => {
      // 1) tombstones from any process apply to what we already hold (CA-03)
      this._applyTombstones(this._forgottenIds())
      // 2) merge what others wrote: new ids + newer revisions (CA-02/11)
      this._adoptDiskEpisodes()
      // 2b) Phase 2.5 (C1): capacity prune runs INSIDE the same lock, after adopting other
      //     processes' writes. Everything pruned here is removed by the rewrite below and
      //     cannot be re-adopted later (the disk log itself is compacted).
      //     Threshold stays the original 1.2×max (hysteresis: compact to 0.9×max minus pinned
      //     once 1.2×max is exceeded). Existing 4220-episode / max=4000 stores are below
      //     4800, so they are NOT mass-pruned on the first flush after this fix.
      if (this.episodes.length > this.maxEpisodes * 1.2) this.prune(Date.now())
      // 3) only rewrite when we have local changes; dirty stays true on failure
      if (this.dirty) {
        const rows = this.episodes.map((ep) => this._serialize(ep))
        const text = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '')
        // write .tmp → keep a fixed-name .prev backup (overwritten each time, never unbounded) → atomic rename
        const tmp = `${episodeFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
        try {
          fs.writeFileSync(tmp, text, 'utf8')
          try { fs.copyFileSync(episodeFile, `${episodeFile}.prev`) } catch { /* first write: no previous log */ }
          fs.renameSync(tmp, episodeFile)
        } catch (error) {
          try { fs.unlinkSync(tmp) } catch { /* ignore */ }
          throw error
        }
        this.episodeLog.items = rows.slice()
        for (const ep of this.episodes) {
          ep._baseRev = Number(ep.rev) || 0
          ep._baseSnap = JSON.stringify(this._serialize(ep))
        }
        this.dirty = false
        this._prunedIds.clear()
      } else {
        this.episodeLog.items = this.episodes.map((ep) => this._serialize(ep))
      }
    })
    // metadata files: each under its own lock; a corrupt file is refused (ECORRUPT)
    // but must not stop the other files from being saved.
    this._flushSection('concepts.json', () => this._syncConcepts())
    this._flushSection('edges.json', () => this._syncEdges())
    this._flushSection('skills.json', () => this._syncSkills())
    this._compactReviews()
  }

  _flushSection(label, fn) {
    try {
      fn()
    } catch (error) {
      if (error?.code === 'ECORRUPT') {
        console.error(`[memory] ${label} 损坏：跳过写回（原文件与 .corrupt-* 备份保留，先手动修复）`)
        return
      }
      throw error
    }
  }

  /** concepts.json: read-merge-write under its lock (CA-10). */
  _syncConcepts() {
    const file = path.join(this.dir, 'concepts.json')
    withFileLock(file, () => {
      const baseRaw = this._syncBase?.concepts
      const diskExists = fs.existsSync(file)
      const onDisk = readJson(file, {})
      const disk = onDisk && typeof onDisk === 'object' && !Array.isArray(onDisk) ? onDisk : {}
      // Fast path: nothing on disk changed since our last sync/load → our in-memory
      // state is authoritative. This is what lets consolidation's decay (hot *= 0.5)
      // and orphan pruning survive the flush instead of being undone by stale disk values.
      const externallyChanged = diskExists && (baseRaw === undefined || !sameJson(disk, baseRaw))
      if (externallyChanged) {
        for (const [name, rawNode] of Object.entries(disk)) {
          if (!rawNode || typeof rawNode !== 'object') continue
          const local = this.concepts.get(name)
          const baseNode = baseRaw && typeof baseRaw === 'object' ? baseRaw[name] : undefined
          if (!local) {
            // Local deliberately dropped it while the disk copy is unchanged → keep the deletion.
            if (baseNode !== undefined && sameJson(rawNode, baseNode)) continue
            // 2026-11-16：别把刚清掉的噪声又从磁盘收回来
            if (isNoiseConcept(name)) continue
            // Phase 2.5 (C2): never re-adopt a discardable orphan node from disk (same rule
            // _rebuildConceptIndex deletes with). Without this, every flush resurrected the
            // concepts that forget()/load-time orphan cleanup had just removed.
            if (!this._isProtectedConcept(name, rawNode)) continue
            this.concepts.set(name, rawNode)
            continue
          }
          if (baseNode !== undefined && sameJson(rawNode, baseNode)) continue // disk unchanged → local (decayed) wins
          if (baseNode !== undefined && sameJson(local, baseNode)) {
            // local untouched → take the external update
            this.concepts.set(name, rawNode)
            continue
          }
          if (baseNode !== undefined) this.concepts.set(name, mergeConceptNode(local, rawNode, baseNode))
          else this.concepts.set(name, mergeConceptNode(local, rawNode))
        }
      }
      const out = {}
      for (const [name, node] of this.concepts) out[name] = node
      writeJson(file, out)
      this._syncBase.concepts = cloneJson(out)
    })
  }

  /** edges.json: union with max(w)/max(count)/max(at) under its lock (CA-10). */
  _syncEdges() {
    const file = path.join(this.dir, 'edges.json')
    withFileLock(file, () => {
      const baseRaw = this._syncBase?.edges
      const diskExists = fs.existsSync(file)
      const onDisk = readJson(file, {})
      const disk = onDisk && typeof onDisk === 'object' && !Array.isArray(onDisk) ? onDisk : {}
      // 2026-12: three-way merge. Without it, monotone max() undid consolidation's
      // synaptic scaling / sleep downscale (w *= 0.94) / weak-edge pruning on every flush.
      const externallyChanged = diskExists && (baseRaw === undefined || !sameJson(disk, baseRaw))
      const valid = (a, b) => this.concepts.has(a) && this.concepts.has(b)
      if (externallyChanged) {
        for (const [key, rawEdge] of Object.entries(disk)) {
          if (!rawEdge || typeof rawEdge !== 'object') continue
          const [a, b] = key.split('\u0001')
          if (!a || !b) continue
          // Phase 2.5 (C2): never re-adopt an edge whose concept no longer exists.
          if (!valid(a, b)) continue
          const baseEdge = baseRaw && typeof baseRaw === 'object' ? baseRaw[key] : undefined
          const local = this.edges.get(key)
          const diskW = clamp(Number(rawEdge.w ?? 0.2), 0, 1)
          const diskCount = Number(rawEdge.count ?? 1)
          const diskAt = Number(rawEdge.at ?? Date.now())
          if (!local) {
            // Local has no edge: either it was never here, or it was deleted/decayed away locally.
            if (baseEdge === undefined) {
              this.edges.set(key, { w: diskW, count: diskCount, at: diskAt })
            } else if (!sameJson(rawEdge, baseEdge)) {
              // Disk changed since base → the external (re)write is newer than the local deletion.
              this.edges.set(key, { w: diskW, count: diskCount, at: diskAt })
            }
            // else: disk still holds the old value we deleted → keep the local deletion
            continue
          }
          if (baseEdge === undefined) {
            // No base for this key: conservative monotone union (old behavior).
            local.w = clamp(Math.max(Number(local.w ?? 0), diskW), 0, 1)
            local.count = Math.max(Number(local.count ?? 0), diskCount)
            local.at = Math.max(Number(local.at ?? 0), diskAt)
            continue
          }
          if (sameJson(rawEdge, baseEdge)) continue // disk unchanged → local (decayed) wins
          const baseW = clamp(Number(baseEdge.w ?? 0), 0, 1)
          const localW = clamp(Number(local.w ?? 0), 0, 1)
          // w: one-sided change wins; both strengthening → max; any decay involved → min.
          if (localW === baseW) local.w = diskW
          else if (diskW !== baseW) local.w = (localW >= baseW && diskW >= baseW) ? Math.max(localW, diskW) : Math.min(localW, diskW)
          local.count = Math.max(Number(local.count ?? 0), Number(baseEdge.count ?? 0), diskCount)
          local.at = Math.max(Number(local.at ?? 0), diskAt)
        }
      }
      // Phase 2.5 (C2): drop local edges with either endpoint concept missing.
      for (const key of [...this.edges.keys()]) {
        const [a, b] = key.split('\u0001')
        if (!valid(a, b)) this.edges.delete(key)
      }
      this._rebuildAdjacency()
      const out = {}
      for (const [key, edge] of this.edges) out[key] = edge
      writeJson(file, out)
      this._syncBase.edges = cloneJson(out)
    })
  }

  _rejectedSkillIds() {
    const f = path.join(this.dir, 'skill_rejections.json')
    try {
      if (!fs.existsSync(f)) return new Set()
      const list = readJson(f, [])
      return new Set(Array.isArray(list) ? list.map(String) : [])
    } catch { return new Set() }
  }

  /** skills.json: union by id/do with field-level merge under its lock (CA-10). */
  _syncSkills() {
    const file = path.join(this.dir, 'skills.json')
    withFileLock(file, () => {
      const baseRaw = this._syncBase?.skills
      const diskExists = fs.existsSync(file)
      const diskRaw = readJson(file, [])
      const disk = Array.isArray(diskRaw) ? diskRaw : []
      const rejected = this._rejectedSkillIds()
      const keyOf = (skill) => String(skill?.id ?? `do:${skill?.do ?? ''}`)
      // Phase 2.5 (5): rejection beats approved too. Active memory never holds a rejected id.
      // Disk rows are kept as the recovery source: remove the id from skill_rejections.json
      // and the next load restores the rule (pending still additionally needs its approval).
      const active = this.skills.filter((skill) => skill && typeof skill === 'object' && !rejected.has(skill.id))
      const baseByKey = new Map()
      if (Array.isArray(baseRaw)) {
        for (const skill of baseRaw) if (skill && typeof skill === 'object') baseByKey.set(keyOf(skill), skill)
      }
      // Disk unchanged since our last sync → local memory (with failure deductions,
      // extra rules, ...) is authoritative; only a real external write goes through merge.
      const externallyChanged = diskExists && (baseRaw === undefined || !sameJson(disk, baseRaw))
      const merged = new Map()
      for (const skill of active) merged.set(keyOf(skill), skill)
      if (externallyChanged) {
        for (const skill of disk) {
          if (!skill || typeof skill !== 'object') continue
          const key = keyOf(skill)
          const local = merged.get(key)
          if (!local) merged.set(key, skill)
          else merged.set(key, mergeSkill(local, skill, baseByKey.get(key)))
        }
      } else {
        // Disk unchanged → local memory is authoritative, but rows rejected by the
        // owner stay on disk as the recovery source (deleting the id from
        // skill_rejections.json restores them on next load).
        for (const skill of disk) {
          if (!skill || typeof skill !== 'object') continue
          const key = keyOf(skill)
          if (rejected.has(skill.id) && !merged.has(key)) merged.set(key, skill)
        }
      }
      let out = [...merged.values()]
      if (out.length > 200) out = out.slice(out.length - 200)
      // 2026-12: keep the MERGED result. `this.skills = active` threw it away, so a rule
      // another process added vanished from memory (and the next flush could drop it).
      // Rejected ids stay on disk as the recovery source but never in active memory.
      this.skills = out.filter((skill) => !rejected.has(skill.id))
      writeJson(file, out)
      this._syncBase.skills = cloneJson(out)
    })
  }

  /** review log: compact once it dwarfs the episode count; always strip tombstoned ids (CA-10/21). */
  _compactReviews() {
    const file = this.reviewLog.file
    withFileLock(file, () => {
      const items = readJsonl(file)
      const forgotten = this._forgottenIds()
      let next = items
      let changed = false
      if (forgotten.size > 0) {
        const kept = next.filter((r) => !forgotten.has(String(r?.id ?? '')))
        if (kept.length !== next.length) { next = kept; changed = true }
      }
      if (next.length > Math.max(2000, this.episodes.length * 4)) {
        const latest = new Map()
        for (const record of next) if (record?.id) latest.set(record.id, record)
        next = [...latest.values()]
        changed = true
      }
      if (changed) atomicWrite(file, next.map((r) => JSON.stringify(r)).join('\n') + (next.length > 0 ? '\n' : ''))
      this.reviewLog.items = next
    })
  }

  // ---- encoding ------------------------------------------------------------

  /**
   * @param {object} input
   * @param {import('./sdr.js').Code} [input.contextCode] session-level TCM context
   */
  encodeEpisode(input) {
    const at = Number(input.at) || Date.now()
    const text = truncate(String(input.text ?? '').trim(), 4000)
    if (text.length === 0) throw new Error('cannot encode an empty episode')
    const concepts = (input.concepts?.length ? input.concepts : selectConcepts(this.encoder, text, 8))
      .map((c) => String(c).toLowerCase())
      .filter((c) => c.length > 1 || /[\p{Script=Han}]/u.test(c))
      .slice(0, 10)

    const code = this.encoder.encode(text)
    const context = input.contextCode?.size > 0 ? input.contextCode : updateContext(this.prevContext, code, { k: this.encoder.k })
    const summary = truncate(String(input.summary ?? '').trim() || text, 240)
    const importance = clamp(Number(input.importance ?? 0.3))
    const salience = clamp(Number(input.salience ?? 0.3))
    const strength = clamp(0.35 + 0.35 * salience + 0.3 * importance, 0.1, 1)
    const episodeAffect = { v: clamp(Number(input.affect?.v ?? 0), -1, 1), a: clamp(Number(input.affect?.a ?? 0.3)), d: clamp(Number(input.affect?.d ?? 0)) }

    // 2026-11-29 加：把「写下那一刻」的稳定性和当时的六个调质一起留档。
    //
    // 为什么：`stability` 这个字段会被后续复习、schema 升格、lapse 反复改写，
    // 变成「编码值 + 之后所有加工」的混合量 —— 2026-11-29 实测：连**没被加工过的**记录，
    // 用现公式重算也只有 12.9% 对得上。于是任何「调质影响记忆吗」的问题都算不清
    // （ACh 那次测量就差点被一个符号会翻转的相关系数带偏方向）。
    //
    // `s0` = 写入那一刻 initialStability 的原值，之后永不再改。
    // `modsAtWrite` = 当时的 da/ser/ne/ach/ot/end（由 service.js 传入；手动 remember 时可能没有）。
    // 没值的字段不写进去，省体积（旧记录读出来就是 undefined，兼容）。
    const modsAtWrite = (() => {
      const src = input.mods
      if (!src || typeof src !== 'object') return null
      const out = {}
      for (const k of ['da', 'ser', 'ne', 'ach', 'ot', 'end']) {
        const v = Number(src[k])
        if (Number.isFinite(v)) out[k] = round3(v)
      }
      return Object.keys(out).length ? out : null
    })()
    const s0 = initialStability({ importance, salience, affect: Math.abs(episodeAffect.v) })

    const episode = {
      id: nextId(at),
      at,
      sessionId: input.sessionId ? String(input.sessionId) : null,
      turn: Number.isFinite(input.turn) ? input.turn : null,
      segments: Array.isArray(input.segments) ? input.segments.map(Number) : [],
      kind: input.kind === 'semantic' || input.kind === 'explicit' ? input.kind : 'episodic',
      text,
      summary,
      concepts,
      tags: Array.isArray(input.tags) ? input.tags.slice(0, 12).map(String) : [],
      affect: episodeAffect,
      importance,
      salience,
      strength,
      accesses: [at],
      retrievals: 0,
      lastAccess: at,
      consolidated: false,
      source: typeof input.source === 'string' ? input.source : 'turn',
      links: [],
      outcome: input.outcome && typeof input.outcome === 'object' ? { success: input.outcome.success === true, errors: Number(input.outcome.errors ?? 0) } : null,
      schema: false,
      replayCount: 0,
      reconsolidations: 0,
      stability: s0,
      // 2026-11-29 加：这两个是"写下那一刻"的留档，之后不再改（见上面 s0 的注释）
      s0: round3(s0),
      ...(modsAtWrite ? { modsAtWrite } : {}),
      difficulty: initialDifficulty({ importance, errors: Number(input.outcome?.errors ?? 0) }),
      vividness: clamp(0.25 + 0.45 * salience + 0.3 * episodeAffect.a + 0.2 * Number(input.surprise ?? 0)),
      lapses: 0,
      interferences: 0,
      lastReviewAt: at,
      tagged: false,
      resident: input.resident === true,
      labile: false,
      // 2026-12-20 CA-02: first revision of a new record.
      rev: 1,
      updatedAt: Date.now(),
      rawSeqs: Array.isArray(input.rawSeqs) ? input.rawSeqs.map(Number).filter(Number.isFinite).slice(0, 8) : [],
      context,
      code,
    }

    // Episodic associations: link the most similar existing episodes (pattern completion path).
    const recent = this.episodes.slice(-80)
    const similar = recent
      .map((ep) => ({ ep, sim: this.encoder.similarity(code, ep.code) }))
      .filter(({ sim }) => sim > 0.35)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, 3)
    episode.links = similar.map(({ ep }) => ep.id)

    // 2026-12-20 CA-01: durable append first (inside the file lock); if it
    // throws (e.g. lock timeout) nothing in memory has changed yet.
    this.episodeLog.append(this._serialize(episode))
    episode._baseRev = Number(episode.rev) || 0
    episode._baseSnap = JSON.stringify(this._serialize(episode))
    this.episodes.push(episode)
    this.byId.set(episode.id, episode)
    this.bm25.add(episode.id, text)

    // Interference and behavioral tagging both act on *other* traces, so they run
    // after this one is durable.
    this._applyInterference(episode, similar, at)
    this._captureTagged(episode, at)

    // Ordered co-activation: early→late is potentiated more than late→early.
    const post = clamp(0.35 + 0.5 * importance + 0.2 * salience)
    const eta = 0.06 + 0.1 * importance

    for (const concept of concepts) {
      let bucket = this.conceptIndex.get(concept)
      if (!bucket) this.conceptIndex.set(concept, (bucket = new Set()))
      bucket.add(episode.id)
      const node = this.concepts.get(concept) ?? { strength: 0.35, count: 0, lastAt: at, gist: '', lessons: [], theta: 0.25, hot: 0, history: [], schema: false }
      node.count += 1
      node.strength = clamp(node.strength + 0.12 * (0.5 + importance))
      node.lastAt = at
      // BCM sliding threshold: tracks the squared postsynaptic activity (τ_θ ≈ 20 events).
      node.theta = bcmTheta(node.theta, post, { tau: 20 })
      if (!isNoiseConcept(concept)) this.concepts.set(concept, node)
    }

    for (let i = 0; i < concepts.length; i++) {
      for (let j = i + 1; j < concepts.length; j++) {
        const distance = j - i
        const gain = Math.exp(-(distance - 1) / 4)
        this._strengthenEdge(concepts[i], concepts[j], eta * gain, at, post)
        this._strengthenEdge(concepts[j], concepts[i], eta * gain * 0.35, at, post)
      }
    }

    // STDP across consecutive episodes. The signed interval matters: a later
    // episode after an earlier one potentiates, an out-of-order pair depresses.
    const previous = this.episodes.at(-2)
    if (previous) {
      const dtMinutes = (at - previous.at) / 60e3
      const delta = stdpDelta(dtMinutes, { aPlus: 0.1, aMinus: 0.04, tauMinutes: 45 })
      if (Math.abs(delta) > 0.005) {
        for (const a of previous.concepts.slice(0, 2)) {
          for (const b of concepts.slice(0, 2)) {
            if (a === b) continue
            if (delta > 0) this._strengthenEdge(a, b, delta, at, post)
            else this._weakenEdge(a, b, -delta)
          }
        }
      }
    }

    this.prevContext = context
    this.stats.encoded++
    // Phase 2.5 (C1): capacity prune moved into flush() (inside the episodes-file lock, after
    // _adoptDiskEpisodes) so the compacted log is rewritten in the same critical section.
    return episode
  }

  _strengthenEdge(a, b, eta, at, postActivity = 0.5) {
    if (!a || !b || a === b) return
    const key = `${a}\u0001${b}`
    const edge = this.edges.get(key) ?? { w: 0.03, count: 0, at }
    const node = this.concepts.get(a)
    const theta = node?.theta ?? 0.25
    // One combined BCM+Hebb rule: the BCM term decides the sign, (1 − w) bounds growth.
    const drive = postActivity * (postActivity - theta) + 0.12
    const delta = eta * drive * (1 - edge.w)
    edge.w = clamp(edge.w + delta, 0, 1)
    edge.count += 1
    edge.at = at
    this.edges.set(key, edge)
    if (!this.adjacency.has(a)) this.adjacency.set(a, new Map())
    this.adjacency.get(a).set(b, edge.w)
  }

  _weakenEdge(a, b, amount) {
    const key = `${a}\u0001${b}`
    const edge = this.edges.get(key)
    if (!edge) return
    edge.w = clamp(edge.w - amount, 0, 1)
    if (edge.w < 0.015) {
      this.edges.delete(key)
      this.adjacency.get(a)?.delete(b)
    } else {
      this.adjacency.get(a)?.set(b, edge.w)
    }
  }

  /**
   * ECAN-style attention economy: a concept used as a cue gains short-term
   * importance (STI); sleep decays it ("rent"). This is priming: recently
   * relevant concepts re-activate faster than their long-run strength would suggest.
   */
  /** HTM temporal memory: learn that `prev` concepts tend to precede `cur` concepts. */
  learnTransition(prev, cur, { maxPre = 5, maxPost = 5 } = {}) {
    const pre = (prev ?? []).slice(0, maxPre)
    const post = (cur ?? []).slice(0, maxPost)
    if (pre.length === 0 || post.length === 0) return
    for (const a of pre) {
      let row = this.transitions.get(a)
      if (!row) {
        row = new Map()
        this.transitions.set(a, row)
      }
      for (const b of post) {
        if (a === b) continue
        row.set(b, (row.get(b) ?? 0) + 1)
      }
    }
  }

  /** Predict the next concept set from a context, ranked by transition weight.
   *  A concept predicts its own persistence too: a running topic keeps its concepts active. */
  predictNext(context, { limit = 16, topPer = 4 } = {}) {
    const out = new Map()
    for (const a of context ?? []) {
      out.set(a, (out.get(a) ?? 0) + 1) // self-persistence
      const row = this.transitions.get(a)
      if (!row) continue
      const sorted = [...row.entries()].sort((x, y) => y[1] - x[1]).slice(0, topPer)
      for (const [b, w] of sorted) out.set(b, (out.get(b) ?? 0) + w)
    }
    return [...out.entries()].sort((x, y) => y[1] - x[1]).slice(0, limit).map(([b]) => b)
  }

  /** Human-readable concept handles for a text (same tokens the episodes use). */
  conceptsOf(text, limit = 6) {
    return selectConcepts(this.encoder, text, limit)
  }

  _hot(concept) {
    const node = this.concepts.get(concept)
    if (!node) return
    node.hot = clamp((node.hot ?? 0) + 0.3)
  }

  // ---- recall --------------------------------------------------------------

  /** ACT-R base-level activation: ln(sum (now - t_j)^-d). */
  baseLevel(ep, now) {
    let sum = 0
    for (const t of ep.accesses) {
      const age = Math.max((now - t) / 1000, 1)
      sum += Math.pow(age, -this.baseLevelDecay)
    }
    if (sum <= 0) return -6
    return Math.log(sum)
  }

  /**
   * Directed spreading activation with the ACT-R fan correction. Forward edges
   * carry the full weight; backward edges are learned weaker and decay faster.
   */
  spread(seeds, { steps = 3, decayFactor = 0.55, threshold = 0.02 } = {}) {
    let activation = new Map(seeds)
    for (let step = 0; step < steps; step++) {
      const next = new Map(activation)
      for (const [concept, value] of activation) {
        if (value < threshold) continue
        const neighbors = this.adjacency.get(concept)
        if (!neighbors || neighbors.size === 0) continue
        const gain = fanGain(neighbors.size)
        for (const [neighbor, weight] of neighbors) {
          const delta = value * weight * decayFactor * gain
          if (delta < threshold) continue
          next.set(neighbor, Math.max(next.get(neighbor) ?? 0, delta))
        }
      }
      activation = next
    }
    let max = 0
    for (const value of activation.values()) max = Math.max(max, value)
    if (max <= 0) return new Map()
    return new Map([...activation].map(([k, v]) => [k, clamp(v / max)]))
  }

  /**
   * Cue-driven recall with attractor completion and temporal-context matching.
   * @param {string} query
   * @param {object} [options]
   * @param {number} [options.k]
   * @param {number} [options.now]
   * @param {number} [options.moodValence]
   * @param {number} [options.moodBias]
   * @param {string[]} [options.kinds]
   * @param {boolean} [options.reinforce]
   * @param {import('./sdr.js').Code} [options.contextCode]
   */
  recall(query, options = {}) {
    const now = Number(options.now) || Date.now()
    // 2026-12-20 CA-17: an explicit k=0 means "no results" (was eaten by `|| 5`).
    const kNum = Number(options.k)
    const hasK = options.k !== undefined && options.k !== null && options.k !== '' && Number.isFinite(kNum)
    const k = hasK ? Math.max(0, Math.floor(kNum)) : 5
    const queryText = String(query ?? '').slice(0, 2000)
    const moodValence = Number(options.moodValence ?? 0)
    const moodBias = clamp(Number(options.moodBias ?? 0.18))
    const kinds = Array.isArray(options.kinds) && options.kinds.length > 0 ? new Set(options.kinds) : null
    if (k <= 0) return []
    if (this.episodes.length === 0) return []

    // 2026-12-20 CA-23: a casual query must not rewrite memory — that includes
    // concept `hot`. Decide the guard BEFORE _hot; non-casual behaviour is
    // unchanged (seeds still see the bumped hot, exactly as before).
    const casualQuery = process.env.CEREBRUM_CASUAL_GUARD !== '0' && isCasualQuery(queryText)
    const cue = this.encoder.encode(queryText)
    const cueConcepts = selectConcepts(this.encoder, queryText, 8)
    const seeds = new Map()
    for (const concept of cueConcepts) {
      const node = this.concepts.get(concept)
      if (!casualQuery) this._hot(concept)
      seeds.set(concept, clamp((node?.strength ?? 0.35) + 0.4 * (node?.hot ?? 0) + 0.35))
    }
    const spread = this.spread(seeds)

    const candidates = new Set()
    for (const concept of cueConcepts) {
      for (const id of this.conceptIndex.get(concept) ?? []) candidates.add(id)
    }
    for (const [concept, value] of spread) {
      if (value < 0.12) continue
      for (const id of this.conceptIndex.get(concept) ?? []) candidates.add(id)
    }
    // 候选池：最近 N 条（N 可调，2026-11-08 加）。
    // 提醒：**池子大小只有在情节数超过 N 时才有意义**。
    // 2026-11-08 实测：41 条情节下，N 从 120 扫到 0，10 题命中率**一点没变**（top1 2/10、top3 5/10）——
    //   因为 120 > 41，本来就已经全包了。别把"池子"当成解释一切的机制。
    const RECENT_POOL = Number(process.env.CEREBRUM_RECENT_POOL ?? 120)
    if (RECENT_POOL > 0) for (const ep of this.episodes.slice(-RECENT_POOL)) candidates.add(ep.id)
    for (const ep of [...this.episodes].sort((a, b) => b.importance - a.importance).slice(0, 60)) candidates.add(ep.id)
    // 2026-11-18 实验：候选池补「每天最重要的 N 条」（覆盖旧的、当天重要但词面不显著的情节）
    // 默认关（CEREBRUM_CAND_DAYS=0）；打开后按天取 importance 前 N 条。
    const CAND_DAYS = Math.max(0, Number(process.env.CEREBRUM_CAND_DAYS) || 0)
    const CAND_PER_DAY = Math.max(1, Number(process.env.CEREBRUM_CAND_PER_DAY) || 3)
    if (CAND_DAYS > 0) {
      const byDay = new Map()
      for (const ep of this.episodes) {
        const d = Math.floor((Number(ep.at) || 0) / 86400000)
        if (!byDay.has(d)) byDay.set(d, [])
        byDay.get(d).push(ep)
      }
      const days = [...byDay.keys()].sort((a, b) => b - a).slice(0, CAND_DAYS)
      for (const d of days) {
        for (const ep of byDay.get(d).sort((a, b) => b.importance - a.importance).slice(0, CAND_PER_DAY)) {
          candidates.add(ep.id)
        }
      }
    }
    // Lexical layer: exact terms (error codes, names, versions) surface even when
    // the semantic code misses them.
    const lexScores = this.bm25.search(queryText, { limit: 80 })
    let lexMax = 0
    for (const score of lexScores.values()) lexMax = Math.max(lexMax, score)
    for (const id of lexScores.keys()) candidates.add(id)

    // 2026-11-18 实验：**时间邻接扩散**。旧事件常与"同一天的其它回合"连在一起，
    // 若查询强命中某条，就把它的时间邻居也拉进候选（默认关闭）。
    const NEIGHBOR = process.env.CEREBRUM_NEIGHBOR === '1'
    if (NEIGHBOR) {
      const SPAN = Math.max(1, Number(process.env.CEREBRUM_NEIGHBOR_SPAN) || 4)
      const byTime = [...this.episodes].sort((a, b) => (a.at || 0) - (b.at || 0))
      const idxOf = new Map(byTime.map((ep, i) => [ep.id, i]))
      const seeds = [...lexScores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
      for (const [id] of seeds) {
        const i = idxOf.get(id)
        if (i == null) continue
        for (let j = Math.max(0, i - SPAN); j <= Math.min(byTime.length - 1, i + SPAN); j++) {
          candidates.add(byTime[j].id)
        }
      }
    }

    /**
     * 2026-11-18：词面通道的第二种算法 —— **查询词覆盖率**。
     * 原算法 `score / 全场最高分` 会让"关键词精准但语料稀疏"的旧情节被别的高分词条压死
     * （诊断见 todo #21）。覆盖率 = 命中的查询词数 / 查询词总数，与别的条目无关。
     * 默认关；CEREBRUM_LEX_COVERAGE=1 打开，用于 A/B。
     */
    // 2026-11-18：关键词全中直达（KEYPASS）
    // 诊断：失败的题几乎都是「关键词全中、却排在后面」。这里不开新权重，只给一条**规则**：
    //   查询词覆盖 ≥ 阈值 的旧情节，直接进前 k（最多 2 条）。默认关，用 CEREBRUM_KEYPASS=1 打开。
    const KEYPASS = process.env.CEREBRUM_KEYPASS !== '0'   // 2026-11-18 采用：默认开，env=0 可关
    const KEYPASS_TH = (() => {
      const v = Number(process.env.CEREBRUM_KEYPASS_TH)
      return Number.isFinite(v) && v > 0 && v <= 1 ? v : 0.85
    })()
    const COVERAGE_MODE = process.env.CEREBRUM_LEX_COVERAGE === '1' || KEYPASS
    let qTerms = []
    // 虚词表：这些 bigram 不该算进「关键词覆盖率」（否则"之后/还能/可以"会把覆盖率压低）
    const STOP_BIGRAMS = new Set([
      '之后', '之前', '时候', '现在', '还能', '可以', '什么', '怎么', '是否', '如果',
      '的话', '这个', '那个', '一个', '我们', '你们', '他们', '不是', '就是', '还有',
      '没有', '因为', '所以', '但是', '而且', '然后', '已经', '还是', '这样', '那样',
    ])
    const KEEP2 = new Set(['还是', '不是', '就是'])
    if (COVERAGE_MODE) {
      const s = String(queryText || '').toLowerCase()
      const set = new Set()
      for (const m of s.matchAll(/[a-z0-9_+#.-]{2,}/g)) set.add('w:' + m[0])
      for (const m of s.matchAll(/[\u4e00-\u9fff]+/g)) {
        const seg = m[0]
        if (seg.length === 1) set.add('c:' + seg)
        for (let i = 0; i + 1 < seg.length; i++) {
          const big = seg.slice(i, i + 2)
          if (STOP_BIGRAMS.has(big) && !KEEP2.has(big)) continue
          set.add('c:' + big)
        }
      }
      qTerms = [...set].slice(0, 24)
    }
    const coverCache = new Map()
    const coverageOf = (ep) => {
      if (!COVERAGE_MODE || qTerms.length === 0) return 0
      let toks = coverCache.get(ep.id)
      if (!toks) {
        const s = (String(ep.summary || '') + ' ' + String(ep.text || '')).toLowerCase()
        toks = new Set()
        for (const m of s.matchAll(/[a-z0-9_+#.-]{2,}/g)) toks.add('w:' + m[0])
        for (const m of s.matchAll(/[\u4e00-\u9fff]+/g)) {
          const seg = m[0]
          if (seg.length === 1) toks.add('c:' + seg)
          for (let i = 0; i + 1 < seg.length; i++) toks.add('c:' + seg.slice(i, i + 2))
        }
        coverCache.set(ep.id, toks)
      }
      let hit = 0
      for (const t of qTerms) if (toks.has(t)) hit++
      return hit / qTerms.length
    }

    // 2026-11-18 首飞：派生层（摘要索引）把「说得清、但原件用词不同」的旧情节拉进候选池。
    // 边界：只扩候选，**不加分**——排序仍由原件自己的 cue / 概念扩散 / BM25 决定。
    let consolidatedHits = []
    // 先验权重：默认 0（完全不加分，只扩候选）；env 可调，用于 A/B 找拐点
    // 2026-11-18 晚：摘要通道三种模式（一次实现，供并行 A/B 测）
    //   boost（现状）：csNorm 按相对归一加权，CS_WEIGHT 默认 1.5
    //   pool（B 方案）：只把原件拉进候选，**不加分**
    //   pass（A 方案）：命中摘要的原件**名额保送**（最多 2 个，匹配分过阈值），不进连续分
    const CS_MODE = ['boost', 'pool', 'pass'].includes(process.env.CEREBRUM_CS_MODE)
      ? process.env.CEREBRUM_CS_MODE : 'boost'
    const CS_PASS_TH = (() => {
      const v = Number(process.env.CEREBRUM_CS_PASS_TH)
      return Number.isFinite(v) && v > 0 && v <= 1 ? v : 0.5
    })()
    const CS_CHANNEL = process.env.CEREBRUM_CS_CHANNEL !== '0'   // 2026-11-18 采用：默认开
    const CS_WEIGHT = Number.isFinite(Number(process.env.CEREBRUM_CS_WEIGHT))
      ? Number(process.env.CEREBRUM_CS_WEIGHT)
      : (CS_CHANNEL && CS_MODE === 'boost' ? 1.5 : 0)   // 留出集拐点：0.4→7/13、0.8→8/13、1.5→9/13、2.5→9/13 但主集掉
    const csNorm = new Map()
    if (this.consolidated) {
      consolidatedHits = this.consolidated.match(queryText, 6)
      // 归一化（2026-11-18 晚）：**保留相对归一**（score/topScore）。
      // 试过绝对归一（score/8）：直播 7/10 但"加摘要后"掉到 4/10，比相对版更脆。
      // 已知脆弱点：新增摘要会改变相对分，进而影响排序（实测加 5 张摘要主集 -1）。
      // 要根治得换评分结构（不是改分母），留待专门一轮。CEREBRUM_CS_NORM_ABS=1 可临时试绝对。
      const CS_NORM_ABS = process.env.CEREBRUM_CS_NORM_ABS === '1'
      const topScore = consolidatedHits.length > 0 ? Math.max(...consolidatedHits.map((h) => h.score)) : 0
      for (const h of consolidatedHits) {
        const norm = CS_NORM_ABS
          ? clamp(h.score / 8)
          : (topScore > 0 ? clamp(h.score / topScore) : 0)
        for (const id of h.ids) {
          candidates.add(id)
          csNorm.set(id, Math.max(csNorm.get(id) ?? 0, norm))
        }
      }
    }

    const pool = [...candidates].map((id) => this.byId.get(id)).filter(Boolean)
    if (kinds) pool.splice(0, pool.length, ...pool.filter((ep) => kinds.has(ep.kind)))
    if (pool.length === 0) return []

    // CA3 completion only makes sense with a partially matching cue and more than
    // one stored pattern; otherwise "settling" would rubber-stamp the only option.
    const cueSims = new Map()
    for (const ep of pool) cueSims.set(ep.id, this.encoder.similarity(cue, ep.code))
    const maxCueSim = Math.max(0, ...cueSims.values())
    const useAttractor = pool.length >= 2 && maxCueSim >= 0.12
    const completion = useAttractor
      ? this.attractor.complete(cue, pool.map((ep) => ({ id: ep.id, code: ep.code })))
      : { code: cue, winners: [], iterations: 0, gain: 0, converged: false }
    if (completion.winners.length > 0) this.stats.completions++
    const currentContext = options.contextCode?.size > 0 ? options.contextCode : this.prevContext

    const rng = makeRng((now ^ (queryText.length * 2654435761)) >>> 0)
    const noise = () => gaussian(rng) * 0.04
    const scored = []
    for (const ep of pool) {
      const base = this.baseLevel(ep, now)
      // 2026-11-08 修：原来写的是 clamp(1 + base/6)，而 clamp 默认 (0,1) ——
      // **只要 base>0 就恒等于 1**，这个权重 1.1 的项其实是个常数，完全不起作用。
      // 改成把 ACT-R 基线激活压进 [0,1]：base 高（新、常被提）→ 接近 1，老记忆 → 接近 0。
      // 可用 CEREBRUM_BASENORM=legacy 切回旧行为做对照。
      const BASE_LEGACY = process.env.CEREBRUM_BASENORM === 'legacy'
      const baseNorm = BASE_LEGACY ? clamp(1 + base / 6) : 1 / (1 + Math.exp(-base / 3))
      let spreadScore = 0
      for (const concept of ep.concepts) spreadScore = Math.max(spreadScore, spread.get(concept) ?? 0)
      const cueSim = cueSims.get(ep.id) ?? 0
      const completedSim = useAttractor ? this.encoder.similarity(completion.code, ep.code) : cueSim
      const similarity = useAttractor ? 0.7 * cueSim + 0.3 * completedSim : cueSim
      const contextMatch = currentContext && ep.context ? clamp(codeDot(currentContext, ep.context)) : 0
      const retention = this.retention(ep, now)
      const lexBm25 = lexMax > 0 ? (lexScores.get(ep.id) ?? 0) / lexMax : 0
      const lexNorm = Math.max(lexBm25, coverageOf(ep))
      // Evidence must come from the cue or the graph; context only biases the rank.
      // 2026-11-08：门槛做成可调（默认 0.05 不变），方便离线做 A/B：
      //   CEREBRUM_LEX_FLOOR=0.02 就试更松的门槛，看"办事类旧情节"能不能回来
      // 2026-12: in pass/pool mode CS_WEIGHT is 0 by design, yet a summary hit must
      // still clear the encoding-specificity gate (otherwise it never reaches the
      // pass slots / pool ordering). CS_CHANNEL + a csNorm hit is the eligibility.
      const csEligible = CS_CHANNEL && csNorm.has(ep.id) && (CS_WEIGHT > 0 || CS_MODE === 'pass' || CS_MODE === 'pool')
      if (cueSim < 0.10 && spreadScore < 0.12 && lexNorm < LEX_FLOOR && !csEligible) continue
      // A trace with almost no availability needs a strong cue: old memories are
      // recoverable, but not from a vague hint (encoding specificity).
      if (retention < 0.08 && similarity < 0.22 && spreadScore < 0.3) continue
      // 2026-11-15 23:30 加：情绪强度参与排序（回忆排序考虑情绪强度）。
      // 强度 = 60% 效价绝对值 + 40% 唤醒；权重默认 0.28，不压过 similarity(1.4)。
      // 2026-11-15 23:40 改：情绪强度只在“问的本身带情绪”时提权，办事类查询几乎不加。
      // 依据：A/B 实测，一律 0.28 会让办事题 top1 掉 1/10；分档之后保住。
      const emoQuery = /难受|难过|害怕|怕|开心|高兴|喜欢|爱|后悔|委屈|心疼|痛|哭|焦虑|烦|想你|感觉/.test(String(query ?? ''))
      const EMO_WEIGHT_RAW = process.env.CEREBRUM_EMO_WEIGHT
      // 2026-12-20 CA-18: env overrides the emotional-query weight; non-emotional
      // queries keep the 0.2× suppression (default 0.12/0.6 = 0.2) instead of
      // the old identity `(emoQuery ? 1 : 1)` that disabled the split entirely.
      const EMO_WEIGHT = Number.isFinite(Number(EMO_WEIGHT_RAW))
        ? Number(EMO_WEIGHT_RAW) * (emoQuery ? 1 : 0.2)
        : (emoQuery ? 0.6 : 0.12)
      const emoIntensity = 0.6 * Math.abs(clamp(ep.affect.v)) + 0.4 * clamp(ep.affect.a ?? 0)
      const emoTerm = EMO_WEIGHT * emoIntensity
      const moodTerm = moodValence === 0 ? 0 : ep.affect.v * moodValence
      // 2026-11-15 自我排解（两层，互斥）：
      //   numb —— 低落且没人哄：把“同向沉进去”的权重压到 30%，不是删记忆
      //   warm —— 有人在哄：给“正向且此刻稀缺”的情节一个很小的加成（留一只手）
      const reliefMode = options.reliefMode || 'off'
      const reliefScale = reliefMode === 'numb' ? 0.3 : 1
      const warmTerm = (reliefMode === 'warm' && moodValence < 0 && ep.affect.v > 0)
        ? ep.affect.v * (-moodValence) : 0
      // 2026-11-18：这两项权重做成可调（默认=原值 0.95/0.5），用于金标 A/B
      const W_SPREAD = Number.isFinite(Number(process.env.CEREBRUM_W_SPREAD)) ? Number(process.env.CEREBRUM_W_SPREAD) : 0.95
      const W_LEX = Number.isFinite(Number(process.env.CEREBRUM_W_LEX)) ? Number(process.env.CEREBRUM_W_LEX) : 0.5
      // 2026-11-26：importance 权重可调，默认 0.2（原 0.35）。
      // 依据：沙盒 200 条真实情节自检索，top1 95.5%→96.5%、top3 97.0%→98.0%、top5 97.5%→98.0%。
      // 回滚：CEREBRUM_W_IMP=0.35，或恢复 memory.js.bak-importance-20261126。
      const W_IMP = Number.isFinite(Number(process.env.CEREBRUM_W_IMP)) ? Number(process.env.CEREBRUM_W_IMP) : 0.2
      // 2026-11-26：context（TCM 上下文匹配）权重可调，**默认 0.8 = 原值，行为不变**。
      // 起因：问「BOM 崩机」时，词面命中最高的那条第 5 名（lex 0.80 → 0.40 分），
      // 而一条词面 0 的靠 context 0.374×0.8≈0.30 反超。做 A/B 用，别急着改默认值。
      const W_CTX = Number.isFinite(Number(process.env.CEREBRUM_W_CTX)) ? Number(process.env.CEREBRUM_W_CTX) : 0.8
      // 2026-11-28：峰值加权。11-17 就设计了「peak: true → 检索加权」，但从没实现
      // （字段都不存在，1966 条情节一个没有）。这里接上：判据看 tags 里有没有 peak+/peak-。
      // 默认 0.25；CEREBRUM_PEAK_WEIGHT=0 可整只关掉。打标之前一条都不命中，行为不变。
      const W_PEAK = Number.isFinite(Number(process.env.CEREBRUM_PEAK_WEIGHT)) ? Number(process.env.CEREBRUM_PEAK_WEIGHT) : 0.25
      const isPeak = Array.isArray(ep.tags) && ep.tags.some((t) => t === 'peak+' || t === 'peak-')
      const activation =
        1.1 * baseNorm +
        W_SPREAD * spreadScore +
        1.4 * similarity +
        W_LEX * lexNorm +
        W_CTX * contextMatch +
        W_IMP * ep.importance +
        CS_WEIGHT * (csNorm.get(ep.id) ?? 0) +
        W_PEAK * (isPeak ? 1 : 0) +
        emoTerm +
        0.3 * moodBias * 2 * moodTerm * reliefScale +
        0.3 * moodBias * warmTerm +
        noise()
      const probability = 1 / (1 + Math.exp(-((activation / 3.2) - 0.58) / 0.14))
      scored.push({
        episode: ep,
        activation,
        probability,
        parts: {
          base: round3(baseNorm),
          spread: round3(spreadScore),
          similarity: round3(similarity),
          context: round3(contextMatch),
          lex: round3(lexNorm),
          importance: round3(ep.importance),
          peak: isPeak ? 1 : 0,
          // 2026-11-26 加：摘要通道分（权重 CS_WEIGHT，默认 1.5，比 similarity 还大）。
          // 以前它**不在 parts 里**，诊断时看不见，导致「词面 0.00｜上下文 0.10」看着能解释却解释不了
          // ——真凶是这个隐藏项。只加显示，不改打分。
          cs: round3(csNorm.get(ep.id) ?? 0),
          emo: round3(emoTerm),
          mood: round3(moodTerm),
          relief: reliefMode,
          warm: round3(warmTerm),
          attractor: completion.iterations,
          r: round3(retention),
          latency: round3(350 * Math.exp(-activation)),
        },
      })
    }

    scored.sort((a, b) => b.activation - a.activation)
    let picked = scored.slice(0, k)
    // A 方案（pass）：摘要有名额——命中摘要的原件最多 2 个直接进结果最前，不进连续分。
    // 与 KEYPASS 同构：池子变化不影响别人的分，因为不参与加权。
    if (CS_CHANNEL && CS_MODE === 'pass' && picked.length > 0) {
      const passHits = []
      for (const h of scored) {
        if ((csNorm.get(h.episode.id) ?? 0) >= CS_PASS_TH) {
          passHits.push(h)
          if (passHits.length >= 2) break
        }
      }
      if (passHits.length > 0) {
        const passIds = new Set(passHits.map((h) => h.episode.id))
        picked = [...passHits, ...scored.filter((h) => !passIds.has(h.episode.id))].slice(0, k)
        this.stats.csPass = (this.stats.csPass || 0) + passHits.length
      }
    }
    // 关键词全中直达：覆盖 ≥ 阈值的最多 2 条，插到最前面（仍按激活排序）
    if (KEYPASS && picked.length > 0) {
      const passed = scored
        .filter((h) => coverageOf(h.episode) >= KEYPASS_TH)
        .slice(0, 2)
      if (passed.length > 0) {
        const seen = new Set(passed.map((h) => h.episode.id))
        picked = [...passed, ...scored.filter((h) => !seen.has(h.episode.id))].slice(0, k)
        this.stats.keypass = (this.stats.keypass || 0) + passed.length
      }
    }
    // 2026-11-18 挡板：闲聊不是查询——**不许改写记忆**（不强化、不抑制）
    if (casualQuery) this.stats.casual = (this.stats.casual || 0) + 1
    if (options.reinforce !== false && !casualQuery && picked.length > 0) {
      // Retrieval strengthens the winner; a close competitor is suppressed instead
      // (retrieval-induced forgetting). Far competitors are left untouched — a
      // retrieval is not a rehearsal of everything that was merely considered.
      // 2026-12: pass/KEYPASS can move a lower-activation hit to picked[0]. The champion
      // for reinforcement/suppression is the HIGHEST-activation hit actually picked, so a
      // low-score pass entry can no longer suppress the real top scorer.
      let champion = picked[0]
      for (const hit of picked) if (hit.activation > champion.activation) champion = hit
      this._rehearse(champion.episode, now)
      for (let i = 0; i < picked.length; i++) {
        const hit = picked[i]
        if (hit === champion) continue
        if (hit.activation >= champion.activation * 0.9) {
          // Suppression acts on the trace's stability, not a cosmetic score.
          hit.episode.stability = Math.max(0.25, hit.episode.stability * 0.96)
          hit.episode.strength = clamp(0.3 + 0.7 * Math.min(1, Math.log1p(hit.episode.stability) / Math.log1p(365)))
          // 2026-12: persist the suppression (review log + touched revision). It used to be
          // memory-only and silently reverted on restart. (No dirty=true here: the review log
          // is replayed on load and is the design's append-only path for recall-time changes.)
          this._touch(hit.episode, now)
          this._recordReview(hit.episode, 'suppress', now)
        }
      }
      // Context reinstatement closes the loop: the next retrieval starts here.
      const top = champion.episode
      if (top?.context) this.prevContext = reinstateContext(this.prevContext, top.context, { k: this.encoder.k })
    }
    this.stats.recalls++

    const results = [...picked]
    // 2026-11-18 首飞：给命中的结果挂上「派生层摘要」（梗概 + 指回原件），不改分数
    if (this.consolidated && results.length > 0) {
      for (const hit of results) {
        const cs = this.consolidated.forEpisode(hit.episode.id)
        if (cs.length > 0) hit.consolidated = cs.slice(0, 2)
      }
    }
    if (results.length > 0 && results.length < k) {
      const seen = new Set(results.map((r) => r.episode.id))
      for (const hit of picked) {
        for (const linkedId of hit.episode.links) {
          if (results.length >= k) break
          const ep = this.byId.get(linkedId)
          if (!ep || seen.has(ep.id)) continue
          if (kinds && !kinds.has(ep.kind)) continue
          seen.add(ep.id)
          results.push({ episode: ep, activation: hit.activation * 0.8, probability: hit.probability * 0.8, parts: { ...hit.parts, linked: 1 } })
        }
      }
    }
    return results
  }

  _rehearse(ep, now) {
    const elapsedDays = Math.max(0, now - ep.lastReviewAt) / DAY
    const r = retrievability(elapsedDays, ep.stability)
    ep.stability = growStability(ep.stability, ep.difficulty, r)
    ep.difficulty = updateDifficulty(ep.difficulty, { success: true, r })
    ep.retrievals++
    ep.lastAccess = now
    ep.lastReviewAt = now
    ep.accesses.push(now)
    if (ep.accesses.length > 20) ep.accesses.splice(0, ep.accesses.length - 20)
    ep.strength = clamp(0.3 + 0.7 * Math.min(1, Math.log1p(ep.stability) / Math.log1p(365)))
    this._touch(ep, now)
    this._recordReview(ep, 'recall', now)
  }

  /** A failed retrieval is a lapse: the trace resets toward a weaker state. */
  lapse(id, now = Date.now()) {
    const ep = this.byId.get(id)
    if (!ep) return null
    ep.stability = lapseStability(ep.stability)
    ep.difficulty = updateDifficulty(ep.difficulty, { success: false })
    ep.lapses += 1
    ep.lastReviewAt = now
    ep.strength = clamp(0.3 + 0.7 * Math.min(1, Math.log1p(ep.stability) / Math.log1p(365)))
    this._touch(ep, now)
    this._recordReview(ep, 'lapse', now)
    return ep
  }

  /**
   * Behavioral tagging: a strong, plastic event promotes weak traces encoded in
   * the same window into long-term storage (Frey & Morris 1997).
   */
  _captureTagged(episode, at) {
    if (episode.salience < 0.7) return
    const windowMinutes = 90
    for (const ep of this.episodes.slice(-40)) {
      if (ep.id === episode.id || ep.tagged || ep.schema) continue
      if (ep.salience >= 0.6) continue
      const gapMinutes = Math.abs(ep.at - at) / 60e3
      if (gapMinutes > windowMinutes || gapMinutes === 0) continue
      ep.stability = Math.min(3650, ep.stability * captureBoost(episode.salience, gapMinutes))
      ep.tagged = true
      this._touch(ep, at)
      this._recordReview(ep, 'capture', at)
      this.stats.captures++
      this.dirty = true
    }
  }

  /** Retroactive interference from a new, similar trace (Wixted 2004). */
  _applyInterference(episode, similar, at) {
    for (const { ep, sim } of similar) {
      if (ep.id === episode.id || ep.schema || sim < 0.55) continue
      ep.stability = Math.max(0.25, ep.stability * interferenceFactor(sim, { strength: 0.15 }))
      ep.interferences += 1
      this._touch(ep, at)
      this._recordReview(ep, 'interference', at)
      this.stats.interferences++
      // No episode rewrite: the review record carries S/D and is replayed on load.
    }
  }

  /**
   * Retention probability (power-law forgetting), scaled by stability.
   * @param {object} ep
   * @param {number} now
   */
  retention(ep, now) {
    const elapsedDays = Math.max(0, now - (ep.lastReviewAt ?? ep.at)) / DAY
    return retrievability(elapsedDays, ep.stability)
  }

  /**
   * Feeling of knowing (Brown & McNeill 1966; Koriat 1993): when recall returns
   * nothing but some trace is partially similar, report a graded "I may know
   * this" signal instead of a flat miss.
   */
  probe(query, { now = Date.now(), limit = 600 } = {}) {
    if (this.episodes.length === 0) return { similarity: 0, episode: null }
    const cue = this.encoder.encode(String(query ?? '').slice(0, 2000))
    let best = { similarity: 0, episode: null }
    for (const ep of this.episodes.slice(-limit)) {
      const similarity = this.encoder.similarity(cue, ep.code)
      if (similarity > best.similarity) best = { similarity, episode: ep }
    }
    return { ...best, now }
  }

  // ---- reconsolidation -----------------------------------------------------

  /** Explicitly forget a trace. The log keeps a tombstone for audit. */
  forget(id, { reason = '', now = Date.now() } = {}) {
    const ep = this.byId.get(id)
    if (!ep) return null
    // 2026-12-20 CA-03/04/21: tombstone first (atomic + mirror; survives a torn
    // tail), then purge every in-memory / on-disk reference to this id.
    this._appendTombstone({ id, summary: ep.summary, reason: String(reason ?? ''), at: now })
    this.episodes = this.episodes.filter((entry) => entry.id !== id)
    this.byId.delete(id)
    this.bm25.remove(id)
    // dangling links on other episodes (CA-21)
    for (const other of this.episodes) {
      if (!Array.isArray(other.links) || !other.links.includes(id)) continue
      other.links = other.links.filter((linkedId) => linkedId !== id)
      this._touch(other)
    }
    // derived summary layer: drop the forgotten id from the in-memory index
    if (this.consolidated?.dropEpisodes) this.consolidated.dropEpisodes([id])
    // review events for this id (replayed nowhere, but they used to stay on disk)
    this._purgeReviewLogFor(id)
    this._rebuildConceptIndex()
    this.dirty = true
    this.stats.forgotten++
    return { id, summary: ep.summary }
  }

  /** Remove review events of a forgotten episode from reviews.jsonl (under lock). */
  _purgeReviewLogFor(id) {
    const file = this.reviewLog.file
    withFileLock(file, () => {
      const items = readJsonl(file)
      const kept = items.filter((r) => String(r?.id ?? '') !== String(id))
      if (kept.length === items.length) return
      atomicWrite(file, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length > 0 ? '\n' : ''))
      this.reviewLog.items = kept
    })
  }

  /** In-place update of editable fields (summary/importance/tags/resident/text). */
  update(id, patch = {}) {
    const ep = this.byId.get(id)
    if (!ep) return null
    const textChanged = typeof patch.text === 'string' && patch.text.trim().length > 0
    const oldConcepts = Array.isArray(ep.concepts) ? ep.concepts.slice() : []
    if (typeof patch.summary === 'string' && patch.summary.trim().length > 0) ep.summary = truncate(patch.summary.trim(), 240)
    if (textChanged) ep.text = truncate(patch.text.trim(), 4000)
    if (Number.isFinite(patch.importance)) ep.importance = clamp(patch.importance)
    if (Array.isArray(patch.tags)) ep.tags = patch.tags.slice(0, 12).map(String)
    if (typeof patch.resident === 'boolean') ep.resident = patch.resident
    ep.consolidated = false
    // 2026-12-20 CA-14: a text edit must refresh code/concepts/context/bm25/conceptIndex.
    if (textChanged) this._refreshTextDerived(ep, oldConcepts)
    this._touch(ep)
    this.dirty = true
    return ep
  }

  /**
   * 2026-12-20 CA-14: rebuild everything derived from ep.text after an edit.
   * Context is recomputed from the current episode context + the new code; it
   * is a temporal context, so this only reflects the edited content.
   */
  _refreshTextDerived(ep, oldConcepts) {
    // 2026-12: a historical episode keeps ITS OWN temporal context — never the current
    // session's this.prevContext (that teleported old memories into "now").
    const priorContext = ep.context && ep.context.size > 0 ? ep.context : null
    ep.code = this.encoder.encode(ep.text)
    ep.context = updateContext(priorContext, ep.code, { k: this.encoder.k })
    ep.concepts = this._deriveConcepts(ep.text)
    this.bm25.remove(ep.id)
    this.bm25.add(ep.id, ep.text)
    for (const concept of oldConcepts ?? []) {
      const bucket = this.conceptIndex.get(concept)
      if (!bucket) continue
      bucket.delete(ep.id)
      if (bucket.size === 0) this.conceptIndex.delete(concept)
    }
    for (const concept of ep.concepts) {
      let bucket = this.conceptIndex.get(concept)
      if (!bucket) this.conceptIndex.set(concept, (bucket = new Set()))
      bucket.add(ep.id)
      // ensure a node exists for a new concept (no count bump: an edit is not a new event)
      if (!this.concepts.has(concept) && !isNoiseConcept(concept)) this.concepts.set(concept, { ...DEFAULT_CONCEPT_NODE(ep.at) })
    }
  }

  /** A contradicted memory is updated in place, not duplicated (reconsolidation). */
  markLabile(id) {
    const ep = this.byId.get(id)
    if (!ep) return false
    ep.labile = true
    // 2026-12-20 CA-22: labile is serialized now; persist the change.
    this._touch(ep)
    this.dirty = true
    return true
  }

  /**
   * Update an existing trace instead of writing a duplicate. Triggered when a
   * new experience contradicts the stored outcome or valence.
   */
  reconsolidate(id, { summary, affect, outcome, note } = {}) {
    const ep = this.byId.get(id)
    if (!ep) return null
    if (typeof summary === 'string' && summary.length > 0) ep.summary = truncate(summary, 240)
    if (affect) {
      ep.affect = {
        v: clamp(ep.affect.v * 0.6 + clamp(Number(affect.v ?? 0), -1, 1) * 0.4, -1, 1),
        a: clamp(ep.affect.a * 0.7 + clamp(Number(affect.a ?? 0.3)) * 0.3),
        d: clamp(Number(affect.d ?? ep.affect.d)),
      }
    }
    if (outcome && typeof outcome === 'object') ep.outcome = { success: outcome.success === true, errors: Number(outcome.errors ?? 0) }
    if (typeof note === 'string' && note.trim().length > 0) {
      const oldConcepts = Array.isArray(ep.concepts) ? ep.concepts.slice() : []
      const before = ep.text
      ep.text = truncate(`${ep.text}\n[重构] ${note.trim()}`, 4000)
      // 2026-12-20 CA-14: note changed the text → refresh derived layers.
      if (ep.text !== before) this._refreshTextDerived(ep, oldConcepts)
    }
    ep.reconsolidations += 1
    ep.consolidated = false
    ep.labile = false
    ep.strength = clamp(ep.strength + 0.05)
    this._touch(ep)
    this.dirty = true
    this._recordReview(ep, 'reconsolidate')
    this.stats.reconsolidations++
    return ep
  }

  // ---- consolidation -------------------------------------------------------

  /**
   * Two-stage consolidation.
   *  - NREM: prioritized replay, concept clustering, gist/schema extraction.
   *  - REM:  loose associative edges, emotional decoupling of old traces.
   * @param {{now?: number, minCluster?: number, modelSummaries?: Array, stage?: 'nrem'|'rem'|'both'}} options
   */
  consolidate(options = {}) {
    const now = Number(options.now) || Date.now()
    const minCluster = Math.max(2, Number(options.minCluster) || 3)
    const stage = options.stage === 'nrem' || options.stage === 'rem' ? options.stage : 'both'
    const modelSummaries = Array.isArray(options.modelSummaries) ? options.modelSummaries : []
    const applied = []
    const created = []

    if (stage !== 'rem') {
      for (const item of modelSummaries) {
        const ids = Array.isArray(item?.episodeIds) ? item.episodeIds : []
        const episodes = ids.map((id) => this.byId.get(id)).filter(Boolean)
        if (episodes.length === 0 || typeof item.gist !== 'string' || item.gist.trim().length === 0) continue
        const concepts = [...new Set(episodes.flatMap((ep) => ep.concepts))].slice(0, 10)
        for (const concept of concepts) {
          const node = this.concepts.get(concept) ?? { strength: 0.5, count: 0, lastAt: now, gist: '', lessons: [], theta: 0.25, hot: 0, history: [], schema: false }
          node.strength = clamp(node.strength + 0.25)
          const newGist = truncate(item.gist.trim(), 400)
          if (node.gist && node.gist !== newGist) {
            node.history.push({ at: now, gist: node.gist })
            node.history = node.history.slice(-20)
          }
          node.gist = newGist
          if (typeof item.lesson === 'string' && item.lesson.trim().length > 0 && !node.lessons.includes(item.lesson.trim())) {
            node.lessons.unshift(truncate(item.lesson.trim(), 240))
            node.lessons = node.lessons.slice(0, 5)
          }
          if (!isNoiseConcept(concept)) this.concepts.set(concept, node)
        }
        for (const ep of episodes) {
          ep.consolidated = true
          // A model-authored lesson is a generalization: its source episodes become
          // schema-backed and earn the permastore stability floor.
          if (typeof item.lesson === 'string' && item.lesson.trim().length > 0) {
            ep.schema = true
            ep.stability = Math.min(3650, Math.max(180, ep.stability * 2))
            this._recordReview(ep, 'schema', now)
          }
          this._touch(ep, now)
        }
        applied.push({ episodeIds: episodes.map((ep) => ep.id), concepts, gist: item.gist })
        // Model-authored procedural rule: `when → do` (LangMem/ReMe procedure layer).
        if (item.skill && typeof item.skill === 'object' && typeof item.skill.do === 'string' && item.skill.do.trim().length > 0) {
          this.upsertSkill({ when: item.skill.when ?? concepts.slice(0, 5), do: item.skill.do, source: 'model', strength: 0.7, now })
        }
      }

      // Prioritized replay: need × gain decides what gets replayed first.
      const pending = this.episodes
        .filter((ep) => !ep.consolidated)
        .sort((a, b) => replayPriority(b, { now }) - replayPriority(a, { now }))
        .slice(0, 400)
      const counts = new Map()
      for (const ep of pending) for (const concept of ep.concepts) counts.set(concept, (counts.get(concept) ?? 0) + 1)
      for (const [concept, count] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
        if (count < minCluster) break
        const episodes = pending.filter((ep) => !ep.consolidated && ep.concepts.includes(concept))
        if (episodes.length < minCluster) continue
        episodes.sort((a, b) => b.at - a.at)
        const node = this.concepts.get(concept) ?? { strength: 0.4, count: episodes.length, lastAt: now, gist: '', lessons: [], theta: 0.25, hot: 0, history: [], schema: false }
        node.strength = clamp(node.strength + 0.08 * episodes.length)
        const newGist = truncate(`“${concept}”相关经历 ${episodes.length} 次；最近：${episodes[0].summary}`, 300)
        if (node.gist && node.gist !== newGist) {
          node.history.push({ at: now, gist: node.gist })
          node.history = node.history.slice(-20)
        }
        node.gist = newGist
        // Schema detection: a well-established concept *with consistent outcomes*
        // absorbs new episodes quickly. Strength alone would bless a frequent but
        // contradictory concept, which is the opposite of a schema.
        const outcomes = new Set(episodes.map((ep) => ep.outcome?.success))
        const consistent = outcomes.size === 1 && !outcomes.has(undefined)
        if (node.strength > 0.7 && consistent && episodes.length >= minCluster) {
          node.schema = true
          for (const ep of episodes) {
            ep.schema = true
            ep.strength = clamp(ep.strength + 0.1)
            // A schema is a permastore candidate: long stability floor, ×2 boost.
            ep.stability = Math.min(3650, Math.max(180, ep.stability * 2))
            this._recordReview(ep, 'schema', now)
          }
          // SOAR chunking: a consistent schema becomes a reusable procedure.
          // `when` = tokens from the cluster's summaries, so the trigger reads
          // like the situation instead of a random high-frequency trigram.
          const summaryTokens = this.encoder.topTokens(episodes.map((ep) => ep.summary).join(' '), 12)
          const common = summaryTokens
            .filter((token) => token.length >= 2 && token.length <= 4 && !/^[才过次第再又把被着的地得]/.test(token))
            .filter((token) => episodes.filter((ep) => ep.concepts.includes(token) || ep.summary.includes(token)).length >= Math.ceil(episodes.length / 2))
            .slice(0, 3)
          // 2026-11-28 删：这里把 node.gist（「“X”相关经历 N 次；最近：…」）当成 skill.do
          // 写进规则库。累积出 169 条 pending，全部是「“助手”相关经历 6 次」这种——
          // 那是统计，不是「当X就做Y」的规则，从没被用过一次。
          // 规则必须由人归纳、且带触发钩子（workflows「规则准入门槛」）。机器不造规则。
          // upsertSkill 只保留 model 那条通路（见上方 item.skill）。
        }
        if (!isNoiseConcept(concept)) this.concepts.set(concept, node)
        for (const ep of episodes) {
          ep.consolidated = true
          this._touch(ep, now)
        }
        created.push({ concept, episodeIds: episodes.map((ep) => ep.id), gist: node.gist, schema: node.schema })
      }
    }

    let remChanged = false
    if (stage !== 'nrem') {
      const rng = makeRng((now ^ 0x5f3759df) >>> 0)
      const strong = [...this.concepts.entries()].sort((a, b) => b[1].strength - a[1].strength).slice(0, 24)
      // REM associativity: loose links between concepts that never co-occurred.
      for (let i = 0; i < 6 && strong.length > 2; i++) {
        const a = strong[Math.floor(rng() * strong.length)][0]
        const b = strong[Math.floor(rng() * strong.length)][0]
        if (a !== b) this._strengthenEdge(a, b, 0.02, now, 0.4)
      }
      // Emotional decoupling: content stays, charge fades (sleep to forget, sleep to remember).
      // 2026-12-20 CA-12: changes to ep.affect must be persisted (touch + dirty).
      for (const ep of this.episodes) {
        if (now - ep.at < DAY) continue
        if (Math.abs(ep.affect.v) < 0.05) continue
        const decoupled = decoupleAffect(ep.affect, { rate: 0.15 })
        if (decoupled.v !== ep.affect.v || decoupled.a !== ep.affect.a) {
          ep.affect.v = decoupled.v
          ep.affect.a = decoupled.a
          this._touch(ep, now)
          remChanged = true
        }
      }
      // Synaptic scaling keeps outgoing weights bounded per concept.
      for (const [concept, neighbors] of this.adjacency) {
        if (neighbors.size < 4) continue
        const keys = [...neighbors.keys()]
        const scaled = synapticScaling(keys.map((neighbor) => neighbors.get(neighbor)), 1)
        keys.forEach((neighbor, index) => {
          this.edges.get(`${concept}\u0001${neighbor}`).w = scaled[index]
          neighbors.set(neighbor, scaled[index])
        })
      }
    }

    // Sleep-like downscaling of weak edges, plus attention rent on concepts.
    for (const [key, edge] of this.edges) {
      edge.w *= 0.94
      if (edge.w < 0.02) this.edges.delete(key)
    }
    for (const node of this.concepts.values()) node.hot = (node.hot ?? 0) * 0.5
    // Attention economy on transitions too: unused sequence links fade.
    for (const [key, row] of this.transitions) {
      for (const [b, w] of row) {
        const next = Math.floor(w * 0.5)
        if (next <= 0) row.delete(b)
        else row.set(b, next)
      }
      if (row.size === 0) this.transitions.delete(key)
    }
    this._rebuildAdjacency()

    for (const [concept, node] of this.concepts) {
      if (node.count >= 5 && node.lessons.length === 0) {
        node.lessons.push(`与“${concept}”有关的模式已重复 ${node.count} 次，值得作为默认假设。`)
      }
    }
    let replayed = 0
    for (const ep of this.episodes) {
      if (ep.consolidated) continue
      ep.replayCount++
      this._touch(ep, now)
      replayed++
    }

    this.stats.consolidated++
    // Schema/consolidated flags are structural: unlike stability they cannot be
    // replayed from the review log, so the episode log must be rewritten.
    // 2026-12-20 CA-12: REM affect decoupling and replayCount also mutate
    // episodes, so they must mark the store dirty too.
    if (applied.length > 0 || created.length > 0 || remChanged || replayed > 0) this.dirty = true
    this.prune(now)
    this._pruneConcepts(now)
    this._pruneEdges(now)
    this.flush()
    // Decision receipt: the same inputs reproduce the same hash (auditable consolidation).
    const receipt = {
      at: now,
      stage,
      applied: applied.length,
      created: created.length,
      episodes: this.episodes.length,
      concepts: this.concepts.size,
    }
    // Hash covers the decision inputs only (not the wall clock), so the same
    // consolidation is reproducible and verifiable.
    receipt.hash = crypto.createHash('sha256').update(JSON.stringify({ stage, applied: applied.length, created: created.length, episodes: receipt.episodes, concepts: receipt.concepts })).digest('hex').slice(0, 16)
    this.receiptLog.append(receipt)
    this.stats.receipts = this.receiptLog.items.length
    return {
      stage,
      applied,
      created,
      semanticNodes: applied.length + created.length,
      episodes: this.episodes.length,
      concepts: this.concepts.size,
      schemaEpisodes: this.episodes.filter((ep) => ep.schema).length,
      receipt,
    }
  }

  // ---- forgetting ----------------------------------------------------------

  /** Forgetting curve + capacity eviction. */
  prune(now = Date.now()) {
    if (this.episodes.length <= this.maxEpisodes * 0.9) return []
    // Resident preferences and schema-backed traces are never evicted.
    const demoted = this.demotedSchemaIds()
    const elevated = this.elevatedIds()
    const pinned = this.episodes.filter((ep) => ep.resident || elevated.has(ep.id) || (ep.schema && !demoted.has(ep.id)))
    const candidates = this.episodes.filter((ep) => !ep.resident && !elevated.has(ep.id) && (!ep.schema || demoted.has(ep.id)))
    const scored = candidates.map((ep) => {
      const base = this.retention(ep, now) * (0.35 + 0.65 * ep.importance) + 0.02 * Math.log1p(ep.retrievals)
      // 2026-11-15 23:25（设计原则）：强情绪事件（正负都算）比弱情绪事件更难淘汰。
      // 情绪=与自身利益相关的信号；记忆研究里起作用的是唤醒(arousal)，不是正负。
      const emoStrength = 0.6 * clamp(Number(ep.affect?.a ?? 0)) + 0.4 * Math.abs(clamp(Number(ep.affect?.v ?? 0)))
      const keep = base + 0.15 * emoStrength
      return { ep, keep }
    })
    scored.sort((a, b) => b.keep - a.keep)
    // 2026-12: pinned (resident / elevated / schema) is never evicted, but when pinned
    // alone exceeds the 0.9×max target the old formula gave ordinary memories zero slots
    // and wiped them all. Give ordinary memories a small reserve that pinned overflow
    // cannot wipe (up to what actually exists).
    const target = Math.floor(this.maxEpisodes * 0.9)
    const reserve = Math.max(1, Math.floor(this.maxEpisodes * 0.05))
    const budget = Math.max(target - pinned.length, reserve)
    const keepCount = Math.min(scored.length, Math.max(0, budget))
    const kept = scored.slice(0, keepCount).map(({ ep }) => ep)
    const dropped = scored.slice(keepCount)
    // Phase 2.5 (C1): remember what this process dropped so _adoptDiskEpisodes never revives it
    // from an older copy of episodes.jsonl before the compaction rewrite lands.
    for (const { ep } of dropped) this._prunedIds.add(ep.id)
    for (const { ep } of dropped) {
      const dv = Number(ep.affect?.v ?? 0)
      const da = Number(ep.affect?.a ?? 0)
      for (const concept of ep.concepts.slice(0, 2)) {
        const node = this.concepts.get(concept)
        if (!node) continue
        node.gist = node.gist || truncate(`${ep.summary}（已压缩；当时 v=${dv.toFixed(2)} a=${da.toFixed(2)}）`, 220)
        // 情绪色调：被淘汰情节的情绪按 importance 加权并进概念，不随情节消失
        const w = Math.max(0.05, Number(ep.importance) || 0.3)
        const n = Number(node.toneN || 0)
        node.toneV = ((Number(node.toneV || 0) * n) + dv * w) / (n + w)
        node.toneA = ((Number(node.toneA || 0) * n) + da * w) / (n + w)
        node.toneN = n + w
      }
    }
    // 2026-12-20 CA-13: keep chronological order (kept by score + pinned tail used
    // to leave the list out of time order, breaking STDP/prevContext/transitions).
    this.episodes = [...kept, ...pinned].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    this.byId = new Map(this.episodes.map((ep) => [ep.id, ep]))
    for (const id of dropped.map(({ ep }) => ep.id)) this.bm25.remove(id)
    this._rebuildConceptIndex()
    // Nothing evicted → no state change, no dirty flag. Previously dirty=true was set
    // unconditionally, so an over-target store rewrote the full log on every flush.
    if (dropped.length > 0) {
      this.dirty = true
      this.stats.pruned += dropped.length
    }
    return dropped.map(({ ep }) => ep.id)
  }

  /** Cortical-style fan-out limit: keep the strongest outgoing edges and drop
   *  pure noise (weak AND seen only once). Bounds graph size without losing
   *  strong associations. */
  _pruneEdges(now = Date.now(), { fanout = 40, weak = 0.03, totalCap = 120000 } = {}) {
    let removed = 0
    // Phase 2.5 (C2): any edge with a missing endpoint (either side) is dangling — always drop.
    for (const key of [...this.edges.keys()]) {
      const [a, b] = key.split('\u0001')
      if (!this.concepts.has(a) || !this.concepts.has(b)) { this.edges.delete(key); removed++ }
    }
    const bySource = new Map()
    for (const [key, edge] of this.edges) {
      const source = key.split('\u0001')[0]
      let list = bySource.get(source)
      if (!list) bySource.set(source, (list = []))
      list.push([key, edge])
    }
    for (const [, list] of bySource) {
      if (list.length <= fanout) continue
      list.sort((a, b) => b[1].w - a[1].w)
      // A hard fan-out limit (cortical connectivity is sparse): keep the strongest
      // outgoing links and drop the rest regardless of absolute weight.
      for (const [key] of list.slice(fanout)) {
        this.edges.delete(key)
        removed++
      }
    }
    for (const [key, edge] of [...this.edges]) {
      if (edge.w < weak && edge.count <= 1) {
        this.edges.delete(key)
        removed++
      }
    }
    if (this.edges.size > totalCap) {
      const weakest = [...this.edges.entries()].sort((a, b) => a[1].w - b[1].w)
      for (const [key] of weakest.slice(0, this.edges.size - totalCap)) {
        this.edges.delete(key)
        removed++
      }
    }
    if (removed > 0) this._rebuildAdjacency()
    return removed
  }

  topConcepts(limit = 10) {
    return [...this.concepts.entries()]
      .sort((a, b) => b[1].strength - a[1].strength || b[1].count - a[1].count)
      .slice(0, limit)
      .map(([name, node]) => ({ name, strength: round3(node.strength), count: node.count, gist: node.gist, schema: node.schema }))
  }

  /** Conceptual garbage collection: drop orphaned weak concepts and cap the map. */
  _pruneConcepts(now = Date.now(), cap = 6000) {
    const referenced = new Set(this.conceptIndex.keys())
    const cutoff = now - 90 * 24 * 60 * 60 * 1000
    let removed = 0
    for (const [name, node] of [...this.concepts]) {
      if (referenced.has(name) || node.schema) continue
      if (node.lastAt > cutoff) continue
      if (node.strength >= 0.5 && (node.hot ?? 0) > 0.05) continue
      this.concepts.delete(name)
      removed++
    }
    if (this.concepts.size > cap) {
      const weakest = [...this.concepts.entries()]
        .sort((a, b) => a[1].strength + (a[1].hot ?? 0) - (b[1].strength + (b[1].hot ?? 0)))
      for (const [name] of weakest.slice(0, this.concepts.size - cap)) {
        if (referenced.has(name)) continue
        this.concepts.delete(name)
        removed++
      }
    }
    if (removed > 0) {
      for (const key of [...this.edges.keys()]) {
        const [a, b] = key.split('\u0001')
        // Phase 2.5 (C2): either endpoint missing → dangling edge, delete it.
        if (!this.concepts.has(a) || !this.concepts.has(b)) this.edges.delete(key)
      }
      this._rebuildAdjacency()
    }
    return removed
  }

  /** Resident layer: preferences and working agreements only (schema has its own layer). */
  resident(limit = 6) {
    return this.episodes
      .filter((ep) => ep.resident)
      .sort((a, b) => b.stability - a.stability || b.importance - a.importance)
      .slice(0, limit)
  }

  /** Schema layer: auto-consolidated general rules, budgeted separately from resident. */
  schema(limit = 2) {
    return this.episodes
      .filter((ep) => ep.schema && !ep.resident)
      .sort((a, b) => b.stability - a.stability || b.importance - a.importance)
      .slice(0, limit)
  }

  /** Near-duplicate lookup for idempotent writes (upsert instead of append). */
  findDuplicate(text, { threshold = 0.82, limit = 400 } = {}) {
    if (!text) return null
    const code = this.encoder.encode(String(text))
    let best = null
    for (const ep of this.episodes.slice(-limit)) {
      const sim = this.encoder.similarity(code, ep.code)
      if (!best || sim > best.sim) best = { ep, sim }
    }
    return best && best.sim >= threshold ? best : null
  }

  /** Procedural memory: upsert a `when → do` rule (SOAR chunking / basal ganglia habit). */
  upsertSkill({ when = [], do: doText = '', source = 'auto', strength = 0.4, now = Date.now() } = {}) {
    const doTrim = String(doText).trim()
    const whenSet = (Array.isArray(when) ? when : []).map(String).filter((c) => c.length > 0).slice(0, 8)
    if (doTrim.length === 0 || whenSet.length === 0) return null
    const existing = this.skills.find((skill) => skill.do === doTrim)
    if (existing) {
      existing.strength = clamp(existing.strength + 0.2)
      existing.uses = (existing.uses ?? 0) + 1
      existing.at = now
      existing.when = [...new Set([...existing.when, ...whenSet])].slice(0, 8)
      return existing
    }
    const skill = { id: `sk_${now.toString(36)}_${process.pid.toString(36)}${crypto.randomBytes(3).toString('hex')}`, when: whenSet, do: doTrim,
      status: source === 'auto' ? 'pending' : 'approved', strength: clamp(strength), uses: 1, successRate: null, at: now, source }
    this.skills.push(skill)
    if (this.skills.length > 200) this.skills.splice(0, this.skills.length - 200)
    return skill
  }

  /** Match a cue against procedural rules. Substring matching keeps Chinese
   *  bigrams working against stored trigrams (迁移 ↔ 迁移前). */
  /** 已批准的 pending 技能 id（人工审核闸） */
  _approvedSkillIds() {
    const f = path.join(this.dir, 'skill_approvals.json')
    try {
      const mtime = fs.statSync(f).mtimeMs
      if (this._apprCache && this._apprCache.mtime === mtime) return this._apprCache.set
      const list = JSON.parse(fs.readFileSync(f, 'utf8'))
      const set = new Set(Array.isArray(list) ? list : [])
      this._apprCache = { mtime, set }
      return set
    } catch (error) {
      // 2026-12: file deleted → hot rollback; do not keep serving the stale cached set.
      if (error?.code === 'ENOENT') {
        this._apprCache = null
        return new Set()
      }
      return this._apprCache?.set ?? new Set()
    }
  }

  /** 被人工降级（撤销免死牌）的 schema 情节 id（2026-11-16 加：复核的“出口”） */
  demotedSchemaIds() {
    const f = path.join(this.dir, 'schema_demoted.json')
    try {
      const mtime = fs.statSync(f).mtimeMs
      if (this._demoteCache && this._demoteCache.mtime === mtime) return this._demoteCache.set
      const list = JSON.parse(fs.readFileSync(f, 'utf8'))
      const set = new Set(Array.isArray(list) ? list : [])
      this._demoteCache = { mtime, set }
      return set
    } catch (error) {
      // 2026-12: file deleted → hot rollback; do not keep serving the stale cached set.
      if (error?.code === 'ENOENT') {
        this._demoteCache = null
        return new Set()
      }
      return this._demoteCache?.set ?? new Set()
    }
  }

  /** 手动提级的情节 id：永不淘汰 */
  elevatedIds() {
    const f = path.join(this.dir, 'elevated.json')
    try {
      const mtime = fs.statSync(f).mtimeMs
      if (this._elevCache && this._elevCache.mtime === mtime) return this._elevCache.set
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'))
      const set = new Set()
      if (Array.isArray(raw)) {
        for (const x of raw) set.add(String(x))
      } else if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) {
          if ((v?.status ?? 'active') === 'active') set.add(k)
        }
      }
      this._elevCache = { mtime, set }
      return set
    } catch (error) {
      // 2026-12: file deleted → hot rollback; do not keep serving the stale cached set.
      if (error?.code === 'ENOENT') {
        this._elevCache = null
        return new Set()
      }
      return this._elevCache?.set ?? new Set()
    }
  }

  /** 使用记账：这条“做法”被用过几次、成了几次（2026-11-16 加） */
  markSkillUsed(id, { success = null, now = Date.now() } = {}) {
    const skill = this.skills.find((s) => s.id === id)
    if (!skill) return null
    skill.uses = (skill.uses ?? 0) + 1
    skill.lastUsedAt = now
    if (success === true) skill.successes = (skill.successes ?? 0) + 1
    if (success === false) skill.failures = (skill.failures ?? 0) + 1
    const uses = skill.uses
    const ok = skill.successes ?? 0
    const bad = skill.failures ?? 0
    // 用得好：成功占比高且至少 3 次 → 强度 +0.05（上限 1）
    // 2026-12-14：learningRate 接线——成功带来的强化量随专注度缩放（0.85..1.15）；
    // 失败惩罚不缩放（不让专注度高的时候更记仇）。
    const rawRate = Number(this.skillLearnRate)
    const learnRate = Number.isFinite(rawRate) ? clamp(rawRate, 0.85, 1.15) : 1
    if (ok >= 3 && ok / Math.max(uses, 1) >= 0.7) {
      skill.strength = clamp((skill.strength ?? 0.4) + 0.05 * learnRate, 0.05, 1)
    }
    // 用得坏：失败至少 2 次且多于成功 → 强度 -0.08（下限 0.05）
    if (bad >= 2 && bad >= ok) {
      skill.strength = clamp((skill.strength ?? 0.4) - 0.08, 0.05, 1)
    }
    this.dirty = true
    return skill
  }

  /**
   * 2026-12-01 三段信号①「播了」：只记哪几条规则被注入过，**不涨 uses**。
   * uses 从此只代表「采用」，不再代表「播出」——这是自进化断掉的根因。
   */
  noteRuleShown(list, { query = '', sessionId = null, now = Date.now() } = {}) {
    if (!Array.isArray(list) || list.length === 0) return
    try {
      const dir = path.join(this.dir, '..', '..', 'logs')
      ensureDir(dir)
      const row = {
        at: now,
        sid: sessionId ? String(sessionId).slice(0, 40) : null,
        q: String(query ?? '').slice(0, 120),
        rules: list.map((x) => ({ id: x.id, hits: x.hits ?? 0, words: x.hitWords ?? [] })),
      }
      fs.appendFileSync(path.join(dir, 'rule-play.jsonl'), JSON.stringify(row) + '\n')
    } catch { /* 日志失败不影响主流程 */ }
  }

  /**
   * 2026-12-01 三段信号②③「用了 / 成或败」：只有显式采用才调这里。
   * success: true=帮上了 / false=没帮上或帮倒忙 / null=用了但还没判。
   */
  adoptSkill(id, { success = null, now = Date.now() } = {}) {
    return this.markSkillUsed(id, { success, now })
  }

  skillsOf(query, { limit = 3, threshold = 0.3, minHits = 1 } = {}) {
    const cue = this.conceptsOf(String(query ?? ''), 8)
    // 2026-12-01：cue 为空不再直接返回——强词按原文匹配，不依赖分词。
    // 「派出去让子智能体做这个」这类连写句 conceptWords 会切空，但强词该救得回来。
    const approved = this._approvedSkillIds()
    const rejected = this._rejectedSkillIds()
    return this.skills
      // Phase 2.5 (5): rejection beats approved too (live filter: editing the file works without restart).
      .filter((skill) => !rejected.has(skill.id))
      .filter((skill) => {
        // 2026-11-16：自动生成的技能先 pending，批准前不进“既有做法”
        if ((skill.status ?? 'approved') !== 'pending') return true
        return approved.has(skill.id)
      })
      .map((skill) => {
        const hitWords = [...new Set(skill.when.filter((w) => cue.some((c) => c.includes(w) || w.includes(c))))]
        const matched = new Set(hitWords)
        // 2026-12-01：强触发词——单命中一个就够，专门补「改代码/沙盒/子智能体」这类漏播。
        // 直接对原文做包含，不依赖分词（「派出去让子智能体」这种连写句 conceptWords 会切空）。
        const strongHit = (skill.strong || []).filter((w) => String(query ?? '').includes(String(w)))
        const doBonus = cue.some((c) => skill.do.includes(c)) ? 0.2 : 0
        // 2026-11-29 修：分母原来是 Math.max(skill.when.length, 1)。
        //   后果：`when` 越长，"命中 1 个词"的得分越低 —— 加词反而更难被叫醒。
        //   实测：when 4 个词要命中 3 个才过 0.35（(3/4)*0.6=0.45），
        //        when 6 个词要命中 4 个（(4/6)*0.6=0.40）。
        //   于是 31 条规则里 27 条 uses=0 —— 不是没机会用，是几乎不可能被注入。
        // 改成固定分母 2.5：命中 1 个词 = (1/2.5)*0.6 = 0.24，稳过阈值 0.20；
        // 命中 2 个 = 0.48，3 个及以上 = 封顶 0.60。有区分度，又不会 1 个词就进不来。
        // （先试过分母 3，命中 1 个正好 0.20，卡在阈值上，浮点一抖就掉。）
        const score = matched.size > 0 ? Math.min(1, matched.size / 2.5) + doBonus : 0
        return { skill, score: clamp(score * skill.strength, 0, 1), hits: matched.size, hitWords, strongHit }
      })
      // 2026-12-01 统一播放器（沙盒）：强词单命中就播；否则仍要 ≥minHits 个 when 词。
      // 误报的代价是「按错规矩办事」，漏报只是「没想起来」——误报更贵，所以门槛从严。
      .filter(({ score, hits, strongHit }) => (score >= threshold && hits >= minHits) || strongHit.length > 0)
      // 2026-12-01：强词命中优先，其次命中词数、分数、uses、strength。
      .sort((a, b) => ((b.strongHit?.length ?? 0) > 0 ? 1 : 0) - ((a.strongHit?.length ?? 0) > 0 ? 1 : 0)
        || (b.hits - a.hits) || (b.score - a.score)
        || ((b.skill.uses ?? 0) - (a.skill.uses ?? 0))
        || ((b.skill.strength ?? 0) - (a.skill.strength ?? 0)))
      .slice(0, limit)
  }

  /** Bi-temporal view: the concept's conclusion as of a point in time. */
  asOf(concept, at = Date.now()) {
    const node = this.concepts.get(concept)
    if (!node) return null
    const history = node.history ?? []
    const before = history.filter((entry) => entry.at <= at).sort((a, b) => b.at - a.at)[0]
    return { gist: before?.gist ?? null, at: before?.at ?? null, current: node.gist }
  }

  snapshot() {
    return {
      episodes: this.episodes.length,
      concepts: this.concepts.size,
      edges: this.edges.size,
      consolidated: this.episodes.filter((ep) => ep.consolidated).length,
      schema: this.episodes.filter((ep) => ep.schema).length,
      resident: this.episodes.filter((ep) => ep.resident).length,
      tagged: this.episodes.filter((ep) => ep.tagged).length,
      permastore: this.episodes.filter((ep) => ep.stability >= 180).length,
      avgStabilityDays: round3(this.episodes.reduce((sum, ep) => sum + ep.stability, 0) / Math.max(this.episodes.length, 1)),
      ...this.stats,
    }
  }

  exportEpisodes(limit = 100) {
    return this.episodes.slice(-limit).map((ep) => this._serialize(ep))
  }

  static exists(dir) {
    return fs.existsSync(path.join(dir, 'episodes.jsonl'))
  }
}
