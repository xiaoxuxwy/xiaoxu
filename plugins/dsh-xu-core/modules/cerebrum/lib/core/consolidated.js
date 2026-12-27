/**
 * consolidated.js — 派生层（可丢弃的索引）
 *
 * 定位（2026-11-18 定案）：**不是新记忆，是索引**。
 *   - 数据在 `consolidated-b1.jsonl`（独立文件，绝不写进 episodes.jsonl）
 *   - 只做一件事：给一个问句，交出「该去看哪些原件」的 episode id 集合
 *   - 原件仍然负责打分和回答；这里不参与排序权重
 *
 * 可丢弃性：删掉这个文件 = 回滚，不需要动任何原件。
 * 重建：`tools/` 里的凝练流水线随时能重新生成（成本已实测：3.59x 压缩）。
 *
 * 打分：字符 bigram + 拉丁词 的 BM25（CJK 没有空格，字符二元组够用）
 */
import fs from 'node:fs'
import path from 'node:path'

const K1 = 1.2
const B = 0.75
const MAX_DOC_CHARS = 400

function tokenize(text) {
  const s = String(text || '').toLowerCase().slice(0, MAX_DOC_CHARS)
  const tokens = []
  // 拉丁词 / 数字
  for (const m of s.matchAll(/[a-z0-9_+#.-]{2,}/g)) tokens.push('w:' + m[0])
  // CJK 连续段 → 字符 bigram（单字段也保留，便于短查询命中）
  for (const m of s.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seg = m[0]
    if (seg.length === 1) tokens.push('c:' + seg)
    for (let i = 0; i + 1 < seg.length; i++) tokens.push('c:' + seg.slice(i, i + 2))
  }
  return tokens
}

export class ConsolidatedIndex {
  constructor(rows, source) {
    this.source = source
    this.rows = rows.filter((r) => r && Array.isArray(r.derived_from) && r.derived_from.length > 0)
    this._rebuild()
  }

  /** Build docs/tf/idf and the episode→summary back-index from this.rows. */
  _rebuild() {
    this.docs = []
    const df = new Map()
    for (const r of this.rows) {
      const toks = tokenize((r.text || '') + ' ' + (r.topic || ''))
      const tf = new Map()
      for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1)
      const len = toks.length || 1
      this.docs.push({ row: r, tf, len })
      for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1)
    }
    const N = this.docs.length || 1
    this.avgLen = this.docs.reduce((a, d) => a + d.len, 0) / N
    this.idf = new Map()
    for (const [t, n] of df) this.idf.set(t, Math.log(1 + (N - n + 0.5) / (n + 0.5)))
    // 反查：episode id → 覆盖它的摘要
    this.byEpisode = new Map()
    for (const r of this.rows) {
      for (const id of r.derived_from) {
        if (!this.byEpisode.has(id)) this.byEpisode.set(id, [])
        this.byEpisode.get(id).push(r)
      }
    }
  }

  /**
   * 2026-12-20 CA-21: drop forgotten episode ids from the derived layer held in
   * memory (back-index, ids in match results, and rows whose only sources are
   * forgotten). The on-disk derived file is a read-only snapshot rebuilt by the
   * consolidation pipeline; it is intentionally not rewritten from here.
   */
  dropEpisodes(ids) {
    const drop = new Set([...(ids ?? [])].map(String))
    if (drop.size === 0) return 0
    let changed = 0
    for (const r of this.rows) {
      const before = r.derived_from.length
      r.derived_from = r.derived_from.filter((id) => !drop.has(String(id)))
      if (r.derived_from.length !== before) changed++
    }
    if (changed > 0) {
      this.rows = this.rows.filter((r) => r.derived_from.length > 0)
      this._rebuild()
    }
    return changed
  }

  get size() {
    return this.rows.length
  }

  /** 问句 → 候选摘要（按 BM25 分数降序） */
  match(query, limit = 6, minScore = 1.2) {
    const q = tokenize(query)
    if (q.length === 0) return []
    const qset = [...new Set(q)]
    const hits = []
    for (const d of this.docs) {
      let score = 0
      for (const t of qset) {
        const tf = d.tf.get(t)
        if (!tf) continue
        const idf = this.idf.get(t) || 0
        score += idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * d.len) / (this.avgLen || 1))))
      }
      if (score >= minScore) hits.push({ row: d.row, score })
    }
    hits.sort((a, b) => b.score - a.score)
    return hits.slice(0, limit).map((h) => ({
      id: h.row.id,
      ids: h.row.derived_from.slice(),
      score: Math.round(h.score * 1000) / 1000,
      text: h.row.text,
      topic: h.row.topic,
      threat: h.row.threat || null,
      fidelity: h.row.fidelity,
    }))
  }

  /** 这条原件被哪几条摘要覆盖（回指用） */
  forEpisode(episodeId) {
    return (this.byEpisode.get(episodeId) || []).map((r) => ({
      id: r.id,
      text: r.text,
      topic: r.topic,
    }))
  }
}

/** 从数据目录加载；文件不在 → 返回 null（首飞可随时回滚 = 删文件） */
export function loadConsolidated(dir) {
  const file = path.join(dir, 'consolidated-b1.jsonl')
  try {
    if (!fs.existsSync(file)) return null
    // 2026-12: one bad row (or a UTF-8 BOM on the first line) used to make the
    // whole derived index silently unavailable. Skip malformed rows loudly,
    // keep the good ones. The file stays a disposable index — nothing rewritten.
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    const rows = []
    let skipped = 0
    for (const l of text.split('\n')) {
      if (!l.trim()) continue
      try {
        const row = JSON.parse(l)
        if (row && typeof row === 'object') rows.push(row)
        else skipped++
      } catch {
        skipped++
      }
    }
    if (skipped > 0) {
      try { console.error(`[cerebrum] 派生层有 ${skipped} 行损坏，已跳过（其余行继续挂载）`) } catch {}
    }
    const idx = new ConsolidatedIndex(rows, file)
    // 启动可见性：证明这层真的装上了（日志 + 首飞验收用）
    try { console.error(`[cerebrum] 派生层已挂载：${idx.size} 条摘要 · ${file}`) } catch {}
    return idx
  } catch (err) {
    try { console.error('[cerebrum] 派生层加载失败:', err?.message || err) } catch {}
    return null
  }
}
