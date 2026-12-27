/**
 * docmem — 文档记忆（我们自己的第一块新肌肉）
 *
 * 为什么加它：
 *   dsh-cerebrum 只记"经历"（按情绪强度筛），不记"知识"。
 *   实测（2026-11-08）：15 道真实问题里，它答对的全是"人和感受"，答错的全是"事和知识"。
 *
 * 做法：
 *   把 wiki / 日记 / AGENTS 切成段落（按标题），用「词面命中 + 路径加权」打分。
 *   —— 这个打分是实测里最好的一套（12/15），比 BM25 和 bge 语义都高。
 *
 * 边界（重要）：
 *   - 只读，不写任何文件；不缓存（每次现扫，209 段足够快）
 *   - 不新增数据库，不复制原文 —— 它只是"索引视图"，删了零损失
 */
import fs from 'node:fs'
import path from 'node:path'

// 导航/元页面排除：index、topics、canon。
// canon 曾试过放进来（2026-11-08），实测第一命中 8→7（闸门判退步）→ **已回退**。
// 它靠 `search.html`（离线搜索页）照样能搜到，不需要挤进 docmem。
const NAV = new Set(['index.md', 'topics.md', 'canon.md', 'manual-2026-11-28.md'])

// ===== 安全底座：黑名单（红线）=====
// 这些东西**永不入索引**。表要跟 `memory\scripts\build-search.py` 保持一致。
const DENY_DIRS = new Set(['vault', 'private', 'secrets', 'credentials', '凭据', '密钥'])
const DENY_NAME_RE = /(\.key$|\.pem$|\.env$|\.token$|\.secret$|\.credentials|^id_rsa|^id_ed25519|凭据|密钥|password|cookie)/i

export function isDeniedPath(absOrRel) {
  const rel = String(absOrRel).replace(/\\/g, '/')
  const parts = rel.split('/').filter(Boolean)
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i].toLowerCase()
    if (DENY_DIRS.has(seg) || DENY_DIRS.has(parts[i])) return true
  }
  const name = parts[parts.length - 1] || ''
  return DENY_NAME_RE.test(name)
}

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  let entries = []
  try { entries = fs.readdirSync(dir) } catch { return out }
  for (const f of entries) {
    const p = path.join(dir, f)
    let st
    // lstat (not stat): never follow symlinks/junctions. Following them lets a
    // link recurse back into an ancestor (loop) or reach a denied directory
    // through a path that looks like it is inside the wiki.
    try { st = fs.lstatSync(p) } catch { continue }
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      if (DENY_DIRS.has(f.toLowerCase()) || DENY_DIRS.has(f)) continue // 黑名单目录不下探
      walk(p, out)
    } else if (f.toLowerCase().endsWith('.md') && !isDeniedPath(p)) {
      out.push(p)
    }
  }
  return out
}

/** 中文二元组 + 英文/数字词 */
const STOP = new Set(['什么', '怎么', '为什', '么办', '该怎', '么做', '是什', '一下', '我们', '这个', '那个'])

function terms(text) {
  const t = String(text || '').normalize('NFKC').toLowerCase()
  const out = new Set()
  for (const seg of (t.match(/[\u4e00-\u9fff]+/g) || [])) {
    if (seg.length === 1) out.add(seg)
    for (let i = 0; i + 1 < seg.length; i++) {
      const g = seg.slice(i, i + 2)
      if (!STOP.has(g)) out.add(g)
    }
  }
  for (const w of (t.match(/[a-z0-9_\-]{2,}/g) || [])) out.add(w)
  return [...out]
}

function splitChunks(rel, text) {
  const lines = String(text).split(/\r?\n/)
  const chunks = []
  let cur = { head: '', body: [], line: 1 }
  const push = () => {
    const body = cur.body.join('\n').trim()
    if (body.length >= 30) chunks.push({ rel, head: cur.head, body, line: cur.line })
  }
  lines.forEach((ln, i) => {
    if (/^#{1,3}\s/.test(ln)) {
      push()
      cur = { head: ln.replace(/^#+\s*/, '').trim(), body: [], line: i + 1 }
    } else cur.body.push(ln)
  })
  push()
  // 2026-11-08 修：短文档会"整篇消失"。
  // 切段要求每段正文 ≥30 字，于是一篇正文只有二十几字的短笔记切出 0 段——
  // 文件进了索引却永远搜不到（诊断里表现为 `chunks: 0`）。真实页每段都长，所以一直没暴露。
  // 兜一层：一段都没切出来时，把全文（去掉标题行）当一个段，够 12 字就收。
  if (chunks.length === 0) {
    const body = lines.filter((ln) => !/^#{1,3}\s/.test(ln)).join('\n').trim()
    const head = (lines.find((ln) => /^#{1,3}\s/.test(ln)) || '').replace(/^#+\s*/, '').trim()
    if (body.length >= 12) chunks.push({ rel, head, body, line: 1 })
  }
  return chunks
}

export function resolveRoot(preferred) {
  const cands = []
  if (preferred) {
    cands.push(preferred)
    try { cands.push(fs.realpathSync(preferred)) } catch { /* ignore */ }
  }
  cands.push(process.cwd(), process.env.DSH_WORKSPACE)
  for (const c of cands) {
    if (!c) continue
    try {
      if (fs.existsSync(path.join(c, 'memory', 'wiki'))) return c
      const m = String(c).match(/^(.*)[\\/]memory[\\/]cerebrum[\\/]/i)
      if (m && m[1] && fs.existsSync(path.join(m[1], 'memory', 'wiki'))) return m[1]
    } catch { /* ignore */ }
  }
  let dir = preferred || process.cwd()
  for (let i = 0; i < 6 && dir; i++) {
    if (fs.existsSync(path.join(dir, 'AGENTS.md'))) return dir
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  return preferred || process.cwd()
}

export function createDocMem(options = {}) {
  const root = resolveRoot(options.root)
  const dirs = options.dirs || [path.join(root, 'memory', 'wiki'), path.join(root, 'diary')]
  // 固定加入的散文件：AGENTS.md、恢复说明，以及 **tools\README.md**（2026-11-08 加：
  // 我们那 10 个脚本的说明书；加进去实测验收集 10/10·8/10 零退步，且"闸门怎么跑"能直接搜到）。
  const extraFiles = options.extraFiles || [
    path.join(root, 'AGENTS.md'),
    path.join(root, 'memory', 'RESTORE.md'),
    path.join(root, 'tools', 'README.md'),
  ]
  const maxFiles = options.maxFiles || 400

  let docTotal = 0
  let cache = null
  let cacheAt = 0
  const TTL = 15 * 1000

  function load() {
    const now = Date.now()
    if (cache && now - cacheAt < TTL) return cache
    const files = []
    for (const f of extraFiles) if (fs.existsSync(f)) files.push(f)
    for (const d of dirs) files.push(...walk(d))
    const docs = []
    for (const abs of files.slice(0, maxFiles)) {
      const base = path.basename(abs)
      if (NAV.has(base)) continue
      let text = ''
      try { text = fs.readFileSync(abs, 'utf8') } catch { continue }
      const rel = path.relative(root, abs).replace(/\\/g, '/')
      // 2026-11-14：每页可自带一行元数据，显式声明"我是谁的正主"。
      //   <!-- keys: 判据,正主,唯一 -->
      // 实测（6 道短板题）：前3 0/6 → 5/6，第一 0/6 → 4/6。
      // 只在小写正文里找，不占正文词频；命中后在 scoreDoc 里直接加分。
      let keys = []
      const km = text.match(/<!--\s*keys\s*:\s*([^>]*?)-->/i)
      if (km) keys = km[1].split(/[,，、\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
      docs.push({ rel, low: text.toLowerCase(), keys, chunks: splitChunks(rel, text) })
    }
    cache = docs
    cacheAt = now
    return docs
  }

  /**
   * 文件级打分（2026-11-08 调参后定稿）：
   *   词面命中 + 路径加权 60 + 长度归一，并丢掉"到处都是"的高频词。
   *   实测：15 题前 3 命中 11/15、第一命中 7/15（与手工关键词基线持平）。
   */
  function scoreDoc(doc, qs, df) {
    let s = 0
    for (const t of qs) {
      const n = countOcc(doc.low, t)
      if (!n) continue
      // 2026-11-08 修：小库全废的边界。
      // 原规则「出现它的文档数 > 总文档数 35% 就当噪音」在文档很少时会把**所有词**判成噪音
      // （2 个文档时，只要 1 个文档里有就算"太常见"，阈值 0.7）→ 搜什么都空。
      // 真实库 25 个文件时不会触发，但小库/新库会。文档数 < 5 时不做这个过滤。
      if (docTotal >= 5 && df.get(t) > docTotal * 0.35) continue
      s += n
      if (doc.rel.toLowerCase().includes(t)) s += 60
    }
    if (s > 0) s = s / Math.log10(doc.low.length + 10)
    // 2026-11-14：页面自己声明的 keys 命中 → 直接加分，不参与长度归一。
    // 这是"这页是正主"的显式声明，不是靠数词（实测 6 题：0/6 → 5/6 前3）。
    if (doc.keys && doc.keys.length) {
      for (const t of qs) {
        if (doc.keys.some((k) => k === t || (t.length >= 2 && k.includes(t)))) {
          s += 25
          break
        }
      }
    }
    return s
  }

  function countOcc(hay, needle) {
    if (!needle) return 0
    let n = 0, i = 0
    while (true) {
      const j = hay.indexOf(needle, i)
      if (j < 0) break
      n++; i = j + needle.length
    }
    return n
  }

  // 通用文档权重表
  const DEFAULT_WEIGHTS = {
    'AGENTS.md': 1.1,
    'SOUL.md': 1.2,
    'index.md': 1.0,
    'decisions.md': 1.3,
    'pitfalls.md': 1.3,
    'lessons.md': 1.3,
    'memory-system.md': 1.2,
    'workflows.md': 1.2,
  }

  const FILE_WEIGHTS = Object.assign({}, DEFAULT_WEIGHTS, options.weights || {})

  function weightOf(rel) {
    const base = String(rel).split('/').pop()
    if (FILE_WEIGHTS[rel] !== undefined) return FILE_WEIGHTS[rel]
    if (FILE_WEIGHTS[base] !== undefined) return FILE_WEIGHTS[base]
    if (FILE_WEIGHTS.__diary !== undefined && String(rel).startsWith('diary/')) return FILE_WEIGHTS.__diary
    if (String(rel).startsWith('diary/')) return 0.9
    return 1
  }

  /**
   * 主题先验：问题里出现某关键词 → 优先参考对应的通用规范/沉淀页。
   * 值是该文件的额外乘数（可叠加，总乘数封顶 3）。
   */
  const DEFAULT_TOPIC_BOOST = {
    '备份': { 'pitfalls.md': 1.8, 'AGENTS.md': 1.3 },
    '记忆': { 'memory-system.md': 1.4, 'index.md': 1.2 },
    '永久': { 'POLICY.md': 1.8 },
    '编码': { 'pitfalls.md': 1.5 },
    'BOM': { 'pitfalls.md': 1.8 },
    '异常': { 'pitfalls.md': 1.5 },
    '决策': { 'decisions.md': 1.8 },
    '情绪': { 'lessons.md': 1.3, 'POLICY.md': 1.3 },
    '系数': { 'POLICY.md': 1.5 },
    '规范': { 'AGENTS.md': 1.4, 'SOUL.md': 1.3 },
  }
  const TOPIC_BOOST = Object.assign({}, DEFAULT_TOPIC_BOOST, options.topicBoost || {})

  function topicBoostOf(rel, query) {
    let m = 1
    const base = String(rel).split('/').pop()
    for (const kw of Object.keys(TOPIC_BOOST)) {
      if (!query.includes(kw)) continue
      const table = TOPIC_BOOST[kw]
      const hit = table[rel] ?? table[base]
      if (hit) m *= hit
    }
    return Math.min(m, 3)
  }

  function search(query, { k = 5 } = {}) {
    const qs = terms(query)
    if (!qs.length) return []
    const docs = load()
    docTotal = docs.length
    const df = new Map()
    for (const t of qs) {
      let n = 0
      for (const d of docs) if (d.low.includes(t)) n++
      df.set(t, n)
    }
    const scored = []
    for (const d of docs) {
      let s = scoreDoc(d, qs, df)
      if (s <= 0) continue

      // 文件权重（canon.md 第四节定的表）
      s *= weightOf(d.rel)

      // 主题先验（问题里出现关键词 → 优先那个正主）
      s *= topicBoostOf(d.rel, String(query || ''))

      // 文件里最贴切的一段，用来给出"在哪儿"；顺带算标题命中
      let best = null, bestS = 0
      for (const c of d.chunks) {
        const low = (c.head + '\n' + c.body).toLowerCase()
        let cs = 0
        for (const t of qs) cs += countOcc(low, t)
        if (cs > bestS) { bestS = cs; best = c }
      }
      const head = best ? String(best.head || '').toLowerCase() : ''
      if (head && qs.some((t) => t.length >= 2 && head.includes(t))) s *= 1.2 // 标题命中

      scored.push({ doc: d, score: s, best })
    }
    scored.sort((a, b) => b.score - a.score)
    const out = []
    for (const { doc, score, best } of scored.slice(0, Math.max(k, 1))) {
      out.push({
        file: doc.rel,
        line: best ? best.line : 1,
        head: best ? best.head : '',
        snippet: best ? best.body.slice(0, 160).replace(/\s+/g, ' ') : '',
        score,
      })
    }
    return out
  }

  function stats() {
    const docs = load()
    return { files: docs.length, chunks: docs.reduce((a, d) => a + d.chunks.length, 0), dirs: dirs.map(d => path.relative(root, d)) }
  }

  return { search, stats, load }
}
