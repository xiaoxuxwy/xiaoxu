// dsh-health —— 体检面板的宿主半侧
//
// 职责：
//   1. 注册工具 health_status（跑一次体检，返回结构化结果）
//   2. 挂 /api/dsh-health/status，给浏览器那半边的面板读
//
// 数据源就是 tools\health_check.py --json（2026-11-26 加的开关），不另起一套。

import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { workspaceRoot, resolvePython } from '../../../lib/shared/paths.js'
import { readAllowed, isMethod } from '../../../lib/shared/http-origin.js'

export const name = 'health'

// 要 tools 注册工具；webServer 用来挂面板的数据接口。
export const inject = ['tools', 'webServer']

const ROOT = workspaceRoot()
const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const CHECK_PY = process.env.XU_CORE_HEALTH_SCRIPT || path.join(PKG_ROOT, 'scripts', 'health_check.py')

export const HEALTH_ROUTE = '/api/dsh-health/status'

function quoteCmd(value) {
  return `"${String(value).replace(/"/g, '""')}"`
}

/** C30：execFile 在 Windows 上不能直接起 .cmd/.bat 包装器（Node 抛 EINVAL）。
 *  这里的参数全是固定开关和脚本路径；路径含 cmd 会展开/截断的字符就拒绝，不冒险拼命令行。 */
function buildInvocation(py, args) {
  if (/\.(cmd|bat)$/i.test(py)) {
    const parts = [py, ...args]
    if (parts.some((v) => /[%"!\r\n]/.test(String(v)))) return null
    const line = parts.map(quoteCmd).join(' ')
    return {
      file: process.env.ComSpec || 'cmd.exe',
      argv: ['/d', '/s', '/c', `"${line}"`],
      windowsVerbatimArguments: true,
    }
  }
  return { file: py, argv: args }
}

/** 跑一次体检，返回 {ok, rows, bad, warn, at} 或 {ok:false, error}。 */
function runCheck() {
  return new Promise((resolve) => {
    const inv = buildInvocation(resolvePython(), ['-B', '-X', 'utf8', CHECK_PY, '--json'])
    if (!inv) {
      resolve({ ok: false, error: 'Python 包装器/脚本路径含 cmd.exe 会展开或截断的字符' })
      return
    }
    execFile(
      inv.file,
      inv.argv,
      {
        timeout: 180000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
        ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, error: String((err && err.message) || err).slice(0, 300) })
          return
        }
        const out = String(stdout || '').trim()
        const line = out.split('\n').filter((l) => l.trim().startsWith('[')).pop() || out
        try {
          const rows = JSON.parse(line)
          const bad = rows.filter((r) => r.level === 'bad').length
          const warn = rows.filter((r) => r.level === 'warn').length
          resolve({ ok: true, rows, bad, warn, at: new Date().toISOString() })
        } catch (e) {
          resolve({ ok: false, error: '解析失败：' + String((e && e.message) || e) + ' | ' + out.slice(0, 120) })
        }
      },
    )
  })
}

// Phase 2.5: 路由每次 GET 都 spawn 一次 health_check.py（内含 mind.py 子进程，最长 180s）。
// 简单缓存 + 在途去重 + 并发上限 1：同一时刻只允许一个 runCheck 在跑；成功结果缓存 TTL（默认 25s）。
// 失败（ok:false）不缓存，下一次请求会重试；但并发期间仍共享同一个在途 Promise。
// XU_CORE_HEALTH_TTL_MS 可覆盖 TTL（测试用；0 = 不缓存）。
const CACHE_TTL_MS = (() => {
  const n = Number(process.env.XU_CORE_HEALTH_TTL_MS)
  return Number.isFinite(n) && n >= 0 ? n : 25_000
})()
let cache = null // { at:number, result:object } — 只在 result.ok 为 true 时写入
let inflight = null // Promise — 同一时刻只跑一个

function runCheckCached(fresh = false) {
  // fresh=true：用户手动「重新检查」时绕过 TTL 缓存（仍复用并发中的 inflight）
  if (!fresh && cache && Date.now() - cache.at < CACHE_TTL_MS) return Promise.resolve(cache.result)
  if (inflight) return inflight
  inflight = runCheck()
    .then((result) => {
      if (result && result.ok) cache = { at: Date.now(), result }
      return result
    })
    .finally(() => {
      inflight = null
    })
  return inflight
}

const tool = {
  name: 'health_status',
  description:
    '跑一次自动化体检，返回各项检查的结构化结果（ok / warn / bad 三级）。想确认备份、快照、凭据、时钟、延后清单这些还正常时调用。',
  parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
  output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: value.text }] },
  async execute() {
    const r = await runCheck()
    if (!r.ok) return { text: `体检跑不动：${r.error}`, ok: false }
    const mark = { ok: '✓', warn: '!', bad: '✗' }
    const lines = r.rows.map((x) => `${mark[x.level] || '?'} ${x.name} — ${x.detail}`)
    return { text: `${lines.join('\n')}\n\n${r.bad} 项严重 · ${r.warn} 项提醒`, ok: true }
  },
}

export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(tool), 'health:tool')

  const webServer = ctx.get('webServer')
  if (!webServer || typeof webServer.register !== 'function') return

  ctx.effect(() => {
    const dispose = webServer.register({
      kind: 'exact',
      path: HEALTH_ROUTE,
      handler: async (req, res) => {
        if (!isMethod(req, 'GET')) {
          res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
          return
        }
        if (!readAllowed(req)) {
          res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ ok: false, error: 'cross-origin rejected' }))
          return
        }
        const fresh = /[?&]fresh=1(?:&|$)/.test(String(req.url || ''))
        const result = await runCheckCached(fresh)
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(result))
      },
    })
    return () => {
      try {
        dispose()
      } catch {
        /* 已释放 */
      }
    }
  }, 'health: route')
}
