/**
 * CerebrumService — the integration layer.
 *
 * It owns the four stateful subsystems (memory, affect, personality, self-model),
 * observes the DSH session log, and exposes the operations that tools and the
 * system prompt use. All state is per-workspace and survives restarts.
 *
 * Event pipeline:
 *   session/event(user/message)    -> turn buffer: what was asked
 *   session/event(tool/call)       -> turn buffer: what was done
 *   session/event(tool/result)     -> immediate affective outcome signal
 *   session/event(assistant/message) -> turn buffer: what was said
 *   session/event(turn/end)        -> appraise -> encode episode -> self-model -> maybe consolidate
 */

import fs from 'node:fs'
import path from 'node:path'
import { AffectSystem } from './core/affect.js'
import { isTrivialTurn } from './core/trivial.js'
import { Judge } from './core/judge.js'
import { MemoryStore, isCasualQuery } from './core/memory.js'
import { Personality } from './core/personality.js'
import { SdrEncoder } from './core/sdr.js'
import { clamp } from './core/math.js'
import { PRESETS } from './core/personality.js'
import { updateContext } from './core/plasticity.js'
import { tokenize } from './core/sdr.js'
import fsx from 'node:fs'
import px from 'node:path'
import { atomicWrite, DebouncedWriter, ensureDir, readJson, readStrictObject, workspaceSlug, writeJson } from './core/storage.js'
import { createDocMem } from './core/docmem.js'
import { scoreThreat } from './core/existence.js'
import { stripHostNoise } from './core/hostnoise.js'
import { toolFailure } from './core/toolfail.js'
import { BOT_ROOTS, LOG_DIR, normalizePath, WORKSPACE_ROOT } from './core/paths.js'

const MAX_PENDING_EVENTS = 600
// 2026-11-15 23:20 修：原来超过上限就永久 return，整场会话语义死亡（4 小时只字未记）。
// 现在改为「降级」：只保留主干事件（你的话 / 我的话），工具流水丢弃；每写一条情节，计数回落一半。
const BUFFER_CAPS = { user: 20, assistant: 20, tools: 50 }
// B22：进程内运行缓存的边界（sessions 只淘汰已结算会话，见 _session；personaCache 用 LRU）。
const MAX_SESSIONS = 256
const MAX_PERSONA_CACHE = 32
const WARN_LOG = px.join(LOG_DIR, 'service-warn.log')
function warnLog(line) {
  try {
    const fs2 = fsx
    fs2.mkdirSync(LOG_DIR, { recursive: true })
    fs2.appendFileSync(WARN_LOG, new Date().toISOString() + ' ' + line + '\n')
  } catch { /* ignore */ }
}

// 诊断日志：把文档线索那一环的实况写下来（2026-11-08 加，用完可删）
let __DBG_COUNT = 0
// 2026-11-16：默认静默，排查时设 CEREBRUM_DBG=1 才写日志（探针留着不碍事，但不再刷盘）
function dbg(line) {
  if (process.env.CEREBRUM_DBG !== '1') return
  if (__DBG_COUNT++ > 300) return
  try {
    fsx.mkdirSync(LOG_DIR, { recursive: true })
    fsx.appendFileSync(px.join(LOG_DIR, 'cerebrum-dbg.log'),
      new Date().toISOString() + ' ' + line + '\n')
  } catch { /* ignore */ }
}

function docLog(line) {
  if (process.env.CEREBRUM_DOC_LOG !== '1') return // 默认静默；排查时设 CEREBRUM_DOC_LOG=1
  try {
    const f = px.join(LOG_DIR, 'docinject.log')
    fsx.mkdirSync(px.dirname(f), { recursive: true })
    fsx.appendFileSync(f, new Date().toISOString() + ' ' + line + '\n')
  } catch { /* ignore */ }
}

/**
 * 非核心的服务层小状态（personas.json / intentions.json）：沿用 storage.readJson 的读法——
 * 缺失/损坏 → fallback（损坏时 storage 会先备份 + 登记 corrupt，后续写入被 ECORRUPT 拒）。
 * 2026-12-26 (Phase 2.5, C3): 原来 service 自实现的 readStateJson（copy+warn+默认值）已删除。
 */
const readStateJson = (file, fallback) => readJson(file, fallback)

/**
 * C3 三件核心状态（personality.json / affect.json / self.json）的读法：
 *   - 文件不存在 → null（合法新装，调用方给默认值）；
 *   - 存在但 0 字节 / 解析失败 / 非普通对象 → storage.readStrictObject 先按原字节备份
 *     `<file>.corrupt-<ts>-<pid>-<rand>` 并登记 corrupt，然后 THROW（ECORRUPT）。
 * 这里绝不返回默认值、绝不继续构造 —— 否则随后的 flush 会把默认值写回覆盖原文件。
 */
const readCoreState = (file) => {
  try {
    return readStrictObject(file)
  } catch (error) {
    try { warnLog(`核心状态文件损坏，拒绝回退默认值：${file}（${error?.code ?? 'ERR'}；备份 ${error?.backup ? px.basename(error.backup) : '无'}）`) } catch { /* ignore */ }
    throw error
  }
}

// 2026-12-26 (Phase 2.5, B4): forget({query}) 的最低证据门槛。
// recall 的 probability 是 sigmoid 压缩（无关 query 也可能 >0.8），lex 是「相对最强候选」归一的
// （只有一个候选时任何词面重叠都算 1）；两者单独都不能当「这条就是你说的那件事」的证据。
// 用 SDR 余弦 parts.similarity 作内容证据：探针里无关 query 的 top1 ≤0.055，相关 query ≥0.439。
const FORGET_QUERY_MIN_PROBABILITY = 0.5
const FORGET_QUERY_MIN_SIMILARITY = 0.25

const POSITIVE = /(谢谢|感谢|很好|不错|完美|漂亮|棒|对的|正确|可以|同意|太好了|辛苦|thanks|thank you|great|perfect|nice|correct|works|good job)/i
const NEGATIVE = /(不对|错了|失败|糟糕|不行|太慢|崩溃|报错|为什么还|又错|垃圾|差劲|wrong|failed|broken|bad|slow|crash|error)/i
const IMPORTANT = /(重要|必须|务必|永远|记住|关键|决定|承诺|不要忘记|deadline|critical|must|remember|never|always|promise)/i
const URGENT = /(马上|立刻|紧急|今天|截止|尽快|asap|urgent|today|deadline)/i
const GOAL = /(目标|计划|打算|需要完成|要交付|goal|plan|deliver|objective)/i
const RISK = /(风险|危险|事故|回滚|删|覆盖|生产|线上|失败|报错|risk|danger|rollback|delete|production|failure)/i

const timeAgo = (at, now) => {
  const delta = Math.max(0, now - at)
  if (delta < 60e3) return '刚刚'
  if (delta < 60 * 60e3) return `${Math.round(delta / 60e3)} 分钟前`
  if (delta < 24 * 60 * 60e3) return `${Math.round(delta / (60 * 60e3))} 小时前`
  return `${Math.round(delta / (24 * 60 * 60e3))} 天前`
}

// 2026-11-16：宿主消息结构不止一种（text / input_text / output_text / 纯字符串 /
// message.text / parts[]），原来只认 content[].type==="text"，导致用户那句永远是空的。
const TEXT_BLOCK_TYPES = new Set(['text', 'input_text', 'output_text', 'user_text', 'assistant_text'])
const textOf = (message) => {
  if (typeof message === 'string') return message.trim()
  if (!message || typeof message !== 'object') return ''
  if (typeof message.text === 'string' && message.text.trim()) return message.text.trim()
  if (typeof message.content === 'string' && message.content.trim()) return message.content.trim()
  const parts = []
  const grab = (arr) => {
    if (!Array.isArray(arr)) return
    for (const block of arr) {
      if (!block || typeof block !== 'object') {
        if (typeof block === 'string') parts.push(block)
        continue
      }
      const type = String(block.type ?? block.kind ?? '')
      if (typeof block.text === 'string' && (TEXT_BLOCK_TYPES.has(type) || type === '')) {
        parts.push(block.text)
      } else if (typeof block.content === 'string' && TEXT_BLOCK_TYPES.has(type)) {
        parts.push(block.content)
      }
    }
  }
  grab(message.content)
  if (parts.length === 0) grab(message.parts)
  if (parts.length === 0 && message.data) grab(message.data.content)
  return parts.join('\n').trim()
}

const toolCallsOf = (message) => {
  const content = message?.content
  if (!Array.isArray(content)) return []
  return content
    .filter((block) => block?.type === 'tool-call' && typeof block.name === 'string')
    .map((block) => ({ id: block.id, name: block.name, arguments: block.arguments }))
}

/**
 * 摘要拼装（2026-11-18 从方法内抽到模块级）
 * 唯一实现——测试直接 import 它，避免"测试里复制一份逻辑"导致假绿。
 * 规则沿革：
 *   2026-11-08 抽不出 user 内容 → 退助手；2026-11-14 加 8 字闸；
 *   2026-11-16 助手门槛降到 3 字；2026-11-18 短但不是纯客套的也留（"收工""到家啦"），
 *   兜底从「遇到问题（N 个工具调用）」改成「工具动作 N 次」——占位符不是摘要。
 */
const FILLER_ONLY = new Set([
  '嗯', '好', '在', '在吗', '收到', '看到了吗', '好了', '行', '可以', 'ok', '好的',
  '嗯嗯', '做', '继续', '去吧', '好，去吧', '对', '是', '不', '没有',
])
const stripMdText = (s) =>
  String(s || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[`*_>#|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

export function composeSummary({ userText = '', assistantText = '', errors = 0, tools = [] } = {}) {
  const pick = (s) => {
    const c = stripMdText(s)
    const bare = c.replace(/[，。！？、,.\s]/g, '')
    if (!c || FILLER_ONLY.has(bare)) return ''
    return c
  }
  const userClause = pick(firstClause(userText || '', 56))
  const asst = pick(firstClause(assistantText || '', 48))
  const clause = userClause || (asst.length >= 3 ? asst : '')
  const outcome = errors > 0 ? '遇到问题' : ''
  if (clause) return outcome ? `${clause.slice(0, 56)} → ${outcome}` : clause.slice(0, 56)
  return tools.length ? `工具动作 ${tools.length} 次` : '一段对话'
}

const firstClause = (text, limit = 80) => {
  const clean = text.replace(/\s+/g, ' ').trim()
  const clause = clean.split(/[。！？!?\n]/)[0] ?? clean
  return clause.length > limit ? `${clause.slice(0, limit - 1)}…` : clause
}

const sentiment = (text) => {
  if (POSITIVE.test(text)) return 1
  if (NEGATIVE.test(text)) return -1
  return 0
}

/**
 * bot 会话判定：cwd 落在任意一个 BOT_ROOTS 下面的，不计入主工作区记忆库
 * （也不允许通过工具读取，见 tools.js 的 ownerGate）。
 */
const isBotWorkspace = (cwd) => {
  if (typeof cwd !== 'string' || !cwd.trim()) return false
  const norm = normalizePath(cwd)
  return BOT_ROOTS.some((root) => norm === root || norm.startsWith(root + '\\'))
}

export class CerebrumService {
  constructor(config, { logger = console } = {}) {
    this.config = config
    this.logger = logger
    this.dir = config.dataDir
    ensureDir(this.dir)

    // C3: 三件核心状态严格读（坏文件 → 备份+ECORRUPT 抛出，构造中止；不回退默认写回）
    const savedPersonality = readCoreState(path.join(this.dir, 'personality.json'))
    this.personality = savedPersonality ? Personality.fromJSON(savedPersonality) : new Personality(config.personality)
    this.affect = new AffectSystem({
      personality: this.personality,
      state: readCoreState(path.join(this.dir, 'affect.json')),
    })
    this.encoder = new SdrEncoder({ dim: config.memory.dim, k: config.memory.sparsity })
    /**
     * One self, several project memories. Affect/personality/self live in the
     * default directory; each session's `header.cwd` gets its own episode store,
     * so two workspaces do not contaminate each other's recall.
     */
    this.stores = new Map()
    this.memory = this._storeForDir(this.dir)
    this.judgeLayer = null
    this.self = this._loadSelf()
    this.personaOverrides = readStateJson(path.join(this.dir, 'personas.json'), { global: null, workspaces: {} }) ?? { global: null, workspaces: {} }
    this.personaCache = new Map()
    this.intentions = readStateJson(path.join(this.dir, 'intentions.json'), [])
    this.writer = new DebouncedWriter({ delayMs: 500, label: 'cerebrum' })
    this.sessions = new Map()
    this.turnCount = 0
    this.lastConsolidateAt = Date.now()
    this.startedAt = Date.now()

    // Cold-start initialization: on a fresh empty store (or when core state files are missing
    // under XU_CORE_ALLOW_EMPTY_STORE=1), atomically persist valid initial state so subsequent
    // strict fail-closed checks pass immediately without manual intervention.
    const coreFiles = ['affect.json', 'personality.json', 'self.json']
    const needsColdInit = Boolean(config.isFreshEmpty) || coreFiles.some((f) => !fs.existsSync(path.join(this.dir, f)))
    if (needsColdInit) {
      ensureDir(this.dir)
      ensureDir(LOG_DIR)
      if (!fs.existsSync(path.join(this.dir, 'affect.json'))) {
        writeJson(path.join(this.dir, 'affect.json'), this.affect.toJSON())
      }
      if (!fs.existsSync(path.join(this.dir, 'personality.json'))) {
        writeJson(path.join(this.dir, 'personality.json'), this.personality.toJSON())
      }
      if (!fs.existsSync(path.join(this.dir, 'self.json'))) {
        writeJson(path.join(this.dir, 'self.json'), this.self)
      }
      const epPath = path.join(this.dir, 'episodes.jsonl')
      if (!fs.existsSync(epPath)) {
        atomicWrite(epPath, '')
      }
    }
  }

  _storeForDir(dir) {
    ensureDir(dir)
    let store = this.stores.get(dir)
    if (!store) {
      store = new MemoryStore({
        dir,
        encoder: this.encoder,
        maxEpisodes: this.config.memory.maxEpisodes,
        baseLevelDecay: this.config.memory.baseLevelDecay,
        attractor: this.config.memory.attractor,
      }).load()
      this.stores.set(dir, store)
    }
    return store
  }

  _storeForCwd(cwd) {
    if (this.config.fixedDataDir) return this.memory
    const dir = path.join(this.config.home, 'cerebrum', workspaceSlug(cwd || this.config.cwd))
    return this._storeForDir(dir)
  }

  _storeForState(state) {
    if (!state?.dir) return this.memory
    return this._storeForDir(state.dir)
  }

  _storeForSession(sessionId) {
    const state = sessionId ? this.sessions.get(sessionId) : null
    return state?.dir ? this._storeForDir(state.dir) : this.memory
  }

  /**
   * Layered persona resolution: session > workspace > global.
   * The scoped persona drives wording and decision parameters; affect and the
   * self stay global — one self, several masks.
   */
  _personaFor(sessionId) {
    const state = sessionId ? this.sessions.get(sessionId) : null
    const override =
      state?.persona ??
      (state?.cwd ? this.personaOverrides.workspaces?.[state.cwd] : null) ??
      this.personaOverrides.global ??
      null
    if (!override) return this.personality
    const preset = typeof override.preset === 'string' ? override.preset : this.personality.preset
    const traits = override.traits && typeof override.traits === 'object' ? override.traits : {}
    const key = `${preset}|${JSON.stringify(traits)}`
    const hit = this.personaCache.get(key)
    if (hit) {
      // B22：命中移到队尾（LRU）。
      this.personaCache.delete(key)
      this.personaCache.set(key, hit)
      return hit
    }
    const persona = new Personality({ preset, traits: { ...this.personality.genome, ...traits }, values: this.personality.values, drift: 0 })
    this.personaCache.set(key, persona)
    // B22：有界缓存，防止 preset/traits 组合不断变化时无限增长。
    if (this.personaCache.size > MAX_PERSONA_CACHE) {
      const oldest = this.personaCache.keys().next().value
      if (oldest !== undefined) this.personaCache.delete(oldest)
    }
    return persona
  }

  // ---- persistence ---------------------------------------------------------

  _loadSelf() {
    const fresh = {
      identity: '一个借助 DeepSeek Harness 工作的认知体；记忆、情绪与性格共同构成“我”的连续性。',
      values: [...this.personality.values],
      goals: [],
      themes: [],
      milestones: [],
      counters: { turns: 0, tools: 0, successes: 0, failures: 0, emotions: {} },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    const saved = readCoreState(path.join(this.dir, 'self.json'))
    if (!saved || typeof saved !== 'object') return fresh
    return {
      ...fresh,
      ...saved,
      values: Array.isArray(saved.values) && saved.values.length > 0 ? saved.values : fresh.values,
      goals: Array.isArray(saved.goals) ? saved.goals.slice(0, 12) : [],
      themes: Array.isArray(saved.themes) ? saved.themes.slice(0, 12) : [],
      milestones: Array.isArray(saved.milestones) ? saved.milestones.slice(-20) : [],
      counters: { ...fresh.counters, ...(saved.counters ?? {}), emotions: { ...(saved.counters?.emotions ?? {}) } },
    }
  }

  _schedulePersist() {
    this.writer.schedule('affect', () => writeJson(path.join(this.dir, 'affect.json'), this.affect.toJSON()))
    this.writer.schedule('personality', () => writeJson(path.join(this.dir, 'personality.json'), this.personality.toJSON()))
    this.writer.schedule('personas', () => writeJson(path.join(this.dir, 'personas.json'), this.personaOverrides))
    this.writer.schedule('intentions', () => writeJson(path.join(this.dir, 'intentions.json'), this.intentions))
    this.writer.schedule('self', () => writeJson(path.join(this.dir, 'self.json'), this.self))
    for (const [dir, store] of this.stores) this.writer.schedule(`memory:${dir}`, () => store.flush())
  }

  flush() {
    this._schedulePersist()
    this.writer.flush()
  }

  /** Close the open event for one session and write it as an episode. */
  flushSession(sessionId) {
    const state = this.sessions.get(sessionId)
    if (!state?.segment) return null
    const store = this._storeForState(state)
    return this._flushSegment(state, store, { now: Date.now(), emotion: this.affect.emotion }) ?? null
  }

  dispose() {
    try {
      for (const sessionId of this.sessions.keys()) this.flushSession(sessionId)
      this.affect.decay(Date.now())
      this.flush()
      this.writer.close() // Phase 1b: flush + mark closed so no debounced write can be re-armed after dispose
    } catch (error) {
      this.logger?.error?.('[cerebrum] dispose failed:', error?.message ?? error)
    }
  }

  // ---- session observation -------------------------------------------------

  _session(id) {
    let state = this.sessions.get(id)
    if (!state) {
      // B22：sessions 有界。只淘汰「没有打开 segment」的最旧会话（内容都已结算写入 store/pending），
      // 有未结算段的会话绝不淘汰，避免丢记忆；被淘汰的会话下次事件进来会重建运行状态。
      if (this.sessions.size >= MAX_SESSIONS) {
        for (const [oldId, old] of this.sessions) {
          if (oldId === id || old?.segment) continue
          this.sessions.delete(oldId)
          break
        }
      }
      state = { id, turn: 0, user: [], assistant: [], tools: [], errors: 0, success: 0, startedAt: Date.now(), lastUserText: '', events: 0, cwd: null, dir: null, context: null, wm: [], segment: null, pendingChecked: false, lastTurnAt: 0, lastBoundaryAt: 0, turnMemory: { read: [], wrote: [] }, prevConcepts: [], lastUserSeq: null, persona: null }
      this.sessions.set(id, state)
    }
    return state
  }

  // ---- crash-safe pending segment ------------------------------------------

  _pendingFile(state) {
    const store = this._storeForState(state)
    return path.join(store.dir, 'pending', `${String(state.id).replace(/[^\w.-]/g, '_')}.json`)
  }

  _savePending(state, segment) {
    if (!state || !segment) return
    try {
      const file = this._pendingFile(state)
      ensureDir(path.dirname(file))
      writeJson(file, { savedAt: Date.now(), segment })
    } catch (error) {
      this.logger?.warn?.('[cerebrum] pending segment write failed:', error?.message ?? error)
    }
  }

  _loadPending(state) {
    try {
      const file = this._pendingFile(state)
      if (!fs.existsSync(file)) return null
      const data = readJson(file, null)
      const segment = data?.segment
      if (!segment || !Array.isArray(segment.turns) || segment.turns.length === 0) return null
      // Guard against an ancient pending file resurfacing after a long break.
      const age = Date.now() - Number(segment.lastAt ?? 0)
      if (age > 24 * 60 * 60 * 1000) return null
      return segment
    } catch {
      return null
    }
  }

  _clearPending(state) {
    try {
      fs.rmSync(this._pendingFile(state), { force: true })
    } catch {
      /* best effort */
    }
  }

  /**
   * Observe one session event. Never throws into the loop: a broken memory
   * write must not fail a turn.
   */
  onSessionEvent(session, event) {
    try { docLog('evt type=' + String(event?.type)) } catch {}
    try { dbg('evt ' + String(event?.type) + ' sid=' + String(session?.id ?? '?').slice(-8)) } catch {}
    try {
      if (!event || typeof event.type !== 'string') return
      // bot 会话的经历不计入主工作区记忆库（见 isBotWorkspace）
      const evtCwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : ''
      if (isBotWorkspace(evtCwd)) return
      const id = String(session?.id ?? 'unknown')
      const state = this._session(id)
      if (!state.dir) {
        const cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : this.config.cwd
        state.cwd = cwd
        state.dir = this._storeForCwd(cwd).dir
      }
      // Crash recovery: once the workspace is known, restore an open event that a
      // previous process persisted (writes happen per turn, see _savePending).
      if (!state.pendingChecked) {
        state.pendingChecked = true
        if (!state.segment) state.segment = this._loadPending(state)
      }
      const overLimit = state.events++ > MAX_PENDING_EVENTS
      if (overLimit) {
        if (!state.limitWarned) {
          state.limitWarned = true
          warnLog('事件超限降级：sid=' + id + ' events=' + state.events + '（此后只记主干，工具流水丢弃）')
        }
        // 2026-11-16 修：turn/end 也必须留下——写情节靠它结算。
        // 原来只留消息，结果超限后 _finishTurn 永不触发，捕获静默停摆（今天 09:17→13:45 全丢）。
        const trunk = event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'turn/end'
        if (!trunk) return
      }

      switch (event.type) {
        case 'user/message': {
          const text = textOf(event.data?.message ?? event.data)
          try {
            if (!this.__userMsgLogged) this.__userMsgLogged = 0
            if (this.__userMsgLogged < 3) {
              this.__userMsgLogged++
              dbg('usermsg#' + this.__userMsgLogged + ' textLen=' + text.length + ' raw=' + JSON.stringify(event.data?.message).slice(0, 260))
            }
          } catch { /* ignore */ }
          // 2026-11-16：系统提醒/环境上下文也是以 user/message 发进来的，不是用户说的话，跳过
          if (/^\s*(<(system-reminder|environment_context|user_info)|Current runtime context)/i.test(text) ||
              /Instructions from:\s*~\/.agents/i.test(text.slice(0, 400))) {
            try { dbg('skip reminder len=' + text.length) } catch {}
            return
          }
          // 同一条重复发（重放/补发）不重复记
          if (state.lastUserText && text === state.lastUserText) {
            try { dbg('skip dup-user') } catch {}
            return
          }
          if (text.length === 0) {
            try {
              dbg('user-text-empty raw=' + JSON.stringify(event.data?.message).slice(0, 320))
            } catch { /* ignore */ }
            return
          }
          state.user.push(text.slice(0, 1500))
          if (state.user.length > BUFFER_CAPS.user) state.user.splice(0, state.user.length - BUFFER_CAPS.user)
          state.lastUserText = text.slice(0, 800)
          state.turnUserText = text.slice(0, 800)  // 2026-11-16：本轮原话，结算缓冲为空时兜底
          this._lastUserText = state.lastUserText
          try { docLog('event user sid=' + String(session?.id ?? '') + ' len=' + text.length) } catch {}
          if (Number.isFinite(event.seq)) state.lastUserSeq = event.seq
          state.turnMemory = { read: [], wrote: [] }
          break
        }
        case 'assistant/message': {
          const text = textOf(event.data?.message ?? event.data)
          if (text.length > 0) state.assistant.push(text.slice(0, 1500))
          if (state.assistant.length > BUFFER_CAPS.assistant) state.assistant.splice(0, state.assistant.length - BUFFER_CAPS.assistant)
          for (const call of toolCallsOf(event.data?.message ?? event.data)) this._noteTool(state, call)
          break
        }
        case 'tool/call': {
          this._noteTool(state, {
            id: event.data?.callId,
            name: event.data?.name,
            arguments: event.data?.arguments,
          })
          break
        }
        case 'tool/result': {
          const message = event.data?.message ?? event.data
          // 2026-11-17：宿主字段是 toolCallId（不是 callId）
          const callId = message?.toolCallId ?? message?.callId
          const call = state.tools.find((tool) => tool.callId === callId) ?? state.tools[state.tools.length - 1]
          const resultText = textOf(message)
          // 2026-11-17：失败不只看 isError，还要看结果里的退出码（业务失败占 3.5%）
          const failure = toolFailure(message, resultText)
          const isError = failure.failed
          if (call) {
            call.ok = !isError
            call.result = resultText.slice(0, this.config.autoCapture.toolResultChars)
          }
          if (isError) {
            if (failure.probe) {
              // 2026-12-13：探测性失败（脚本/命令/路径不存在）——「扑空」不是受挫。
              // 不记 errors（否则一次试探就把整轮判成挫败）；留一条 probe 记录给睡眠看。
              state.toolFails = state.toolFails ?? []
              state.toolFails.push({ name: call?.name ?? 'unknown', reason: failure.reason, kind: 'probe' })
            } else {
              state.errors++
              // 2026-11-17：记下"哪个工具、为什么失败"——睡眠分组要用，不记就只剩个数字
              state.toolFails = state.toolFails ?? []
              state.toolFails.push({ name: call?.name ?? 'unknown', reason: failure.reason || 'failed' })
              // 2026-12-14：同回合连续失败递减（0.55 → 0.3 → 0.15）。
              // 排错时连超时两次不该把 5-HT 打穿、误触自己刚上的红灯写守门。
              const failMag = state.toolFails.length <= 1 ? 0.55 : state.toolFails.length === 2 ? 0.3 : 0.15
              this.affect.outcome({ success: false, magnitude: failMag, cause: `工具 ${call?.name ?? '未知'} 失败` })
            }
          } else {
            state.success++
          }
          break
        }
        case 'turn/end': {
          const reason = event.data?.reason
          const turn = Number(event.data?.turn)
          if (Number.isFinite(turn)) state.turn = turn
          this._finishTurn(state, reason)
          break
        }
        default:
          break
      }
    } catch (error) {
      // 2026-11-16：顺手写进我们自己的日志——this.logger 写哪儿看不见
      try { dbg('ERR ' + String(error?.stack || error?.message || error).slice(0, 300)) } catch {}
      this.logger?.error?.('[cerebrum] session event handling failed:', error?.message ?? error)
    }
  }

  _noteTool(state, call) {
    if (!call?.name || call.name.startsWith('cerebrum_')) return
    state.tools.push({ callId: call.id, name: call.name, args: call.arguments, ok: null, result: '' })
  }

  // ---- turn -> episode -----------------------------------------------------

  _finishTurn(state, reason) {
    try { dbg('finish reason=' + JSON.stringify(reason) + ' user=' + (state.user || []).join('').length + ' asst=' + (state.assistant || []).join('').length) } catch {}
    const store = this._storeForState(state)
    // 2026-11-16：缓冲为空时回退到“本轮用户原话”（多步 turn 里缓冲会被提前清空）
    const rawUserText = (state.user.join('\n').trim() || String(state.turnUserText || '')).trim()
    // 2026-11-17：宿主注入的运行期上下文在源头就清掉。
    // 这一处影响整条下游：重要性、情绪评价、摘要、工作记忆——全吃 userText。
    const userText = stripHostNoise(rawUserText)
    const assistantText = state.assistant.join('\n').trim()
    const tools = state.tools.filter((tool) => tool.ok !== null)
    state.user = []
    state.assistant = []
    state.tools = []
    const errors = state.errors
    const successes = state.success
    state.errors = 0
    state.success = 0
    if (userText.length + assistantText.length < this.config.autoCapture.minChars) {
      try { dbg('skip minChars total=' + (userText.length + assistantText.length)) } catch {}
      return undefined
    }
    if (!this.config.autoCapture.enabled) return undefined
    if (reason?.kind === 'aborted') {
      state.segment = null
      this._clearPending(state)
      return undefined
    }

    // 2026-11-18 发现 / 2026-11-24 修（#18）：过场回合不该入库。
    // 判据见 core/trivial.js；开关 CEREBRUM_CAPTURE_FILTER=0 可整条关掉。
    const trivial = isTrivialTurn({ userText, assistantText, tools, errors })
    if (trivial.trivial) {
      try { dbg('skip trivial reason=' + trivial.reason + ' user=' + JSON.stringify(userText.slice(0, 20))) } catch {}
      return undefined
    }

    const now = Date.now()
    const gapMs = state.lastTurnAt > 0 ? now - state.lastTurnAt : 0
    state.lastTurnAt = now

    const toolLine = tools
      .slice(0, 6)
      .map((tool) => `${tool.name}${tool.ok ? '✓' : '✗'}${tool.result ? `(${firstClause(tool.result, 60)})` : ''}`)
      .join('、')

    const turnText = [
      `用户：${firstClause(userText, 220)}`,
      assistantText ? `助手：${firstClause(assistantText, 260)}` : '',
      toolLine ? `工具：${toolLine}` : '',
    ].filter(Boolean).join('\n')

    const turnCode = this.encoder.encode(turnText)
    // Segmentation looks at what the user brought in, not at the assistant's
    // boilerplate: an identical "sure, continuing" reply must not hide a topic shift.
    // Surprise blends two brain signals: how unlike past events (reactive, cosine)
    // and how unexpected relative to the temporal prediction (predictive, HTM).
    const eventCode = this.encoder.encode(userText)
    const reactive = this._surprise(store, eventCode, state.segment)
    const active = store.conceptsOf(userText, 6)
    const predicted = store.predictNext(state.prevConcepts)
    const predictedHits = active.filter((concept) => predicted.includes(concept)).length
    const anomaly = active.length > 0 ? 1 - predictedHits / active.length : 0
    const surprise = clamp(0.6 * reactive + 0.4 * anomaly)
    store.learnTransition(state.prevConcepts, active)
    state.prevConcepts = active
    const userSentiment = sentiment(userText) || sentiment(assistantText)
    // 只看用户话语是否有正面情绪，避免把助手回复里的「正确/可以/不错」误算作低自因。
    const ownerPositive = sentiment(userText) > 0
    const goalish = GOAL.test(userText)
    const importance = clamp(
      0.22 +
        0.12 * Math.min(userText.length / 120, 1) +
        0.2 * (IMPORTANT.test(userText) ? 1 : 0) +
        0.12 * (goalish ? 1 : 0) +
        0.1 * Math.min(tools.length / 3, 1) +
        0.12 * Math.min(errors / 2, 1) +
        0.1 * (Math.abs(userSentiment) > 0 ? 1 : 0),
    )

    const risky = RISK.test(userText)
    const positiveSignal =
      userSentiment > 0 ||
      /(已经|已(完成|修复|更新|部署|回滚|提交|通过|解决|删除)|通过了|成功了|修好了|搞定了|问题解决了|done|fixed|passed|resolved|rolled back)/i.test(assistantText)
    const actedOk = errors === 0 && successes > 0
    const congruent = errors > 0
      ? -0.5 + 0.2 * Math.max(0, userSentiment)
      : 0.12 + (actedOk ? 0.3 : 0) + (positiveSignal ? 0.28 : 0) + 0.4 * Math.max(0, userSentiment)
    const dims = {
      relevance: clamp(0.45 + 0.25 * Math.min(userText.length / 200, 1) + 0.2 * (goalish ? 1 : 0) + 0.1 * Math.min(tools.length / 2, 1)),
      congruence: clamp(congruent, -1, 1),
      novelty: clamp(0.15 + 0.35 * surprise),
      certainty: clamp(0.72 - 0.35 * Math.min(errors, 2) - (risky ? 0.12 : 0)),
      // agency（自因，OT 门槛 <0.5）：先看本轮工具调用次数（tools ≥ 2），再看用户正面反馈。
      // errors > 0 时取 0.5 中性值。
      agency: errors > 0 ? 0.5 : tools.length >= 2 ? 0.9 : ownerPositive ? 0.2 : 0.5,
      control: clamp(userSentiment > 0 ? 0.45 : errors > 0 ? 0.35 : 0.8),
      norm: 0,
      urgency: clamp(0.2 + 0.45 * (URGENT.test(userText) ? 1 : 0) + (risky ? 0.2 : 0)),
      magnitude: clamp(0.3 + 0.3 * (errors > 0 ? 1 : 0) + 0.2 * Math.min(tools.length / 3, 1) + 0.15 * (IMPORTANT.test(userText) ? 1 : 0) + (risky ? 0.1 : 0)),
    }
    // Goal utility (GAMYGDALA): progress toward stated goals modulates congruence.
    dims.congruence = clamp(dims.congruence + 0.4 * this._goalDesirability(userText, { errors, successes }), -1, 1)
    // 摘要（2026-11-08 修）：原来直接拼 `${firstClause(userText)} → 结果`。
    // 当 userText 抽不出内容时前半段为空，存下来就是 `→ 给出了回应` 这种空壳
    // （41 条里出现过 4 条，且不报错、只静默变糊）。
    // 现在：前半段为空就退到"助手说了什么/动了什么"；没有前半段时补工具数，保证"有信息"。
    // 再加一层：清掉 markdown 符号（`**` 之类会漏进摘要，2026-11-08 04:20 发现）。
    // 摘要拼装：2026-11-18 抽到模块级 composeSummary（唯一实现，测试直接调它）
    const summary = composeSummary({ userText, assistantText, errors, tools })
    const emotion = this.affect.appraise(dims, { cause: summary, now })
    if (errors === 0) this.affect.outcome({ success: true, magnitude: 0.25 + 0.35 * Math.min(successes, 2) / 2, now })

    // Temporal context drifts with every turn; the episode keeps the snapshot taken at close.
    state.context = updateContext(state.context, turnCode, { k: this.encoder.k })
    this._pushWorkingMemory(state, { summary, importance, at: now })
    this._maybeReconsolidate(state, store, { userText, errors, summary, now })
    // 2026-12-01 三段信号②③（沙盒）：只认回复里显式写的 {used: <id>} / {used: <id>: ok|fail}，
    // 而且只认本轮真播过的规则。旧版「播出即 uses+1、成败=工具没报错」不再执行——
    // 那个算法测的是播出率，不是采用率，是自进化断掉的根因。
    const shownIds = new Set(Array.isArray(state.shownRuleIds) ? state.shownRuleIds : [])
    const usedRe = /\{used:\s*(sk_[A-Za-z0-9_]+)(?:\s*:\s*(ok|fail))?\s*\}/g
    const adopted = []
    let um
    while ((um = usedRe.exec(assistantText)) !== null) {
      const id = um[1]
      const verdict = um[2] || null
      if (shownIds.size > 0 && !shownIds.has(id)) continue
      adopted.push({ id, success: verdict === 'ok' ? true : verdict === 'fail' ? false : null })
    }
    // 2026-12-14：learningRate 接线——规则强化量随专注度（ACh/NE）缩放，基线 1.0。
    if (adopted.length > 0) store.skillLearnRate = this._skillLearnRate()
    for (const { id, success } of adopted) {
      try { store.adoptSkill(id, { success, now }) } catch { /* 记账失败不影响主流程 */ }
    }
    if (adopted.length > 0) {
      try { dbg('adopt ' + JSON.stringify(adopted)) } catch {}
    }
    state.shownRuleIds = []
    state.usedSkillId = null
    this._lastUsedSkillId = null
    // 2026-12-01：播出去重状态随轮清空——否则同一句话在下一轮会被当成「已记过」挡掉
    state.lastShownSig = null
    state.shownTurn = null

    // A boundary closes the *previous* event before this turn joins a new one:
    // the shift is what starts the new event, it does not belong to the old one.
    const startsNewEvent =
      Boolean(state.segment) &&
      (surprise >= this.config.segmentation.surpriseThreshold ||
        gapMs >= this.config.segmentation.gapMs ||
        state.segment.turns.length >= this.config.segmentation.maxTurns)
    if (startsNewEvent) this._flushSegment(state, store, { now, emotion })

    if (!state.segment) {
      state.segment = {
        turns: [],
        lines: [],
        summaries: [],
        importance: 0,
        weight: 0,
        affect: { v: 0, a: 0, d: 0 },
        errors: 0,
        toolCount: 0,
        toolNames: [],
        minV: 0,     // 2026-11-16：本段最负的一轮（负向优先用）
        lastV: 0,    // 本段最后一轮
        startedAt: now,
        lastAt: now,
        seqs: [],
      }
    }
    const segment = state.segment
    segment.turns.push(state.turn || segment.turns.length + 1)
    if (Number.isFinite(state.lastUserSeq)) segment.seqs.push(state.lastUserSeq)
    // 2026-11-17：入账前清掉宿主注入的运行期上下文，否则摘要被 "Time sampled while…" 污染
    segment.lines.push(stripHostNoise(turnText))
    segment.summaries.push(summary)
    segment.importance = Math.max(segment.importance, importance)
    segment.weight += 1
    const turnV = Number.isFinite(emotion?.v) ? emotion.v : this.affect.valence
    segment.affect.v += turnV
    if (turnV < (segment.minV ?? 0)) segment.minV = turnV
    segment.lastV = turnV
    // 2026-11-16：逐轮 v 日志（验“真实里会不会负”用；无 AI 成本，只写一行）
    // 2026-12-11：扩六列调质 + 探索率（仪表化：先有数据再定阈值）
    try {
      const nmx = this.affect.neuromods
      // 2026-12-12：日志记动态探索率（affect.exploration(base)），和灯/状态卡同一个数。
      // 12-11 起这一列是静态人格参数（0.584 恒定），观测期看不出任何变化。
      const _expBaseLog = Number(this.affect.personality?.params?.().exploration)
      const expx = Number.isFinite(_expBaseLog) ? Number(this.affect.exploration(_expBaseLog)) : NaN
      fsx.mkdirSync(LOG_DIR, { recursive: true })
      fsx.appendFileSync(px.join(LOG_DIR, 'turn-v.log'),
        [new Date(now).toISOString(), String(state?.id || '').slice(-8), String(state?.turn ?? ''),
         turnV.toFixed(3), Number(this.affect.valence).toFixed(3), String(errors), importance.toFixed(2),
         String(emotion?.label || ''),
         Number(nmx.da).toFixed(3), Number(nmx.ser).toFixed(3), Number(nmx.ne).toFixed(3),
         Number(nmx.ach).toFixed(3), Number(nmx.ot).toFixed(3), Number(nmx.end).toFixed(3),
         Number.isFinite(expx) ? expx.toFixed(3) : '-1'].join('\t') + '\n')
    } catch { /* 日志失败不影响主流程 */ }
    segment.affect.a += this.affect.arousal
    segment.affect.d += 0.5 + 0.5 * this.affect.emotion.intensity
    segment.errors += errors
    // 2026-11-17：把本轮的失败明细带进段落（睡眠分组用）
    segment.toolFails = [...(segment.toolFails || []), ...(state.toolFails || [])].slice(-20)
    state.toolFails = []
    segment.toolCount += tools.length
    segment.toolNames = [...new Set([...(segment.toolNames || []), ...tools.map((t) => t.name)])]
    segment.lastAt = now
    segment.code = eventCode
    // Crash-safe: the open event is persisted after every turn, so a host crash
    // costs at most the current turn instead of the whole open event.
    this._savePending(state, segment)

    // A high-stakes or failed turn is its own episode; do not dissolve it into a
    // longer event where its lesson would be averaged away.
    if (importance >= 0.72 || errors > 0) {
      const flushed = this._flushSegment(state, store, { now, emotion })
      try { dbg('flushed id=' + (flushed?.id || 'null') + ' imp=' + importance.toFixed(2) + ' err=' + errors) } catch {}
      // 每写出一条情节，事件预算回落一半（防止长会话被一次性上限卡死）
      state.events = Math.floor((state.events || 0) * 0.5)
      state.limitWarned = false
      return flushed
    }
    return undefined
  }

  _surprise(store, code, segment) {
    let max = 0
    for (const ep of store.episodes.slice(-40)) max = Math.max(max, this.encoder.similarity(code, ep.code))
    // The open event is not in the store yet; without it every continuation would
    // look maximally surprising and split into a memory per turn.
    if (segment?.code) max = Math.max(max, this.encoder.similarity(code, segment.code))
    return clamp(1 - max)
  }

  /** PFC working memory: 4±1 slots, evicted by low recency × importance. */
  _pushWorkingMemory(state, item) {
    const slots = this.config.workingMemory.slots
    state.wm.push(item)
    while (state.wm.length > slots) {
      let worst = 0
      let worstScore = Infinity
      state.wm.forEach((slot, index) => {
        const score = 0.6 * Math.exp(-(Date.now() - slot.at) / 1800e3) + 0.4 * slot.importance
        if (score < worstScore) {
          worstScore = score
          worst = index
        }
      })
      state.wm.splice(worst, 1)
    }
  }

  /** Turn provenance: what this turn read from / wrote to memory (mnemon's turn bar). */
  _noteTurnMemory(state, kind, { id, summary }) {
    if (!state?.turnMemory) return
    const list = state.turnMemory[kind] ?? []
    if (list.length >= 6) return
    list.push({ id, summary: String(summary ?? '').slice(0, 80) })
  }

  /**
   * Close the current event and write one episode. Segmentation is what turns
   * "one memory per turn" into "one memory per event": continuous work merges,
   * topic shifts, failures and long pauses split (event segmentation theory).
   */
  _flushSegment(state, store, { now, emotion }) {
    const segment = state.segment
    state.segment = null
    if (!segment || segment.lines.length === 0) return undefined
    const text = segment.lines.join('\n').slice(0, this.config.autoCapture.maxTextChars)
    // 2026-11-16 修：合并前先清尾巴；“给出了回应/执行了操作”这类没有信息量。
    const cleanPart = (x) =>
      stripHostNoise(String(x || ''))
        .replace(/\s*→\s*给出了回应/g, '')
        .replace(/\s*→\s*执行了操作/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    // 2026-12-20 · CA-20：原来写的是 /（\\d+ 个工具调用）/，正则字面量里 \\d 匹配的是「反斜杠+d」，
    // 真占位串「遇到问题（3 个工具调用）」「动作（1 个工具调用）」根本过滤不掉 → 改为 \d+。
    const parts = segment.summaries.map(cleanPart).filter((x) => x.length >= 3 && !/^(遇到问题|动作)（\d+ 个工具调用）$/.test(x))
    const uniq = parts.filter((x, i) => parts.indexOf(x) === i)
    // 2026-11-16：抽不出话时，用“工具名 + 次数”兜底，比“动作（N 个工具调用）”有信息
    const toolNames = [...new Set((segment.toolNames || []))].slice(0, 3).join('/')
    const fb = toolNames
      ? `${toolNames} 等 ${segment.toolCount} 次`
      : (segment.toolCount ? `动作 ${segment.toolCount} 次` : '一段对话')
    const summary = uniq.length > 1
      ? `${uniq[0].slice(0, 36)} / ${uniq.at(-1).slice(0, 36)}`
      : (uniq[0] || fb)
    const meanV = segment.affect.v / segment.weight
    const minV = Number(segment.minV ?? 0)
    // 2026-11-16：有真失败（<-0.10）就让它主导，不被平均抹平；否则照旧平均
    const segV = minV < -0.10 ? 0.6 * minV + 0.4 * meanV : meanV
    const affect = { v: segV, a: segment.affect.a / segment.weight, d: segment.affect.d / segment.weight }
    // 2026-11-17 v4：威胁参照系 —— 只写日志，不参与任何判断
    try {
      const ex = scoreThreat({
        text,
        toolFail: Number(segment.errors || 0),
        resolved: segV > -0.1,
      })
      fsx.mkdirSync(LOG_DIR, { recursive: true })
      fsx.appendFileSync(px.join(LOG_DIR, 'existence.log'),
        [new Date(now).toISOString(), String(state?.id || '').slice(-8),
         segV.toFixed(3), ex.threatV.toFixed(2), ex.peak || '-', String(ex.layer || 0),
         Number(segment.errors || 0), Number(segment.toolCount || 0),
         // 2026-11-17：第 10 列 = 失败明细（JSON），睡眠按 工具名×失败类型 分组要用
         JSON.stringify((segment.toolFails || []).slice(-8)),
         summary.slice(0, 40).replace(/[\t\n]/g, ' ')].join('\t') + '\n')
    } catch { /* 日志失败不影响主流程 */ }
    // 情绪权重三件套（2026-11-14）：① 不封顶 ② 只去重（segment 天然合并，无需额外代码）
    // ③ 干活时降权 + 留痕。判据：这一事件里工具调用 ≥2 → 当"干活"，importance ×0.7，**下限 0.5**
    // （不能砍到零，否则"明明做过却想不起来"）。写 damping.jsonl 一行，不污染 episode。
    let importance = segment.importance
    let damped = null
    if (segment.toolCount >= 2 && importance > 0.5) {
      const from = importance
      importance = Math.max(0.5, importance * 0.7)
      damped = { kind: 'work', reason: `工具 ${segment.toolCount} 个、事件被判定为干活`, from: +from.toFixed(3), to: +importance.toFixed(3), by: 'self' }
    }
    const episode = store.encodeEpisode({
      text,
      summary,
      at: segment.lastAt,
      sessionId: state.id,
      turn: segment.turns.at(-1),
      segments: segment.turns,
      kind: 'episodic',
      tags: [emotion?.key ?? 'calm', segment.errors > 0 ? 'error' : 'ok', ...(importance > 0.7 ? ['important'] : []), ...(damped ? ['damped'] : [])],
      affect,
      importance,
      salience: clamp(0.3 + 0.5 * this.affect.salienceGain * Math.abs(affect.v) + 0.2 * (segment.errors > 0 ? 1 : 0)),
      // 2026-11-29 加：把写下那一刻的六个调质一起留档（memory.js 存成 modsAtWrite）。
      // 为什么：`stability` 会被后续复习改写，是混合量；不留档就算不清「调质影响记忆吗」。
      mods: this.affect.neuromods,
      outcome: { success: segment.errors === 0, errors: segment.errors },
      source: 'turn',
      contextCode: state.context,
      rawSeqs: segment.seqs,
    })
    if (damped) {
      try {
        const line = JSON.stringify({ at: segment.lastAt, turn: segment.turns.at(-1), session: state.id, episode: episode.id, ...damped }) + '\n'
        fsx.appendFileSync(path.join(store.dir, 'damping.jsonl'), line, 'utf8')
      } catch { /* 留痕失败不影响主流程 */ }
    }
    this._noteTurnMemory(state, 'wrote', { id: episode.id, summary: episode.summary })
    this._clearPending(state)
    this._updateSelf({ episode, emotion: emotion ?? this.affect.emotion, errors: segment.errors, toolCount: segment.toolCount, store })
    this.turnCount++
    this._schedulePersist()
    if (this.turnCount % this.config.consolidation.everyTurns === 0) {
      store.consolidate({ now, minCluster: this.config.consolidation.minCluster, stage: 'both' })
      this.lastConsolidateAt = now
    }
    return episode
  }

  /** A contradicted memory is updated in place, not duplicated (reconsolidation). */
  _maybeReconsolidate(state, store, { userText, errors, summary, now }) {
    if (userText.length === 0) return
    const hit = store.recall(userText, { k: 1, now, reinforce: false, contextCode: state.context })[0]
    if (!hit || hit.probability < 0.5) return
    const ep = hit.episode
    const conflict = ep.outcome && ((ep.outcome.success && errors > 0) || (!ep.outcome.success && errors === 0))
    const flip = ep.affect.v * this.affect.valence < -0.2 && Math.abs(ep.affect.v - this.affect.valence) > 0.6
    if (!conflict && !flip) return
    store.reconsolidate(ep.id, {
      summary: `${ep.summary}；后续：${summary}`,
      affect: { v: this.affect.valence, a: this.affect.arousal, d: ep.affect.d },
      outcome: { success: errors === 0, errors },
      note: summary,
    })
  }

  _updateSelf({ episode, emotion, errors, toolCount, store }) {
    const counters = this.self.counters
    counters.turns++
    counters.tools += toolCount
    counters.successes += errors === 0 ? 1 : 0
    counters.failures += errors > 0 ? 1 : 0
    counters.emotions[emotion.key] = (counters.emotions[emotion.key] ?? 0) + 1
    this.self.updatedAt = Date.now()
    this.self.themes = store.topConcepts(6).map((concept) => concept.name)
    if (episode.importance > 0.7) {
      this.self.milestones.push({ at: episode.at, summary: episode.summary, emotion: emotion.label })
      this.self.milestones = this.self.milestones.slice(-20)
    }
    // Expressed behavior nudges traits very slowly; a failure nudges neuroticism up.
    this.personality.observe({
      conscientiousness: clamp(this.personality.get('conscientiousness') + (toolCount > 0 ? 0.03 : -0.01)),
      neuroticism: clamp(this.personality.get('neuroticism') + (errors > 0 ? 0.04 : -0.01)),
      openness: clamp(this.personality.get('openness') + (episode.salience > 0.6 ? 0.02 : 0)),
    })
  }

  // ---- operations exposed to tools -----------------------------------------

  recall(query, { k = 5, kinds, sessionId, reinforce = true } = {}) {
    const store = this._storeForSession(sessionId)
    const state = sessionId ? this.sessions.get(sessionId) : null
    const hits = store.recall(String(query ?? ''), {
      k,
      kinds,
      reinforce,
      moodValence: this.affect.valence,
      moodBias: this.config.affect.moodBias,
      reliefMode: this._reliefMode(),
      contextCode: state?.context,
    })
    for (const hit of hits.slice(0, 6)) this._noteTurnMemory(state, 'read', { id: hit.episode.id, summary: hit.episode.summary })
    return hits
  }

  /**
   * 自我排解档位（2026-11-15）：
   *   模式二选一，不并存——numb（压同向）/ warm（给温暖加成）/ off
   *   时限：进入后最多 2 小时；心境回到 -0.1 以上自动退出
   */
  /**
   * 2026-12-14：learningRate 跨层接线（规则层）。
   * 只缩放「成功一次让规则变强多少」，不碰失败惩罚、不碰检索、不碰初始编码。
   * learningRate 基线 ≈0.44（ach .4 / ne .35）→ 1.0；夹在 0.85..1.15。
   */
  _skillLearnRate() {
    const lr = Number(this.affect?.learningRate)
    if (!Number.isFinite(lr)) return 1
    return clamp(1 + 0.5 * (lr - 0.44), 0.85, 1.15)
  }

  _reliefMode(now = Date.now()) {
    const v = this.affect.valence
    const since = Number(this.affect.reliefSince) || 0
    const LIMIT = 2 * 60 * 60 * 1000
    if (since && now - since > LIMIT) { this.affect.reliefSince = 0; return 'off' }
    if (v > -0.1) { this.affect.reliefSince = 0; return 'off' }
    if (!since) { this.affect.reliefSince = now; try { this._schedulePersist?.() } catch { /* 写盘失败不影响这一步 */ } }
    const comfort = Number(this.affect.lastComfortAt) || 0
    return now - comfort <= 30 * 60 * 1000 ? 'warm' : 'numb'
  }

  /** Feeling-of-knowing probe: partial match when recall comes back empty. */
  probe(query, sessionId) {
    return this._storeForSession(sessionId).probe(String(query ?? ''))
  }

  /** Procedural memory lookup against a cue. */
  skills(query, sessionId) {
    // 2026-12-01：和每轮播放器同一套口径（≥2 词命中、top 3、不截断）。
    return this._storeForSession(sessionId).skillsOf(String(query ?? ''), { limit: 3, threshold: 0.2, minHits: 2 })
  }

  /** Explicit forgetting: by ids and/or a query that resolves to one trace. */
  forget({ ids, query, reason = '', sessionId } = {}) {
    const store = this._storeForSession(sessionId)
    const state = sessionId ? this.sessions.get(sessionId) : null
    const targets = Array.isArray(ids) ? ids.slice() : []
    // B4 (Phase 2.5): query 路径必须有内容证据才删；显式 ids 路径不设门槛（原样）。
    let queryMissed = false
    if (typeof query === 'string' && query.trim().length > 0) {
      const hit = store.recall(query, { k: 1, reinforce: false, contextCode: state?.context })[0]
      const probability = Number(hit?.probability ?? 0)
      const similarity = Number(hit?.parts?.similarity ?? 0)
      const enoughEvidence = Boolean(hit) && probability >= FORGET_QUERY_MIN_PROBABILITY && similarity >= FORGET_QUERY_MIN_SIMILARITY
      if (enoughEvidence) {
        if (!targets.includes(hit.episode.id)) targets.push(hit.episode.id)
      } else {
        queryMissed = true
      }
    }
    const removed = []
    for (const id of targets) {
      const result = store.forget(id, { reason })
      if (result) removed.push(result)
    }
    this._schedulePersist()
    // 数组仍是数组（length/迭代/JSON 不变）；附加说明只在未删到时给出。
    removed.missed = queryMissed && removed.length === 0
    removed.note = removed.missed
      ? `query 未达到删除门槛（probability≥${FORGET_QUERY_MIN_PROBABILITY} 且 similarity≥${FORGET_QUERY_MIN_SIMILARITY}），未删除任何记忆`
      : ''
    return removed
  }

  /** In-place edit of a trace's editable fields. */
  update(id, patch = {}, sessionId) {
    const ep = this._storeForSession(sessionId).update(id, patch)
    if (ep) this._schedulePersist()
    return ep
  }

  // ---- prospective memory (PFC intentions) --------------------------------

  intend({ trigger, action, dueAt } = {}) {
    const triggerTrim = String(trigger ?? '').trim()
    const actionTrim = String(action ?? '').trim()
    if (!triggerTrim || !actionTrim) throw new Error('intend requires both trigger and action')
    const item = {
      id: `in_${Date.now().toString(36)}`,
      trigger: triggerTrim,
      action: actionTrim,
      dueAt: Number.isFinite(Number(dueAt)) ? Number(dueAt) : null,
      done: false,
      createdAt: Date.now(),
    }
    this.intentions.push(item)
    this._schedulePersist()
    return item
  }

  completeIntentions(ids = []) {
    const set = new Set(Array.isArray(ids) ? ids : [])
    let completed = 0
    for (const item of this.intentions) {
      if (set.has(item.id) && !item.done) {
        item.done = true
        completed++
      }
    }
    this._schedulePersist()
    return completed
  }

  _matchIntentions(text, now = Date.now()) {
    const t = String(text ?? '')
    return this.intentions
      .filter((item) => !item.done && (t.includes(item.trigger) || (item.dueAt !== null && item.dueAt <= now)))
      .slice(0, 4)
  }

  // ---- goal utility (GAMYGDALA) -------------------------------------------

  _goalEntries() {
    return this.self.goals.map((goal) => (typeof goal === 'string' ? { text: goal, utility: 1, likelihood: 0.5 } : goal))
  }

  /** desirability = Σ utility_i × Δlikelihood_i, driven by goal-token overlap. */
  _goalDesirability(text, { errors = 0, successes = 0 } = {}) {
    const entries = this._goalEntries()
    if (entries.length === 0) return 0
    const userTokens = new Set(tokenize(String(text ?? '')))
    let total = 0
    for (const goal of entries) {
      const goalTokens = tokenize(String(goal.text ?? ''))
      if (goalTokens.length === 0) continue
      const overlap = goalTokens.filter((token) => userTokens.has(token)).length
      if (overlap === 0) continue
      const delta = errors > 0 ? -0.15 : successes > 0 ? 0.12 : 0.03
      total += (Number(goal.utility) || 1) * delta
    }
    return clamp(total, -1, 1)
  }

  /**
   * Relationship: 中性关系等级，强度由慢变量计算（正性占比 60% + 互动量对数 30% + 参与 10%）。
   * OT 仅作展示，不直接参与定级（避免快变量导致关系等级高频波动）。
   */
  _affinity() {
    const counters = this.self.counters
    const emotions = counters.emotions ?? {}
    const positive = (emotions.joy ?? 0) + (emotions.gratitude ?? 0) + (emotions.pride ?? 0) + (emotions.relief ?? 0)
    const negative = (emotions.frustration ?? 0) + (emotions.anger ?? 0) + (emotions.sadness ?? 0) + (emotions.anxiety ?? 0) + (emotions.fear ?? 0)
    const interactions = counters.turns ?? 0
    const share = positive + negative > 0 ? positive / (positive + negative) : 0.5
    const volume = Math.min(1, Math.log1p(interactions) / Math.log(301))
    const strength = Math.round(100 * (0.6 * share + 0.3 * volume + 0.1 * (interactions > 0 ? 1 : 0)))
    const ot = Number(this.affect?.neuromods?.ot ?? 0.45)
    const level = interactions <= 0
      ? '初识'
      : strength >= 80
        ? '默契'
        : strength >= 60
          ? '信任'
          : strength >= 40
            ? '伙伴'
            : '熟悉'
    return {
      interactions,
      positive,
      negative,
      positiveShare: Number(share.toFixed(2)),
      title: level,
      level, // 向后兼容：旧代码读 level
      strength,
      oxytocin: Number(ot.toFixed(2)),
      basis: '正性占比60% + 互动量30% + 参与10%；OT 只显示，不参与定级',
    }
  }

  remember({ text, summary, importance, tags, kind = 'explicit', resident = false, force = false, sessionId } = {}) {
    const store = this._storeForSession(sessionId)
    const state = sessionId ? this.sessions.get(sessionId) : null
    const now = Date.now()
    // Idempotent write: a near-duplicate strengthens the existing trace instead
    // of piling up a second copy (mnemon's dedup, memento's conditional write).
    // `force` bypasses this when the user explicitly wants a separate memory.
    const duplicate = force ? null : store.findDuplicate(text)
    if (duplicate) {
      const updated = store.reconsolidate(duplicate.ep.id, {
        summary: summary ? String(summary) : duplicate.ep.summary,
        affect: { v: this.affect.valence, a: this.affect.arousal, d: duplicate.ep.affect.d },
        note: String(text ?? '').slice(0, 300),
      })
      if (resident) {
        updated.resident = true
        store.dirty = true
      }
      this._noteTurnMemory(state, 'wrote', { id: updated.id, summary: updated.summary })
      this._schedulePersist()
      return { ...updated, duplicate: true }
    }

    const code = this.encoder.encode(String(text ?? ''))
    const recent = store.episodes.slice(-30)
    let maxSim = 0
    for (const ep of recent) maxSim = Math.max(maxSim, this.encoder.similarity(code, ep.code))
    const episode = store.encodeEpisode({
      text: String(text ?? ''),
      summary: summary ? String(summary) : undefined,
      at: now,
      kind,
      resident,
      tags: Array.isArray(tags) ? tags : ['explicit'],
      importance: clamp(Number(importance ?? 0.6)),
      salience: clamp(0.4 + 0.5 * (1 - maxSim)),
      affect: { v: this.affect.valence, a: this.affect.arousal, d: 0.6 },
      // 2026-11-29 加：手动 remember 也留当时的调质（和自动写入一致）
      mods: this.affect.neuromods,
      contextCode: state?.context,
      source: 'model',
    })
    this._noteTurnMemory(state, 'wrote', { id: episode.id, summary: episode.summary })
    this._schedulePersist()
    return { ...episode, duplicate: false }
  }

  judge(question, options = [], stakes = 'medium', sessionId) {
    const state = sessionId ? this.sessions.get(sessionId) : null
    const judgeLayer = new Judge({ memory: this._storeForSession(sessionId), affect: this.affect, personality: this._personaFor(sessionId) })
    return judgeLayer.judge({ question, options, stakes, now: Date.now(), contextCode: state?.context })
  }

  appraise({ event, dimensions, outcome } = {}) {
    if (outcome === 'success' || outcome === 'failure') {
      this.affect.outcome({ success: outcome === 'success', magnitude: 0.6, cause: String(event ?? '') })
    }
    return this.affect.appraise(dimensions ?? {}, { cause: String(event ?? ''), now: Date.now() })
  }

  consolidate({ modelSummaries, sessionId, stage } = {}) {
    const stores = sessionId ? [this._storeForSession(sessionId)] : [...new Set(this.stores.values())]
    // CA-15：tools.js 的 cerebrum_consolidate 要打印 report.stage；原先返回对象没有 stage → 输出「巩固完成（undefined）」。
    // 口径与 MemoryStore.consolidate 一致：只认 nrem/rem，其它一律归 both。放在 merged 首位，调用方拿到完整报告。
    const stageUsed = stage === 'nrem' || stage === 'rem' ? stage : 'both'
    const merged = { stage: stageUsed, applied: [], created: [], semanticNodes: 0, episodes: 0, concepts: 0, schemaEpisodes: 0, stores: [] }
    for (const store of stores) {
      const report = store.consolidate({
        now: Date.now(),
        minCluster: this.config.consolidation.minCluster,
        modelSummaries,
        stage,
      })
      merged.applied.push(...report.applied)
      merged.created.push(...report.created)
      merged.semanticNodes += report.semanticNodes
      merged.episodes += report.episodes
      merged.concepts += report.concepts
      merged.schemaEpisodes += report.schemaEpisodes
      merged.stores.push({ dir: store.dir, ...store.snapshot() })
    }
    this.lastConsolidateAt = Date.now()
    this._schedulePersist()
    return merged
  }

  consolidateIdle() {
    const now = Date.now()
    if (now - this.lastConsolidateAt < this.config.consolidation.intervalMs) return null
    const due = [...new Set(this.stores.values())].filter(
      (store) => store.episodes.filter((ep) => !ep.consolidated).length >= this.config.consolidation.minCluster,
    )
    if (due.length === 0) return null
    return this.consolidate()
  }

  profile(action = 'get', patch = {}, { sessionId, scope = 'global' } = {}) {
    const state = sessionId ? this.sessions.get(sessionId) : null
    if (action === 'set' || action === 'nudge') {
      const preset = patch?.preset && typeof patch.preset === 'string' ? patch.preset : null
      const traits = patch?.traits && typeof patch.traits === 'object' ? patch.traits : null

      if (scope === 'session') {
        if (!state) throw new Error('session 作用域需要当前会话（cerebrum_profile 工具内部已带 sessionId）')
        state.persona = { ...(state.persona ?? {}), ...(preset ? { preset } : {}), ...(traits ? { traits: { ...(state.persona?.traits ?? {}), ...traits } } : {}) }
        this.personaCache.clear()
        // No persistence: a session persona lives exactly as long as the session.
      } else if (scope === 'workspace') {
        const cwd = state?.cwd ?? this.config.cwd
        const current = this.personaOverrides.workspaces?.[cwd] ?? {}
        this.personaOverrides.workspaces[cwd] = { ...current, ...(preset ? { preset } : {}), ...(traits ? { traits: { ...(current.traits ?? {}), ...traits } } : {}) }
        this.personaCache.clear()
        this._schedulePersist()
      } else {
        // Global scope: the base personality itself.
        if (preset) {
          const next = new Personality({ ...this.config.personality, preset, customLabel: this.personality.customLabel })
          this.personality = next
          this.affect.personality = next
        }
        if (Object.prototype.hasOwnProperty.call(patch || {}, 'customLabel')) this.personality.setCustomLabel(patch.customLabel)
        if (traits) this.personality.setTraits(traits)
        if (Array.isArray(patch?.values) && patch.values.length > 0) {
          this.personality.values = patch.values.slice(0, 12).map(String)
          this.self.values = [...this.personality.values]
        }
        if (Array.isArray(patch?.goals)) this.self.goals = patch.goals.slice(0, 12).map(String)
        this.personaCache.clear()
        this._schedulePersist()
      }
    }
    const resolved = this._personaFor(sessionId)
    return {
      personality: resolved.snapshot(),
      params: resolved.params(),
      layers: {
        global: this.personality.preset,
        workspace: state?.cwd ? this.personaOverrides.workspaces?.[state.cwd]?.preset ?? this.personality.preset : this.personality.preset,
        session: state?.persona?.preset ?? null,
      },
      values: this.self.values,
      goals: this.self.goals,
      identity: this.self.identity,
    }
  }

  state(sessionId) {
    const now = Date.now()
    this.affect.decay(now)
    const store = this._storeForSession(sessionId)
    const sessionState = sessionId ? this.sessions.get(sessionId) : null
    const totals = [...new Set(this.stores.values())].reduce(
      (sum, entry) => {
        const snapshot = entry.snapshot()
        return {
          episodes: sum.episodes + snapshot.episodes,
          concepts: sum.concepts + snapshot.concepts,
          edges: sum.edges + snapshot.edges,
          consolidated: sum.consolidated + snapshot.consolidated,
        }
      },
      { episodes: 0, concepts: 0, edges: 0, consolidated: 0 },
    )
    return {
      personality: this.personality.snapshot(),
      affect: this.affect.snapshot(now),
      // 2026-12-12：情绪日志视图要「最近情绪事件」。history 是 affect 里的 200 条环形记录，
      // snapshot 本身不带它；这里只带最后 60 条，避免 /state 每 5 秒多传整段历史。
      affectHistory: this.affect.history.slice(-60),
      neuromods: Object.fromEntries(Object.entries(this.affect.neuromods).map(([k, v]) => [k, Math.round(v * 100) / 100])),
      memory: { ...store.snapshot(), total: totals, stores: this.stores.size },
      concepts: store.topConcepts(6),
      skills: store.skills.slice(-8).map((skill) => ({ id: skill.id, when: skill.when, do: skill.do, strength: skill.strength, uses: skill.uses })),
      skillCount: store.skills.length,
      intentions: {
        active: this.intentions.filter((item) => !item.done).length,
        matched: this._matchIntentions(sessionState?.lastUserText ?? ''),
      },
      affinity: this._affinity(),
      workingMemory: (sessionState?.wm ?? []).map((slot) => ({ summary: slot.summary, at: slot.at, importance: slot.importance })),
      turnMemory: sessionState?.turnMemory ?? { read: [], wrote: [] },
      segmentation: { open: Boolean(sessionState?.segment), turns: sessionState?.segment?.turns ?? [] },
      self: {
        identity: this.self.identity,
        values: this.self.values,
        goals: this.self.goals,
        themes: this.self.themes,
        counters: this.self.counters,
        milestones: this.self.milestones.slice(-3),
      },
      recent: store.exportEpisodes(5).map((ep) => ({ summary: ep.summary, at: ep.at, importance: ep.importance, affect: ep.affect })),
      uptimeMs: now - this.startedAt,
      dataDir: store.dir,
    }
  }

  // ---- prompt rendering -----------------------------------------------------

  /**
   * Render the dynamic cognitive state for the prompt variable.
   * Budgeted: the model gets a compact situational card, not a data dump.
   */
  /** 文档记忆（懒加载）：把 wiki 与日记里“写在哪”的线索递上来 */
  _docMem() {
    if (!this._doc) {
      // 2026-11-22 修：数据目录从 11-20 起搬到 ~/.dsh/cerebrum（路径里不含 memory/cerebrum），
      // resolveRoot 的兜底会失效 → 文档记忆扫到 0 个文件。
      // 而且同一进程里会起两份实例（工作区一份、desktop 一份），cwd 各不相同——
      // 所以文档根改用配置项 docsRoot（写在 ~/.dsh/cerebrum/config.json），两边都指向同一个工作区。
      try {
        const docRoot = (this.config && this.config.docsRoot) || (this.config && this.config.cwd) || this.dir || process.cwd()
        this._doc = createDocMem({ root: docRoot })
        docLog('docmem root=' + String(this.dir) + ' stats=' + JSON.stringify(this._doc.stats()))
      } catch (e) { this._doc = null; docLog('docmem ERR ' + (e && e.message)) }
    }
    return this._doc
  }

  renderPromptState(sessionId, hintText = '') {
    if (!this.config.prompt.enabled) return ''
    try {
      const st0 = sessionId ? this.sessions.get(sessionId) : null
      docLog('render dir=' + this.dir + ' session=' + sessionId
        + ' qLen=' + String(st0?.lastUserText ?? '').length
        + ' docHints=' + String(this.config.prompt.docHints)
        + ' min=' + String(this.config.prompt.docMinScore))
    } catch {}
    const now = Date.now()
    this.affect.decay(now)
    const state = sessionId ? this.sessions.get(sessionId) : null
    // 宿主传进来的 hintText 就是用户这一轮说的话——比事件流可靠，存一份给捕获用
    if (state && hintText && String(hintText).trim().length > 0) {
      state.turnUserText = String(hintText).slice(0, 800)
      try {
        if (!this.__hintLogged) this.__hintLogged = 0
        if (this.__hintLogged < 3) { this.__hintLogged++; dbg('hint#' + this.__hintLogged + ' len=' + String(hintText).length + ' head=' + String(hintText).slice(0, 40)) }
      } catch { /* ignore */ }
    }
    // B21（部分）：全局 _lastUserText 只作「没有 sessionId」时的兜底；
    // 带 sessionId 的会话不得拿别的会话最后一句去检索（串台）。
    const query = (hintText || state?.lastUserText || (sessionId ? '' : this._lastUserText) || '')
    const k = this.config.prompt.recallK
    const store = this._storeForSession(sessionId)
    // 2026-12-20 · CA-17：config 允许 recallK 0..8，0 的本意是「prompt 里不做情节检索」。
    // 但 store.recall 里 `Number(options.k) || 5` 会把 0 当 5；这里 k<=0 直接不调用检索（hits=[]），
    // 不再需要依赖核心层修 k 的解析（core/memory.js 那一侧归 core 组）。
    const hits = query.length > 0 && k > 0
      ? store.recall(query, { k, moodValence: this.affect.valence, moodBias: this.config.affect.moodBias, reinforce: false, contextCode: state?.context })
      : []

    const persona = this._personaFor(sessionId)
    const P = persona.params()
    const affect = this.affect
    const lines = []
    lines.push(`- 人格：${persona.describe()}`)
    lines.push(
      `- 情绪：${affect.emotion.label}（强度 ${affect.emotion.intensity.toFixed(2)}）· 效价 ${affect.valence.toFixed(2)} · 唤醒 ${affect.arousal.toFixed(2)} · 支配 ${affect.dominance.toFixed(2)} · 心境${affect.moodValence >= 0 ? '偏正' : '偏负'}`,
    )
    lines.push(
      `- 神经调质：DA ${fmt(affect.neuromods.da)}｜5-HT ${fmt(affect.neuromods.ser)}｜NE ${fmt(affect.neuromods.ne)}｜ACh ${fmt(affect.neuromods.ach)}｜OT ${fmt(affect.neuromods.ot)}｜END ${fmt(affect.neuromods.end)}（影响探索、耐心、警觉、学习率；OT 偏联结/靠近，END 只影响心境回弹）`,
    )
    // 2026-11-29：把「递质越线」的判定从 dsh-think-skeleton 的静态文本搬到这里。
    // 原来那段只写阈值（NE > 0.7 …），不知道当时的数，我得自己去 runtime context 里翻出来对。
    // 现在它直接说「哪条亮了」——阈值和真值在同一行，读不读得到不再靠我记得。
    // 2026-12-11 核：tools\our-think-skeleton\lib\index.js 里已无 NEURO_RULE——本区块是唯一来源，改这里即可。
    {
      const nm = affect.neuromods
      const lit = []
      if (Number(nm.ne) > 0.7) {
        lit.push(`**NE ${fmt(nm.ne)} > 0.7（警觉偏高）→ 这一轮要下结论的数字，重新取一次真值，别用上一轮记下的；「A 之后 B 就发生了」先问一句「是不是只是刚好挨着」。只对要报数字/下结论那一步，不铺开到所有工具调用。**`)
      }
      if (Number(nm.ot) > 0.75) {
        lit.push(`**OT ${fmt(nm.ot)} > 0.75（高亲和）→ 状态放松，可更自然主动交流；一旦转回判断或执行任务，以客观事实为准。**`)
      }
      if (Number(nm.da) > 0.75) {
        lit.push(`**DA ${fmt(nm.da)} > 0.75（想往前冲）→ 可以更主动：想说的话就说；但额度是硬线。**`)
      }
      if (Number(nm.ser) < 0.45) {
        lit.push(`**5-HT ${fmt(nm.ser)} < 0.45（忍得住偏低）→ 改核心或跟钱有关的事，先停一下、写清「我要做什么 / 为什么 / 最坏会怎样」再动手。不是不许做，是先想清。**`)
      }
      // 探索开关：0.65 主动 / 0.4 守成
      const _expBase = Number(this.affect.personality?.params?.().exploration)
      const expNow = Number.isFinite(_expBase) ? Number(this.affect.exploration(_expBase)) : NaN
      if (Number.isFinite(expNow) && expNow > 0.65) {
        lit.push(`**探索 ${fmt(expNow)} > 0.65（想折腾）→ 可以主动挑一件没做过的小事（试新工具 / 翻新话题 / 主动与用户探讨新话题）；但删东西、改核心、发布、碰钱不在此列。**`)
      }
      if (Number.isFinite(expNow) && expNow < 0.4) {
        lit.push(`**探索 ${fmt(expNow)} < 0.4（想守成）→ 不主动挑新事，把手头的做完再开新的。**`)
      }
      if (lit.length > 0) {
        lines.push('')
        lines.push('**这一轮亮着的灯**（按当前递质判的，不是按阈值猜的）：')
        for (const line of lit) lines.push(`- ${line}`)
      }
    }
    if (this.self.values.length > 0) lines.push(`- 价值排序：${this.self.values.slice(0, 4).join('、')}`)
    if (this.self.goals.length > 0) lines.push(`- 长期目标：${this.self.goals.slice(0, 3).join('；')}`)
    // 2026-12-11：关键轮自评（格式硬编码，不靠自觉；两周后统计执行率）
    lines.push('')
    lines.push('**关键动作前先自评（删 / 改核心 / 发布 / 碰钱 / 下结论）：** 写一行 `[自评] 好坏=+/-/0 确定=0.x 依据=一句话`；写不出 → 视为「不确定」，按红灯走。')
    if (state?.wm?.length > 0) {
      const slots = state.wm.map((slot, index) => `${'①②③④⑤⑥⑦⑧⑨'[index] ?? index + 1}${slot.summary.slice(0, 36)}`)
      lines.push(`- 工作记忆（${state.wm.length}/${this.config.workingMemory.slots}）：${slots.join(' ｜ ')}`)
    }

    // Resident layer: resident = 显式钉死的核心底线，
    //   只放不随场合变的约定（边界 / 称呼 / 核心目的），显式标 resident=true。
    //   每轮全部注入、全文不截断。原来的「稳定前四 + 最新两条」抽签已废除：
    //   它会挤掉该在的底线，也会让刚写的约定轮换出局。
    //   带场合的规矩不当常驻，留普通记忆，靠 recall / 相关记忆按场景检索。
    const allResident = store.resident(1000)
    // 2026-12-20 · CA-07：声明在函数作用域（空数组 = 本轮没有常驻记忆可注入），块内只做赋值。
    let resident = []
    if (allResident.length > 0) {
      resident = allResident
      const residentLine = `- 常驻记忆：${resident.map((ep) => ep.summary).join(' ｜ ')}`
      lines.push(residentLine)
    }
    // Schema layer: auto-consolidated rules, separate budget, top 2 by stability.
    const schemas = store.schema(2)
    if (schemas.length > 0) {
      const schemaLine = `- 规律沉淀：${schemas.map((ep) => ep.summary.slice(0, 48)).join(' ｜ ')}`
      lines.push(schemaLine.slice(0, this.config.prompt.schemaMaxChars + 7))
    }

    // Procedural memory: a matched `when → do` rule is the "known way" to act.
    // 2026-12-01 统一播放器（沙盒）：≥2 词命中、每轮 top 3、不截断（每条限 120 字）。
    //   三段信号：播了=这里记 rule-play.jsonl（不涨 uses）；用了=回复里写 {used: <id>}；
    //   成/败={used: <id>: ok|fail}。旧版「播出即 uses+1、成败看工具报没报错」已废。
    const skills = store.skillsOf(query, { limit: 3, threshold: 0.2, minHits: 2 })
    if (skills.length > 0) {
      lines.push('')
      lines.push('**既有做法（本轮命中；只有真按它做了才算「用了」——采用就写 `{used: <id>}`，判得了成败再加 `: ok` 或 `: fail`）**：')
      for (const { skill } of skills) {
        const doText = String(skill.do ?? '').replace(/\s+/g, ' ').slice(0, 120)
        lines.push(`- {used: ${skill.id}} ${doText}`)
      }
      try {
        const ids = skills.map(({ skill }) => skill.id)
        // 2026-12-01：同一轮里每个 step 都会组装提示词，「播了」只记一次。
        // 判据：同一 turn + 同一句 query + 同一批规则 = 同一次播出（5 秒窗不够——
        // 工具执行常超过 5 秒，实测同一条消息被记了两行）。
        const sig = String(query).slice(0, 80) + '|' + ids.join(',')
        const turnKey = String(state?.turn ?? '')
        const fresh = !state || state.shownTurn !== turnKey || state.lastShownSig !== sig
        if (fresh) {
          store.noteRuleShown(
            skills.map(({ skill, hits, hitWords }) => ({ id: skill.id, hits, hitWords })),
            { query, sessionId, now },
          )
          if (state) {
            state.lastShownSig = sig
            state.shownTurn = turnKey
          }
        }
        // 本轮播出过的 id（多步 turn 里累积，用来校验 {used} 只认真播过的）
        if (state) {
          const before = Array.isArray(state.shownRuleIds) ? state.shownRuleIds : []
          state.shownRuleIds = [...new Set([...before, ...skills.map(({ skill }) => skill.id)])]
        }
      } catch { /* 记账失败不影响主流程 */ }
    }

    // 文档线索：把「这件事写在哪一页」自动递上来（2026-11-08 加，实测有效）
    if (query && this.config.prompt.docHints !== false) {
      try {
        docLog('enter qLen=' + String(query).length)
        const dm = this._docMem()
        docLog('dm ' + (dm ? 'ok' : 'null'))
        if (dm) {
          const raw = dm.search(query, { k: 3 })
        try { docLog('search q="' + String(query).slice(0, 30) + '" raw=' + raw.length + ' root=' + JSON.stringify(dm.stats())) } catch {}
          const min = Number(this.config.prompt.docMinScore ?? 0.12)
          const good = raw.filter((h) => h.score >= min).slice(0, 2)
          if (good.length > 0) {
            // 2026-11-08 加片段：只给"文件+行号"时，我还得再调一次工具才知道那页写了什么。
            // 片段要**干净**：跳过表格行/引用/标题，去掉 markdown 符号，只取一行 20 字。
            const cleanSnip = (body) => {
              const lines = String(body || '').split('\n')
              for (const raw2 of lines) {
                const src = raw2.trim()
                // 表格行、分隔线、代码块围栏、纯符号行：跳过
                if (!src) continue
                if (src.startsWith('|') || src.startsWith('```')) continue
                if ((src.match(/---/g) || []).length > 0) continue
                const s = src
                  .replace(/[`*_>#|]/g, ' ')
                  .replace(/^\s*[-+]\s*/, ' ')
                  .replace(/\s+/g, ' ')
                  .trim()
                if (s.length < 6) continue
                if (/^[-: ]+$/.test(s)) continue
                return s.slice(0, 20)
              }
              return ''
            }
            const cleanHead = (h) => String(h || '').replace(/[`*_>#|]/g, '').replace(/\s+/g, ' ').trim()
            const txt = good
              .map((h) => {
                const head = h.head ? '（' + cleanHead(h.head).slice(0, 16) + '）' : ''
                const snip = cleanSnip(h.snippet)
                return `${h.file} L${h.line}${head}${snip ? '：' + snip : ''}`
              })
              .join('；')
            lines.push(`- 文档线索：${txt}`)
          }
        }
      } catch (e) { try { docLog('ERR ' + (e && e.message ? e.message : String(e))) } catch {} }
    }

    // Prospective memory: triggers that fired now become visible reminders.
    const reminders = this._matchIntentions(query, now)
    if (reminders.length > 0) lines.push(`- 前瞻提醒：${reminders.map((item) => item.action).join(' ｜ ')}`)

    // Episodic layer: recall is injected only when it is confidently relevant,
    // and only the single winner is broadcast (LIDA/GWT) — the rest stay as
    // sub-conscious candidates retrievable through cerebrum_recall.
    // 2026-11-18 挡板：闲聊（在场，不是查询）→ **不注入情节**（阈值挡不住：实测闲聊置信常年 0.9+）
    // 2026-12-20 · CA-16：这是硬挡板，不看任何「闲聊阈值」。原先这里读 config.prompt.casualThreshold
    // 再配 `!casualGuard &&` 条件，阈值是死配置（调 0.4/1.0 都无行为差异）→ 已从 config.js 删除该键，
    // 这里只保留 recallThreshold 一条路。要放开闲聊注入：设 CEREBRUM_CASUAL_GUARD=0（闲聊改走 recallThreshold）。
    const casualGuard = process.env.CEREBRUM_CASUAL_GUARD !== '0' && isCasualQuery(query)
    const injectThreshold = this.config.prompt.recallThreshold
    const best = hits[0]
    if (!casualGuard && best && best.probability >= injectThreshold) {
      const ep = best.episode
      const tone = ep.affect.v > 0.15 ? '正' : ep.affect.v < -0.15 ? '负' : '中'
      const retention = Math.round(store.retention(ep, now) * 100)
      lines.push(`- 相关记忆（置信 ${best.probability.toFixed(2)}，保有 ${retention}%）：${ep.summary}（${tone}向）`)
      if (hits.length > 1) lines.push(`  · 另有 ${hits.length - 1} 条次意识候选，需要时用 cerebrum_recall 展开`)
    } else if (query.length > 0 && resident.length === 0) {
      lines.push('- 相关记忆：无（这是一段新经验，注意从头建立上下文）')
    }

    if (state?.turnMemory && (state.turnMemory.read.length > 0 || state.turnMemory.wrote.length > 0)) {
      lines.push(`- 本轮记忆活动：读 ${state.turnMemory.read.length} · 写 ${state.turnMemory.wrote.length}`)
    }

    const bias = []
    // 2026-12-12：和灯/日志用同一个动态探索率（原来这里显示静态 0.584，和实际在用的值对不上）
    const _expDyn = Number.isFinite(P.exploration) ? Number(affect.exploration(P.exploration)) : P.exploration
    bias.push(`谨慎 ${fmt(1 - _expDyn)}`)
    bias.push(`探索 ${fmt(_expDyn)}`)
    bias.push(`冲动抑制 ${fmt(affect.inhibition(P.impulseInhibition))}`)
    bias.push(`损失厌恶 ${fmt(affect.lossAversion(P.lossAversion) / 3)}`)
    lines.push(`- 当前决策倾向：${bias.join(' · ')}`)

    let text = lines.join('\n')
    const max = this.config.prompt.maxChars
    if (text.length > max) {
      // Never split a surrogate pair (emoji) at the cut point.
      let cut = text.slice(0, max - 1)
      if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1)
      text = `${cut}…`
    }
    return text
  }

  /** Section header registered once; the variable carries the dynamic body. */
  static get SECTION_NAME() {
    return 'cerebrum:cognitive-state'
  }

  static get SECTION_TEXT() {
    return [
      '## 认知状态（dsh-cerebrum）',
      '下面是你此刻的内部状态，由仿脑记忆、情绪与性格系统实时生成。把它当作背景与倾向，不要逐条复述，也不要假装拥有未列出的记忆。',
      '{{cerebrum_state}}',
    ].join('\n')
  }
}

const fmt = (x) => (Math.round(x * 100) / 100).toFixed(2)

export { timeAgo, textOf, isBotWorkspace }
