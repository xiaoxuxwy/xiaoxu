// dsh-xu-core — root host row (`xu-core`).
//
// Phase 1a responsibilities:
//   - be the one active row whose bare package name carries the package-level
//     `dsh.client` (the merged "XU Core" panel), discovered by dsh-client-modules;
//   - expose GET /api/xu-core/config so the browser half learns which loopback
//     ports the cerebrum API may use. In sandbox the env sets
//     XU_CORE_API_PORTS="none" -> [], so the merged panel NEVER scans the real
//     18734..18743 range. Env unset -> legacy range [18734..18743].
export const name = 'xu-core'

export const inject = ['webServer']

import { readFileSync } from 'node:fs'
import { isMethod, readAllowed } from './shared/http-origin.js'
const PKG_VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0' } catch { return '0.0.0' }
})()

function cerebrumPorts() {
  const raw = process.env.XU_CORE_API_PORTS
  if (raw === undefined) return Array.from({ length: 10 }, (_, i) => 18734 + i)
  const s = String(raw).trim()
  if (!s || s.toLowerCase() === 'none') return []
  return s.split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0 && n < 65536)
}

export function apply(ctx) {
  const webServer = ctx.get?.('webServer') ?? ctx.webServer
  if (!webServer || typeof webServer.register !== 'function') return
  ctx.effect(() => {
    const dispose = webServer.register({
      kind: 'exact',
      path: '/api/xu-core/config',
      handler: async (req, res) => {
        try {
          if (!isMethod(req, 'GET')) {
            res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: 'GET' })
            res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
            return
          }
          if (!readAllowed(req)) {
            res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, error: 'forbidden' }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ name: 'dsh-xu-core', version: PKG_VERSION, cerebrumApiPorts: cerebrumPorts() }))
        } catch (e) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: String(e?.message ?? e) }))
        }
      },
    })
    return () => { try { dispose() } catch {} }
  }, 'xu-core:config-route')
}
