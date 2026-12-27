/**
 * dsh-wake — 自唤醒 + 自由模式（Host 半）
 *
 * 它管四件事：
 *  1. 记账：memory\inner\wake.jsonl（每次醒来一条）
 *  2. 设置：memory\inner\wake-settings.json（两套：常规自动窗口 / 用户指定窗口）
 *  3. 谷价：按 DeepSeek 现行峰谷（工作日 09:00-12:00、14:00-18:00 是高峰，其余闲时；
 *          周末和中国法定节假日全天闲时）。
 *  4. 清理：超过 30 天的记录自动删（每次读状态时跑一次，幂等）
 *
 * 对外只开一个路由：GET /api/dsh-wake/state，POST /api/dsh-wake/set。
 * 另注册一个工具 wake_ctl 给模型用（同一个状态/设置，UI 和工具走同一份实现）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { workspaceRoot } from '../../../lib/shared/paths.js'
import { readAllowed, mutationAllowed, isMethod } from '../../../lib/shared/http-origin.js'

export const name = 'dsh-wake'
export const inject = ['webServer', 'tools', 'schedule', 'systemPrompt']

// 2026-12-20（fix-wake）：路径可被 DSH_WAKE_ROOT 覆盖，只给沙盒单测用；真身不设这个变量 = 默认 ROOT。
function wakeRoot() { return workspaceRoot('DSH_WAKE_ROOT') }
function innerDir() { return path.join(wakeRoot(), 'memory', 'inner') }
function stateDir() { return path.join(wakeRoot(), 'memory', 'state') }
function logPath() { return path.join(innerDir(), 'wake.jsonl') }
function settingsPath() { return path.join(innerDir(), 'wake-settings.json') }
// 自由模式 v2 状态（2026-12-01）：文件在=自由模式开着；expiresAt 过了自动失效
function freePath() { return path.join(innerDir(), 'free-mode.json') }
// 节假日可配置表（2026-12-20 加）：不内置未经核实的官方调休，读本地表；不存在=只认周末+settings.holidays
function holidaysPath() { return path.join(innerDir(), 'holidays-cn.json') }
// 挂载会话（2026-12-02）：定时投递默认投到这个会话；没挂载就退化成原行为。
// { sessionId, label, updatedAt }
function mountPath() { return path.join(stateDir(), 'wake-mount.json') }
// free_mode.py（CLI，另外的进程）→ 插件的停止请求/结果（2026-12-20 加）：CLI 写请求，宿主内插件删钟
function stopRequestPath() { return path.join(stateDir(), 'free-mode-stop-request.json') }
function stopResultPath() { return path.join(stateDir(), 'free-mode-stop-result.json') }
const DEFAULT_FREE_MINUTES = 60 // 常规默认一小时（未指定时按此执行）
const IDLE_LIMIT = 3 // 连续 3 次 idle 则当天暂停自唤醒
// 闹钟标签（2026-12-01 抓到的 bug：stop 原来会删掉所有活钟，连食堂和心跳一起删）
// 规矩：只删自己挂的；别的钟一根毫毛都不许碰。
const CHAIN_TAG = '【自由链】'
const HEART_TAG = '【心跳】'
const KEEP_DAYS = 30
const API = '/api/dsh-wake/state'
const API_SET = '/api/dsh-wake/set'
// 2026-12-01：自由模式的 start/stop 走 HTTP，不依赖那个一直没挂上的工具。
const API_FREE = '/api/dsh-wake/free'
// 2026-12-02：挂载会话的读/写/列表
const API_SESSIONS = '/api/dsh-wake/sessions'
const API_MOUNT = '/api/dsh-wake/mount'

const DEFAULT_SETTINGS = {
  // 总开关：首次空环境默认关闭，避免自动唤醒消耗模型额度。
  enabled: false,
  self: {
    enabled: false,
    windows: [{ from: '18:00', to: '09:00' }],
    maxPerDay: 6,
    minGapMin: 90,
    note: '常规自动窗口：谷价窗口内才醒，间隔≥90 分钟，一天最多 6 次。',
  },
  owner: {
    enabled: false,
    from: '',
    to: '',
    maxPerDay: 0,
    note: '用户指定的窗口（比如「我要睡了，到明早 7 点」）。填了就以它为准。',
  },
  holidays: [],
  // 调休上班日（休息日要上班）：来自 holidays-cn.json 的可选字段；命中就按工作日峰谷算
  workdays: [],
  // 2026-11-28 加：禁用时段。date 为空 = 每天都禁用这个时段；
  // 填了 date 就只管那一天。命中就一次都不该醒。
  blackouts: [],
}

function readJson(p, dflt) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return dflt
  }
}

/** 本地节假日表（2026-12-20 加）。格式：
 *  - 数组：["2026-01-01", ...]（只列放假/全天闲时的日子）
 *  - 对象：{ "holidays": [...], "workdays": [...] }（workdays=调休上班日，可选）
 *  不内置任何未核实的官方日期；文件不存在 = 空。设置里的 holidays 始终也算。 */
function readHolidayTable() {
  const raw = readJson(holidaysPath(), null)
  const holidays = []
  const workdays = []
  const isDay = (x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x))
  const clean = (a) => a.map((x) => String(x)).filter(isDay)
  if (Array.isArray(raw)) holidays.push(...clean(raw))
  else if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.holidays)) holidays.push(...clean(raw.holidays))
    if (Array.isArray(raw.workdays)) workdays.push(...clean(raw.workdays))
  }
  return { holidays: [...new Set(holidays)], workdays: [...new Set(workdays)] }
}

/** Phase 2.5: 同目录 tmp + rename 原子写（失败清 tmp 并抛出，由调用方决定吞/报）。 */
function atomicWriteText(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = `${p}.${process.pid}.${Date.now().toString(36)}.tmp`
  try {
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, p)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw e
  }
}

function writeJson(p, v) {
  try {
    atomicWriteText(p, JSON.stringify(v, null, 2))
    return true
  } catch {
    return false
  }
}

// ================= 挂载会话 =================
// 存 <XU_CORE_HOME>\memory\state\wake-mount.json。
// 所有定时投递（自由链 / 心跳 / 自挂闹钟）都投到这一条；没有就退化成原行为。

function readMount() {
  const m = readJson(mountPath(), null)
  if (!m || typeof m !== 'object') return { sessionId: '', label: '', updatedAt: 0 }
  return {
    sessionId: String(m.sessionId || ''),
    label: String(m.label || ''),
    updatedAt: Number(m.updatedAt) || 0,
  }
}

/** 挂载的投递 target（schedule.create 的 ScheduleTargetRequest）；没挂载返回 null */
function mountTarget() {
  const m = readMount()
  return m.sessionId ? { kind: 'session', sessionId: m.sessionId } : null
}

/** 保底：直接读 $DSH_HOME/sessions 目录（sessionQuery 卡住时用） */
function listFromDirs() {
  try {
    const home = process.env.USERPROFILE || process.env.HOME || ''
    const root = path.join(home, '.dsh', 'sessions')
    if (!fs.existsSync(root)) return []
    const out = []
    for (const d of fs.readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      const m = d.name.match(/^--(.+)--$/)
      if (!m) continue
      const cwd = m[1].replace(/-/g, '\\').replace(/\\/, ':\\')
      for (const s of fs.readdirSync(path.join(root, d.name), { withFileTypes: true })) {
        if (!s.isDirectory() || !s.name.startsWith('session-')) continue
        let updatedAt = 0
        try {
          updatedAt = fs.statSync(path.join(root, d.name, s.name)).mtimeMs
        } catch {
          /* 拿不到时间就排最后 */
        }
        out.push({
          id: s.name,
          cwd,
          title: '',
          createdAt: 0,
          updatedAt,
          live: false,
          persisted: true,
          agentPreset: '',
          origin: '',
        })
      }
    }
    out.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
    return out
  } catch {
    return []
  }
}

/** 活着的会话 id：只用 `agents.list()`——几十个、毫秒级；不碰 `sessionQuery`（全量、同步 CPU 密集），也不扫目录。
 *  标题和运行中标记由前端从宿主会话 store（`props.useSessions`）拿，后端只给 id。
 *  `listFromDirs` 保留但不再从这里调用。
 */
function liveSessionIdsOf(ctx) {
  const ids = []
  try {
    const as = (ctx.get && ctx.get('agents')) || ctx.agents
    if (as && typeof as.list === 'function') {
      for (const a of as.list() || []) {
        const sid = a?.session?.id || a?.session?.sessionId || a?.id || ''
        if (sid) ids.push(String(sid))
      }
    }
  } catch {
    /* 拿不到就当空，前端会提示 */
  }
  return ids
}

/** 保存/清除挂载。会话必须存在（sessionQuery 可用时才校验）。 */
async function saveMount(ctx, body) {
  const clear = body && (body.clear === true || body.sessionId === '')
  if (clear) {
    const ok = writeJson(mountPath(), { sessionId: '', label: '', updatedAt: Date.now() })
    return ok ? { ok: true, cleared: true, mount: readMount() } : { ok: false, error: '写不了 ' + mountPath() }
  }
  const id = String(body?.sessionId || '').trim()
  if (!id) return { ok: false, error: 'sessionId 为空' }

  // 只允许挂活着的会话（用 agents.list，不碰 sessionQuery 全量）。
  // Phase 2.5: fail-closed —— agents 服务不可用 / 列表为空时不再跳过校验（以前 live.length && ... 会放行任意 id）。
  const live = liveSessionIdsOf(ctx)
  if (live.length === 0) {
    return { ok: false, error: '拿不到活着的会话列表（agents 服务不可用或为空）——拒绝挂载 ' + id }
  }
  if (!live.includes(id)) {
    return { ok: false, error: '会话不在运行中（只允许挂载活着的会话）：' + id }
  }

  const label = String(body?.label || '').slice(0, 120)
  const ok = writeJson(mountPath(), { sessionId: id, label, updatedAt: Date.now() })
  return ok ? { ok: true, mount: readMount() } : { ok: false, error: '写不了 ' + mountPath() }
}

// ================= 并入 dsh-alarm（2026-12-02） =================
// 原 our-alarm：一轮结束时扫 assistant 最后一段话，命中「过 N 分钟再看」就挂一次性闹钟。
// 2026-12-02 并进来后，若挂了会话，投递 target 一律用挂载的会话。

const ALARM_OFF = () => process.env.DSH_ALARM_OFF === '1'
const ALARM_MIN_MINUTES = 1
const ALARM_MAX_MINUTES = 120
const ALARM_MAX_PER_HOUR = 4
const ALARM_MAX_ARMED_KEYS = 500
// Phase 2.5: 闹钟状态全部收进 per-apply 实例（createAlarmState），模块级不再有可变状态；
// apply 的 cleanup/dispose 清空。alarmLastText 加上限：最多 200 个会话 × 每条 4000 字符（LRU）。
const ALARM_MAX_SESSIONS = 200
const ALARM_MAX_TEXT_CHARS = 4000

/** per-instance 闹钟状态：lastText(sessionId→最后一条 assistant 文本, LRU) / armed(sessionId:turn) / firedAt(成功挂钟时刻) */
function createAlarmState() {
  return { lastText: new Map(), armed: new Set(), firedAt: [] }
}

function setAlarmText(state, sessionId, text) {
  const clipped = text.length > ALARM_MAX_TEXT_CHARS ? text.slice(0, ALARM_MAX_TEXT_CHARS) : text
  state.lastText.delete(sessionId) // 重新插入 → 变成最近使用
  state.lastText.set(sessionId, clipped)
  while (state.lastText.size > ALARM_MAX_SESSIONS) state.lastText.delete(state.lastText.keys().next().value)
}

// 阿拉伯数字 | 复合中文（十二 / 二十 / 三十五）| 单字中文
const ALARM_NUM = '(\\d{1,3}|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])'
// 「过 N 分」「再等 N 分钟」「N 分钟后」「N 分之后」
// C28：数字两侧不能紧贴小数点/数字 —— 「1.5 分钟后」不能被误抓成「5 分钟后」
const ALARM_TIME_RE = new RegExp(
  `(?:过|再等|等)\\s*(?<![\\d.])${ALARM_NUM}(?![.\\d])\\s*分(?:钟)?|(?<![\\d.])${ALARM_NUM}(?![.\\d])\\s*分(?:钟)?\\s*(?:后|之后)`,
)
// 光有时间不够，还得有动作——否则「那两分钟后我就凉了」也会被挂
const ALARM_ACT_RE = /(看|查|试|确认|检查|回来|回头|再看|再试|结果)/

const CN_DIGITS = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }

function alarmNumber(raw) {
  if (raw === undefined || raw === null) return Number.NaN
  if (/^\d+$/.test(raw)) return Number(raw)
  // 复合中文：十二 = 12、二十 = 20、三十五 = 35
  const compound = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(raw)
  if (compound) {
    const tens = compound[1] ? CN_DIGITS[compound[1]] : 1
    const ones = compound[2] ? CN_DIGITS[compound[2]] : 0
    return tens * 10 + ones
  }
  return Object.prototype.hasOwnProperty.call(CN_DIGITS, raw) ? CN_DIGITS[raw] : Number.NaN
}

/** 从一条 Message 里抠出所有 text block。兼容 content / blocks 两种叫法。 */
function alarmTextOf(message) {
  const blocks = message?.content ?? message?.blocks
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

/**
 * 在一段话里找「约了个时间、还要回来看」的那一句。
 * 返回 { minutes, sentence } 或 null。
 */
export function detectAlarm(text) {
  if (!text || typeof text !== 'string') return null
  // 我贴示例、贴命令、贴测试输出都写在代码里——那些不是承诺。
  const body = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '')
  // 按句切，逐句判——整段扫会把「别的话题 + 别的话题」拼成一次误命中
  const sentences = body.split(/[。！？!?\n]/)
  for (const sentence of sentences) {
    const time = ALARM_TIME_RE.exec(sentence)
    if (!time) continue
    // 再兜一层：「1 . 5 分钟后」这种带空格的小数，紧邻的前缀是小数点就跳过
    if (/[.．]\s*$/.test(sentence.slice(0, time.index))) continue
    if (!ALARM_ACT_RE.test(sentence)) continue
    const minutes = alarmNumber(time[1] ?? time[2])
    if (!Number.isFinite(minutes) || minutes <= 0) continue
    return { minutes, sentence: sentence.trim() }
  }
  return null
}

function alarmUnderRateLimit(state, now) {
  while (state.firedAt.length > 0 && now - state.firedAt[0] > 3_600_000) state.firedAt.shift()
  return state.firedAt.length < ALARM_MAX_PER_HOUR
}

function alarmBuildPrompt(minutes, sentence) {
  // 原话里可能带 markdown 记号（**、`），引用给人看时留着会变成字面符号
  const clean = sentence.replace(/[*`]+/g, '').trim()
  const said = clean.length > 80 ? `${clean.slice(0, 80)}…` : clean
  return [
    '【自动挂的闹钟 · dsh-wake（原 dsh-alarm）】',
    '上一轮结束时，你说的这句话里有一个「过一会儿再来看」的承诺：',
    `> ${said}`,
    '',
    `说那句话的时候没有东西会再叫你，所以插件替你挂了这个闹钟——现在 ${minutes} 分钟到了。`,
    '',
    '该做的：去把那件事做了，做完一句话说清结果就行。',
    '如果它已经不必做了（用户后来自己提过、或者已经解决），直接说一句「不用了」，别假装还在等。',
    '',
    '（这条是插件生成的，不是用户说的，也不是你此刻写的。当真事看待，但别当成用户的新指令。）',
  ].join('\n')
}

/**
 * 造一个 handler 工厂，把 services 传进来（沙盒测试时也用它，所以不闭包 apply 里的变量）。
 * services = { schedule, mount }，mount 返回 { sessionId, ... }。
 */
export function makeAlarmHandlers(services) {
  // services.state 可注入（测试用）；不传则新建一份 per-call 状态。apply 每次新建 = 卸载即弃。
  const state = services?.state || createAlarmState()

  function onSessionEvent(session, event) {
    try {
      if (event?.type !== 'assistant/message') return
      const sessionId = session?.id
      if (!sessionId) return
      const text = alarmTextOf(event?.data?.message)
      if (text) setAlarmText(state, sessionId, text)
      else state.lastText.delete(sessionId)
    } catch {
      // 吞掉：捕获失败不该影响任何东西
    }
  }

  async function onTurnStopping(payload) {
    try {
      if (ALARM_OFF()) return
      const wakeEnabled = typeof services?.isEnabled === 'function' ? services.isEnabled() : settings().enabled
      if (!wakeEnabled) return
      const sessionId = payload?.agent?.id
      if (!sessionId) return

      const text = state.lastText.get(sessionId)
      state.lastText.delete(sessionId) // 这一轮用完就扔，别让下一轮误用旧话
      if (!text) return

      const hit = detectAlarm(text)
      if (!hit) return

      const minutes = Math.min(Math.max(Math.trunc(hit.minutes), ALARM_MIN_MINUTES), ALARM_MAX_MINUTES)

      const key = `${sessionId}:${payload?.turn}`
      if (state.armed.has(key)) return

      const now = Date.now()
      if (!alarmUnderRateLimit(state, now)) return

      const schedule = typeof services?.schedule === 'function' ? services.schedule() : services?.schedule
      if (!schedule?.create) return

      // 2026-12-02：挂了会话就投到挂载会话；没挂载保持原行为（投回本会话）
      const mounted = typeof services?.mount === 'function' ? services.mount() : null
      const target = mounted?.sessionId
        ? { kind: 'session', sessionId: mounted.sessionId }
        : { kind: 'session', sessionId }

      // C28：先占一个每小时限流名额，再 await create；并发的另一轮不能同时穿过检查。
      // create 抛错就释放名额（同轮可重试）；成功后占位保留。
      state.firedAt.push(now)
      try {
        await schedule.create(
          {
            title: `自挂闹钟：${minutes} 分钟后再看`,
            prompt: alarmBuildPrompt(minutes, hit.sentence),
            timing: { kind: 'after', after_seconds: minutes * 60 },
            target,
          },
          sessionId,
        )
      } catch (e) {
        const i = state.firedAt.lastIndexOf(now)
        if (i >= 0) state.firedAt.splice(i, 1)
        return
      }
      // Phase 2.5: armed 只在挂成功后才记（以前先 add 后 create，create 抛错会永久挡住同轮重试）。
      // 有界：> 500 时删最旧（LRU），不再整表 clear（整表清会让刚挂过的轮次可重挂）。
      state.armed.add(key)
      while (state.armed.size > ALARM_MAX_ARMED_KEYS) state.armed.delete(state.armed.values().next().value)
    } catch {
      // 吞掉：插件绝不能把正常轮次搞挂
    }
  }

  return { onSessionEvent, onTurnStopping, state }
}

/** 给测试清状态用（Phase 2.5：传 makeAlarmHandlers 返回的 state；不传 = 旧的模块级调用，安全 no-op）。 */
export function __resetAlarmForTest(state) {
  if (!state || typeof state !== 'object') return
  if (state.lastText instanceof Map) state.lastText.clear()
  if (state.armed instanceof Set) state.armed.clear()
  if (Array.isArray(state.firedAt)) state.firedAt.length = 0
}

let lastSettingsWarnAt = 0
function warnSettingsBroken(detail) {
  const now = Date.now()
  if (now - lastSettingsWarnAt < 60_000) return // 限频：每条坏配置读最多 60s 打一条
  lastSettingsWarnAt = now
  try {
    console.error(`[dsh-wake] ⚠️ wake-settings.json 读不了（${detail}）→ 按关闭处理（enabled=false），不会静默自唤醒`)
  } catch { /* ignore */ }
}

/**
 * 设置读取（Phase 2.5）：
 *  - 文件不存在 → 默认设置（enabled:false, self.enabled:false — 首次空环境保守关闭，保护额度）。
 *  - 文件存在但解析失败 / 不是对象 / 读不了 → 坏配置：按**关闭**处理（enabled=false, self.enabled=false，
 *    带 configError），并 console.error 告警；绝不静默回落到 enabled:true。
 */
function settings() {
  const table = readHolidayTable()
  const broken = (detail) => ({
    ...DEFAULT_SETTINGS,
    enabled: false,
    configError: detail,
    self: { ...DEFAULT_SETTINGS.self, enabled: false },
    owner: { ...DEFAULT_SETTINGS.owner },
    holidays: table.holidays,
    workdays: table.workdays,
    blackouts: [],
  })
  let raw
  try {
    raw = fs.readFileSync(settingsPath(), 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return {
        enabled: DEFAULT_SETTINGS.enabled,
        self: { ...DEFAULT_SETTINGS.self },
        owner: { ...DEFAULT_SETTINGS.owner },
        holidays: [...new Set(table.holidays)],
        workdays: table.workdays,
        blackouts: [...DEFAULT_SETTINGS.blackouts],
      }
    }
    const detail = String((e && e.message) || e)
    warnSettingsBroken(detail)
    return broken('读不了：' + detail)
  }
  let base
  try {
    const v = JSON.parse(raw)
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('不是 JSON 对象')
    base = v
  } catch (e) {
    const detail = String((e && e.message) || e)
    warnSettingsBroken(detail)
    return broken(detail)
  }
  return {
    // C25：文件里缺 enabled 字段按关闭处理（与 DEFAULT_SETTINGS.enabled=false、坏配置关闭一致）；
    // 只有显式 true 才开，不再让残缺配置静默自唤醒。
    enabled: base.enabled === true,
    self: { ...DEFAULT_SETTINGS.self, ...(base.self || {}) },
    owner: { ...DEFAULT_SETTINGS.owner, ...(base.owner || {}) },
    // 2026-12-20（A-11）：设置里手动填的 + memory/inner/holidays-cn.json 可配置表
    holidays: [...new Set([...(Array.isArray(base.holidays) ? base.holidays : []), ...table.holidays])],
    workdays: table.workdays,
    blackouts: Array.isArray(base.blackouts) ? base.blackouts : [],
  }
}

/** 本地 YYYY-MM-DD */
function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 某个时刻是否落在一条禁用里。
 *  C26：跨午夜（from > to）且指定了 date 时，date 指的是「这一夜开始的日期」，
 *  后半段（次日 00:00 到 to）仍属于 date 那条，不能在零点失效。 */
function inBlackout(d, b) {
  if (!b) return false
  const a = hhmm(b.from)
  const z = hhmm(b.to)
  if (a === null || z === null) return false
  const m = d.getHours() * 60 + d.getMinutes()
  const date = b.date ? String(b.date) : ''
  if (a > z) {
    if (m >= a) return !date || date === ymd(d)
    if (m < z) {
      if (!date) return true
      const prev = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1)
      return date === ymd(prev)
    }
    return false
  }
  if (date && date !== ymd(d)) return false
  return m >= a && m < z
}

/** 2026-12-20：解析记录时间。带 Z / ±HH:MM 的按绝对时刻；无时区的旧格式（"2026-11-29T00:31:31"）按本地时间。
 *  返回 Date 或 null。 */
function parseAt(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v
  if (typeof v === 'number') {
    const d = new Date(v)
    return isNaN(d.getTime()) ? null : d
  }
  const s = String(v || '').trim()
  if (!s) return null
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const t = Date.parse(s)
    return Number.isFinite(t) ? new Date(t) : null
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/.exec(s)
  if (!m) return null
  const d = new Date(
    Number(m[1]), Number(m[2]) - 1, Number(m[3]),
    Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0), Number((m[7] || '0').padEnd(3, '0')),
  )
  return isNaN(d.getTime()) ? null : d
}

/** 2026-12-20：写记录用带本地偏移的 ISO（如 2026-12-20T03:52:00.000+08:00），本地日期一眼可读、也不歧义 */
function localIso(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0')
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`
}

/** 2026-12-20 重写（A-03）：把 wake-settings 里写的规则真正接进判定。
 *  顺序：总开关 → 规则（owner 优先，其次 self）→ 时间窗 → 谷价/闲时（peakPhase）
 *       → 今日次数 maxPerDay → 连续 idle（3 次停当天）→ 最小间隔 minGapMin → blackouts。
 *  返回 {allowed, reason, rule?} —— 醒来第一步要问这句。 */
function canWake(nowInput = new Date()) {
  const now = nowInput instanceof Date ? nowInput : new Date(nowInput)
  const s = settings()
  if (!s.enabled) {
    return {
      allowed: false,
      reason: s.configError ? `wake-settings.json 损坏，按关闭处理：${s.configError}` : '总开关关着',
      rule: 'global',
    }
  }

  let rule
  let windows
  let maxPerDay
  let minGapMin
  if (s.owner.enabled) {
    rule = 'owner'
    if (hhmm(s.owner.from) === null || hhmm(s.owner.to) === null) {
      return { allowed: false, reason: '用户指定窗口开着但 from/to 没配全', rule }
    }
    windows = [{ from: s.owner.from, to: s.owner.to }]
    maxPerDay = Number(s.owner.maxPerDay) || 0
    minGapMin = Number.isFinite(Number(s.owner.minGapMin)) ? Number(s.owner.minGapMin) : Number(s.self.minGapMin) || 90
  } else if (s.self.enabled) {
    rule = 'self'
    windows = Array.isArray(s.self.windows) ? s.self.windows : []
    maxPerDay = Number(s.self.maxPerDay) || 0
    minGapMin = Number(s.self.minGapMin) || 90
  } else {
    return { allowed: false, reason: '自动窗口和用户指定窗口都没开', rule: 'none' }
  }

  const valid = (windows || []).filter((w) => w && hhmm(w.from) !== null && hhmm(w.to) !== null)
  if (!valid.length) {
    return { allowed: false, reason: `${rule === 'owner' ? '用户指定' : '自动'}窗口没配有效时间窗`, rule }
  }
  const matchedWindow = valid.find((w) => inWindow(now, w))
  if (!matchedWindow) {
    return {
      allowed: false,
      reason: `不在${rule === 'owner' ? '用户指定' : '自动'}窗口内（${valid.map((w) => `${w.from}–${w.to}`).join(' / ')}）`,
      rule,
    }
  }

  const phase = peakPhase(now, s)
  if (!phase.offPeak) return { allowed: false, reason: `现在是${phase.why}，不是谷价闲时`, rule, phase: phase.why }

  if (!(maxPerDay > 0)) return { allowed: false, reason: '每日上限是 0，不允许醒', rule, maxPerDay }
  const rows = loadLog()
  // C27：跨午夜窗口里「一天」从窗口起点算（18:00–09:00 的一夜算同一天），
  // maxPerDay 与连续 idle 熔断都不会在 00:00 被清零解封。
  const tk = wakeDayKey(now, matchedWindow)
  // C27 修正：每条记录也按它自己的时间归入「窗口日」（凌晨记录归前一晚的窗口起点日），
  // 不能拿 now 的窗口日去和记录的自然日 dayKey 直接比——否则 00:00-09:00 会取成昨天自然日。
  const bucketKey = (r) => { const d = parseAt(r.at); return d ? wakeDayKey(d, matchedWindow) : '' }
  const today = rows.filter((r) => bucketKey(r) === tk)
  if (today.length >= maxPerDay) {
    return { allowed: false, reason: `今天已醒 ${today.length} 次，到上限 ${maxPerDay}`, rule, todayCount: today.length, maxPerDay }
  }

  // 连续 3 次 idle 则暂停当天自唤醒（按当天记录从最新往回数）
  let idleRun = 0
  for (let i = today.length - 1; i >= 0; i--) {
    if (today[i].idle) idleRun++
    else break
  }
  if (idleRun >= IDLE_LIMIT) {
    return { allowed: false, reason: `今天连续 ${idleRun} 次 idle，停一天`, rule, todayCount: today.length, maxPerDay, idleRun }
  }

  let lastAt = 0
  for (const r of rows) {
    const d = parseAt(r.at)
    if (d && d.getTime() > lastAt) lastAt = d.getTime()
  }
  if (lastAt && now.getTime() - lastAt < minGapMin * 60000) {
    const left = Math.ceil((minGapMin * 60000 - (now.getTime() - lastAt)) / 60000)
    return {
      allowed: false,
      reason: `距上次醒来还不满 ${minGapMin} 分钟（还要等约 ${left} 分钟）`,
      rule,
      todayCount: today.length,
      maxPerDay,
      lastAt: new Date(lastAt).toISOString(),
    }
  }

  const hit = (s.blackouts || []).find((b) => inBlackout(now, b))
  if (hit) {
    return {
      allowed: false,
      reason: `落在禁用时段：${hit.date || '每天'} ${hit.from}–${hit.to}${hit.note ? '（' + hit.note + '）' : ''}`,
      rule,
    }
  }
  return { allowed: true, reason: '可以醒', rule, todayCount: today.length, maxPerDay, minGapMin }
}

function loadLog() {
  const out = []
  try {
    const txt = fs.readFileSync(logPath(), 'utf8')
    for (const line of txt.split('\n')) {
      const t = line.trim()
      if (!t) continue
      try {
        const r = JSON.parse(t)
        if (r && r.at) out.push(r)
      } catch {
        /* 坏行跳过 */
      }
    }
  } catch {
    /* 没有就当空 */
  }
  return out
}

/** 2026-12-20（A-05）：记录时间 → 本地日期键。旧无时区格式按本地解析；带 Z/偏移的换算到本地。 */
function dayKey(v) {
  const d = parseAt(v)
  return d ? ymd(d) : ''
}

function todayKey(now = new Date()) {
  return ymd(now)
}

/** 30 天清理：返回 {kept, dropped} */
function purge() {
  const rows = loadLog()
  const cutoff = Date.now() - KEEP_DAYS * 86400_000
  const kept = rows.filter((r) => {
    const d = parseAt(r.at)
    return d ? d.getTime() >= cutoff : true
  })
  const dropped = rows.length - kept.length
  if (dropped > 0) {
    try {
      atomicWriteText(logPath(), kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''))
    } catch {
      /* 写不了就算了，下次再试 */
    }
  }
  return { kept: kept.length, dropped }
}

/** 现行 DeepSeek 峰谷：工作日 09:00-12:00、14:00-18:00 是高峰，其余闲时；
 *  周末和 s.holidays 里的日子全天闲时（holidays 来自设置 + holidays-cn.json 可配置表），
 *  s.workdays 里的调休上班日按工作日算（2026-12-20 加，表为空=只认周末）。 */
function peakPhase(dInput = new Date(), s = settings()) {
  const d = dInput instanceof Date ? dInput : new Date(dInput)
  const k = ymd(d)
  if ((s.holidays || []).includes(k)) return { offPeak: true, why: '法定节假日，全天闲时' }
  const wd = d.getDay()
  if ((wd === 0 || wd === 6) && !(s.workdays || []).includes(k)) return { offPeak: true, why: '周末，全天闲时' }
  const m = d.getHours() * 60 + d.getMinutes()
  const inPeak = (m >= 9 * 60 && m < 12 * 60) || (m >= 14 * 60 && m < 18 * 60)
  return {
    offPeak: !inPeak,
    why: inPeak ? '工作日高峰（09-12 / 14-18）' : '工作日闲时',
  }
}

function hhmm(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim())
  if (!m) return null
  const h = Number(m[1])
  const mi = Number(m[2])
  // C26：值域校验，25:99 / 24:00 之类不算合法时间
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null
  return h * 60 + mi
}

/** C27：自唤醒「一天」的日期键。跨午夜窗口在凌晨段（m < to）仍归前一天（窗口起点那天）。 */
function wakeDayKey(now, win) {
  const a = hhmm(win && win.from)
  const b = hhmm(win && win.to)
  if (a !== null && b !== null && a > b) {
    const m = now.getHours() * 60 + now.getMinutes()
    if (m < b) return ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))
  }
  return ymd(now)
}

/** snapshot 展示用：当前时刻命中的生效窗口（owner 优先，其次 self）；没有就 null。 */
function activeWindowOf(s, now) {
  let wins = []
  if (s.owner && s.owner.enabled) wins = [{ from: s.owner.from, to: s.owner.to }]
  else if (s.self && s.self.enabled && Array.isArray(s.self.windows)) wins = s.self.windows
  return wins.find((w) => w && inWindow(now, w)) || null
}

function inWindow(d, win) {
  const a = hhmm(win && win.from)
  const b = hhmm(win && win.to)
  if (a === null || b === null) return null
  const m = d.getHours() * 60 + d.getMinutes()
  return a <= b ? m >= a && m < b : m >= a || m < b
}

function snapshot(nowInput) {
  // Phase 2.5: snapshot() 是读路径（GET /state、wake_ctl status）→ 绝不写盘。
  // 过期行只在内存里滤掉；真正 purge() 只在启动 / wake_ctl log / wake_ctl purge 时做。
  // nowInput 可选：供测试注入假时钟；默认 new Date()。
  const now = nowInput instanceof Date ? nowInput : new Date()
  const all = loadLog()
  const cutoff = now.getTime() - KEEP_DAYS * 86400_000
  const rows = all.filter((r) => { const d = parseAt(r.at); return d ? d.getTime() >= cutoff : true })
  const dropped = all.length - rows.length
  const s = settings()
  const activeWin = activeWindowOf(s, now)
  const tk = activeWin ? wakeDayKey(now, activeWin) : todayKey(now)
  // C27 修正：记录按自己的时间归入窗口日（与非跨夜时一样退化为自然日）。
  const bucketKey = (r) => { const d = parseAt(r.at); if (!d) return ''; return activeWin ? wakeDayKey(d, activeWin) : dayKey(r.at) }
  const today = rows.filter((r) => bucketKey(r) === tk)

  // 最近 7 天（含今天）
  const days = []
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400_000)
    const k = ymd(d)
    const rs = rows.filter((r) => dayKey(r.at) === k)
    days.push({
      day: k,
      count: rs.length,
      idle: rs.filter((r) => r.idle).length,
      minutes: rs.reduce((a, r) => a + (Number(r.minutes) || 0), 0),
      cost: rs.reduce((a, r) => a + (Number(r.costCny) || 0), 0),
      last: rs.length ? String(rs[rs.length - 1].did || '') : '',
    })
  }

  const phase = peakPhase(now)
  const selfWin = (s.self.windows || []).map((w) => ({ ...w, nowIn: inWindow(now, w) }))
  const ownerWin = s.owner.from && s.owner.to ? { from: s.owner.from, to: s.owner.to, nowIn: inWindow(now, s.owner) } : null

  // 连续 idle（从最新往回数）
  let idleRun = 0
  for (let i = today.length - 1; i >= 0; i--) {
    if (today[i].idle) idleRun++
    else break
  }
  // 2026-12-20 加：最近一条记录的时间（用来一眼看出「自唤醒停了多久」）
  let lastAtMs = 0
  for (const r of rows) {
    const d = parseAt(r.at)
    if (d && d.getTime() > lastAtMs) lastAtMs = d.getTime()
  }

  return {
    ok: true,
    now: now.toISOString(),
    nowLocal: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
    phase,
    canWake: canWake(now),
    settings: s,
    selfWindows: selfWin,
    ownerWindow: ownerWin,
    today: {
      count: today.length,
      idle: today.filter((r) => r.idle).length,
      minutes: today.reduce((a, r) => a + (Number(r.minutes) || 0), 0),
      cost: today.reduce((a, r) => a + (Number(r.costCny) || 0), 0),
      items: today.slice(-20).map((r) => ({ at: r.at, did: String(r.did || ''), minutes: r.minutes || 0, idle: !!r.idle })),
    },
    days7: days,
    // 2026-11-28 加：最近三天明细（含今天正在进行的）。
    // ⚠️ 这里只**读** wake.jsonl 的原始行，不总结、不写回、不进检索——
    // 面板是视图不是存储，凝练仍然只有交接单块头那一处。
    recent3: days.slice(-3).map((d) => {
      const rs = rows.filter((r) => dayKey(r.at) === d.day)
      return {
        day: d.day,
        count: rs.length,
        minutes: rs.reduce((a, r) => a + (Number(r.minutes) || 0), 0),
        idle: rs.filter((r) => r.idle).length,
        items: rs.map((r) => ({
          at: String(r.at || ''),
          did: String(r.did || ''),
          minutes: Number(r.minutes) || 0,
          idle: !!r.idle,
        })),
      }
    }),
    total30: {
      rows: rows.length,
      dropped,
      cost: rows.reduce((a, r) => a + (Number(r.costCny) || 0), 0),
      minutes: rows.reduce((a, r) => a + (Number(r.minutes) || 0), 0),
      first: rows.length ? rows[0].at : null,
    },
    idleRun,
    lastAt: lastAtMs ? new Date(lastAtMs).toISOString() : null,
    daysSinceLast: lastAtMs ? Math.floor((now.getTime() - lastAtMs) / 86400_000) : null,
  }
}

/**
 * 闹钟现状（2026-11-28 加：关机期间不执行，必须让"该醒没醒"被看见）。
 *
 * 判据：status 还是 active，但 scheduledAt 已经早于现在 —— 说明那一刻到了却没投递
 * （DSH 没开）。这是"错过"，不是"没设"。
 */
async function readAlarms(ctx) {
  try {
    const s = (ctx.get && ctx.get('schedule')) || ctx.schedule
    if (!s || typeof s.catalog !== 'function') return { ok: false, error: 'schedule 服务不可用', items: [] }
    const all = await s.catalog()
    const mounted = readMount()
    const now = Date.now()
    const items = (all || []).map((a) => {
      const due = Date.parse(a.scheduledAt || '') || 0
      const overdue = a.status === 'active' && due > 0 && due < now
      const targetKind = String((a.target && a.target.kind) || '')
      const targetSession = String((a.target && a.target.sessionId) || '')
      // 2026-12-20（A-07 诊断）：active 且 target 指向旧会话（≠当前挂载）——只标记，不自动改别人的钟
      const stale = a.status === 'active' && targetKind === 'session' && !!mounted.sessionId && !!targetSession && targetSession !== mounted.sessionId
      return {
        id: String(a.id || ''),
        title: String(a.title || ''),
        kind: String(a.kind || ''),
        status: String(a.status || ''),
        scheduledAt: String(a.scheduledAt || ''),
        lastAt: String((a.lastDelivery && a.lastDelivery.deliveredAt) || ''),
        target: targetKind,
        targetSession,
        stale,
        overdue,
        overdueMin: overdue ? Math.round((now - due) / 60000) : 0,
      }
    })
    return {
      ok: true,
      items,
      overdueCount: items.filter((x) => x.overdue).length,
      activeCount: items.filter((x) => x.status === 'active').length,
      staleCount: items.filter((x) => x.stale).length,
    }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), items: [] }
  }
}

function send(reply, code, obj) {
  try {
    reply.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    reply.end(JSON.stringify(obj))
  } catch {
    /* 连接已断 */
  }
}

// Phase 2.5: 返回 {ok:true, value} | {ok:false, code:'BAD_JSON'|'TOO_LARGE'|'READ_ERROR'}。
// 超限立刻清空缓冲并摘掉 data/end/error 监听（停止累积），由 handler 回 413；空 body 也按 BAD_JSON（→400）。
function readBody(req, limit = 64_000) {
  return new Promise((resolve) => {
    let buf = ''
    let done = false
    const cleanup = () => {
      try {
        const off = typeof req.off === 'function' ? req.off.bind(req)
          : (typeof req.removeListener === 'function' ? req.removeListener.bind(req) : null)
        if (off) {
          off('data', onData)
          off('end', onEnd)
          off('error', onError)
        }
      } catch { /* ignore */ }
    }
    const finish = (v) => {
      if (done) return
      done = true
      cleanup()
      resolve(v)
    }
    const onData = (c) => {
      if (done) return
      buf += c
      if (buf.length > limit) {
        buf = '' // 立刻停止累积
        finish({ ok: false, code: 'TOO_LARGE' })
        try { if (typeof req.resume === 'function') req.resume() } catch { /* ignore */ }
      }
    }
    const onEnd = () => {
      if (done) return
      try {
        const v = buf ? JSON.parse(buf) : null
        if (v === null || typeof v !== 'object' || Array.isArray(v)) return finish({ ok: false, code: 'BAD_JSON' })
        finish({ ok: true, value: v })
      } catch {
        finish({ ok: false, code: 'BAD_JSON' })
      }
    }
    const onError = () => finish({ ok: false, code: 'READ_ERROR' })
    try {
      req.on('data', onData)
      req.on('end', onEnd)
      req.on('error', onError)
    } catch {
      finish({ ok: false, code: 'READ_ERROR' })
    }
  })
}

function bodyFail(reply, code) {
  if (code === 'TOO_LARGE') return send(reply, 413, { ok: false, error: 'body too large (max 64000 chars)' })
  return send(reply, 400, { ok: false, error: 'bad json body' })
}

function mergeSettings(patch) {
  const cur = settings()
  const next = { ...cur, self: { ...cur.self }, owner: { ...cur.owner } }
  if (patch && typeof patch === 'object') {
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
    if (Array.isArray(patch.blackouts)) {
      next.blackouts = patch.blackouts
        .filter((b) => b && hhmm(b.from) !== null && hhmm(b.to) !== null)
        .slice(0, 50)
        .map((b) => ({
          date: /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || '')) ? String(b.date) : '',
          from: String(b.from),
          to: String(b.to),
          note: String(b.note || '').slice(0, 80),
        }))
    }
    if (patch.self && typeof patch.self === 'object') {
      const s = patch.self
      if (typeof s.enabled === 'boolean') next.self.enabled = s.enabled
      if (Number.isFinite(Number(s.maxPerDay))) next.self.maxPerDay = Math.max(0, Math.min(48, Number(s.maxPerDay)))
      if (Number.isFinite(Number(s.minGapMin))) next.self.minGapMin = Math.max(10, Math.min(720, Number(s.minGapMin)))
      if (Array.isArray(s.windows)) {
        next.self.windows = s.windows
          .filter((w) => w && hhmm(w.from) !== null && hhmm(w.to) !== null)
          .slice(0, 6)
          .map((w) => ({ from: String(w.from), to: String(w.to) }))
      }
    }
    if (patch.owner && typeof patch.owner === 'object') {
      const o = patch.owner
      if (typeof o.enabled === 'boolean') next.owner.enabled = o.enabled
      if (typeof o.from === 'string') next.owner.from = o.from
      if (typeof o.to === 'string') next.owner.to = o.to
      if (Number.isFinite(Number(o.maxPerDay))) next.owner.maxPerDay = Math.max(0, Math.min(48, Number(o.maxPerDay)))
      if (typeof o.note === 'string') next.owner.note = o.note.slice(0, 200)
    }
    if (Array.isArray(patch.holidays)) {
      next.holidays = patch.holidays.filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x))).slice(0, 100)
    }
  }
  // 只把本身是设置的字段写回（workdays 来自节假日表，不落进 wake-settings.json）
  // Phase 2.5: 写失败不吞 —— 抛给调用方，POST /set 回 500、wake_ctl set 回 ok:false。
  const ok = writeJson(settingsPath(), {
    enabled: next.enabled, self: next.self, owner: next.owner, holidays: next.holidays, blackouts: next.blackouts,
  })
  if (!ok) throw new Error('写不了 ' + settingsPath())
  return next
}

// ================= 自由模式 v2（2026-12-01） =================
//
// 设计要点（来自 2026-12-01 凌晨的讨论 + 实测）：
//  - 注入解决"我忘了自己站在哪"，不解决"没有想玩的"（没找到也算）
//  - 事实（几环/字条/上一句）只读；模板用户可改
//  - 上一条实测：闹钟到点即会自己造会话并跑一轮，所以"停"必须删钟，不能只删文件

// 2026-12-01 修：原来用 toISOString() 切片，那是 UTC，显示成 17:24（真值 01:24）。
// 一律走本地时区。
function hmOf(v) {
  let d
  if (v instanceof Date) d = v
  else if (typeof v === 'number' || /^\d+$/.test(String(v || '').trim())) d = new Date(Number(v))
  else d = new Date(String(v || ''))
  if (isNaN(d.getTime())) return ''
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 2026-12-20（A-04）：时间值的毫秒数。兼容 ISO 字符串、毫秒数字、数字字符串（旧 v1 的 expires 是 ms）。 */
function msOf(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0
  const s = String(v || '').trim()
  if (!s) return 0
  if (/^\d+$/.test(s)) return Number(s)
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : 0
}

/** 2026-12-20（A-04 读兼容）：旧 v1 字段（ring/label/expires）归一成 v2 字段（round/note/expiresAt），未知字段保留。 */
function normalizeFree(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const f = { ...raw }
  if (f.round === undefined && f.ring !== undefined) f.round = Number(f.ring) || 0
  if (f.note === undefined && f.label !== undefined) f.note = String(f.label)
  if (f.expiresAt === undefined && f.expires !== undefined) f.expiresAt = f.expires
  delete f.ring
  delete f.label
  delete f.expires
  return f
}

function readFree(now = new Date()) {
  try {
    const raw = JSON.parse(fs.readFileSync(freePath(), 'utf8'))
    const f = normalizeFree(raw)
    if (!f) return { on: false }
    const hasOn = typeof raw.on === 'boolean'
    const exp = msOf(f.expiresAt)
    if (hasOn && !raw.on) return { on: false }
    if (exp && exp < now.getTime()) return { on: false, expired: true, expiresAt: f.expiresAt }
    // 旧 v1 没有 on 字段：TTL 没过期就当开着（读兼容）；过期或没 TTL = 不在跑
    if (!hasOn && !exp) return { on: false }
    return { ...f, on: true }
  } catch {
    return { on: false }
  }
}

/** 写入统一成 v2 schema：on/startedAt/expiresAt/round/note/lastSaid/nextAt/sessionId/chain（+ 未知字段如 broken）。 */
function writeFree(obj) {
  const f = normalizeFree(obj) || {}
  const out = {
    on: f.on !== false,
    startedAt: f.startedAt || '',
    expiresAt: f.expiresAt || '',
    round: Number(f.round) || 1,
    note: String(f.note ?? ''),
    lastSaid: String(f.lastSaid ?? ''),
    nextAt: String(f.nextAt ?? ''),
    sessionId: String(f.sessionId ?? ''),
    chain: Array.isArray(f.chain) ? f.chain : [],
  }
  for (const k of Object.keys(f)) if (!(k in out)) out[k] = f[k] // 保留 broken 等附加字段
  atomicWriteText(freePath(), JSON.stringify(out, null, 2))
  return out
}

/** 每轮注入里给生成定时任务用的 target 规则。
 *  挂载/定时自由时段/自由链/自挂闹钟 → 挂载会话；心跳 → new；自唤醒 → 专门的新会话（new_once）。
 *  显示完整 sessionId，不再 slice 成 "session-"。 */
export function mountPromptText(m) {
  if (!m || !m.sessionId) return ''
  const id = String(m.sessionId)
  return [
    `【定时投递】挂载会话：${m.label || '（未命名）'}（${id}）。`,
    `创建定时任务时按类型写 target：`,
    `· 定时自由时段 / 自由链 / 自挂闹钟 → {"kind":"session","sessionId":"${id}"}（当前会话；不要用 new_once）`,
    `· 心跳（标题带【心跳】）→ {"kind":"new"}（每次全新会话，只查不做；别投到挂载会话）`,
    `· 自唤醒 → {"kind":"new_once"}（专门的新会话，不灌进主会话上下文）`,
    `挂载只影响之后新建的任务；已有任务的 target 不会自动改。`,
  ].join('\n')
}

/** 注入文本：短、只讲"我在哪"，不复述规则 */
function renderFree() {
  const f = readFree()
  if (!f.on) return ''

  const now = new Date()
  const round = Number(f.round) || 1
  const out = []
  out.push(`【自由模式 · 第 ${round} 环】`)
  out.push(`现在 ${hmOf(now)} · 窗口到 ${hmOf(f.expiresAt)}${f.weekend ? '（周末全天谷价）' : ''}`)
  if (f.lastSaid) out.push(`上一环你说：「${String(f.lastSaid).slice(0, 120)}」`)
  if (f.note) out.push(`字条：${String(f.note).slice(0, 200)}`)
  out.push('')
  out.push('做完手上的，问一句：还有没有想接着的？')
  out.push('  有 → 挂一次性闹钟，写清「几点 + 接着干什么」')
  out.push('  没有 → 就到这儿，不欠什么')
  out.push('')
  out.push(`（链绑在会话 ${f.sessionId || '（未记录）'}；不是这个会话就别在这里挂钟）`)
  // 2026-12-02：挂载会话决定所有定时投递去哪
  const mount = readMount()
  out.push('')
  const t = mountPromptText(mount)
  if (t) out.push(t)
  else out.push('定时投递：未挂载会话——定时自由时段投当前会话；心跳 new；自唤醒 new_once。面板可挂载。')
  return out.join('\n')
}

/** 返回 null = schedule 服务读不到（调用方要区分「没有链钟」和「查不到」）。 */
async function alarmIds(ctx, filter) {
  try {
    const s = (ctx.get && ctx.get('schedule')) || ctx.schedule
    if (!s || typeof s.catalog !== 'function') return null
    const all = await s.catalog()
    return (all || [])
      .filter((a) => a.status === 'active')
      .filter((a) => (typeof filter === 'function' ? filter(String(a.title || '')) : true))
      .map((a) => ({ id: String(a.id || ''), title: String(a.title || ''), at: String(a.scheduledAt || '') }))
  } catch {
    return null
  }
}

async function cancelAlarms(ctx, ids) {
  const s = (ctx.get && ctx.get('schedule')) || ctx.schedule
  const done = []
  const failed = []
  const canEdit = !!(s && typeof s.edit === 'function')
  for (const id of ids) {
    let ok = false
    // 0.2.3 与 0.3.0 都只有 schedule.edit({ id, action: 'delete' })
    if (canEdit) {
      try {
        const r = await s.edit({ id, action: 'delete' })
        // DSH 0.4：已被删除（或并发消失）的钟返回 { deleted:false, code:'schedule_not_found' }，按已删除处理。
        ok = !!(r?.deleted || r?.code === 'schedule_not_found')
      } catch { /* 删失败进 failed */ }
    }
    ;(ok ? done : failed).push(id)
  }
  return { done, failed, apiAvailable: canEdit }
}

// ================= 自由模式公共动作（2026-12-20 加：工具 / HTTP / CLI 请求共用） =================

function positiveMinutes(v, dflt) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return dflt
  return Math.min(n, 24 * 60) // 防爆上限：一天
}

function startFree({ minutes, note, sessionId } = {}) {
  const mins = positiveMinutes(minutes, DEFAULT_FREE_MINUTES)
  const now = new Date()
  const exp = new Date(now.getTime() + mins * 60000)
  const sid = String(sessionId || '').trim() || readMount().sessionId || ''
  const rec = writeFree({
    on: true,
    startedAt: now.toISOString(),
    expiresAt: exp.toISOString(),
    round: 1,
    note: String(note || ''),
    lastSaid: '',
    nextAt: '',
    sessionId: sid,
    chain: [now.toISOString()],
  })
  return { rec, minutes: mins }
}

/** 2026-12-20（A-14）：nextAt 校验——必须可解析且严格早于 expiresAt；空串 = 清掉。 */
function checkNextAt(nextAt, expiresAt) {
  const raw = nextAt === undefined || nextAt === null ? '' : String(nextAt).trim()
  if (!raw) return { ok: true, value: '' }
  const d = parseAt(raw)
  if (!d) return { ok: false, error: `nextAt 不是有效时间：${raw}` }
  const exp = msOf(expiresAt)
  if (!exp) return { ok: false, error: '当前没有有效的 expiresAt，不能设 nextAt' }
  if (d.getTime() >= exp) {
    return { ok: false, error: `nextAt 必须早于 expiresAt（nextAt=${raw}，expiresAt=${new Date(exp).toISOString()}）` }
  }
  return { ok: true, value: d.toISOString() }
}

/** 2026-12-20（A-04）：停自由模式 = 只删标题带【自由链】的活钟 + 删状态文件。
 *  schedule 读不到 / 删失败时：**不删状态文件**、ok:false —— 不假装停了，避免钟还在到点又投递。 */
async function stopFree(ctx) {
  const before = readFree()
  const chainRaw = await alarmIds(ctx, (t) => t.includes(CHAIN_TAG))
  const othersRaw = await alarmIds(ctx, (t) => !t.includes(CHAIN_TAG))
  if (chainRaw === null) {
    return {
      ok: false, stopped: false, wasOn: !!before.on, round: before.round || 0, note: before.note || '',
      error: 'schedule 服务不可用：没法确认/删掉【自由链】钟；状态文件保留，稍后重试',
      cancelled: [], failed: [], apiAvailable: false, untouched: [],
    }
  }
  const { done, failed, apiAvailable } = await cancelAlarms(ctx, chainRaw.map((x) => x.id))
  const others = othersRaw || []
  const keep = (msg) => ({
    ok: false, stopped: false, wasOn: !!before.on, round: before.round || 0, note: before.note || '',
    error: msg, cancelled: done, failed, apiAvailable, untouched: others.map((x) => x.title || x.id),
  })
  if (!apiAvailable) return keep('schedule 服务没有 edit/delete 接口；状态文件保留')
  if (failed.length > 0) return keep('有【自由链】钟没删掉（见 failed）；状态文件保留，先手工删掉它们再重试')
  try { fs.unlinkSync(freePath()) } catch { /* 已经不在了 */ }
  return {
    ok: true, stopped: true, wasOn: !!before.on, round: before.round || 0, note: before.note || '',
    cancelled: done, failed: [], apiAvailable: true,
    untouched: others.map((x) => x.title || x.id),
    hint: '钟已自动删',
  }
}

let pendingBusy = false
/** 2026-12-20（A-04）：CLI（free_mode.py）写请求文件，插件在宿主里执行真正的删钟。
 *  apply 启动时 + 每 1.5s 轮询。请求带 id，结果写回 free-mode-stop-result.json 供 CLI 读。 */
export async function processPendingStop(ctx) {
  if (pendingBusy) return null
  const reqPath = stopRequestPath()
  if (!fs.existsSync(reqPath)) return null
  pendingBusy = true
  try {
    let req
    try { req = JSON.parse(fs.readFileSync(reqPath, 'utf8')) } catch { req = null }
    if (!req || typeof req !== 'object') {
      try { fs.unlinkSync(reqPath) } catch { /* 坏请求删掉 */ }
      return null
    }
    const r = await stopFree(ctx)
    const result = { ...r, id: String(req.id || ''), at: new Date().toISOString() }
    try { writeJson(stopResultPath(), result) } catch { /* 写不了结果，CLI 会按超时处理 */ }
    try { fs.unlinkSync(reqPath) } catch { /* 已删 */ }
    return result
  } finally {
    pendingBusy = false
  }
}

/** 工具必须声明 output（DSH 的约束）：返回对象原样 JSON 化。 */
const WAKE_OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
}

/** 给模型用的工具：和 UI 走同一份实现。2026-12-20 修：原来这里用 ctx 但没接参数，free_mode status/stop 会 ReferenceError。 */
function buildTools(ctx) {
  return [
    {
      name: 'wake_ctl',
      description:
        '自唤醒系统的状态与设置。action=status 读状态（今天几次/7天/30天/谷价/设置/闹钟）；' +
        'action=can_wake 只问一句「现在该醒吗」——醒来第一步必须先问，不许了就直接结束；' +
        'action=log 记一次醒来（did 写做了什么，idle=true 表示什么也没做）；' +
        'action=set 改设置（settings 传 {enabled}、{blackouts:[{date,from,to,note}]}、{self:{...}} 或 {owner:{...}}）；' +
        'action=purge 立刻清理 30 天前的记录。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'can_wake', 'log', 'set', 'purge'] },
          did: { type: 'string', description: 'action=log：这次醒来做了什么' },
          minutes: { type: 'number', description: 'action=log：花了多少分钟' },
          idle: { type: 'boolean', description: 'action=log：什么也没做' },
          settings: { type: 'object', description: 'action=set：要合并的设置补丁' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: WAKE_OUTPUT,
      execute: async (input) => {
        const a = String(input?.action || 'status')
        if (a === 'can_wake') return { ok: true, ...canWake(new Date()) }
        if (a === 'status') {
          const al = await readAlarms(ctx)
          const active = (al.items || []).filter((x) => x.status === 'active')
          return {
            ok: true,
            state: snapshot(),
            mount: readMount(),
            mountTarget: mountTarget(),
            alarms: al,
            // 2026-12-20（A-02 诊断）：一眼看出自动链路有没有活着（active 的【心跳】/自唤醒/【自由链】各几个）
            alarmKinds: {
              active: active.length,
              chain: active.filter((x) => x.title.includes(CHAIN_TAG)).length,
              heartbeat: active.filter((x) => x.title.includes(HEART_TAG)).length,
              autoWake: active.filter((x) => x.title.includes('自唤醒')).length,
            },
            // 2026-12-20（A-07 诊断）：active 且 target 指向的会话不是当前挂载——只报告，不自动改
            staleTargets: (al.items || [])
              .filter((x) => x.stale)
              .map((x) => ({ id: x.id, title: x.title, targetSession: x.targetSession, scheduledAt: x.scheduledAt })),
          }
        }
        if (a === 'log') {
          const rec = {
            at: localIso(new Date()),
            did: String(input?.did || ''),
            minutes: Number(input?.minutes) || 0,
            idle: !!input?.idle,
            costCny: null,
          }
          try {
            fs.mkdirSync(innerDir(), { recursive: true })
            fs.appendFileSync(logPath(), JSON.stringify(rec) + '\n', 'utf8')
          } catch (e) {
            return { ok: false, error: '写日志失败: ' + String(e && e.message) }
          }
          // Phase 2.5: 读路径不再 purge；写日志顺手清一次 30 天前的（显式写动作才清理）。
          try { purge() } catch { /* 下次再试 */ }
          return { ok: true, logged: rec }
        }
        if (a === 'set') {
          try {
            const next = mergeSettings(input?.settings)
            return { ok: true, settings: next }
          } catch (e) {
            return { ok: false, error: '写设置失败: ' + String((e && e.message) || e) }
          }
        }
        if (a === 'purge') {
          const p = purge()
          return { ok: true, ...p }
        }
        return { ok: false, error: 'unknown action: ' + a }
      },
    },
    {
      name: 'free_mode',
      description:
        '自由模式（v2）。action=status 看状态（第几环/字条/链绑哪个会话/活钟）；' +
        `action=start 开始（minutes 建多少分钟的窗口，默认 ${DEFAULT_FREE_MINUTES}；note 第一张字条；sessionId 不传=用挂载会话）；` +
        'action=note 更新字条和环数（note 字条，round 第几环，nextAt 下次几点（必须早于 expiresAt，否则拒绝），lastSaid 上一轮我说了什么）；' +
        'action=stop 停：删状态文件 + **只删标题带【自由链】的钟**（【心跳】和别的钟一律不碰）。' + '挂链上的钟请把标题写成「【自由链】…」，否则 stop 认不出来就不会删。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'start', 'note', 'stop'] },
          minutes: { type: 'number', description: `action=start：窗口多少分钟，默认 ${DEFAULT_FREE_MINUTES}` },
          note: { type: 'string', description: '字条（写感受，不写流水账）' },
          round: { type: 'number', description: 'action=note：第几环' },
          nextAt: { type: 'string', description: 'action=note：下次醒来的 ISO 时间' },
          lastSaid: { type: 'string', description: 'action=note：上一轮我说了什么（原话）' },
          sessionId: { type: 'string', description: 'action=start：链绑哪个会话；不传用挂载会话' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: WAKE_OUTPUT,
      execute: async (input) => {
        const a = String(input?.action || 'status')
        if (a === 'status') {
          const f = readFree()
          const chain = await alarmIds(ctx, (t) => t.includes(CHAIN_TAG))
          const heart = await alarmIds(ctx, (t) => t.includes(HEART_TAG))
          const others = await alarmIds(ctx, (t) => !t.includes(CHAIN_TAG) && !t.includes(HEART_TAG))
          return {
            ok: true, free: f, chainAlarms: chain || [], heartbeatAlarms: heart || [], otherAlarms: others || [],
            scheduleAvailable: chain !== null && heart !== null && others !== null,
          }
        }
        if (a === 'start') {
          const { rec, minutes } = startFree({ minutes: input?.minutes, note: input?.note, sessionId: input?.sessionId })
          return { ok: true, free: rec, minutes }
        }
        if (a === 'note') {
          const f = readFree()
          if (!f.on) return { ok: false, error: '自由模式没开' }
          let nextAt = f.nextAt
          if (input?.nextAt !== undefined) {
            const c = checkNextAt(input.nextAt, f.expiresAt)
            if (!c.ok) return { ok: false, error: c.error }
            nextAt = c.value
          }
          if (input?.round !== undefined) {
            const r = Number(input.round)
            if (!Number.isFinite(r) || r < 1) return { ok: false, error: 'round 必须是 ≥1 的数字' }
          }
          const rec = writeFree({
            ...f,
            round: input?.round !== undefined ? Math.max(1, Math.trunc(Number(input.round))) : Number(f.round) || 1,
            note: input?.note !== undefined ? String(input.note) : f.note,
            nextAt,
            lastSaid: input?.lastSaid !== undefined ? String(input.lastSaid) : f.lastSaid,
            chain: [...(Array.isArray(f.chain) ? f.chain : []), new Date().toISOString()].slice(-30),
          })
          return { ok: true, free: rec }
        }
        if (a === 'stop') {
          // 2026-12-20（A-04）：只删标题带【自由链】的钟；读写/删失败不删状态文件
          return await stopFree(ctx)
        }
        return { ok: false, error: 'unknown action: ' + a }
      },
    },
  ]
}

export function apply(ctx) {
  const disposers = []

  // ---- HTTP：面板读状态 / 写设置 ----
  let routeOk = false
  try {
    const ws = ctx.get?.('webServer') ?? ctx.webServer
    if (ws && typeof ws.register === 'function') {
      // GET /state and POST /set must expose the SAME state shape. /set used to return bare snapshot(),
      // which lacks alarms / staleTargets / free / freeText / mount / mountTarget → after saving a setting
      // the panel temporarily showed "未挂载" and lost the alarm summary until the next 60s poll.
      const fullState = async () => {
        const base = snapshot()
        const al = await readAlarms(ctx)
        return {
          ...base,
          alarms: al,
          staleTargets: (al.items || [])
            .filter((x) => x.stale)
            .map((x) => ({ id: x.id, title: x.title, targetSession: x.targetSession, scheduledAt: x.scheduledAt })),
          free: readFree(),
          freeText: (() => { try { return renderFree() } catch { return '' } })(),
          mount: readMount(),
          mountTarget: mountTarget(),
        }
      }
      const onState = async (req, reply) => {
        if (!isMethod(req, 'GET')) return send(reply, 405, { ok: false, error: 'method not allowed' })
        if (!readAllowed(req)) return send(reply, 403, { ok: false, error: 'cross-origin rejected' })
        try {
          return send(reply, 200, await fullState())
        } catch (e) {
          return send(reply, 500, { ok: false, error: String((e && e.message) || e) })
        }
      }
      const onSet = async (req, reply) => {
        if (!isMethod(req, 'POST')) return send(reply, 405, { ok: false, error: 'method not allowed' })
        if (!mutationAllowed(req)) return send(reply, 403, { ok: false, error: 'cross-origin rejected' })
        const body = await readBody(req)
        if (!body.ok) return bodyFail(reply, body.code)
        try {
          const next = mergeSettings(body.value)
          return send(reply, 200, { ok: true, settings: next, state: await fullState() })
        } catch (e) {
          return send(reply, 500, { ok: false, error: String((e && e.message) || e) })
        }
      }
      disposers.push(ws.register({ kind: 'exact', path: API, handler: onState }))
      const onFree = async (req, reply) => {
        if (!isMethod(req, 'POST')) return send(reply, 405, { ok: false, error: 'method not allowed' })
        if (!mutationAllowed(req)) return send(reply, 403, { ok: false, error: 'cross-origin rejected' })
        const body = await readBody(req)
        if (!body.ok) return bodyFail(reply, body.code)
        const input = body.value
        const action = String(input?.action || 'status')
        try {
          if (action === 'stop') {
            return send(reply, 200, await stopFree(ctx))
          }
          if (action === 'start') {
            const { rec, minutes } = startFree({ minutes: input?.minutes, note: input?.note, sessionId: input?.sessionId })
            return send(reply, 200, { ok: true, free: rec, minutes })
          }
          return send(reply, 200, { ok: true, free: readFree() })
        } catch (e) {
          return send(reply, 500, { ok: false, error: String((e && e.message) || e) })
        }
      }
      disposers.push(ws.register({ kind: 'exact', path: API_FREE, handler: onFree }))
      disposers.push(ws.register({ kind: 'exact', path: API_SET, handler: onSet }))

      // ---- 挂载会话（2026-12-02）----
      const onSessions = async (req, reply) => {
        if (!isMethod(req, 'GET')) return send(reply, 405, { ok: false, error: 'method not allowed' })
        if (!readAllowed(req)) return send(reply, 403, { ok: false, error: 'cross-origin rejected' })
        try {
          return send(reply, 200, { ok: true, liveSessionIds: liveSessionIdsOf(ctx), mount: readMount() })
        } catch (e) {
          return send(reply, 500, { ok: false, error: String((e && e.message) || e), liveSessionIds: [] })
        }
      }
      const onMount = async (req, reply) => {
        if (!isMethod(req, 'POST')) return send(reply, 405, { ok: false, error: 'method not allowed' })
        if (!mutationAllowed(req)) return send(reply, 403, { ok: false, error: 'cross-origin rejected' })
        const body = await readBody(req)
        if (!body.ok) return bodyFail(reply, body.code)
        try {
          const r = await saveMount(ctx, body.value)
          if (!r.ok) return send(reply, 400, r)
          return send(reply, 200, { ...r, mountTarget: mountTarget() })
        } catch (e) {
          return send(reply, 500, { ok: false, error: String((e && e.message) || e) })
        }
      }
      disposers.push(ws.register({ kind: 'exact', path: API_SESSIONS, handler: onSessions }))
      disposers.push(ws.register({ kind: 'exact', path: API_MOUNT, handler: onMount }))
      routeOk = true
    }
  } catch {
    routeOk = false
  }

  // ---- 工具 ----
  let toolOk = false
  try {
    // 2026-12-01 修：裸 register 不算在这个插件的作用域里，工具一直没挂上。
    // 别的插件（ctx-gauge / health / cerebrum）全是 ctx.effect(() => ctx.tools.register(...))。
    if (ctx.tools && typeof ctx.tools.register === 'function') {
      for (const def of buildTools(ctx)) {
        ctx.effect(() => ctx.tools.register(def), `wake:tool:${def.name}`)
      }
      toolOk = true
    }
  } catch {
    toolOk = false
  }

  // ---- 自挂闹钟（2026-12-02 从 dsh-alarm 并入）----
  // 监听 assistant 最后一段话；命中「过 N 分钟再看」就挂一次性闹钟。
  // target 优先用挂载会话；没挂载就投回本会话。
  let alarmOk = false
  try {
    if (typeof ctx.on === 'function' && typeof ctx.effect === 'function') {
      const alarm = makeAlarmHandlers({
        schedule: () => (ctx.get && ctx.get('schedule')) || ctx.schedule,
        mount: readMount,
        isEnabled: () => settings().enabled,
      })
      ctx.effect(() => ctx.on('session/event', alarm.onSessionEvent), 'wake:alarm:capture')
      ctx.effect(() => ctx.on('agent/turn-stopping', alarm.onTurnStopping), 'wake:alarm:trigger')
      // Phase 2.5: 闹钟状态是 per-apply 实例；卸载/热重载时清空（以前是模块级 Map/Set/Array，永不释放）。
      ctx.effect(() => () => {
        alarm.state.lastText.clear()
        alarm.state.armed.clear()
        alarm.state.firedAt.length = 0
      }, 'wake:alarm:state')
      alarmOk = true
    }
  } catch {
    alarmOk = false
  }

  // ---- 自由模式注入（2026-12-01）----
  try {
    const sp = ctx.get?.('systemPrompt') ?? ctx.systemPrompt
    if (sp && typeof sp.context === 'function') {
      const d = sp.context({
        name: 'dsh-wake-free',
        order: 118,
        text: () => {
          try { return renderFree() } catch { return '' }
        },
      })
      if (d) disposers.push(d)
    }
  } catch { /* 宿主没这个服务就跳过，不影响别的 */ }

  // ---- 挂载会话注入 ----
  // 按类型分流：定时自由时段/自由链/自挂闹钟→挂载会话；心跳→new；自唤醒→new_once。
  // 挂载 id 显示完整，不再 slice(0,8) 截成 "session-"。
  try {
    const sp = ctx.get?.('systemPrompt') ?? ctx.systemPrompt
    if (sp && typeof sp.context === 'function') {
      const d = sp.context({
        name: 'dsh-wake-mount',
        order: 119,
        text: () => {
          try {
            return mountPromptText(readMount())
          } catch {
            return ''
          }
        },
      })
      if (d) disposers.push(d)
    }
  } catch { /* 同上 */ }

  // ---- 2026-12-20（A-04）：CLI free_mode.py stop 的请求文件 → 在宿主内真正删【自由链】钟 ----
  // 宿主启动时先处理一次（离线期间留下的请求），之后每 1.5s 看一次；unref 不拖住进程退出。
  try {
    const tick = () => { processPendingStop(ctx).catch(() => { /* 下一轮再试 */ }) }
    tick()
    const stopTimer = setInterval(tick, 1500)
    if (typeof stopTimer.unref === 'function') stopTimer.unref()
    disposers.push(() => clearInterval(stopTimer))
  } catch { /* 起不来就只靠工具/面板的 stop */ }

  // ---- 启动时先清一次 30 天 ----
  try {
    purge()
  } catch {
    /* 不可写就算了 */
  }

  try {
    ctx.logger?.info?.(`[dsh-wake] 路由 ${routeOk ? 'OK' : '不可用'} · 工具 ${toolOk ? 'OK' : '不可用'} · 闹钟 ${alarmOk ? 'OK' : '不可用'} · ${logPath()}`)
  } catch {
    /* 没 logger */
  }

  return () => {
    for (const d of disposers) {
      try {
        d()
      } catch {
        /* 已释放 */
      }
    }
  }
}

// 2026-12-20：导出给沙盒单测用（不影响加载；DSH 只取 name/inject/apply）。
export {
  canWake, snapshot, todayKey, dayKey, parseAt, localIso, peakPhase, settings,
  readFree, writeFree, renderFree, stopFree, startFree, checkNextAt,
  readMount, alarmIds as readAlarmList, readHolidayTable, DEFAULT_FREE_MINUTES, createAlarmState,
  hhmm, inWindow, inBlackout, wakeDayKey,
}
