import fsx from 'node:fs'
import pxx from 'node:path'
import { LOG_DIR } from './core/paths.js'
import { stripHostNoise } from './core/hostnoise.js'
const logPath = () => pxx.join(LOG_DIR, 'docinject.log')

/**
 * Prompt integration.
 *
 * Two contributions, split by cache cost:
 *   - a STATIC section (order 90) explaining the cognitive contract. It never
 *     changes, so it does not invalidate the KV-cache prefix;
 *   - a DYNAMIC runtime context carrying the live state card. DSH appends that
 *     snapshot after the derived history, so a changing mood or a new memory
 *     does not rewrite the system prompt.
 *
 * The dynamic provider must never throw: a broken memory read would otherwise
 * fail prompt assembly and with it the whole turn.
 */

import { CerebrumService } from './service.js'

export const STATIC_SECTION = [
  '## 认知与记忆（dsh-cerebrum）',
  '你拥有一套仿脑的长期记忆、情绪与判断系统；当前状态见运行期上下文中的「认知状态」快照。',
  '- 需要过去的约定、用户偏好或踩过的坑时，先用 `cerebrum_recall` 检索，不要臆造记忆。',
  '- 用户明确要求记住、或得到重要结论时，用 `cerebrum_remember` 写入。',
  '- 面临多方案权衡或高风险动作时，可用 `cerebrum_judge` 获取双过程分析，再自行决定。',
  '- 情绪只影响倾向与措辞，不改变事实；不要向用户表演情绪，也不要声称拥有未列出的记忆。',
].join('\n')

const safe = (fn, fallback = '') => {
  try {
    const value = fn()
    return typeof value === 'string' ? value : fallback
  } catch {
    return fallback
  }
}


/** 从一条消息节点里抠正文（兼容 content 字符串 / 段数组 / text 字段） */
function textOfMessage(node) {
  const pick = (m) => {
    if (!m) return ''
    const c = m.content ?? m.parts ?? m.text ?? m.body
    if (typeof c === 'string') return c
    if (Array.isArray(c)) {
      return c.map((x) => (typeof x === 'string' ? x : (x?.text ?? x?.content ?? ''))).join(' ')
    }
    if (c && typeof c === 'object' && typeof c.text === 'string') return c.text
    return ''
  }
  const direct = pick(node)
  if (direct.trim()) return direct
  return pick(node?.data?.message ?? node?.message ?? node?.data)
}

function logHit(tag, text) {
  // 默认静默（2026-11-08 修：这里原来无条件写，一晚写了 374 KB）
  if (process.env.CEREBRUM_DOC_LOG !== '1') return
  try {
    fsx.appendFileSync(
      logPath(),
      new Date().toISOString() + ' hint-from=' + tag + ' len=' + text.length +
      ' preview=' + JSON.stringify(text.slice(0, 30)) + '\n'
    )
  } catch { /* ignore */ }
}

/** 防呆：拒收不像“人说的话”的文本（系统提示词等） */
function looksLikeUserSpeech(t) {
  if (!t) return false
  // B19：先剥掉宿主注入（运行期上下文/认知状态）再判，去掉 300 字上限（合法长消息不能被整条拒掉）。
  const s = stripHostNoise(String(t))
  if (s.length < 1) return false
  const bad = [
    'Current runtime context',
    '### 认知状态',
    'You are ',
    'system:',
    '## 工具',
  ]
  // B19：bad 只认行首前缀；行内碰巧出现（引号/日志讨论）不误杀。
  const lines = s.split(/\r?\n/).map((line) => line.trimStart())
  for (const b of bad) if (s.startsWith(b) || lines.some((line) => line.startsWith(b))) return false
  return true
}

/** 取“本轮用户说的话”：从 AssembleContext.session 的事件流尾部找。
 *  2026-12-01 修：原来参数写的是 assembly，从 assembly.agent.session 取——
 *  但 systemPrompt.context 的 text 收到的是 AssembleContext（只有 session/scope/signal），
 *  于是永远取不到，回退到上一轮的话（规则滞后一轮）。现在直接从 context.session 取。 */
export function lastUserTextOf(context) {
  const session = context?.session
  if (session) {
    try {
      const from = typeof session.seq === 'number' ? Math.max(0, session.seq - 120) : 0
      const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents(from) : []
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i]
        if (String(ev?.type) !== 'user/message') continue
        const text = textOfMessage(ev).trim()
        if (!looksLikeUserSpeech(text)) continue
        const out = stripHostNoise(text).slice(0, 800)
        logHit('session', out)
        return out
      }
    } catch { /* fall through to legacy shapes */ }
  }

  // 兼容旧结构（assembly 风格）——以后删掉
  const sources = [
    ['eventsSnapshot', context?.agent?.session?.eventsSnapshot],
    ['inbox', context?.agent?.inbox],
    ['frozenMessages', context?.agent?.frozenMessages],
  ]
  for (const [name, holder] of sources) {
    if (!holder) continue
    const list = Array.isArray(holder)
      ? holder
      : (holder.items ?? holder.messages ?? holder.events ?? holder.entries)
    if (!Array.isArray(list) || list.length === 0) continue
    for (let i = list.length - 1; i >= 0; i--) {
      const ev = list[i]
      const kind = String(ev?.type ?? ev?.role ?? ev?.kind ?? '')
      const isUser = kind === 'user/message' || kind === 'user'
      if (!isUser) continue
      const text = textOfMessage(ev).trim()
      if (!looksLikeUserSpeech(text)) continue
      const out = stripHostNoise(text).slice(0, 800)
      logHit(name, out)
      return out
    }
  }
  logHit('NONE', '')
  return ''
}

export const registerPrompt = (ctx, service, config) => {
  if (!config.prompt.enabled) return
  const systemPrompt = ctx.get?.('systemPrompt') ?? ctx.systemPrompt
  if (!systemPrompt?.section || !systemPrompt?.context) return

  ctx.effect(
    () =>
      systemPrompt.section({
        name: CerebrumService.SECTION_NAME,
        order: config.prompt.order,
        text: STATIC_SECTION,
      }),
    'cerebrum:static-section',
  )

  ctx.effect(
    () =>
      systemPrompt.context({
        name: 'cerebrum:cognitive-state',
        order: 120,
        text: (context) =>
          safe(() => {
            const sessionId = context?.session?.id ?? null
            let hint = ''
            try { hint = lastUserTextOf(context) } catch {}
            const body = service.renderPromptState(sessionId, hint)
            if (!body) return ''
            const suffix = process.env.XU_CORE_WARMTH_LOG === '1' ? '\n\n本轮暖度 0-1，自评并记' : ''
            return `### 认知状态\n${body}${suffix}`
          }),
      }),
    'cerebrum:runtime-context',
  )
}
