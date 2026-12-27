/**
 * Loopback HTTP API for the brain.
 *
 * The host owns the state; a client UI cannot reach host services directly, so
 * this module exposes a read-only JSON API on 127.0.0.1 only (the same pattern
 * dsh-pet uses with /dsh-pet-7340). Mutations stay in the model-facing tools —
 * keeping the surface read-only is a deliberate safety choice.
 *
 * Endpoints:
 *   GET /ping                { ok, version, uptimeMs }
 *   GET /state?session=<id>  full CerebrumService.state() snapshot
 *   GET /recall?q=<text>&session=<id>  top-3 episodic hits (summaries only)
 *   GET /render-hints?session=<id>     pet-shell vocabulary (expression/animation/line)
 *   GET /interact?kind=pet|feed|praise|scold&session=<id>
 *                          the ONLY mutation: affect-only appraisal of a pet interaction
 *   GET /emotion/rounds?day=YYYY-MM-DD&limit=100
 *                          per-turn emotion rows from memory/logs/turn-v.log (local-day filter)
 *   GET /emotion/daily?days=14
 *                          recent daily snapshots from memory/state/emotion/*.json
 */

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { workspaceRoot } from '../../../lib/shared/paths.js'

// ...\tools\our-cerebrum\lib → 工作区根 → memory\logs\mood-hourly.jsonl
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = workspaceRoot()
const MOOD_LOG = path.join(ROOT, 'memory', 'logs', 'mood-hourly.jsonl')
const STAR_DIR = path.join(ROOT, 'memory', 'docs')
// 2026-12-12：情绪日志视图的两个数据源（都只读）。
// turn-v.log 每轮一行（15 列，15-列之前的旧 8 列行跳过）；
// emotion/ 下是每日快照 2026-12-12.json。
const TURN_LOG = path.join(ROOT, 'memory', 'logs', 'turn-v.log')
const EMOTION_DIR = path.join(ROOT, 'memory', 'state', 'emotion')

const localDay = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

/**
 * 从 `from` 指向的 '[' 开始，按括号深度切出一个完整的数组文本。
 * 不能用正则 [\s\S]*? —— 节点里有嵌套的字符串数组，会切在第一个 ']' 上。
 */
const sliceArray = (text, from) => {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) return text.slice(from, i + 1)
    }
  }
  return ''
}

// 星云解析一次要读 900 KB，按「文件名 + mtime」缓存住，别每次请求都重算
let starCache = { key: '', payload: null }

const CORS_METHODS = 'GET, OPTIONS'
const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/
// PATCH(local): DSH Desktop serves its UI from the privileged `dsh-app://` scheme, so the
// panel's Origin is never http(s) loopback. Allow that app-owned scheme only; `null` and
// third-party origins stay rejected.
// B17：dsh-app:// 只放行 DSH Desktop 真实使用的固定 host `app`（同 lib/shared/http-origin.js），
// 不用 `[^/]*` 放任意 host。
const LOOPBACK_ORIGIN = /^(https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?|dsh-app:\/\/app)$/

/**
 * Access control for the loopback API (review feedback on dshplugin-index#121):
 * - Host must be a loopback host (blocks DNS rebinding).
 * - If the request carries an Origin (cross-origin browser fetch), it must also
 *   be a loopback origin — an arbitrary website can no longer read the brain.
 * - Optional shared token (`config.api.token`) for users who want a second lock.
 */
const checkAccess = (req, token) => {
  const host = String(req.headers.host ?? '')
  if (!LOOPBACK.test(host)) return { ok: false, status: 403, reason: 'host-not-allowed' }
  const origin = req.headers.origin
  if (origin && !LOOPBACK_ORIGIN.test(String(origin))) return { ok: false, status: 403, reason: 'origin-not-allowed' }
  if (token && req.headers['x-cerebrum-token'] !== token) return { ok: false, status: 401, reason: 'token-required' }
  return { ok: true }
}

const send = (res, status, payload, origin) => {
  if (origin) res.setHeader('Access-Control-Allow-Origin', String(origin))
  res.setHeader('Access-Control-Allow-Methods', CORS_METHODS)
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-cerebrum-token')
  res.setHeader('Vary', 'Origin')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.statusCode = status
  res.end(JSON.stringify(payload))
}

export const startBrainApi = (service, { port = 18734, ui = { enabled: true }, token = '', logger = console } = {}) => {
  // Global request budget: a runaway page/poll can never hammer the brain.
  let requestWindow = { at: 0, count: 0 }
  const withinBudget = (limit = 240) => {
    const now = Date.now()
    if (now - requestWindow.at > 60_000) requestWindow = { at: now, count: 0 }
    requestWindow.count += 1
    return requestWindow.count <= limit
  }
  const server = http.createServer((req, res) => {
    const origin = req.headers.origin
    const allowedOrigin = origin && LOOPBACK_ORIGIN.test(String(origin)) ? String(origin) : null
    const access = checkAccess(req, token)
    if (!access.ok) return send(res, access.status, { error: access.reason }, allowedOrigin)
    if (!withinBudget()) return send(res, 429, { error: 'rate-limited' }, allowedOrigin)
    if (req.method === 'OPTIONS') {
      if (allowedOrigin) res.setHeader('Access-Control-Allow-Origin', allowedOrigin)
      res.setHeader('Access-Control-Allow-Methods', CORS_METHODS)
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-cerebrum-token')
      res.setHeader('Vary', 'Origin')
      res.statusCode = 204
      return res.end()
    }
    if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' }, allowedOrigin)
    const reply = (status, payload) => send(res, status, payload, allowedOrigin)
    let url
    try {
      url = new URL(req.url, `http://127.0.0.1:${port}`)
    } catch {
      // B17: 畸形请求目标不得把异常抛出 request handler（会变成 uncaughtException 崩进程）。
      return reply(400, { error: 'bad-request' })
    }
    try {
      switch (url.pathname) {
        case '/ping':
          return reply(200, { ok: true, name: 'dsh-cerebrum', uptimeMs: Date.now() - service.startedAt })
        case '/ui':
          // The client respects this: ui.enabled=false removes the chip entirely.
          return reply(200, { enabled: ui.enabled !== false })
        case '/state': {
          const sessionId = url.searchParams.get('session') || undefined
          return reply(200, service.state(sessionId))
        }
        case '/mood': {
          // 每小时情绪快照（memory/logs/mood-hourly.jsonl）。
          // 刻意不进检索：build-search 只扫 memory/wiki 和 diary 的 .md。
          // 只读，不写；文件不存在回空数组，不当错误。
          const day = url.searchParams.get('day') || localDay()
          try {
            const raw = fs.readFileSync(MOOD_LOG, 'utf8')
            const rows = raw
              .split('\n')
              .filter(Boolean)
              .map((line) => {
                try {
                  return JSON.parse(line)
                } catch {
                  return null
                }
              })
              .filter((row) => row && row.date === day)
            return reply(200, { day, rows })
          } catch (error) {
            if (error && error.code === 'ENOENT') return reply(200, { day, rows: [] })
            return reply(500, { error: String((error && error.message) || error) })
          }
        }
        case '/emotion/rounds': {
          // 2026-12-12：逐轮情绪日志（memory/logs/turn-v.log）。
          // 15 列才解析（12-11 及以前的旧 8 列行跳过）；日期按本地时区（本机北京）过滤。
          // 只读不写；文件不存在回空数组，不当错误。
          const day = url.searchParams.get('day') || localDay()
          const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 100))
          const num = (text) => {
            const n = Number(text)
            return Number.isFinite(n) ? n : null
          }
          try {
            const raw = fs.readFileSync(TURN_LOG, 'utf8')
            const rows = []
            for (const line of raw.split('\n')) {
              if (!line) continue
              const cols = line.split('\t')
              if (cols.length < 15) continue
              const at = new Date(cols[0])
              if (!Number.isFinite(at.getTime()) || localDay(at) !== day) continue
              rows.push({
                ts: cols[0],
                turn: num(cols[2]),
                v: num(cols[3]),
                valence: num(cols[4]),
                errors: num(cols[5]),
                importance: num(cols[6]),
                label: cols[7] || '',
                da: num(cols[8]),
                ser: num(cols[9]),
                ne: num(cols[10]),
                ach: num(cols[11]),
                ot: num(cols[12]),
                end: num(cols[13]),
                exp: num(cols[14]),
              })
            }
            return reply(200, { day, rows: rows.slice(-limit) })
          } catch (error) {
            if (error && error.code === 'ENOENT') return reply(200, { day, rows: [] })
            return reply(500, { error: String((error && error.message) || error) })
          }
        }
        case '/emotion/daily': {
          // 2026-12-12：日趋势。按文件名倒序取最近 days 份快照；坏文件跳过，不拖垮整张表。
          const count = Math.max(1, Math.min(60, Number(url.searchParams.get('days')) || 14))
          try {
            const names = fs
              .readdirSync(EMOTION_DIR)
              .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
              .sort()
              .reverse()
              .slice(0, count)
            const days = []
            for (const name of names) {
              try {
                const doc = JSON.parse(fs.readFileSync(path.join(EMOTION_DIR, name), 'utf8'))
                if (doc && typeof doc === 'object') days.push({ ...doc, file: name })
              } catch {
                // 坏文件跳过
              }
            }
            return reply(200, { days })
          } catch (error) {
            if (error && error.code === 'ENOENT') return reply(200, { days: [] })
            return reply(500, { error: String((error && error.message) || error) })
          }
        }
        case '/health': {
          // 2026-12-12：面板的「今日健康度」——日记 / 交接单 / 情绪快照 / 备份包。
          // 只读文件系统、不缓存；缺项交给前端亮黄。和 closeout 的检查互补：那边是收工报告，这边是实时看板。
          const ROOT = workspaceRoot()
          const statOf = (p) => {
            try {
              return fs.statSync(p)
            } catch {
              return null
            }
          }
          const today = localDay()
          const yesterday = localDay(new Date(Date.now() - 86400000))
          // 2026-12-13：跨日兜底——凌晨查「今天」会全是 ✗（日记/快照/备份还是昨天的），
          // 所以每一项都允许「昨天」也算齐；过了午夜不会误报「坏了」。
          const dayOk = (d) => d === today || d === yesterday
          const diary = statOf(path.join(ROOT, 'diary', 'days', today + '.md'))
            || statOf(path.join(ROOT, 'diary', 'days', yesterday + '.md'))
          const handover = statOf(path.join(ROOT, 'memory', 'wiki', 'pages', 'handover.md'))
          const snapshot = statOf(path.join(ROOT, 'memory', 'state', 'emotion', today + '.json'))
            || statOf(path.join(ROOT, 'memory', 'state', 'emotion', yesterday + '.json'))
          let backup = null
          try {
            const dir = path.join(ROOT, 'backup')
            const files = fs.readdirSync(dir).filter((f) => f.endsWith('.zip') && (f.includes(today) || f.includes(yesterday)))
            if (files.length > 0) {
              const latest = files.sort().slice(-1)[0]
              const st = fs.statSync(path.join(dir, latest))
              backup = { name: latest, sizeMB: Math.round((st.size / 1048576) * 10) / 10 }
            }
          } catch {
            // backup 目录不存在 = 没备份，不报错
          }
          // 2026-12-12：未完成待办数（deferred.md 的 "- [ ]" 行）——面板上做徽章。
          let deferredOpen = 0
          try {
            const text = fs.readFileSync(path.join(ROOT, 'memory', 'pending', 'deferred.md'), 'utf8')
            deferredOpen = text.split('\n').filter((l) => l.trim().startsWith('- [ ]')).length
          } catch {
            // 文件不存在就不显示
          }
          return reply(200, {
            day: today,
            diary: Boolean(diary),
            handoverUpdated: handover ? dayOk(localDay(new Date(handover.mtimeMs))) : false,
            snapshot: Boolean(snapshot),
            backup,
            deferredOpen,
          })
        }
        case '/decisions': {
          // 2026-12-12：最近拍板（decisions.md 最后 n 节）——面板「最近拍板」卡。
          const n = Math.max(1, Math.min(60, Number(url.searchParams.get('n')) || 30))
          try {
            const ROOT = workspaceRoot()
            const text = fs.readFileSync(path.join(ROOT, 'memory', 'wiki', 'pages', 'decisions.md'), 'utf8')
            const marks = [...text.matchAll(/^## (.+)$/gm)].map((m) => ({ at: m.index, title: m[1] }))
            const rows = marks.slice(-n).map((m, i) => {
              const end = i + 1 < marks.length ? marks[i + 1].at : text.length
              // B18: 每节只取 [本节标题, 下一节标题) 区间，避免正文吞并后续节。
              const body = text.slice(m.at, end).split('\n').slice(1).join('\n').trim().slice(0, 200)
              return { title: m.title, body }
            })
            return reply(200, { rows })
          } catch (error) {
            if (error && error.code === 'ENOENT') return reply(200, { rows: [] })
            return reply(500, { error: String((error && error.message) || error) })
          }
        }
        case '/rpe': {
          // 2026-12-12：RPE 预期落差账本（failure-candidates.jsonl 里的 rpe-expect/rpe-settle 配对）。
          const n = Math.max(1, Math.min(60, Number(url.searchParams.get('n')) || 30))
          try {
            const ROOT = workspaceRoot()
            const lines = fs.readFileSync(path.join(ROOT, 'memory', 'logs', 'failure-candidates.jsonl'), 'utf8').split('\n')
            const expectById = new Map()
            const items = []
            for (const line of lines) {
              if (!line.trim()) continue
              let row
              try {
                row = JSON.parse(line)
              } catch {
                continue
              }
              if (row.kind === 'rpe-expect' && row.id) expectById.set(row.id, row)
              else if (row.kind === 'rpe-settle' && row.ref) {
                const exp = expectById.get(row.ref)
                items.push({
                  at: row.at,
                  task: exp ? exp.task : '',
                  score: exp ? exp.score : null,
                  actual: row.actual,
                  rpe: row.rpe,
                })
              }
            }
            return reply(200, { rows: items.slice(-n) })
          } catch (error) {
            if (error && error.code === 'ENOENT') return reply(200, { rows: [] })
            return reply(500, { error: String((error && error.message) || error) })
          }
        }
        case '/search': {
          // 2026-12-12：面板「记忆检索」——指针式关键词搜索（wiki + 日记），纯本地、不调模型。
          const q = String(url.searchParams.get('q') || '').trim().toLowerCase()
          if (!q) return reply(200, { q: '', rows: [] })
          const ROOT = workspaceRoot()
          const roots = [
            { dir: path.join(ROOT, 'memory', 'wiki'), prefix: 'wiki/' },
            { dir: path.join(ROOT, 'diary', 'days'), prefix: 'diary/' },
          ]
          const rows = []
          const walk = (dir, prefix) => {
            if (rows.length >= 20) return
            let entries
            try {
              entries = fs.readdirSync(dir, { withFileTypes: true })
            } catch {
              return
            }
            for (const entry of entries) {
              if (rows.length >= 20) return
              const full = path.join(dir, entry.name)
              if (entry.isDirectory()) {
                walk(full, prefix + entry.name + '/')
                continue
              }
              if (!entry.name.endsWith('.md')) continue
              let text
              try {
                text = fs.readFileSync(full, 'utf8')
              } catch {
                continue
              }
              const lines = text.split('\n')
              for (let i = 0; i < lines.length; i += 1) {
                if (lines[i].toLowerCase().includes(q)) {
                  rows.push({ path: prefix + entry.name, line: i + 1, text: lines[i].trim().slice(0, 140) })
                  if (rows.length >= 20) return
                }
              }
            }
          }
          for (const root of roots) walk(root.dir, root.prefix)
          return reply(200, { q, rows })
        }
        case '/nebula': {
          // 星云：读 memory\docs\nebula-*.html 或 我的星云-*.html 里最新那份（优先 nebula-*.html），抽出 N / L 两个数组。
          // 不重新算坐标——refresh_starmap 每次备份已经重画过，这里只读结果。
          try {
            const htmlFiles = fs.readdirSync(STAR_DIR).filter((f) => f.endsWith('.html'))
            const nebulaFiles = htmlFiles.filter((f) => f.startsWith('nebula-')).sort()
            const legacyFiles = htmlFiles.filter((f) => f.startsWith('我的星云-')).sort()
            const names = nebulaFiles.length > 0 ? nebulaFiles : legacyFiles
            if (names.length === 0) return reply(200, { ok: false, reason: 'no-starmap' })
            const file = names[names.length - 1]
            const full = path.join(STAR_DIR, file)
            const key = file + '|' + fs.statSync(full).mtimeMs
            if (starCache.key !== key) {
              const html = fs.readFileSync(full, 'utf8')
              const nAt = html.indexOf('const N=')
              const lAt = html.indexOf(', L=')
              if (nAt < 0 || lAt < 0) return reply(500, { error: 'starmap: 找不到 N/L 数组' })
              const nodes = JSON.parse(sliceArray(html, nAt + 'const N='.length))
              const links = JSON.parse(sliceArray(html, lAt + ', L='.length))
              starCache = { key, payload: { ok: true, file, nodes, links } }
            }
            return reply(200, starCache.payload)
          } catch (error) {
            if (error && error.code === 'ENOENT') return reply(200, { ok: false, reason: 'no-dir' })
            return reply(500, { error: String((error && error.message) || error) })
          }
        }
        case '/recall': {
          const query = url.searchParams.get('q') ?? ''
          const sessionId = url.searchParams.get('session') || undefined
          // A read endpoint must not rehearse memory (no stability/RIF side effects).
          const hits = service.recall(query, { k: 3, sessionId, reinforce: false })
          return reply(200, {
            query,
            memories: hits.map((hit) => ({
              summary: hit.episode.summary,
              at: hit.episode.at,
              probability: Number(hit.probability.toFixed(3)),
              retention: hit.parts.r ?? null,
            })),
          })
        }
        default:
          return reply(404, { error: 'unknown endpoint' })
      }
    } catch (error) {
      return reply(500, { error: error?.message ?? 'internal error' })
    }
  })

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      logger?.warn?.(`[cerebrum] api port ${port} is in use; brain UI will be unavailable (set config.api.port)`)
    } else {
      logger?.error?.('[cerebrum] api server failed:', error?.message ?? error)
    }
  })

  server.listen(port, '127.0.0.1', () => {
    logger?.log?.(`[cerebrum] brain api listening on http://127.0.0.1:${port}`)
  })
  // The dashboard is a leaf service: it must never keep the host process alive.
  if (typeof server.unref === 'function') server.unref()

  return {
    port,
    close() {
      server.close()
    },
  }
}
