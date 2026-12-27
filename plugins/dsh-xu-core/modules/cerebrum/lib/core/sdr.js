/**
 * Sparse distributed representations (SDR) — the "neuronal" layer.
 *
 * Text is turned into a high-dimensional, sparse binary-ish code:
 *   tokens -> hashed dendritic addresses -> k-winner-take-all assembly.
 * Two properties matter for the cognitive architecture:
 *   - pattern separation: unrelated inputs barely overlap (dentate gyrus),
 *   - pattern completion: a partial cue still overlaps the stored assembly (CA3),
 *     which is what makes cue-based recall work without an embedding service.
 *
 * The encoder is deterministic and dependency-free; the same text always yields
 * the same code, so a memory can be rebuilt from its stored text after a restart.
 */

const HAN = /\p{Script=Han}/u
const LATIN = /[\p{Script=Latin}\p{N}_-]+/gu

// 2026-11-08 修：日期、版本号、纯数字不是概念。
// 原来 `2026-11-04` 会走进"轻量词干化"被截成 `2026-1`，当成概念存起来（认知状态里那条垃圾就是这么来的）。
const NUMERICISH = /^[\p{N}\s\-_.:/]+$/u
const isNumericish = (token) => NUMERICISH.test(token)

const STOPWORDS = new Set([
  // Chinese function words (single characters are cheap to filter)
  '的', '了', '和', '与', '是', '在', '我', '你', '他', '她', '它', '们', '这', '那', '就', '都', '也', '而', '及', '或',
  '被', '把', '让', '给', '对', '从', '到', '为', '以', '于', '之', '其', '着', '过', '很', '更', '最', '不', '没', '有',
  '个', '些', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '请', '帮', '会', '要', '能', '可', '再', '又', '还', '就',
  '用', '做', '看', '说', '想', '去', '来', '好', '多', '少', '大', '小', '上', '下', '里', '外', '前', '后', '中', '把', '给',
  // English stopwords
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'is', 'are', 'was', 'were', 'be', 'been',
  'it', 'this', 'that', 'these', 'those', 'i', 'you', 'he', 'she', 'they', 'we', 'me', 'my', 'your', 'our', 'their',
  'as', 'at', 'by', 'from', 'not', 'no', 'yes', 'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will', 'just',
  'have', 'has', 'had', 'but', 'if', 'then', 'than', 'so', 'such', 'there', 'here', 'about', 'into', 'over', 'under',
])

/** FNV-1a 32-bit. Stable across processes and platforms. */
export const hash32 = (input) => {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** Split a string into weighted lexical tokens (words + CJK unigrams/bigrams). */
export const tokenize = (text) => {
  const tokens = []
  if (typeof text !== 'string' || text.length === 0) return tokens
  const normalized = text.normalize('NFKC').replace(/[\u200b-\u200f\uFEFF]/g, ' ')

  // Latin / numeric runs, plus adjacent word bigrams for local order.
  const words = []
  for (const match of normalized.matchAll(LATIN)) {
    const word = match[0].toLowerCase()
    if (word.length < 2 || STOPWORDS.has(word)) continue
    if (isNumericish(word)) continue // 日期/版本号/纯数字：不是概念
    words.push(word)
    if (word.length > 6) tokens.push(word.slice(0, 6)) // light stemming for inflections
  }
  for (let i = 0; i < words.length; i++) {
    tokens.push(words[i])
    if (i > 0) tokens.push(`${words[i - 1]}_${words[i]}`)
  }

  // CJK runs: unigrams (content only), bigrams, and trigrams (word order).
  const runs = normalized.match(/\p{Script=Han}+/gu) ?? []
  for (const run of runs) {
    for (let i = 0; i < run.length; i++) {
      const ch = run[i]
      if (!STOPWORDS.has(ch) && HAN.test(ch)) tokens.push(ch)
      if (i + 1 < run.length) tokens.push(run.slice(i, i + 2))
      if (i + 2 < run.length) tokens.push(run.slice(i, i + 3))
    }
  }
  return tokens
}

const tokenWeight = (token) => {
  const lengthBonus = 1 + 0.18 * Math.min(token.length, 6)
  return lengthBonus
}

/**
 * One sparse code: parallel arrays of active dimensions and their weights.
 * @typedef {{idx: number[], w: number[], norm: number, size: number}} Code
 */

export class SdrEncoder {
  constructor({ dim = 2048, k = 32 } = {}) {
    if (!Number.isInteger(dim) || dim < 64) throw new Error('SdrEncoder: dim must be an integer >= 64')
    if (!Number.isInteger(k) || k < 4 || k > dim) throw new Error('SdrEncoder: k must be an integer in [4, dim]')
    this.dim = dim
    this.k = k
    this._scores = new Float64Array(dim)
    this._touched = []
  }

  /** Indices contributed by one token (deterministic, sparse fan-out). */
  _addresses(token) {
    const h1 = hash32(token)
    const h2 = (hash32(`${token}\u0001seq`) | 1) >>> 0
    const out = new Array(6)
    for (let i = 0; i < 6; i++) out[i] = (h1 + Math.imul(i, h2)) % this.dim
    return out
  }

  /**
   * Encode text into a sparse code.
   * @param {string} text
   * @param {{extraTokens?: string[], boost?: Map<string, number>}} [options]
   * @returns {Code}
   */
  encode(text, options = {}) {
    const tokens = tokenize(text)
    if (Array.isArray(options.extraTokens)) {
      for (const t of options.extraTokens) if (typeof t === 'string' && t.length > 0) tokens.push(t.toLowerCase())
    }
    if (tokens.length === 0) return { idx: [], w: [], norm: 0, size: 0 }

    const scores = this._scores
    const touched = this._touched
    for (const token of tokens) {
      const weight = tokenWeight(token) * (options.boost?.get(token) ?? 1)
      for (const idx of this._addresses(token)) {
        if (scores[idx] === 0) touched.push(idx)
        scores[idx] += weight
      }
    }

    const touchedCount = touched.length
    touched.sort((a, b) => scores[b] - scores[a] || a - b)
    const take = Math.min(this.k, touchedCount)
    const idx = new Array(take)
    const w = new Array(take)
    let norm = 0
    for (let i = 0; i < take; i++) {
      const dim = touched[i]
      idx[i] = dim
      w[i] = scores[dim]
      norm += w[i] * w[i]
    }
    // Reset *every* touched accumulator, including the losers of k-WTA; leaving
    // residue would leak one text's activation into the next encode.
    for (let i = 0; i < touchedCount; i++) scores[touched[i]] = 0
    touched.length = 0
    norm = Math.sqrt(norm) || 1
    for (let i = 0; i < take; i++) w[i] /= norm
    return { idx, w, norm: 1, size: take }
  }

  /** Cosine similarity between two sparse codes, in [0, 1] for non-negative weights. */
  similarity(a, b) {
    if (!a || !b || a.size === 0 || b.size === 0) return 0
    const small = a.size <= b.size ? a : b
    const large = small === a ? b : a
    const lookup = new Map()
    for (let i = 0; i < large.size; i++) lookup.set(large.idx[i], large.w[i])
    let dot = 0
    for (let i = 0; i < small.size; i++) {
      const other = lookup.get(small.idx[i])
      if (other !== undefined) dot += small.w[i] * other
    }
    return Math.max(0, Math.min(1, dot))
  }

  /** Most informative tokens, used as human-readable concept handles. */
  topTokens(text, limit = 8) {
    const words = conceptWords(text)
    const counts = new Map()
    for (const token of words) {
      if (isNumericish(token)) continue
      if (handleScore(token) <= 0) continue
      counts.set(token, (counts.get(token) ?? 0) + 1)
    }
    return [...counts.entries()]
      .map(([token, count]) => [token, count * tokenWeight(token) * handleScore(token)])
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([token]) => token)
  }
}

/**
 * 概念词抽取（2026-11-08 加）。
 *
 * 为什么不用 `tokenize`：那是给 SDR 编码用的**滑窗**（单字/双字/三字全出），
 * 切出来的是 `分不出`、`的只是`、`备份失` 这类跨词碎片——当编码特征没问题，
 * 但显示成"概念名字"就是垃圾（认知状态的「近期主题」、自动聚类的语义节点全被它污染）。
 *
 * 这里改用运行时自带的 **`Intl.Segmenter`（ICU 中文分词）**，再补一条：
 * **连续的单个字拼回去**——它会把 `标准差` 切成 `标准|差`、`镜像` 切成 `镜|像`，
 * 拼一下就是完整的词。
 */
const SEGMENTER = typeof Intl !== 'undefined' && Intl.Segmenter
  ? new Intl.Segmenter('zh', { granularity: 'word' })
  : null

/**
 * 假概念判据（2026-11-08 抽出成单一来源）
 *
 * 为什么抽出来：同一个判据原来存在三份（这里、`memory.js` 的孤儿清理、`tools/cleanup_fake_concepts.mjs`），
 * 三份不一样 → 清了 47 个还剩 11 个（这批在两边判据的差异区）。**判据只准有一份。**
 */
const ASCII_DENY = new Set([
  'pwsh', 'node', 'http', 'https', 'www', 'com', 'html', 'json', 'yaml', 'yml',
  'mjs', 'cjs', 'md', 'py', 'ts', 'js', 'api', 'url', 'uri', 'dsh', 'llm',
  'gpu', 'cpu', 'ram', 'kb', 'mb', 'gb', 'tmp', 'temp', 'user', 'users',
  'admin', 'root', 'null', 'true', 'false', 'undefined', 'function', 'const',
  // 常见目录名、系统自身名
  'tools', 'diary', 'memory', 'cerebrum', 'script', 'scripts',
  // 我消息里高频出现的泛英文词：工具名/字段名，不是概念
  'path', 'file', 'files', 'edit', 'search', 'update', 'query', 'agents',
  'code', 'data', 'text', 'test', 'tests', 'core', 'read', 'write', 'readme',
  'name', 'type', 'value', 'list', 'item', 'page', 'pages', 'line', 'lines',
])

// 中文虚字碎片（「的只是」「还是」例外保留）。2026-12：并入本函数，作为
// memory.js isNoiseConcept 的唯一判据来源（此前两套标准互相矛盾）。
const NOISE_FUZZ_HEAD = '的了是在和与就也都很不这那么着过把被给们'
const NOISE_FUZZ_ANY = '的了着过是在'
const NOISE_KEEP2 = new Set(['还是', '不是', '就是', '可是', '但是'])

/** 这个词该不该被当成"概念"？（正常英文词/中文词 → 保留；命令名/路径/日期/泛词/虚字碎片 → 丢） */
export function isJunkConcept(word) {
  const w = String(word || '').trim()
  if (!w) return true
  if (/[\u3400-\u9FFF\uF900-\uFAFF]/.test(w)) {
    // Chinese: only function-word fragments are junk; real words are kept.
    if (w.length >= 3 && NOISE_FUZZ_HEAD.includes(w[0])) return true
    if (w.length === 2 && [...w].some((ch) => NOISE_FUZZ_ANY.includes(ch)) && !NOISE_KEEP2.has(w)) return true
    return false
  }
  if (isNumericish(w)) return true // 日期/版本/纯数字
  if (!/^[a-z]+$/i.test(w)) return true // 含数字/下划线/点/横杠/斜杠 → 路径或命令
  if (w.length < 4 || w.length > 18) return true // `md` / 超长英文串
  return ASCII_DENY.has(w.toLowerCase())
}

export function conceptWords(text) {
  const s = String(text || '')
  if (!s) return []
  if (!SEGMENTER) return tokenize(s) // 没有分词器就退回老办法

  const isJunkLatin = isJunkConcept

  const out = []
  let pending = '' // 连续单字缓冲
  const flush = () => {
    if (pending.length >= 2 && pending.length <= 4) out.push(pending)
    pending = ''
  }
  for (const part of SEGMENTER.segment(s)) {
    const w = String(part.segment || '')
    if (!part.isWordLike) { flush(); continue }
    if (/^[\p{Script=Latin}\p{N}]/u.test(w)) {
      flush()
      if (!isJunkLatin(w)) out.push(w.toLowerCase())
      continue
    }
    if (!/^\p{Script=Han}+$/u.test(w)) { flush(); continue }
    if (w.length === 1) {
      if (STOPWORDS.has(w)) { flush(); continue }
      pending += w
      if (pending.length >= 4) flush()
      continue
    }
    flush()
    if (!STOPWORDS.has(w)) out.push(w)
  }
  flush()
  return out
}

/**
 * 概念把手的合格性打分（2026-11-08 加）。
 *
 * 为什么要有它：`tokenize` 里的三字窗是无差别滑窗，会切出 `分不出`、`的只是`、`备份失`
 * 这种**跨词碎片**。它们对 SDR 编码无害（编码只需要稳定的哈希），但当成"概念名字"
 * 显示给人看就是垃圾——认知状态里的「近期主题」和自动聚类的语义节点都会被它污染。
 *
 * 规则：
 *   - 数字/日期 → 0（已在别处拦，这里再兜一次）
 *   - 拉丁词 → 保留，最长优先（1.6）
 *   - 中文：**含虚字 → 0**；**长度 > 4 → 0**（那是滑窗碎片，不是词）
 *   - 中文长度权重：4 字 1.5 / 3 字 1.4 / 2 字 1.2 / 单字 0.6
 */
const HANDLE_REJECT_CHARS = new Set(
  '的了和与是我你他她它们这那就都也而及或被把让给对从到为以于之其着过很更最不没有个些吗呢吧啊呀哦嗯请帮会要能可再又还用做看说想去来好多少大小上下里外前后中'
)

/** 把手停用词：分词器认为是"词"，但没有信息量（2026-11-08 加） */
const HANDLE_STOP = new Set([
  '如果', '虽然', '但是', '因为', '所以', '而且', '然后', '已经', '时候', '之前', '之后',
  '现在', '这里', '那里', '这样', '那样', '这些', '那些', '一个', '一些', '什么', '怎么',
  '说明', '必须', '可以', '需要', '应该', '不会', '不是', '就是', '还是', '或者', '以后',
  '东西', '事情', '问题', '情况', '方面', '地方', '自己', '别人', '同样', '一共', '只有',
])

function handleScore(token) {
  if (!token || typeof token !== 'string') return 0
  if (isNumericish(token)) return 0
  if (HANDLE_STOP.has(token)) return 0
  if (/[a-z]/.test(token)) {
    if (token.length < 2) return 0
    return 1.6
  }
  if (token.length > 4) return 0
  for (const ch of token) if (HANDLE_REJECT_CHARS.has(ch)) return 0
  if (token.length === 1) return 0.6
  if (token.length === 2) return 1.2
  if (token.length === 3) return 1.4
  return 1.5
}

export const STOPWORD_SET = STOPWORDS
