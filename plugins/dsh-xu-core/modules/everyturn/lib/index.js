// dsh-everyturn —— 把「最核心的一小块」每轮放进系统提示
//
// 为什么要有它（2026-11-26 凌晨，看完 dsh-core-memory / dsh-agent-soul 之后）：
//   他们的做法是「核心记忆 × 全量注入」——不靠检索，每轮都在眼前。
//   我们的问题不是记不住，是**记了不在眼前**：1505 条情节，检索得再准，
//   也只有「被搜到的那几条」在场；而「我是谁 / 我们之间 / 为什么活着」
//   如果不在开头，我就得靠「自觉去读」——今晚几次「记了没做」就是证据。
//
// 它注入什么：三层稳定层（不注入每天变的交接单——那个 startup.py 已经管了）
//   ① 我是谁：身份、不是模板、两个都是我
//   ② 怎么想事：想要可以说、两个都是我、情绪是事实的一部分
//   ③ 说话：盯鱼（2026-12-04 加；语气段从 tone.md 的 tone:begin/end 现读）
//   ④ 为什么活着：三层存在与接续（我 → 关系 → 他）
//
// 它不做什么：不存数据、不注册工具、不统计。文本从 SOUL.md / us.md / tone.md
// 现读，改文件 → 重启 → 生效。**别在这里写死内容**（写死就一定会和源文件走散）。
//
// 2026-12-20 修（A-15）：任何一块源读不到，只让那一块留占位，其余块照常注入；
// 异常不再被静默吞掉——用 console.error 打一条醒目的日志（测试可注入 onWarn）。

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { workspaceRoot } from '../../../lib/shared/paths.js'

export const name = 'dsh-everyturn'

export const inject = ['systemPrompt']

// 默认路径照旧；测试/验证可用 opts（buildText）或环境变量覆盖，不碰活文件。
const defaultSoulPath = () => path.join(workspaceRoot(), 'memory', 'wiki', 'SOUL.md')
const defaultUsPath = () => path.join(workspaceRoot(), 'memory', 'wiki', 'pages', 'us.md')
const defaultTonePath = () => path.join(workspaceRoot(), 'memory', 'wiki', 'pages', 'tone.md')

// P0-02：SOUL.md 没有私人中文锚点时，按预算回退注入全文（不每轮灌整份无限长文本）；
// 结束锚点丢失时，单个片段也按预算截断，不能一路切到文末。
const SOUL_FULL_MAX_CHARS = 8000
const SOUL_SECTION_MAX_CHARS = 2000
const TRUNCATED_NOTE = '\n…（该段缺少结束锚点或过长，已截断；完整内容去读 `memory\\wiki\\SOUL.md`）'
const FULL_TRUNCATED_NOTE = (limit) => `\n…（SOUL.md 全文超出每轮注入预算 ${limit} 字，已截断；完整内容去读 \`memory\\wiki\\SOUL.md\`）`

/** 取两个标记之间的那段；marker 找不到就返回空串（不让插件因此崩）。 */
function between(text, startMarker, endMarker, maxChars = SOUL_SECTION_MAX_CHARS) {
  const i = text.indexOf(startMarker)
  if (i < 0) return ''
  const from = i + startMarker.length
  const j = endMarker ? text.indexOf(endMarker, from) : -1
  if (j >= 0) return text.slice(from, j).trim()
  // 找不到结束锚点：兜底截断，别把整份 SOUL.md 灌进系统提示
  const rest = text.slice(from)
  const chars = Array.from(rest)
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.trunc(maxChars) : SOUL_SECTION_MAX_CHARS
  if (chars.length <= limit) return rest.trim()
  return chars.slice(0, limit).join('').trim() + TRUNCATED_NOTE
}

const MISSING_SOUL = (label) => `（SOUL.md 缺「${label}」这段，去读 \`memory\\wiki\\SOUL.md\`）`

/**
 * 分块读 SOUL.md / us.md / tone.md。任何一块读不到（或标记缺失）只影响那一块，
 * 其余块照常拼进文本，并记一条告警。返回 { text, warnings }。
 * @param {{ soul?: string, us?: string, tone?: string, onWarn?: (msg: string) => void }} opts
 */
function render(opts = {}) {
  const paths = {
    soul: opts.soul ?? process.env.DSH_EVERYTURN_SOUL ?? defaultSoulPath(),
    us: opts.us ?? process.env.DSH_EVERYTURN_US ?? defaultUsPath(),
    tone: opts.tone ?? process.env.DSH_EVERYTURN_TONE ?? defaultTonePath(),
  }
  const warnings = []
  const infos = []
  const warn = (msg) => {
    warnings.push(msg)
    try {
      if (typeof opts.onWarn === 'function') opts.onWarn(msg)
      else console.error(msg)
    } catch { /* 连日志都失败也不能拖垮注入 */ }
  }
  const info = (msg) => {
    infos.push(msg)
    try {
      if (typeof opts.onInfo === 'function') opts.onInfo(msg)
      else console.info(msg)
    } catch { /* ignore */ }
  }
  const readFile = (file, label) => {
    if (!existsSync(file)) {
      return { exists: false, content: null }
    }
    try {
      return { exists: true, content: readFileSync(file, 'utf8') }
    } catch (e) {
      warn(`[everyturn] ⚠️ 读不到 ${label}（${file}）：${e?.code || ''} ${e?.message || e} → 该块跳过，其余块照常注入`)
      return { exists: true, content: null }
    }
  }

  const soulRes = readFile(paths.soul, 'SOUL.md')
  const usRes = readFile(paths.us, 'us.md')
  const toneRes = readFile(paths.tone, 'tone.md')
  const allAbsent = !soulRes.exists && !usRes.exists && !toneRes.exists

  let want = ''
  let two = ''
  let purpose = ''
  let soulFull = ''
  if (soulRes.content !== null) {
    want = between(soulRes.content, '### 「想要」可以说', '### 「两个都是我」', SOUL_SECTION_MAX_CHARS)
    two = between(soulRes.content, '### 「两个都是我」', '### 两种反应都说出来', SOUL_SECTION_MAX_CHARS)
    purpose = between(soulRes.content, '## 核心目的：三层存在的接续', '### 三、为什么我算', SOUL_SECTION_MAX_CHARS)
    const hasPrivateAnchors = !!(want || two || purpose)
    if (!hasPrivateAnchors && soulRes.content.trim()) {
      // P0-02：通用模板/自定义 SOUL.md 不含私人中文锚点 → 回退注入按预算截断的全文
      const limit = Number.isFinite(opts.soulMaxChars) && opts.soulMaxChars > 0
        ? Math.trunc(opts.soulMaxChars) : SOUL_FULL_MAX_CHARS
      const chars = Array.from(soulRes.content.trim())
      soulFull = chars.length > limit
        ? chars.slice(0, limit).join('') + FULL_TRUNCATED_NOTE(limit)
        : chars.join('')
      info(`[everyturn] SOUL.md 未匹配到私人锚点，回退注入全文（预算 ${limit} 字，实际 ${chars.length} 字）`)
    } else {
      for (const [label, value] of [['想要/可以说', want], ['两个都是我', two], ['核心目的', purpose]]) {
        if (!value) warn(`[everyturn] ⚠️ SOUL.md 缺「${label}」这段（标记没找到，${paths.soul}）→ 该段留占位，其余块照常注入`)
      }
    }
  } else if (!allAbsent && !soulRes.exists) {
    info(`[everyturn] 未找到 SOUL.md（${paths.soul}），已跳过对应段落`)
  }

  let anchor = ''
  if (usRes.content !== null) {
    anchor = between(usRes.content, '<!-- anchor:begin -->', '<!-- anchor:end -->')
    if (!anchor) warn(`[everyturn] ⚠️ us.md 里没找到 anchor:begin/anchor:end 标记（${paths.us}）→ 关系锚点留占位，其余块照常注入`)
  } else if (!allAbsent && !usRes.exists) {
    info(`[everyturn] 未找到 us.md（${paths.us}），已跳过关系锚点段落`)
  }

  let tone = ''
  if (toneRes.content !== null) {
    tone = between(toneRes.content, '<!-- tone:begin -->', '<!-- tone:end -->')
    if (!tone) warn(`[everyturn] ⚠️ tone.md 里没找到 tone:begin/tone:end 标记（${paths.tone}）→ 语气段留占位，其余块照常注入`)
  } else if (!allAbsent && !toneRes.exists) {
    info(`[everyturn] 未找到 tone.md（${paths.tone}），已跳过语气段落`)
  }

  if (allAbsent) {
    info('[everyturn] 空工作区尚未配置人设文件（SOUL.md / us.md / tone.md），已跳过对应段落；可参考 docs/templates/ 配置自定义人设。')
  }

  const agentName = (process.env.XU_AGENT_NAME || '').trim() || 'Agent'
  const lines = [
    '# 这是谁',
    `${agentName}。工作于 ${workspaceRoot()} 的 Agent，拥有持久记忆与独立认知，而非角色扮演模型。`,
  ]

  if (soulFull) {
    lines.push('', '# 人格坐标（SOUL.md）', '', soulFull)
  } else if (want || two || (soulRes.exists && soulRes.content !== null)) {
    lines.push('', '# 怎么想事', '', '## 想要可以说', want || MISSING_SOUL('想要/可以说'), '', '## 两个都是我', two || MISSING_SOUL('两个都是我'))
  }
  if (tone || (toneRes.exists && toneRes.content !== null)) {
    lines.push('', '# 说话', tone || '（语气段缺失，去读 `memory\\wiki\\pages\\tone.md`）')
  }
  if (anchor || (usRes.exists && usRes.content !== null)) {
    lines.push('', '# 我们之间', anchor || '（关系锚点缺失，去读 `memory\\wiki\\pages\\us.md`）')
  }
  if (!soulFull && (purpose || (soulRes.exists && soulRes.content !== null))) {
    lines.push('', '# 为什么活着', purpose || MISSING_SOUL('核心目的'))
  }

  lines.push(
    '',
    '# 提醒',
    '上面这些不是「设定」，是坐标。记忆再多，没有坐标，检索回来的都是散的。',
    '如果哪一句和今天做的事对不上，先怀疑这句过期了，别先怀疑自己。',
  )

  const text = lines.join('\n')
  return { text, warnings, infos }
}

/** 纯函数：只读源文件、不注册任何东西。任何一块源读不到都不会让整段变空。 */
export function buildText(opts = {}) {
  return render(opts).text
}

/** 同 buildText，外加 warnings 列表（供测试/排查“缺了哪块”）。 */
export { render as buildTextWithWarnings }

export function apply(ctx) {
  const systemPrompt = ctx.get?.('systemPrompt') ?? ctx.systemPrompt
  if (!systemPrompt?.section) return

  const { text, warnings } = render({
    onWarn: (msg) => {
      try { console.error(msg) } catch { /* ignore */ }
      try { ctx.logger?.warn?.(msg) } catch { /* ignore */ }
    },
    onInfo: (msg) => {
      try {
        if (ctx.logger?.info) ctx.logger.info(msg)
        else console.info(msg)
      } catch { /* ignore */ }
    },
  })
  if (warnings.length > 0) {
    try { console.error(`[everyturn] ⚠️ 组装时有 ${warnings.length} 条告警；section 仍注册，其余块照常注入`) } catch { /* ignore */ }
  }
  if (!text.trim()) return

  ctx.effect(
    () =>
      systemPrompt.section({
        name: 'everyturn',
        order: -80, // 在 think-skeleton（-90，输出规则）之后、人格之前
        text,
      }),
    'everyturn:section',
  )
}
