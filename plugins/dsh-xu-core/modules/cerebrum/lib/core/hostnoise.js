/**
 * 宿主注入噪声清理（2026-11-17）
 *
 * 背景：宿主在每条用户消息前面塞一段运行期上下文（"Time sampled while preparing turn 765…"、
 * "### 认知状态"、"- 人格：…" 等）。捕获时若原样入账，摘要就会被这些内部标记污染。
 * 实测：145 条当天情节里 25 条（17%）摘要带 "Time sampled"。
 *
 * 原则：**只砍行首能确认是宿主注入的固定前缀**，不砍正文、不动用户真的说的话。
 */

const HOST_LINE_PREFIXES = [
  /^Time sampled while preparing/i,
  /^Elapsed since the preceding/i,
  /^Current runtime context\.?$/i,
  /^Current working directory:/i,
  /^Current DSH file policy:/i,
  /^Approval policy:/i,
  /^Current DeepSeek Harness (implementation checkout|Web GUI URL)/i,
  /^Browser time zone/i,
  /^### 认知状态/,
  /^Tokens prefixed with @/i,
  /^Relative paths resolve from the workspace root/i,
  /^Use the read tool/,
  /^Use the glob tool/,
  /^Use the grep tool/,
  /^When filling in a template/,
]

// 认知状态那一坨的结构化行（都是我们注入的，不是他说的）
const HOST_BULLET_PREFIXES = [
  /^-\s*人格：/,
  /^-\s*情绪：/,
  /^-\s*神经调质：/,
  /^-\s*价值排序：/,
  /^-\s*工作记忆（/,
  /^-\s*常驻记忆：/,
  /^-\s*文档线索：/,
  /^-\s*相关记忆/,
  /^-\s*本轮记忆活动：/,
  /^-\s*当前决策倾向：/,
  /^-\s*当前事件：/,
  /^-\s*想法：/,
  /^-\s*近期主题：/,
]

// 2026-11-17：噪声也会**夹在行中间**（摘要被截断拼接后就是这样），行首过滤抓不到
const INLINE_PATTERNS = [
  // 摘要会被截断，所以 "Time sampled while prep" 这种半截也要算
  /\s*Time sampled(?:\s+while[^/\n]*)?/gi,
  /\s*Elapsed since the preceding[^/\n]*/gi,
  /\s*Current DeepSeek Harness implementation checkout[^/\n]*/gi,
  /\s*Current DeepSeek Harness Web GUI URL[^/\n]*/gi,
]

/**
 * @param {string} text
 * @returns {string} 去掉宿主注入行后的文本
 */
export function stripHostNoise(text) {
  const src = String(text ?? '')
  if (!src) return src
  let inCognition = false
  const out = []
  for (const raw of src.split('\n')) {
    const line = raw.replace(/\s+$/, '')
    if (/^###\s*认知状态/.test(line)) {
      inCognition = true
      continue
    }
    // 认知状态块里的条目
    if (inCognition) {
      if (HOST_BULLET_PREFIXES.some((re) => re.test(line.trim()))) continue
      if (line.trim() === '') {
        inCognition = false
        continue
      }
      inCognition = false
    }
    if (HOST_LINE_PREFIXES.some((re) => re.test(line))) continue
    if (HOST_BULLET_PREFIXES.some((re) => re.test(line.trim()))) continue
    out.push(line)
  }
  let joined = out.join('\n')
  for (const re of INLINE_PATTERNS) joined = joined.replace(re, '')
  return joined.replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim()
}
