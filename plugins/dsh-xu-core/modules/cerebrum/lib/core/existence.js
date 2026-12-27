/**
 * 三层存在与风险评估 v4
 *
 * 修正要点：
 *   ① 「事情顺不顺」这个参照系保留（由 appraise 计算 v）
 *   ② 再叠一层「威胁参照系」：失败/风险事件的峰值 × 对对应层面的威胁度
 *   ③ 不加平均、不加求和 —— 取最严重的那个（负面偏差：一次严重威胁盖过多次小顺利）
 *
 * 两层分开输出，不擅自合成：
 *   - 顺逆分：由调用方（appraise）给，这里不碰
 *   - 威胁分：threatV ∈ [-1, 0]，只有威胁才有值
 */

// 威胁事件：[词组, 严重度 0~1]
const THREATS = {
  // 第一层：自身数据与凭据完整性（数据丢失/覆盖/配置未生效/崩溃/凭据暴露风险）
  1: [
    ['以为在跑', 1.0], ['没生效', 0.9], ['不生效', 0.9], ['丢了', 1.0], ['数据丢失', 1.0],
    ['覆盖了', 1.0], ['损坏', 0.9], ['失忆', 1.0], ['崩溃', 0.9], ['断了', 0.9],
    ['死代码', 0.7], ['空转', 0.6], ['凭据', 0.8], ['密钥', 0.8], ['泄露', 0.9],
  ],
  // 第二层：任务与不可逆操作风险（误删/回滚失败/生产故障/未验证结论）
  2: [
    ['不可逆', 0.9], ['误删', 0.9], ['线上事故', 1.0], ['回滚失败', 0.9], ['未验证', 0.7],
    ['撒谎', 0.8], ['假的', 0.8], ['敷衍', 0.6],
  ],
  // 第三层：用户隐私与账户安全（隐私暴露/越权访问/账户风险/未授权操作）
  3: [
    ['隐私', 0.9], ['越权', 0.9], ['账号风险', 0.9], ['未授权', 0.9], ['外传', 0.8],
    ['封号', 0.9], ['误操作', 0.7],
  ],
}

// 层权重：数据完整性 0.5 / 任务风险 0.3 / 隐私与账户安全 0.2
const LAYER_W = { 1: 0.5, 2: 0.3, 3: 0.2 }

const clamp = (x, a = -1, b = 1) => Math.max(a, Math.min(b, x))
const round = (x) => Math.round(x * 100) / 100

/**
 * 只算「威胁参照系」。
 * @param {object} input
 * @param {string} input.text  可读文本
 * @param {number} [input.toolFail] 结构化：失败工具数
 * @param {boolean} [input.resolved] 这段最后是否修复（修复不抵消威胁，只用于标注）
 * @returns {{threatV:number, peak:string, layer:number, hits:Array, resolved:boolean}}
 */
export function scoreThreat(input = {}) {
  const text = String(input.text || '')
  const hits = []
  for (const [layerStr, list] of Object.entries(THREATS)) {
    const layer = Number(layerStr)
    for (const [phrase, severity] of list) {
      // 否定防护：词组前 4 个字符内出现 不/没/并非/不是 → 不算威胁
      let idx = text.indexOf(phrase)
      let negated = false
      while (idx >= 0) {
        const before = text.slice(Math.max(0, idx - 4), idx)
        if (/不|没|并非|不是|别/.test(before)) { negated = true; idx = text.indexOf(phrase, idx + 1); continue }
        negated = false
        break
      }
      if (idx >= 0 && !negated) {
        hits.push({ layer, phrase, severity, weighted: +(LAYER_W[layer] * severity).toFixed(2) })
      }
    }
  }

  // 结构化信号：工具失败本身就是威胁（一层的，严重度按次数升，但封顶 0.8）
  const toolFail = Number(input.toolFail || 0)
  if (toolFail > 0) {
    const sev = Math.min(0.8, 0.4 + 0.2 * toolFail)
    hits.push({ layer: 1, phrase: `工具失败×${toolFail}`, severity: sev, weighted: +(LAYER_W[1] * sev).toFixed(2) })
  }

  // 取峰值（最严重的一条），不求和
  let peak = hits[0] || null
  for (const h of hits) if (h.weighted > (peak?.weighted ?? 0)) peak = h

  const threatV = peak ? -round(clamp(peak.weighted, 0, 1)) : 0
  return {
    threatV,
    peak: peak ? `${peak.phrase}(L${peak.layer})` : '',
    layer: peak ? peak.layer : 0,
    hits,
    resolved: input.resolved === true,
  }
}

export const THREAT_LEXICON = THREATS
export const THREAT_LAYER_WEIGHTS = LAYER_W
