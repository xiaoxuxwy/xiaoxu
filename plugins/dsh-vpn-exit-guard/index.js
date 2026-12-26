// dsh-vpn-exit-guard · Host half (v0.3)
// 通用版：状态与日志放在 ~/.dsh/vpn-guard；VPN 迹象/节点接口在启动时自动侦测
// （支持 Clash/mihomo/sing-box 的 Clash 兼容 API：命名管道、配置里的 external-controller、常见本地端口）。
// 设置页接口（同源，经 DSH webServer）：/api/dsh-vpn-exit-guard
//   GET  /                 → 状态 + 日志 + 可选项 + 自动侦测到的 VPN/节点
//   POST /settings         → { enabled?, intervalMinutes?, ssid?, mode?, exactIp? }
//   POST /check            → 立即体检（只看，不断网）
//   POST /switch-node      → { region, node } 切换并实测
//   POST /rearm            → 触发断网后，重新上岗
//   POST /detect           → 重新侦测 VPN 软件 / 节点接口
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import https from 'node:https'
import http from 'node:http'
import tls from 'node:tls'
import net from 'node:net'
import { execFile } from 'node:child_process'

export const name = 'vpn-guard'
export const inject = ['webServer']

const DATA_DIR = path.join(os.homedir(), '.dsh', 'vpn-guard')
const STATE_FILE = path.join(DATA_DIR, 'state.json')
const LOG_FILE = path.join(DATA_DIR, 'guard.log')
const ROUTE = '/api/dsh-vpn-exit-guard'
const IS_WIN = process.platform === 'win32'
const IS_MAC = process.platform === 'darwin'
const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')

const DEFAULT_REGION = 'HK'
const SUPPORTED_REGIONS = { HK: '香港', US: '美国', TW: '台湾', JP: '日本' }
const REGION_PATTERNS = [
  ['HK', /香港|Hong\s*Kong|\bHK\b/i],
  ['US', /美国|美國|United\s*States|\bUSA?\b|洛杉矶|洛杉磯|凤凰城|鳳凰城|圣何塞|紐約|纽约|西雅图|Seattle|Los\s*Angeles|Phoenix|San\s*Jose|New\s*York/i],
  ['TW', /台湾|台灣|Taiwan|\bTW\b|台北|臺北/i],
  ['JP', /日本|Japan|东京|東京|大阪|Tokyo|Osaka|\bJP\b/i],
]
const MODES = { region: '地区守卫（在该地区内即可）', node: '详细节点守卫（锁定所选节点）' }
const ATTEMPTS = 3
const RETRY_WAIT_MS = 12000
const MIN_INTERVAL = 1
const MAX_INTERVAL = 1440
const COMMON_PROXY_PORTS = [7897, 7890, 10809, 10808, 1080, 2080, 7899, 7891, 8889]
const VPN_PROC_RE = /^(verge-mihomo|mihomo|clash|clash-[a-z0-9-]+|clash for windows|v2ray|v2raya|v2rayn|xray|sing-box|nekoray|nekobox|hiddify|hiddify-core|ikuuu[a-z-]*|shadowsocks|ss-local|wireguard|openvpn|protonvpn|tun2socks|qv2ray|outline|cloudflared)$/i

const DEFAULTS = {
  enabled: false,
  intervalMinutes: 30,
  status: 'disarmed', // disarmed | armed | tripped
  ssid: '',
  mode: 'region', // region | node
  region: DEFAULT_REGION,
  node: null,
  exactIp: '',
  lastCheck: null,
  lastOk: null,
  lastResult: '',
  trippedAt: null,
  tripReason: null,
  cutOk: null,
  lastProbe: null,
}

let state = null
let timer = null
let timerDue = null
let busy = false
let provider = null // { transport: 'pipe'|'tcp', socketPath? , host?, port?, secret, label }
let providerInfo = null // { label, group, now, nodes, at }
let lastDetectTry = 0
let detecting = null

function stamp() {
  return new Date().toLocaleString('sv-SE').slice(0, 19)
}

function ensureLoaded() {
  if (state) return
  let loaded = null
  try { loaded = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8').replace(/^\uFEFF/, '')) } catch { /* first run */ }
  state = { ...DEFAULTS, ...(loaded && typeof loaded === 'object' ? loaded : {}) }
  const n = Number(state.intervalMinutes)
  state.intervalMinutes = Number.isInteger(n) && n >= MIN_INTERVAL && n <= MAX_INTERVAL ? n : DEFAULTS.intervalMinutes
  if (typeof state.ssid !== 'string') state.ssid = ''
  if (!SUPPORTED_REGIONS[state.region]) state.region = DEFAULT_REGION
  if (!MODES[state.mode]) state.mode = 'region'
  if (typeof state.exactIp !== 'string') state.exactIp = ''
  state.enabled = !!state.enabled
  if (!state.enabled) state.status = 'disarmed'
  else if (state.status !== 'tripped') state.status = 'armed'
}

function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    const tmp = STATE_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1), 'utf8')
    fs.renameSync(tmp, STATE_FILE)
  } catch { /* ignore */ }
}

function trimLog() {
  try {
    const st = fs.statSync(LOG_FILE)
    if (st.size <= 512 * 1024) return
    const lines = fs.readFileSync(LOG_FILE, 'utf8').split(/\r?\n/).filter(Boolean)
    fs.writeFileSync(LOG_FILE, lines.slice(-400).join('\n') + '\n', 'utf8')
  } catch { /* ignore */ }
}

function log(line) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.appendFileSync(LOG_FILE, stamp() + ' ' + line + '\n', 'utf8')
    trimLog()
  } catch { /* ignore */ }
}

function readLogs(n) {
  try {
    return fs.readFileSync(LOG_FILE, 'utf8').split(/\r?\n/).filter(Boolean).slice(-n)
  } catch { return [] }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

function run(cmd, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: String(stdout || '') })
      })
    } catch { resolve({ code: -1, stdout: '' }) }
  })
}

// ---------- Wi-Fi (Windows netsh; macOS networksetup; Linux nmcli) ----------
async function wifiState() {
  if (IS_WIN) {
    const r = await run('netsh', ['wlan', 'show', 'interfaces'], 10000)
    let ssid = null
    let link = ''
    for (const raw of r.stdout.split(/\r?\n/)) {
      const s = raw.trim()
      if (!s) continue
      const m = s.match(/^SSID\s*:\s*(.*)$/i)
      if (m) { ssid = m[1].trim(); continue }
      const st = s.match(/^(?:State|状态)\s*:\s*(.*)$/i)
      if (st) link = st[1].trim()
    }
    return { ssid: ssid || null, state: link }
  }
  if (IS_MAC) {
    const r = await run('networksetup', ['-getairportnetwork', 'en0'], 8000)
    const m = r.stdout.match(/Current Wi-Fi Network:\s*(.+)/)
    return { ssid: m ? m[1].trim() : null, state: m ? 'connected' : 'not connected' }
  }
  const r = await run('nmcli', ['-t', '-f', 'active,ssid', 'dev', 'wifi'], 8000)
  for (const ln of r.stdout.split(/\r?\n/)) {
    const m = ln.match(/^yes:(.*)$/)
    if (m) return { ssid: m[1].trim(), state: 'connected' }
  }
  return { ssid: null, state: 'disconnected' }
}

async function wifiOptions() {
  const out = []
  const push = (s) => { s = String(s || '').trim(); if (s && s.length <= 80 && !out.includes(s)) out.push(s) }
  if (state && state.ssid) push(state.ssid)
  const cur = await wifiState(); push(cur.ssid)
  if (IS_WIN) {
    const p = await run('netsh', ['wlan', 'show', 'profiles'], 8000)
    for (const raw of p.stdout.split(/\r?\n/)) {
      const m = raw.match(/^\s*(?:All User Profile|所有用户配置文件)\s*:\s*(.+?)\s*$/)
      if (m) push(m[1])
    }
    const n = await run('netsh', ['wlan', 'show', 'networks', 'mode=bssid'], 8000)
    for (const raw of n.stdout.split(/\r?\n/)) {
      const m = raw.match(/^\s*SSID\s+\d+\s*:\s*(.*)$/)
      if (m) push(m[1])
    }
  } else if (IS_MAC) {
    const p = await run('networksetup', ['-listpreferredwirelessnetworks', 'en0'], 8000)
    for (const ln of p.stdout.split(/\r?\n/).slice(1)) push(ln)
  } else {
    const p = await run('nmcli', ['-t', '-f', 'ssid', 'dev', 'wifi'], 8000)
    for (const ln of p.stdout.split(/\r?\n/)) push(ln)
  }
  return out
}

async function cutWifi(reason) {
  const parts = []
  if (IS_WIN) {
    if (state.ssid) {
      const m = await run('netsh', ['wlan', 'set', 'profileparameter', 'name=' + state.ssid, 'connectionmode=manual'], 15000)
      parts.push('set-manual rc=' + m.code)
    }
    const d = await run('netsh', ['wlan', 'disconnect'], 15000)
    parts.push('disconnect rc=' + d.code)
  } else if (IS_MAC) {
    const d = await run('networksetup', ['-setairportpower', 'en0', 'off'], 15000)
    parts.push('airport-off rc=' + d.code)
  } else {
    const d = await run('nmcli', ['radio', 'wifi', 'off'], 15000)
    parts.push('wifi-off rc=' + d.code)
  }
  await sleep(2000)
  const after = await wifiState()
  parts.push('after: ssid=' + (after.ssid || 'null') + ' state=' + after.state)
  const cutOk = !after.ssid || after.ssid !== state.ssid
  return { cutOk, parts }
}

// ---------- network helpers ----------
function portOpen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const s = net.connect({ host, port })
    let settled = false
    const finish = (ok) => { if (settled) return; settled = true; try { s.destroy() } catch {} resolve(ok) }
    s.setTimeout(2500, () => finish(false))
    s.on('connect', () => finish(true))
    s.on('error', () => finish(false))
  })
}

function httpsGetText(url, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let settled = false
    const done = (v) => { if (settled) return; settled = true; resolve(v) }
    try {
      const req = https.get(url, { headers: { 'user-agent': 'dsh-vpn-exit-guard/1.0', accept: 'application/json,text/plain,*/*' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume()
          httpsGetText(new URL(res.headers.location, url).toString(), timeoutMs).then(done)
          return
        }
        let data = ''
        res.setEncoding('utf8')
        res.on('data', (c) => { data += c; if (data.length > 100000) { try { req.destroy() } catch {} } })
        res.on('end', () => done({ ok: res.statusCode === 200, text: data, status: res.statusCode }))
      })
      req.setTimeout(timeoutMs, () => { try { req.destroy(new Error('timeout')) } catch {} })
      req.on('error', () => done({ ok: false, text: '', status: 0 }))
    } catch { done({ ok: false, text: '', status: 0 }) }
  })
}

// GET through a local HTTP proxy with CONNECT (works for proxy-only VPN clients without TUN)
function httpsViaProxy(proxy, targetUrl, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let u
    try { u = new URL(targetUrl) } catch { return resolve({ ok: false, text: '', status: 0 }) }
    let settled = false
    const done = (v) => { if (settled) return; settled = true; resolve(v) }
    let creq
    try {
      creq = http.request({ host: proxy.host, port: proxy.port, method: 'CONNECT', path: u.hostname + ':443', headers: { Host: u.hostname + ':443' }, timeout: 6000, agent: false })
    } catch { return done({ ok: false, text: '', status: 0 }) }
    creq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { try { socket.destroy() } catch {} ; return done({ ok: false, text: '', status: res.statusCode }) }
      let tlsSock
      try { tlsSock = tls.connect({ socket, servername: u.hostname }) } catch { return done({ ok: false, text: '', status: 0 }) }
      tlsSock.on('error', () => done({ ok: false, text: '', status: 0 }))
      tlsSock.setTimeout(timeoutMs, () => { try { tlsSock.destroy() } catch {} ; done({ ok: false, text: '', status: 0 }) })
      const req = https.request({
        host: u.hostname, path: u.pathname + (u.search || ''), method: 'GET', agent: false,
        createConnection: () => tlsSock,
        headers: { Host: u.hostname, 'user-agent': 'dsh-vpn-exit-guard/1.0', accept: 'application/json,text/plain,*/*' },
      }, (r) => {
        let data = ''
        r.setEncoding('utf8')
        r.on('data', (c) => { data += c })
        r.on('end', () => done({ ok: r.statusCode === 200, text: data, status: r.statusCode }))
      })
      req.setTimeout(timeoutMs, () => { try { req.destroy() } catch {} ; done({ ok: false, text: '', status: 0 }) })
      req.on('error', () => done({ ok: false, text: '', status: 0 }))
      req.end()
    })
    creq.on('timeout', () => { try { creq.destroy() } catch {} ; done({ ok: false, text: '', status: 0 }) })
    creq.on('error', () => done({ ok: false, text: '', status: 0 }))
    creq.end()
  })
}

async function detectProxy() {
  // env first
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy']) {
    const v = process.env[k]
    if (!v) continue
    try {
      const u = new URL(v.includes('://') ? v : 'http://' + v)
      if (u.hostname && u.port) return { host: u.hostname === '0.0.0.0' ? '127.0.0.1' : u.hostname, port: Number(u.port), source: k }
    } catch { /* next */ }
  }
  if (IS_WIN) {
    try {
      const r = await run('powershell', ['-NoProfile', '-Command', "$p=Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'; if($p.ProxyEnable -eq 1){ Write-Output ('1|'+$p.ProxyServer) } else { Write-Output '0|' }"], 10000)
      const out = r.stdout.trim()
      if (out.startsWith('1|')) {
        const server = out.slice(2).trim()
        if (server) {
          // forms: host:port, or http=host:port;https=host:port
          const m = server.match(/(?:^|[=;\s])(?:https?=)?([^=;\s:]+):(\d+)/)
          if (m) return { host: m[1] === '0.0.0.0' ? '127.0.0.1' : m[1], port: Number(m[2]), source: 'system-proxy' }
        }
      }
    } catch { /* fall through */ }
  }
  for (const port of COMMON_PROXY_PORTS) {
    if (await portOpen(port)) return { host: '127.0.0.1', port, source: 'common-port' }
  }
  return null
}

async function curlText(proxy, url, timeoutMs = 12000) {
  const secs = Math.max(3, Math.ceil(timeoutMs / 1000))
  const args = ['-s', '--max-time', String(secs), '--connect-timeout', '6']
  if (proxy) args.push('-x', 'http://' + proxy.host + ':' + proxy.port)
  args.push(url)
  const r = await run('curl', args, timeoutMs + 4000)
  return { ok: r.code === 0 && r.stdout.length > 0, text: r.stdout, status: r.code === 0 ? 200 : 0 }
}

async function getUrlText(url, proxy, timeoutMs = 12000) {
  if (proxy) {
    const pr = await curlText(proxy, url, timeoutMs)
    if (pr.ok) return pr
  }
  return httpsGetText(url, timeoutMs)
}

async function getEgress(proxy) {
  // ipinfo and cloudflare in parallel; curl via local proxy when available (also works when system proxy is on
  // but TUN is off), direct node https as fallback.
  const [a, b] = await Promise.all([
    getUrlText('https://ipinfo.io/json', proxy, 18000),
    getUrlText('https://www.cloudflare.com/cdn-cgi/trace', proxy, 18000),
  ])
  if (a.ok) {
    try {
      const j = JSON.parse(a.text)
      if (j && j.country) return { loc: String(j.country).toUpperCase(), ip: String(j.ip || ''), city: String(j.city || ''), via: proxy ? 'proxy' : 'direct' }
    } catch { /* next */ }
  }
  if (b.ok) {
    let loc = ''
    let ip = ''
    for (const ln of b.text.split(/\r?\n/)) {
      if (ln.startsWith('loc=')) loc = ln.slice(4).trim()
      else if (ln.startsWith('ip=')) ip = ln.slice(3).trim()
    }
    if (loc) return { loc: loc.toUpperCase(), ip, city: '', via: proxy ? 'proxy' : 'direct' }
  }
  const c = await getUrlText('https://api.country.is/', proxy, 12000)
  if (c.ok) {
    try {
      const j = JSON.parse(c.text)
      if (j && j.country) return { loc: String(j.country).toUpperCase(), ip: String(j.ip || ''), city: '', via: proxy ? 'proxy' : 'direct' }
    } catch { /* none */ }
  }
  return null
}

// ---------- generic VPN signs (clients / local proxy port / TUN) ----------
async function vpnClients() {
  const out = []
  const push = (n) => { n = String(n || '').trim().toLowerCase().replace(/\.exe$/i, ''); if (n === 'clash-verge-service' || n === 'ikuuuvpnhelperservice') return; if (n && VPN_PROC_RE.test(n) && !out.includes(n)) out.push(n) }
  if (IS_WIN) {
    const r = await run('tasklist', ['/FO', 'CSV', '/NH'], 10000)
    for (const ln of r.stdout.split(/\r?\n/)) {
      const m = ln.match(/^"([^"]+)"/)
      if (m) push(m[1])
    }
  } else {
    const r = await run('ps', ['-Ao', 'comm='], 8000)
    for (const ln of r.stdout.split(/\r?\n/)) push(path.basename(ln.trim()))
  }
  return out
}

async function tunAdapter() {
  try {
    if (IS_WIN) {
      const r = await run('powershell', ['-NoProfile', '-Command', "Get-NetAdapter | Where-Object {$_.Status -eq 'Up'} | ForEach-Object { $_.Name + '=' + $_.InterfaceDescription }"], 12000)
      for (const ln of r.stdout.split(/\r?\n/)) {
        if (/TAP|TUN|WireGuard|wintun|Meta|Clash|sing-box|v2ray|VPN|Netch|Proton|WARP|Tailscale/i.test(ln)) return ln.trim()
      }
      return null
    }
    const r = await run(IS_MAC ? 'ifconfig' : 'ip', IS_MAC ? [] : ['link'], 6000)
    for (const ln of r.stdout.split(/\r?\n/)) {
      if (/^utun\d*:|^tun\d*:|^wg\d*:|wireguard|tun\b/i.test(ln)) return ln.trim().slice(0, 60)
    }
  } catch { /* none */ }
  return null
}

async function vpnSigns() {
  const [clients, proxy, tun] = await Promise.all([vpnClients(), detectProxy(), tunAdapter()])
  return { clients, proxy, tun, ok: clients.length > 0 || !!proxy || !!tun }
}

// ---------- installed VPN software (Windows uninstall registry; read-only) ----------
const VPN_INSTALL_RE = /vpn|clash|mihomo|v2ray|xray|sing-?box|nekoray|nekobox|hiddify|shadowsocks|wireguard|openvpn|proton|nord|surfshark|expressvpn|tailscale|zerotier|outline|\bwarp\b|tunnelbear|ikuuu|letsvpn|astrill|ivacy|快连|旋风|小火箭|老王|蚂蚁/i
let installedCache = null
let installedAt = 0

function installedRunning(name, clients) {
  const key = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!key) return false
  return (clients || []).some((c) => {
    const cc = String(c || '').toLowerCase().replace(/[^a-z0-9]/g, '')
    return cc && (cc.includes(key) || key.includes(cc) || (key === 'ikuuuvpn' && cc.startsWith('ikuuuvpn')))
  })
}

async function installedVpns(force = false, clients = []) {
  if (!IS_WIN) return []
  if (force || !installedCache || Date.now() - installedAt > 5 * 60 * 1000) {
    const ps = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; [Console]::InputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; $p=@('HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'); Get-ItemProperty $p -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName } | Select-Object DisplayName,DisplayVersion | ConvertTo-Json -Compress"
    const r = await run('powershell', ['-NoProfile', '-Command', ps], 15000)
    const out = []
    const seen = new Set()
    try {
      let arr = JSON.parse(r.stdout.trim() || '[]')
      if (!Array.isArray(arr)) arr = [arr]
      for (const it of arr) {
        const raw = String((it && it.DisplayName) || '').trim()
        if (!raw || !VPN_INSTALL_RE.test(raw)) continue
        const name = raw.replace(/\s*版本\s*[0-9][0-9.+\-]*\s*$/i, '').replace(/\s+version\s+[0-9][0-9.+\-]*\s*$/i, '').trim() || raw
        const k = name.toLowerCase()
        if (seen.has(k)) continue
        seen.add(k)
        out.push({ name, version: String((it && it.DisplayVersion) || '').trim() })
      }
    } catch { /* keep empty */ }
    installedCache = out
    installedAt = Date.now()
  }
  return installedCache.map((x) => ({ ...x, running: installedRunning(x.name, clients) }))
}

// ---------- VPN software / node API auto-detection ----------
function appConfigDirs() {
  const dirs = new Set()
  const cands = [
    path.join(APPDATA, 'io.github.clash-verge-rev.clash-verge-rev'),
    path.join(APPDATA, 'clash-verge'),
    path.join(APPDATA, 'clash-verge-rev'),
    path.join(APPDATA, 'clash-nyanpasu'),
    path.join(APPDATA, 'Clash for Windows'),
    path.join(APPDATA, 'clash'),
    path.join(APPDATA, 'sing-box'),
    path.join(LOCALAPPDATA, 'sing-box'),
    path.join(os.homedir(), '.config', 'clash'),
    path.join(os.homedir(), '.config', 'mihomo'),
    path.join(os.homedir(), '.config', 'clash-verge'),
    path.join(os.homedir(), '.config', 'clash-verge-rev'),
    path.join(os.homedir(), '.config', 'sing-box'),
  ]
  for (const d of cands) dirs.add(d)
  for (const base of [APPDATA, LOCALAPPDATA, path.join(os.homedir(), '.config')]) {
    try {
      for (const e of fs.readdirSync(base, { withFileTypes: true })) {
        if (e.isDirectory() && /clash|mihomo|verge|sing-?box|nyanpasu|nekoray|hiddify/i.test(e.name)) dirs.add(path.join(base, e.name))
      }
    } catch { /* ignore */ }
  }
  return [...dirs]
}

function normalizeCtrl(value) {
  let v = String(value || '').trim().replace(/^['"]|['"]$/g, '')
  if (!v || v === '""') return null
  v = v.replace(/^https?:\/\//i, '')
  const m = v.match(/^(\[?[0-9a-fA-F:.]+\]?|localhost)?:(\d+)$/)
  if (!m) return null
  let host = (m[1] || '127.0.0.1').replace(/^\[|\]$/g, '')
  if (host === '0.0.0.0' || host === '::' || host === 'localhost') host = '127.0.0.1'
  return { host, port: Number(m[2]) }
}

function collectProviderCandidates() {
  const out = []
  const seen = new Set()
  const add = (c) => {
    const k = c.transport + '|' + (c.socketPath || c.host + ':' + c.port) + '|' + (c.secret || '')
    if (!seen.has(k)) { seen.add(k); out.push(c) }
  }
  const secrets = []
  const addSecret = (s) => { s = String(s || '').trim(); if (s && !secrets.includes(s)) secrets.push(s) }

  for (const dir of appConfigDirs()) {
    let files = []
    try { files = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const f of files) {
      if (!f.isFile() || !/\.(ya?ml|json)$/i.test(f.name)) continue
      const full = path.join(dir, f.name)
      let st
      try { st = fs.statSync(full) } catch { continue }
      if (st.size > 3 * 1024 * 1024) continue
      let txt = ''
      try { txt = fs.readFileSync(full, 'utf8') } catch { continue }
      const mSec = txt.match(/^secret:\s*['"]?([^\s'"#]*)/m) || txt.match(/"secret"\s*:\s*"([^"]*)"/)
      if (mSec) addSecret(mSec[1])
      const mPipe = txt.match(/^external-controller-pipe:\s*['"]?([^\s'"#]+)/m)
      if (mPipe) add({ transport: 'pipe', socketPath: mPipe[1].trim(), secret: mSec ? mSec[1] : '', label: '命名管道 · ' + f.name })
      for (const mm of txt.matchAll(/^external-controller:\s*['"]?([^\s'"#]*)/gm)) {
        const c = normalizeCtrl(mm[1])
        if (c) add({ transport: 'tcp', host: c.host, port: c.port, secret: mSec ? mSec[1] : '', label: 'HTTP ' + c.host + ':' + c.port + ' · ' + f.name })
      }
      for (const mm of txt.matchAll(/"external_controller"\s*:\s*"([^"]+)"/g)) {
        const c = normalizeCtrl(mm[1])
        if (c) add({ transport: 'tcp', host: c.host, port: c.port, secret: mSec ? mSec[1] : '', label: 'HTTP ' + c.host + ':' + c.port + ' · ' + f.name })
      }
    }
  }

  // live named pipes (Clash Verge / mihomo / nyanpasu / etc.)
  if (IS_WIN) {
    try {
      const pipes = fs.readdirSync('\\\\.\\pipe\\').filter((n) => /mihomo|clash|verge|sing-box|nyanpasu|nekoray|hiddify/i.test(n))
      for (const p of pipes) {
        for (const sec of secrets.length ? secrets : ['']) {
          add({ transport: 'pipe', socketPath: '\\\\.\\pipe\\' + p, secret: sec, label: '命名管道 · ' + p.replace(/^(verge-mihomo|mihomo|clash)-/, '$1…') })
        }
      }
    } catch { /* ignore */ }
  } else {
    for (const p of ['/tmp/verge-mihomo.sock', '/tmp/mihomo.sock', '/var/run/mihomo.sock']) {
      if (fs.existsSync(p)) add({ transport: 'pipe', socketPath: p, secret: secrets[0] || '', label: 'socket · ' + p })
    }
  }

  // common local API ports
  const ports = new Set([9090, 9097, 9099, 9091, 20123, 9095, 9096, 6170])
  for (const p of ports) {
    add({ transport: 'tcp', host: '127.0.0.1', port: p, secret: '', label: 'HTTP 127.0.0.1:' + p })
    if (secrets.length) add({ transport: 'tcp', host: '127.0.0.1', port: p, secret: secrets[0], label: 'HTTP 127.0.0.1:' + p })
  }
  return out
}

function rawHttp(prov, method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : ''
    const headers = {
      Host: 'localhost', accept: 'application/json', Authorization: 'Bearer ' + (prov.secret || ''),
      ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
    }
    const opts = prov.transport === 'pipe'
      ? { socketPath: prov.socketPath, path: apiPath, method, headers }
      : { host: prov.host || '127.0.0.1', port: prov.port, path: apiPath, method, headers }
    let req
    try { req = http.request(opts, (res) => {
      let d = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { d += c })
      res.on('end', () => resolve({ status: res.statusCode, text: d }))
    }) } catch (e) { return reject(e) }
    req.setTimeout(6000, () => { try { req.destroy(new Error('timeout')) } catch {} })
    req.on('error', (e) => reject(e))
    if (body) req.write(payload)
    req.end()
  })
}

function regionOfNode(name) {
  for (const [code, re] of REGION_PATTERNS) if (re.test(String(name || ''))) return code
  return null
}

function parseProxies(json) {
  const proxies = (json && json.proxies) || {}
  let group = null
  for (const [name, p] of Object.entries(proxies)) {
    if (name === 'GLOBAL' || !p || !Array.isArray(p.all)) continue
    const tp = String(p.type || '').toLowerCase()
    if (tp !== 'selector' && tp !== 'select') continue
    const all = p.all.map(String)
    const hasRegionNode = all.some((n) => regionOfNode(n) !== null)
    if (hasRegionNode) { group = { name, now: p.now || '', all }; break }
  }
  if (!group) return null
  const nodes = { HK: [], US: [], TW: [], JP: [] }
  for (const n of group.all) {
    const c = regionOfNode(n)
    if (c) nodes[c].push(n)
  }
  return { group: group.name, now: group.now, nodes }
}

async function detectProvider(force = false) {
  if (detecting) return detecting
  if (!force && Date.now() - lastDetectTry < 15000) return providerInfo
  lastDetectTry = Date.now()
  detecting = (async () => {
    try {
      const cands = collectProviderCandidates()
      for (const c of cands) {
        let r
        try { r = await rawHttp(c, 'GET', '/proxies') } catch { continue }
        if (r.status !== 200) continue
        let g
        try { g = parseProxies(JSON.parse(r.text)) } catch { continue }
        if (!g) continue
        provider = c
        providerInfo = { label: c.label, transport: c.transport, group: g.group, now: g.now, nodes: g.nodes, at: stamp() }
        log('PROVIDER detected ' + c.label + ' group=' + g.group)
        return providerInfo
      }
      provider = null
      providerInfo = null
      return null
    } finally { detecting = null }
  })()
  return detecting
}

async function getClashState() {
  try {
    if (!provider) {
      const p = await detectProvider(false)
      if (!p) return { ok: false, error: '没侦测到兼容的节点接口（Clash/mihomo/sing-box API）' }
    }
    let r
    try { r = await rawHttp(provider, 'GET', '/proxies') } catch { r = { status: 0, text: '' } }
    if (r.status !== 200) {
      provider = null
      const p = await detectProvider(true)
      if (!p) return { ok: false, error: '节点接口无响应' }
      r = await rawHttp(provider, 'GET', '/proxies')
    }
    const g = parseProxies(JSON.parse(r.text))
    if (!g) return { ok: false, error: 'VPN 软件里没找到可切换的节点分组' }
    providerInfo = { label: provider.label, transport: provider.transport, group: g.group, now: g.now, nodes: g.nodes, at: stamp() }
    return { ok: true, group: g.group, now: g.now, nodes: g.nodes, provider: provider.label }
  } catch (e) {
    provider = null
    return { ok: false, error: String((e && e.message) || e) }
  }
}

async function switchNode(region, node) {
  if (!SUPPORTED_REGIONS[region]) throw new Error('地区只能是 HK / US / TW / JP')
  if (!node || typeof node !== 'string') throw new Error('要先选一个节点')
  const cs = await getClashState()
  if (!cs.ok) throw new Error(cs.error || '读不到 VPN 节点列表')
  if (!cs.nodes[region] || !cs.nodes[region].includes(node)) throw new Error('节点「' + node + '」不属于所选地区')
  const old = cs.now
  const grp = encodeURIComponent(cs.group)
  const pr = await rawHttp(provider, 'PUT', '/proxies/' + grp, { name: node })
  if (pr.status < 200 || pr.status >= 300) throw new Error('切换节点失败：HTTP ' + pr.status + ' ' + String(pr.text || '').slice(0, 120))
  let eg = null
  let px = null
  try { px = await detectProxy() } catch { /* ignore */ }
  for (let i = 0; i < 3; i++) {
    await sleep(1500)
    eg = await getEgress(px)
    if (eg && eg.loc === region) break
  }
  if (eg && eg.loc === region) {
    state.region = region
    state.node = node
    let clearedIp = ''
    if (state.exactIp && eg.ip && state.exactIp !== eg.ip) { clearedIp = state.exactIp; state.exactIp = '' }
    state.lastProbe = { at: stamp(), ok: true, facts: ['loc=' + eg.loc, ...(eg.ip ? ['ip=' + eg.ip] : []), 'node=' + node], reasons: [] }
    saveState()
    log('NODE switch ok provider=' + provider.label + ' group=' + cs.group + ' node=' + node + ' region=' + region + ' ip=' + (eg.ip || '') + (clearedIp ? ' clearedExactIp=' + clearedIp : ''))
    return { switched: true, node, region, ip: eg.ip || '', clearedIp }
  }
  let reverted = false
  if (old && old !== node) {
    try {
      const rb = await rawHttp(provider, 'PUT', '/proxies/' + grp, { name: old })
      reverted = rb.status >= 200 && rb.status < 300
    } catch { /* ignore */ }
  }
  const got = eg && eg.loc ? eg.loc : '检测不到'
  log('NODE switch mismatch node=' + node + ' want=' + region + ' got=' + got + ' reverted=' + reverted)
  throw new Error('已把节点切到「' + node + '」，但实测出口是 ' + got + '（期望 ' + region + '）' + (reverted ? '；已切回「' + old + '」' : ''))
}

async function getAvailable() {
  const [wifiList, cs, curWifi, signs] = await Promise.all([wifiOptions(), getClashState(), wifiState(), vpnSigns()])
  const installed = await installedVpns(false, signs.clients)
  return {
    wifi: wifiList,
    currentSsid: curWifi.ssid || '',
    clash: cs.ok ? { ok: true, group: cs.group, now: cs.now, nodes: cs.nodes, provider: cs.provider } : { ok: false, error: cs.error || '读不到 VPN 节点接口' },
    vpn: { clients: signs.clients, proxy: signs.proxy, tun: signs.tun },
    installed,
  }
}

async function probeOnce() {
  const facts = []
  const reasons = []
  const signs = await vpnSigns()
  if (signs.clients.length) facts.push('vpn=' + signs.clients.slice(0, 3).join('+'))
  if (signs.proxy) facts.push('proxy=' + signs.proxy.host + ':' + signs.proxy.port)
  if (signs.tun) facts.push('tun=Up')
  if (!signs.ok) reasons.push('no-vpn-sign')

  const eg = await getEgress(signs.proxy)
  if (eg) {
    facts.push('loc=' + eg.loc)
    if (eg.ip) facts.push('ip=' + eg.ip)
    if (eg.loc !== state.region) reasons.push('loc-not-' + state.region + '(got ' + eg.loc + ')')
    if (state.exactIp && eg.ip !== state.exactIp) reasons.push('ip-mismatch(got ' + eg.ip + ', want ' + state.exactIp + ')')
  } else {
    reasons.push('egress-check-failed')
  }

  if (state.mode === 'node') {
    const cs = await getClashState()
    if (!cs.ok) reasons.push('provider-unavailable')
    else {
      facts.push('node=' + cs.now)
      if (!state.node) reasons.push('no-node-selected')
      else if (cs.now !== state.node) reasons.push('node-mismatch(got ' + cs.now + ', want ' + state.node + ')')
    }
  }
  return { ok: reasons.length === 0, facts, reasons }
}

function clearTimer() {
  if (timer) { try { clearTimeout(timer) } catch {} timer = null }
  timerDue = null
}

function schedule(ms) {
  clearTimer()
  if (!state.enabled || state.status !== 'armed') return
  timerDue = new Date(Date.now() + ms).toLocaleString('sv-SE').slice(0, 19)
  timer = setTimeout(() => { timer = null; timerDue = null; runGuardCycle() }, ms)
  if (timer.unref) timer.unref()
}

let cycling = false
async function runGuardCycle() {
  if (cycling) return
  if (!state.enabled || state.status !== 'armed') return
  cycling = true
  busy = true
  try {
    const w = await wifiState()
    state.lastCheck = stamp()
    if (!state.ssid || w.ssid !== state.ssid) {
      state.lastResult = 'skip: 不在 ' + (state.ssid || '（未选 Wi-Fi）') + ' (ssid=' + (w.ssid || '') + ')'
      saveState()
      return
    }
    let ok = false
    let finalReasons = []
    for (let i = 0; i < ATTEMPTS; i++) {
      const p = await probeOnce()
      if (p.ok) {
        ok = true
        state.lastOk = stamp()
        state.lastResult = 'ok ' + p.facts.join(' ')
        saveState()
        log('OK ' + p.facts.join(' '))
        break
      }
      finalReasons = p.reasons
      if (i < ATTEMPTS - 1) await sleep(RETRY_WAIT_MS)
    }
    if (!ok) {
      const reason = finalReasons.join(',') || 'unknown'
      log('DOWN after ' + ATTEMPTS + ' attempts: ' + reason + ' -> cutting wifi')
      const { cutOk, parts } = await cutWifi(reason)
      state.status = 'tripped'
      state.trippedAt = stamp()
      state.tripReason = reason
      state.cutOk = cutOk
      state.lastResult = 'tripped: ' + reason
      saveState()
      log('TRIPPED cut_ok=' + cutOk + ' ' + parts.join(' | '))
      timerDue = null
    }
  } catch (e) {
    log('ERROR ' + ((e && e.message) || e))
  } finally {
    busy = false
    cycling = false
    if (state.enabled && state.status === 'armed' && !timer) schedule(state.intervalMinutes * 60000)
  }
}

async function snapshot() {
  const avail = await getAvailable()
  return {
    ok: true,
    state: { ...state, busy, nextCheckAt: timerDue },
    config: { regions: SUPPORTED_REGIONS, modes: MODES, attempts: ATTEMPTS, dataDir: DATA_DIR },
    logs: readLogs(30),
    available: avail,
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    let tooBig = false
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 20000) { tooBig = true; try { req.destroy() } catch {} } })
    req.on('end', () => {
      if (tooBig) return reject(new Error('body too large'))
      if (!raw.trim()) return resolve({})
      try { resolve(JSON.parse(raw)) } catch { reject(new Error('invalid json')) }
    })
    req.on('error', reject)
  })
}

function applySettings(body) {
  const b = body && typeof body === 'object' ? body : {}
  if (typeof b.ssid !== 'undefined' && b.ssid !== null) {
    const s = String(b.ssid).trim()
    if (!s || s.length > 64) throw new Error('Wi-Fi 名称要写 1–64 个字符')
    state.ssid = s
  }
  if (typeof b.mode !== 'undefined' && b.mode !== null) {
    if (!MODES[b.mode]) throw new Error('守卫方式只能是 region 或 node')
    state.mode = b.mode
  }
  if (typeof b.exactIp !== 'undefined' && b.exactIp !== null) {
    const ip = String(b.exactIp).trim()
    if (ip && (ip.length > 45 || !/^[0-9a-fA-F:.]+$/.test(ip))) throw new Error('精确出口 IP 格式不对（IPv4 或 IPv6）')
    state.exactIp = ip
  }
  if (typeof b.intervalMinutes !== 'undefined' && b.intervalMinutes !== null) {
    const n = Number(b.intervalMinutes)
    if (!Number.isInteger(n) || n < MIN_INTERVAL || n > MAX_INTERVAL) throw new Error('巡逻间隔必须是 ' + MIN_INTERVAL + '–' + MAX_INTERVAL + ' 的整数（分钟）')
    state.intervalMinutes = n
  }
  if (typeof b.enabled === 'boolean') {
    if (b.enabled) {
      state.enabled = true
      state.status = 'armed'
      clearTimer()
      schedule(state.intervalMinutes * 60000)
    } else {
      state.enabled = false
      state.status = 'disarmed'
      clearTimer()
    }
  } else if (state.enabled && state.status === 'armed') {
    clearTimer()
    schedule(state.intervalMinutes * 60000)
  }
  saveState()
  log('SETTINGS enabled=' + state.enabled + ' interval=' + state.intervalMinutes + ' status=' + state.status + ' ssid=' + state.ssid + ' mode=' + state.mode + ' region=' + state.region + ' exactIp=' + (state.exactIp || '-'))
}

function sameOriginRequest(req) {
  const origin = String((req.headers && req.headers.origin) || '')
  if (!origin) return true
  try { return new URL(origin).host === String((req.headers && req.headers.host) || '') } catch { return false }
}

function replyJson(res, status, body) {
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  } catch { /* connection closed */ }
}

async function handle(req, res) {
  if (!sameOriginRequest(req)) return replyJson(res, 403, { ok: false, error: 'forbidden' })
  let u
  try { u = new URL(req.url || '/', 'http://127.0.0.1') } catch { return replyJson(res, 400, { ok: false, error: 'bad url' }) }
  const method = String(req.method || 'GET').toUpperCase()
  try {
    if (method === 'GET' && u.pathname === ROUTE) return replyJson(res, 200, await snapshot())
    if (method === 'POST' && u.pathname === ROUTE + '/settings') {
      const body = await readJsonBody(req)
      applySettings(body)
      return replyJson(res, 200, await snapshot())
    }
    if (method === 'POST' && u.pathname === ROUTE + '/check') {
      const w = await wifiState()
      let p
      if (!state.ssid || w.ssid !== state.ssid) {
        p = { ok: false, skipped: true, facts: [], reasons: ['not-on-' + (state.ssid || '（未选 Wi-Fi）') + ' (ssid=' + (w.ssid || '') + ')'] }
      } else {
        p = await probeOnce()
      }
      state.lastProbe = { at: stamp(), ...p }
      saveState()
      log('PROBE ' + (p.ok ? 'OK ' + p.facts.join(' ') : 'FAIL ' + p.reasons.join(',')))
      return replyJson(res, 200, await snapshot())
    }
    if (method === 'POST' && u.pathname === ROUTE + '/switch-node') {
      const body = await readJsonBody(req)
      await switchNode(String((body && body.region) || ''), String((body && body.node) || ''))
      return replyJson(res, 200, await snapshot())
    }
    if (method === 'POST' && u.pathname === ROUTE + '/rearm') {
      const b = await readJsonBody(req)
      if (state.enabled || state.status === 'tripped' || (b && b.force)) {
        state.enabled = true
        state.status = 'armed'
        clearTimer()
        schedule(state.intervalMinutes * 60000)
        saveState()
        log('REARM enabled=true interval=' + state.intervalMinutes)
      }
      return replyJson(res, 200, await snapshot())
    }
    if (method === 'POST' && u.pathname === ROUTE + '/detect') {
      const p = await detectProvider(true)
      await installedVpns(true, await vpnClients())
      if (p) log('MANUAL DETECT ok ' + p.label + ' group=' + p.group)
      return replyJson(res, 200, await snapshot())
    }
    return replyJson(res, 404, { ok: false, error: 'not found' })
  } catch (e) {
    return replyJson(res, 400, { ok: false, error: String((e && e.message) || e) })
  }
}

export function apply(ctx) {
  ensureLoaded()
  try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch { /* ignore */ }
  const webServer = ctx.webServer || (typeof ctx.get === 'function' ? ctx.get('webServer') : undefined)
  ctx.effect(() => {
    let disposed = false
    let dispose
    try {
      dispose = webServer.register({ kind: 'prefix', path: ROUTE, handler: handle })
    } catch (e) {
      log('REGISTER-ERROR ' + ((e && e.message) || e))
    }
    // startup auto-detection of the VPN software / node API (non-blocking)
    detectProvider(true).then((p) => { if (!disposed && !p) log('PROVIDER none found at startup') }).catch(() => {})
    vpnClients().then((cl) => installedVpns(true, cl)).then((list) => {
      if (!disposed) log('INSTALLED ' + (list.map((x) => x.name + (x.version ? ' ' + x.version : '') + (x.running ? '(running)' : '(not running)')).join(', ') || 'none detected'))
    }).catch(() => {})
    if (state.enabled && state.status === 'armed' && !timer) schedule(state.intervalMinutes * 60000)
    return () => {
      disposed = true
      clearTimer()
      try { if (typeof dispose === 'function') dispose() } catch { /* ignore */ }
    }
  })
}
