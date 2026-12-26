// dsh-xu-core — shared strict same-origin / loopback checks for webServer routes (Phase 2.5).
//
// 绑定现实：宿主 webServer 绑 loopback（带端口），可能是 http://127.0.0.1:<port>，也可能是 DSH Desktop
// 的 dsh-app://app/ 页面经主进程 forwardWebRequest 代理过来（匿名、同源）。
// 规则（全部 fail-closed，解析异常返回 false 不抛）：
//   · Host 必须是 loopback 字面量且**必须带端口**：127.0.0.1:<port> / localhost:<port> / [::1]:<port>
//     （1-65535）。无端口、别的域名/IP、IPv6 非 ::1 一律拒。将来若绑默认端口(80/443)需另改。
//   · Origin 存在时：scheme 必须为 http/https 且 new URL(origin).host === Host（字符串全等；绝不用 endsWith），
//     或者是 DSH Desktop 的 'dsh-app://app'（仅当 Host 已通过上面的 loopback 检查）。
//   · 读路由（GET）：允许无 Origin（地址栏导航 / 同源 GET 常常不带 Origin），但 Host 仍必须 loopback；
//     带了 Origin 就必须同源（带跨站 Origin 的读请求也拒，防 DNS rebinding 读数据）。
//   · 写路由（mutation）：Origin 存在时必须同源；Origin 缺失时只放行 DSH Desktop 代理请求——
//     判据：请求带 Desktop 私有凭证 cookie `dsh-desktop-session=<43 位 base64url>`。Desktop 主进程的
//     forwardWebRequest 会剥掉 Origin 并附上该 cookie；它只存在主进程↔Host 之间，不进浏览器 cookie jar。
//     普通浏览器裸 POST（无 Origin、无该 cookie）→ 仍拒。宿主 webServer 对插件路由另有 auth=required，
//     该 cookie 也会被 DSH 认证层校验。

export function loopbackHostOk(host) {
  if (typeof host !== 'string') return false
  const h = host.trim().toLowerCase()
  const m = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/.exec(h)
  if (!m) return false
  const port = Number(m[2])
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

function hostHeader(req) {
  try {
    return String((req && req.headers && req.headers.host) || '').trim().toLowerCase()
  } catch {
    return ''
  }
}

/** DSH Desktop private session credential (mirrors dsh-host-authentication-desktop's cookie format). */
export const DESKTOP_SESSION_COOKIE = 'dsh-desktop-session'

export function hasDesktopSessionCookie(req) {
  try {
    const raw = req && req.headers ? req.headers.cookie : undefined
    if (typeof raw !== 'string' || !raw) return false
    let found = 0
    let value = ''
    for (const part of raw.split(';')) {
      const equals = part.indexOf('=')
      if (equals < 0 || part.slice(0, equals).trim() !== DESKTOP_SESSION_COOKIE) continue
      found++
      value = part.slice(equals + 1).trim()
    }
    return found === 1 && /^[A-Za-z0-9_-]{43}$/u.test(value)
  } catch {
    return false
  }
}

/** origin header -> normalized host ("http://127.0.0.1:40319" -> "127.0.0.1:40319") or null. */
export function originHost(origin) {
  if (typeof origin !== 'string' || !origin) return null
  try {
    const u = new URL(origin)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    return String(u.host || '').toLowerCase() || null
  } catch {
    return null
  }
}

/**
 * @param {object} req IncomingMessage-like ({ headers: { host, origin } })
 * @param {{ allowMissingOrigin?: boolean }} [opts]
 */
export function sameOriginStrict(req, opts = {}) {
  try {
    const allowMissingOrigin = opts.allowMissingOrigin === true
    const host = hostHeader(req)
    if (!loopbackHostOk(host)) return false
    let origin
    try {
      origin = req && req.headers ? req.headers.origin : undefined
    } catch {
      return false
    }
    if (origin === undefined || origin === null || origin === '') {
      // Desktop's forwardWebRequest strips Origin and attaches its private session cookie.
      return allowMissingOrigin || hasDesktopSessionCookie(req)
    }
    // The Desktop renderer origin, when it reaches us un-proxied (Host is already verified loopback).
    if (origin === 'dsh-app://app') return true
    const oh = originHost(origin)
    return !!oh && oh === host
  } catch {
    return false
  }
}

/** GET/HEAD read route: loopback Host required; missing Origin OK; present Origin must be same-host. */
export function readAllowed(req) {
  return sameOriginStrict(req, { allowMissingOrigin: true })
}

/** Mutating route (POST etc.): loopback Host + Origin must be present and same-host. */
export function mutationAllowed(req) {
  return sameOriginStrict(req, { allowMissingOrigin: false })
}

export function methodOf(req) {
  try {
    return String((req && req.method) || '').toUpperCase()
  } catch {
    return ''
  }
}

export function isMethod(req, method) {
  return methodOf(req) === String(method || '').toUpperCase()
}
