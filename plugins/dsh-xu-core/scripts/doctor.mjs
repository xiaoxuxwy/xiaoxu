#!/usr/bin/env node
// dsh-xu-core — doctor.mjs (Phase 1b)
//
// Read-only health check for the dsh-xu-core package and its data root.
//   - node built-ins only (node:fs, node:path, node:os, node:url, node:crypto; global fetch)
//   - never writes a file, never mutates config, never spawns a child process, never prints tokens
//
// Usage:
//   ELECTRON_RUN_AS_NODE=1 node scripts/doctor.mjs --home <root> --dsh-home <DSH_HOME> \
//     [--json] [--web-url <baseUrl>] [--cerebrum-api <baseUrl>] [--dsh-version <v>] [--package-json <path>]
//
// Exit codes: 0 = no fail (warn / skip are not failures) · 1 = at least one fail · 2 = usage / environment error

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(HERE, '..')

const PKG_NAME = 'dsh-xu-core'
const ROOT_ROW = { id: 'xu-core', name: 'dsh-xu-core' }
const ACTIVE_ROWS = ['cerebrum', 'ctx-gauge', 'think-skeleton', 'hoursnap', 'health', 'everyturn', 'wake', 'clock', 'scale', 'shield']
const DISABLED_ROW = 'delivery-gate'
const EXPORTS_KEYS = ['.', './client', './modules/*']
const LEGACY_ROOT_ENVS = ['CEREBRUM_WORKSPACE', 'DSH_WAKE_ROOT', 'DSH_SCALE_ROOT', 'DSH_SHIELD_ROOT']

// Package-relative core files (Phase 1b: scripts are collected into the package).
const PKG_FILES = [
  'lib/index.js',
  'lib/client.js',
  'lib/shared/paths.js',
  'scripts/tactics.md',
  'scripts/py.cmd',
  'scripts/mind.py',
  'scripts/social_shield.py',
  'scripts/snapshot_memory.py',
  'scripts/health_check.py',
  'scripts/deferred.py',
  'scripts/now.py',
]

const TABS = ['总览', '大脑', '自唤醒', '体检', '护甲']
const TAB_ATTR = 'data-xu-tab'
const FETCH_TIMEOUT_MS = 5000

const USAGE = [
  'dsh-xu-core doctor（只读检查）',
  '',
  '用法：',
  '  ELECTRON_RUN_AS_NODE=1 node scripts/doctor.mjs --home <root> --dsh-home <DSH_HOME> [--allow-empty] [--min-episodes <N>] [--json] [--web-url <baseUrl>] [--cerebrum-api <baseUrl>] [--dsh-version <v>] [--package-json <path>]',
  '',
  '必填：',
  '  --home <root>            数据根 XU_CORE_HOME（例如 %USERPROFILE%\\.dsh\\xu-core-workspace）',
  '  --dsh-home <DSH_HOME>    DSH 配置根（例如 %USERPROFILE%\\.dsh）',
  '可选：',
  '  --allow-empty            允许全新空库（未发现 store/episodes 或核心目录尚未初始化时降级为 warn；损坏/.corrupt-* 仍严格 fail）',
  '  --min-episodes <N>       配合 --cerebrum-api：要求 memory.episodes >= N（默认 0）',
  '  --json                   输出一个 JSON：{ ok, home, dshHome, packageRoot, counts, checks:[{name,status,detail}], warnings:[{name,detail}] }',
  '  --web-url <baseUrl>      在线检查：GET <baseUrl>/api/xu-core/config（2xx + JSON）与 GET <baseUrl>/ 的 HTML 含 dsh-xu-core；超时 5s，失败 = fail',
  '  --cerebrum-api <baseUrl> 在线检查：GET <baseUrl>/state，要求 memory.episodes 是 ≥N（默认 0）的数字；超时 5s，失败 = fail',
  '                           （两个 URL 只传基地址，不带 ?query/#hash，免得 token 进命令行）',
  '  --dsh-version <v>        宿主 DSH 版本（如 0.4.0-rc.1），用于校验 engines.dsh 范围；也读环境变量 DSH_VERSION，再回退读 DSH_INSTALL_DIR/package.json 的 version。engines.dsh 声明合法但拿不到宿主版本时该项 skip',
  '  --package-json <path>    覆盖要检查的 package.json 路径（默认包内 scripts/../package.json；供 fixture 校验用）',
  '  --help, -h               显示本帮助',
  '',
  '退出码：0 = 全过（warn / skip 不算失败）· 1 = 有 fail · 2 = 用法或环境错',
  '本脚本只读：不写文件、不改配置、不建目录、不写日志。',
].join('\n')

class UsageError extends Error {}

// 报错里不回显原始 argv：把 ?query / #fragment 的内容替换成 ?… / #…，并压掉控制字符。
// 只用于「报错文案」；校验仍然用原值。
function sanitizeArgForMessage(raw) {
  let s = String(raw).replace(/[\r\n\t\u0000-\u001f\u007f]/g, ' ')
  const cut = s.search(/[?#]/)
  if (cut < 0) return s
  if (s[cut] === '#') return s.slice(0, cut) + '#…'
  const rest = s.slice(cut + 1)
  const hash = rest.indexOf('#')
  return s.slice(0, cut) + '?…' + (hash >= 0 ? '#…' : '')
}

// 纯文本脱敏（导出供测试）：fetch / URL 错误信息绝不回显 token / cookie 值。
export function redactErrorText(input) {
  let s = String(input)
  // token= 类（?token= / &token= / access_token=）：值到 &、空白或行尾
  s = s.replace(/([?&](?:access_)?token=)[^&\s]*/gi, '$1***')
  s = s.replace(/\b((?:access_)?token)\s*([:=])\s*[^\s&]+/gi, '$1$2***')
  // Cookie / Set-Cookie：整行打码到行尾（分号后的 b=2 也盖住），不跨行
  s = s.replace(/\b(set-cookie|cookie)\s*[:=]\s*[^\r\n]+/gi, '$1: ***')
  return s
}

function parseArgs(argv) {
  const out = { home: '', dshHome: '', json: false, allowEmpty: false, minEpisodes: 0, webUrl: '', cerebrumApi: '', dshVersion: '', packageJson: '', help: false }
  const takes = new Set(['--home', '--dsh-home', '--web-url', '--cerebrum-api', '--min-episodes', '--dsh-version', '--package-json'])
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]
    let a = raw
    let v
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1
    if (eq > 0) {
      a = raw.slice(0, eq)
      v = raw.slice(eq + 1)
    }
    if (a === '--help' || a === '-h') { out.help = true; continue }
    if (a === '--json') { out.json = true; continue }
    if (a === '--allow-empty') { out.allowEmpty = true; continue }
    if (takes.has(a)) {
      if (v === undefined) {
        i += 1
        v = argv[i]
        if (v === undefined) throw new UsageError('缺少 ' + a + ' 的参数值')
      }
      if (a === '--home') out.home = v
      else if (a === '--dsh-home') out.dshHome = v
      else if (a === '--web-url') out.webUrl = v
      else if (a === '--cerebrum-api') out.cerebrumApi = v
      else if (a === '--dsh-version') out.dshVersion = v
      else if (a === '--package-json') out.packageJson = v
      else if (a === '--min-episodes') {
        const n = Number(v)
        if (!Number.isInteger(n) || n < 0) throw new UsageError('--min-episodes 必须是非负整数')
        out.minEpisodes = n
      }
      continue
    }
    throw new UsageError('未知参数：' + redactErrorText(sanitizeArgForMessage(raw)))
  }
  if (out.help) return out
  if (!out.home) throw new UsageError('缺少必填参数 --home <root>')
  if (!out.dshHome) throw new UsageError('缺少必填参数 --dsh-home <DSH_HOME>')
  for (const [key, label] of [['webUrl', '--web-url'], ['cerebrumApi', '--cerebrum-api']]) {
    if (!out[key]) continue
    // 回显只给「清洗后的值」：?query / #fragment 内容替换成 ?… / #…，token/cookie 再打码
    const shown = redactErrorText(sanitizeArgForMessage(out[key]))
    let u
    try { u = new URL(out[key]) } catch { throw new UsageError(label + ' 不是合法 URL（清洗后的值：' + shown + '；?query/#fragment 已替换为 ?…/#…）') }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UsageError(label + ' 必须是 http/https 基地址（清洗后的值：' + shown + '；?query/#fragment 已替换为 ?…/#…）')
    if (u.search || u.hash) throw new UsageError(label + ' 只传基地址，不要带 ?query/#hash（token 不进命令行）')
    out[key] = u.href.replace(/\/+$/, '')
  }
  return out
}

// ---------- checks collection ----------

const checks = []
function add(name, status, detail) { checks.push({ name, status, detail }) }
const pass = (name, detail) => add(name, 'pass', detail)
const fail = (name, detail) => add(name, 'fail', detail)
const warn = (name, detail) => add(name, 'warn', detail)
const skip = (name, detail) => add(name, 'skip', detail)

// ---------- fs helpers (read-only) ----------

function normPath(p) {
  let r = path.resolve(p)
  if (process.platform === 'win32') r = r.toLowerCase()
  return r
}
const samePath = (a, b) => normPath(a) === normPath(b)

function isDir(p) {
  try { return fs.statSync(p).isDirectory() } catch { return false }
}
function isFile(p) {
  try { return fs.statSync(p).isFile() } catch { return false }
}
function sizeOf(p) {
  try { const s = fs.statSync(p); return s.isFile() ? s.size : -1 } catch { return -1 }
}
function safeJson(p) {
  try {
    const text = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
    return { ok: true, value: JSON.parse(text) }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

// ---------- a) package.json ----------

// semver 纯函数（导出供测试）：不带第三方依赖，只覆盖 doctor 需要的版本校验与
// npm 风格的常见 range 写法：^x.y.z、~x.y.z、>= <= > < =、裸 x.y.z、a - b、*、||。
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

export function parseSemver(input) {
  if (typeof input !== 'string') return null
  const m = input.match(SEMVER_RE)
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
    build: m[5] || '',
  }
}

// semver 2.0.0 优先级比较：build metadata 不计入；无 prerelease 的高于有 prerelease 的。
export function compareSemver(a, b) {
  for (const k of ['major', 'minor', 'patch']) {
    if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1
  }
  const ap = a.prerelease
  const bp = b.prerelease
  if (!ap.length && !bp.length) return 0
  if (!ap.length) return 1
  if (!bp.length) return -1
  const n = Math.max(ap.length, bp.length)
  for (let i = 0; i < n; i += 1) {
    const x = ap[i]
    const y = bp[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) {
      const d = Number(x) - Number(y)
      if (d !== 0) return d < 0 ? -1 : 1
      continue
    }
    if (xn !== yn) return xn ? -1 : 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

function makeVersion(major, minor, patch, prerelease = []) {
  return { major, minor, patch, prerelease, build: '' }
}

// 返回 { ok: true, sets: [[{op,v}...], ...] }（OR 组）或 { ok: false, error }。
export function parseRange(input) {
  if (typeof input !== 'string') return { ok: false, error: '不是字符串' }
  const text = input.trim()
  if (!text) return { ok: false, error: '为空' }
  const sets = []
  for (const rawPart of text.split('||')) {
    const part = rawPart.trim()
    if (!part) return { ok: false, error: '|| 两侧存在空区间' }
    const comparators = []
    const hyphen = part.match(/^(\S+)\s+-\s+(\S+)$/)
    if (hyphen) {
      const lo = parseSemver(hyphen[1])
      const hi = parseSemver(hyphen[2])
      if (!lo || !hi) return { ok: false, error: '连字符范围版本不合法：' + part }
      comparators.push({ op: '>=', v: lo }, { op: '<=', v: hi })
      sets.push(comparators)
      continue
    }
    for (const token of part.split(/\s+/)) {
      const m = token.match(/^(\^|~|>=|<=|>|<|=)?(.+)$/)
      const op = m[1] || ''
      const verText = m[2]
      if (!op && (verText === '*' || verText === 'x' || verText === 'X')) continue
      const v = parseSemver(verText)
      if (!v) return { ok: false, error: '无法解析比较器：' + token }
      if (op === '^') {
        let upper
        if (v.major > 0) upper = makeVersion(v.major + 1, 0, 0, ['0'])
        else if (v.minor > 0) upper = makeVersion(0, v.minor + 1, 0, ['0'])
        else upper = makeVersion(0, 0, v.patch + 1, ['0'])
        comparators.push({ op: '>=', v }, { op: '<', v: upper })
      } else if (op === '~') {
        comparators.push({ op: '>=', v }, { op: '<', v: makeVersion(v.major, v.minor + 1, 0, ['0']) })
      } else {
        comparators.push({ op: op || '=', v })
      }
    }
    sets.push(comparators)
  }
  return { ok: true, sets }
}

function comparatorTest(v, c) {
  const cmp = compareSemver(v, c.v)
  if (c.op === '=') return cmp === 0
  if (c.op === '>') return cmp > 0
  if (c.op === '>=') return cmp >= 0
  if (c.op === '<') return cmp < 0
  if (c.op === '<=') return cmp <= 0
  return false
}

// 返回 { ok: true, satisfied } 或 { ok: false, error }。不抛异常。
// 预发布规则与 npm 一致：带 prerelease 的宿主版本，只有同 major.minor.patch 的
// 比较器本身带 prerelease 时，才允许该 OR 组匹配。
export function versionSatisfiesRange(versionStr, rangeStr) {
  try {
    const v = parseSemver(versionStr)
    if (!v) return { ok: false, error: '宿主版本不是合法 semver：' + JSON.stringify(versionStr) }
    const r = parseRange(rangeStr)
    if (!r.ok) return { ok: false, error: '范围无法解析：' + r.error }
    const satisfied = r.sets.some((set) => {
      if (!set.every((c) => comparatorTest(v, c))) return false
      if (!v.prerelease.length) return true
      return set.some((c) => c.v.prerelease.length > 0 && c.v.major === v.major && c.v.minor === v.minor && c.v.patch === v.patch)
    })
    return { ok: true, satisfied }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

function hostDshVersion(dshVersionArg) {
  const arg = String(dshVersionArg || '').trim()
  if (arg) return { version: arg, source: '--dsh-version' }
  const envVer = (process.env.DSH_VERSION || '').trim()
  if (envVer) return { version: envVer, source: 'DSH_VERSION' }
  const inst = (process.env.DSH_INSTALL_DIR || '').trim()
  if (inst) {
    const p = path.join(inst, 'package.json')
    if (isFile(p)) {
      const r = safeJson(p)
      const v = r.ok && r.value && typeof r.value === 'object' ? r.value.version : undefined
      if (typeof v === 'string' && v.trim()) return { version: v.trim(), source: 'DSH_INSTALL_DIR/package.json' }
    }
  }
  return { error: '未传 --dsh-version，环境无 DSH_VERSION，也未从 DSH_INSTALL_DIR/package.json 读到 version' }
}

function checkVersionAndEngines(j, p, opts = {}) {
  const rawVer = j.version
  if (typeof rawVer !== 'string' || !rawVer.trim()) {
    fail('version', 'package.json 缺 version 或为空（' + p + '）')
  } else if (!parseSemver(rawVer)) {
    fail('version', 'version 不是合法 semver：' + JSON.stringify(rawVer) + '（要求 x.y.z，可带预发布/构建）')
  } else {
    pass('version', rawVer + ' 是合法 semver（' + p + '）')
  }

  const eng = j.engines
  const rawDsh = eng && typeof eng === 'object' && !Array.isArray(eng) ? eng.dsh : undefined
  if (rawDsh === undefined || rawDsh === null) {
    fail('engines', '缺少 engines.dsh（' + p + '）')
    return
  }
  if (typeof rawDsh !== 'string' || !rawDsh.trim()) {
    fail('engines', 'engines.dsh 为空或不是字符串：' + JSON.stringify(rawDsh))
    return
  }
  const rangeTxt = rawDsh.trim()
  const range = parseRange(rangeTxt)
  if (!range.ok) {
    fail('engines', 'engines.dsh 不是可解析的范围：' + JSON.stringify(rangeTxt) + '（' + range.error + '）')
    return
  }
  const host = hostDshVersion(opts.dshVersion)
  if (host.error) {
    skip('engines', 'engines.dsh=' + JSON.stringify(rangeTxt) + ' 已声明且可解析，但拿不到宿主 DSH 版本（' + host.error + '）；跳过范围校验')
    return
  }
  const res = versionSatisfiesRange(host.version, rangeTxt)
  if (!res.ok) {
    fail('engines', 'engines.dsh=' + JSON.stringify(rangeTxt) + ' 校验失败：' + res.error + '（宿主版本来源：' + host.source + '）')
    return
  }
  if (res.satisfied) pass('engines', '宿主 DSH ' + host.version + '（' + host.source + '）满足 engines.dsh=' + JSON.stringify(rangeTxt))
  else fail('engines', '宿主 DSH ' + host.version + '（' + host.source + '）不满足 engines.dsh=' + JSON.stringify(rangeTxt))
}

function checkPackageJson(opts = {}) {
  const p = opts.packageJson ? path.resolve(opts.packageJson) : path.join(PKG_ROOT, 'package.json')
  const r = safeJson(p)
  if (!r.ok) {
    fail('package.json', '读不到或解析失败 ' + p + '：' + r.error)
    fail('version', '读不到或解析失败 ' + p + '：' + r.error)
    fail('engines', '读不到或解析失败 ' + p + '：' + r.error)
    return
  }
  const j = r.value && typeof r.value === 'object' && !Array.isArray(r.value) ? r.value : {}
  const bad = []
  if (j.name !== PKG_NAME) bad.push('name=' + JSON.stringify(j.name) + '（期望 ' + PKG_NAME + '）')
  const ex = j.exports && typeof j.exports === 'object' && !Array.isArray(j.exports) ? j.exports : null
  if (!ex) bad.push('缺 exports 对象')
  else for (const k of EXPORTS_KEYS) if (!Object.prototype.hasOwnProperty.call(ex, k)) bad.push('exports 缺 "' + k + '"')
  const platform = j && j.dsh && j.dsh.client ? j.dsh.client.platform : undefined
  if (platform !== 'web') bad.push('dsh.client.platform=' + JSON.stringify(platform) + '（期望 web）')
  const ver = j.version ? 'v' + j.version : 'version 未写'
  if (bad.length) fail('package.json', ver + '；' + bad.join('；'))
  else pass('package.json', ver + '；name=' + j.name + '；exports 含 "." "./client" "./modules/*"；dsh.client.platform=web')
  checkVersionAndEngines(j, p, opts)
}

// ---------- b) cordis.patch.yml (text-level parse; no third-party YAML) ----------

function parsePatchRows(text) {
  const rows = []
  let cur = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '')
    let m = line.match(/^\s*-\s+id:\s*['"]?([A-Za-z0-9_.-]+)['"]?\s*$/)
    if (m) {
      if (cur) rows.push(cur)
      cur = { id: m[1], name: '', disabled: false }
      continue
    }
    if (!cur) continue
    m = line.match(/^\s+name:\s*['"]?([^'"]+?)['"]?\s*$/)
    if (m) { cur.name = m[1].trim(); continue }
    m = line.match(/^\s+disabled:\s*(true|false)\s*$/)
    if (m) { cur.disabled = m[1] === 'true'; continue }
    // a new list item at any depth that is not an "id:" row closes the current row
    if (/^\s*-\s+/.test(line)) { rows.push(cur); cur = null }
  }
  if (cur) rows.push(cur)
  return rows
}

function checkPatch() {
  const p = path.join(PKG_ROOT, 'cordis.patch.yml')
  let text
  try { text = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '') } catch (e) { return fail('cordis.patch.yml', '读不到 ' + p + '：' + String((e && e.message) || e)) }
  const rows = parsePatchRows(text)
  const byId = new Map()
  for (const r of rows) if (!byId.has(r.id)) byId.set(r.id, r)
  const problems = []

  const root = byId.get(ROOT_ROW.id)
  if (!root) problems.push('缺根行 ' + ROOT_ROW.id)
  else {
    if (root.name !== ROOT_ROW.name) problems.push('根行 name=' + JSON.stringify(root.name) + '（期望 ' + ROOT_ROW.name + '）')
    if (root.disabled) problems.push('根行不应 disabled')
  }
  for (const id of ACTIVE_ROWS) {
    const r = byId.get(id)
    const expect = 'dsh-xu-core/modules/' + id
    if (!r) problems.push('缺子行 ' + id)
    else if (r.name !== expect) problems.push('子行 ' + id + ' name=' + JSON.stringify(r.name) + '（期望 ' + expect + '）')
    else if (r.disabled) problems.push('子行 ' + id + ' 不应 disabled')
  }
  const dg = byId.get(DISABLED_ROW)
  if (!dg) problems.push('缺 ' + DISABLED_ROW + ' 行')
  else {
    if (dg.name !== 'dsh-xu-core/modules/' + DISABLED_ROW) problems.push(DISABLED_ROW + ' name=' + JSON.stringify(dg.name))
    if (!dg.disabled) problems.push('delivery-gate 必须 disabled: true')
  }
  const known = new Set([ROOT_ROW.id, DISABLED_ROW, ...ACTIVE_ROWS])
  const extras = rows.filter((r) => !known.has(r.id)).map((r) => r.id)
  if (extras.length) problems.push('多余行：' + extras.join(', '))
  if (rows.length !== 12) problems.push('总行数=' + rows.length + '（期望 12）')
  if (problems.length) return fail('cordis.patch.yml', problems.join('；'))
  pass('cordis.patch.yml', '12 行齐：根 xu-core（dsh-xu-core）+ ' + ACTIVE_ROWS.length + ' 个 active 子行 + delivery-gate disabled')
}

// cordis.patch.yml 与 cordis.patch.yml.template 比对：
// 去掉「整行注释 + 空行」后，保留行首缩进逐行精确比对（不 trim；挂错层级的 disabled:true 必须能查出）。
function patchBodyLines(text) {
  const out = []
  const src = String(text).replace(/^\uFEFF/, '').split(/\r?\n/)
  for (let i = 0; i < src.length; i += 1) {
    const line = src[i]
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue
    out.push({ no: i + 1, text: line })
  }
  return out
}

function firstPatchDifference(a, b) {
  const n = Math.max(a.length, b.length)
  for (let i = 0; i < n; i += 1) {
    const la = a[i]
    const lb = b[i]
    if (!la) return { index: i, a: null, b: lb }
    if (!lb) return { index: i, a: la, b: null }
    if (la.text !== lb.text) return { index: i, a: la, b: lb }
  }
  return null
}

function snippetForDetail(line) {
  if (!line) return '（无此行）'
  const s = JSON.stringify(line.text)
  const short = s.length > 120 ? s.slice(0, 120) + '…' : s
  return short + '（行 ' + line.no + '）'
}

function checkPatchTemplate() {
  const name = 'cordis.patch.yml template'
  const p = path.join(PKG_ROOT, 'cordis.patch.yml')
  const t = path.join(PKG_ROOT, 'cordis.patch.yml.template')
  if (!isFile(t)) {
    warn(name, '缺模板文件 cordis.patch.yml.template（' + t + '），无法做逐行比对（warn，不算失败）')
    return
  }
  let yml
  try { yml = fs.readFileSync(p, 'utf8') } catch { skip(name, 'cordis.patch.yml 读不到，无法比对'); return }
  let tpl
  try { tpl = fs.readFileSync(t, 'utf8') } catch (e) { fail(name, '模板存在但读不了 ' + t + '：' + redactErrorText(String((e && e.message) || e))); return }
  const a = patchBodyLines(yml)
  const b = patchBodyLines(tpl)
  const d = firstPatchDifference(a, b)
  if (d) {
    fail(name, '与 cordis.patch.yml.template 不一致（去整行注释与空行后、保留行首缩进逐行比对）：第 ' + (d.index + 1) + ' 处差异——cordis.patch.yml ' + snippetForDetail(d.a) + ' vs template ' + snippetForDetail(d.b))
    return
  }
  pass(name, '与 cordis.patch.yml.template 逐行一致（去整行注释/空行后 ' + a.length + ' 行，保留行首缩进）')
}

// ---------- c) data root ----------

function scanCerebrumIntegrity(home) {
  const base = path.join(home, 'memory', 'cerebrum')
  const corruptFiles = []
  const badJsonFiles = []
  if (!isDir(base)) return { corruptFiles, badJsonFiles, ok: true }
  const checkDir = (dir, depth = 0) => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.name.includes('.corrupt-')) corruptFiles.push(path.relative(base, full) || ent.name)
      if (ent.isDirectory() && depth < 2) checkDir(full, depth + 1)
      else if (ent.isFile() && ent.name.endsWith('.json')) {
        const r = safeJson(full)
        if (!r.ok) badJsonFiles.push(path.relative(base, full) + '（' + r.error + '）')
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        try {
          const text = fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, '')
          const lines = text.split(/\r?\n/)
          for (let i = 0; i < lines.length; i += 1) {
            const ln = lines[i].trim()
            if (!ln) continue
            try { JSON.parse(ln) } catch (e) {
              badJsonFiles.push(path.relative(base, full) + ':' + (i + 1) + '（' + String((e && e.message) || e) + '）')
              break
            }
          }
        } catch (e) {
          badJsonFiles.push(path.relative(base, full) + '（读失败：' + String((e && e.message) || e) + '）')
        }
      }
    }
  }
  checkDir(base, 0)
  return { corruptFiles, badJsonFiles, ok: corruptFiles.length === 0 && badJsonFiles.length === 0 }
}

function findStore(home) {
  const base = path.join(home, 'memory', 'cerebrum')
  const envStore = (process.env.XU_CORE_STORE || '').trim()
  if (envStore) {
    const dir = path.isAbsolute(envStore) ? path.resolve(envStore) : path.join(base, envStore)
    if (!isDir(dir)) return { code: 'EXPLICIT_MISSING', error: 'XU_CORE_STORE=' + envStore + ' 指向的目录不存在：' + dir }
    return { store: path.basename(dir), dir, from: 'XU_CORE_STORE' }
  }
  if (!isDir(base)) return { code: 'NO_BASE', error: '目录不存在：' + base }
  let entries
  try { entries = fs.readdirSync(base, { withFileTypes: true }) } catch (e) { return { code: 'READ_ERR', error: '读不到 ' + base + '：' + String((e && e.message) || e) } }
  const cands = entries.filter((d) => d.isDirectory() && isFile(path.join(base, d.name, 'episodes.jsonl'))).map((d) => d.name)
  if (cands.length === 0) return { code: 'NO_STORE', error: '在 ' + base + ' 下没有找到含 episodes.jsonl 的 store 子目录' }
  if (cands.length > 1) return { code: 'MULTI_STORE', error: '多个 store 都含 episodes.jsonl：' + cands.join(', ') + '（多于一个；请设 XU_CORE_STORE 指定一个）' }
  return { store: cands[0], dir: path.join(base, cands[0]), from: '自动识别唯一含 episodes.jsonl 的子目录' }
}

// NO_STORE 时检查 memory/cerebrum 下是否还残存非空文件（任一 store 的核心文件）：
// 只要存在，就不是干净空库，不能按「全新空库」放行；真正的空目录 / 0 字节文件不受影响。
function residualCerebrumFiles(home) {
  const base = path.join(home, 'memory', 'cerebrum')
  const out = []
  if (!isDir(base)) return out
  const walk = (dir, depth) => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (ent.name.includes('.corrupt-')) continue // integrity 已单独报 fail
      const full = path.join(dir, ent.name)
      if (ent.isFile()) {
        if (sizeOf(full) > 0) out.push(path.relative(base, full).split(path.sep).join('/'))
      } else if (ent.isDirectory() && depth < 3) {
        walk(full, depth + 1)
      }
    }
  }
  walk(base, 0)
  return out.sort()
}

function checkData(home, opts = {}) {
  const allowEmpty = !!opts.allowEmpty
  if (!isDir(home)) {
    if (allowEmpty) {
      warn('home', '--home 目录尚未创建（--allow-empty 已启用）：' + home)
      warn('cerebrum store', '全新空库：尚未创建 cerebrum store')
      warn('episodes.jsonl', '全新空库：尚未写入 episodes.jsonl')
      warn('core dirs', '全新空库：核心目录尚未创建')
      warn('wiki key files', '未配置可选人设文件（可参考 docs/templates/ 自定义）')
      return
    }
    fail('home', '--home 不是目录或不存在：' + home)
    fail('cerebrum store', '因 --home 不存在，无法识别 store')
    fail('episodes.jsonl', '因 --home 不存在，无法检查')
    fail('core dirs', '因 --home 不存在，无法检查')
    fail('wiki key files', '因 --home 不存在，无法检查')
    return
  }
  pass('home', '存在：' + home)

  const integrity = scanCerebrumIntegrity(home)
  if (!integrity.ok) {
    const parts = []
    if (integrity.corruptFiles.length) parts.push('发现 .corrupt-* 损坏文件：' + integrity.corruptFiles.slice(0, 3).join(', '))
    if (integrity.badJsonFiles.length) parts.push('存在非法 JSON/JSONL：' + integrity.badJsonFiles.slice(0, 3).join('；'))
    fail('cerebrum integrity', parts.join('；'))
  }

  const s = findStore(home)
  const residual = s.code === 'NO_STORE' ? residualCerebrumFiles(home) : []
  const isCleanNoStore = integrity.ok && s.error && (
    s.code === 'NO_BASE' ||
    (s.code === 'NO_STORE' && residual.length === 0) ||
    (allowEmpty && s.code === 'EXPLICIT_MISSING')
  )
  let isEmptyStore = isCleanNoStore

  if (s.error) {
    if (isCleanNoStore) {
      warn('cerebrum store', '全新空库：尚未创建 cerebrum store（首次运行宿主后将自动初始化）')
      warn('episodes.jsonl', '全新空库：episodes.jsonl 尚未写入（首次对话后生成）')
    } else {
      const tail = s.code === 'NO_STORE' && residual.length
        ? '；但 memory/cerebrum 下残存非空文件 ' + residual.length + ' 个（' + residual.slice(0, 3).join(', ') + (residual.length > 3 ? ' …' : '') + '）——不是干净空库，拒绝按全新空库放行'
        : ''
      fail('cerebrum store', s.error + tail)
      fail('episodes.jsonl', '因 store 未识别，无法检查')
    }
  } else {
    pass('cerebrum store', s.store + '/（' + s.from + '）：' + s.dir)
    const ep = path.join(s.dir, 'episodes.jsonl')
    const sz = sizeOf(ep)
    if (sz < 0) {
      if (integrity.ok) {
        isEmptyStore = true
        warn('episodes.jsonl', '全新空库：episodes.jsonl 尚未创建（首次对话后写入）：' + ep)
      } else {
        fail('episodes.jsonl', '不存在或不是文件：' + ep)
      }
    } else if (sz === 0) {
      if (integrity.ok) {
        isEmptyStore = true
        warn('episodes.jsonl', '全新空库：episodes.jsonl 尚未写入（0 字节，首次对话后写入）：' + ep)
      } else {
        fail('episodes.jsonl', '文件为空（0 字节）：' + ep)
      }
    } else {
      let lines
      try {
        const text = fs.readFileSync(ep, 'utf8').replace(/^\uFEFF/, '')
        lines = text.split(/\r?\n/)
      } catch (e) {
        fail('episodes.jsonl', '读取失败 ' + ep + '：' + String((e && e.message) || e))
      }
      if (lines !== undefined) {
        let badLine = null
        let nonEmpty = 0
        for (let i = 0; i < lines.length; i += 1) {
          const ln = lines[i].trim()
          if (!ln) continue
          nonEmpty += 1
          try { JSON.parse(ln) } catch (e) { badLine = { no: i + 1, err: String((e && e.message) || e) }; break }
        }
        if (badLine) {
          fail('episodes.jsonl', '第 ' + badLine.no + ' 行不是合法 JSON（' + badLine.err + '）：' + ep)
        } else if (nonEmpty === 0) {
          if (integrity.ok) {
            isEmptyStore = true
            warn('episodes.jsonl', '全新空库：episodes.jsonl 尚无有效记录（' + sz + ' bytes）：' + ep)
          } else {
            fail('episodes.jsonl', '无有效记录：' + ep)
          }
        } else {
          pass('episodes.jsonl', '非空（' + sz + ' bytes，' + nonEmpty + ' 条合法 JSON）：' + ep)
        }
      }
    }
  }

  const dirs = ['memory/wiki', 'memory/state', 'memory/logs']
  const missDirs = dirs.filter((rel) => !isDir(path.join(home, ...rel.split('/'))))
  if (missDirs.length) {
    if ((isEmptyStore || allowEmpty) && integrity.ok) {
      warn('core dirs', '全新空库尚未初始化目录：' + missDirs.join(', ') + '（将在宿主启动后创建）')
    } else {
      fail('core dirs', '缺目录：' + missDirs.join(', ') + '（在 ' + home + ' 下）')
    }
  } else {
    pass('core dirs', 'memory/wiki、memory/state、memory/logs 都在（' + home + '）')
  }

  const keyFiles = ['memory/wiki/SOUL.md', 'memory/wiki/pages/us.md', 'memory/wiki/pages/tone.md']
  const missFiles = keyFiles.filter((rel) => sizeOf(path.join(home, ...rel.split('/'))) <= 0)
  if (missFiles.length) {
    warn('wiki key files', '未配置可选人设文件：' + missFiles.join(', ') + '（可参考 docs/templates/ 自定义，不影响启动）')
  } else {
    pass('wiki key files', 'memory/wiki/SOUL.md、memory/wiki/pages/us.md、memory/wiki/pages/tone.md 都在且非空')
  }
}

// ---------- d) package core files + client tabs ----------

function checkPackageFiles(home) {
  let okCount = 0
  const missing = []
  for (const rel of PKG_FILES) {
    const p = path.join(PKG_ROOT, ...rel.split('/'))
    if (sizeOf(p) > 0) { okCount += 1; continue }
    let note = ''
    if (rel.startsWith('scripts/')) {
      const base = rel.slice('scripts/'.length)
      const legacy = path.join(home, 'tools', base)
      note = sizeOf(legacy) > 0 ? '（旧位置 ' + legacy + ' 有副本，包内未收）' : '（包内与 ' + path.join(home, 'tools') + ' 都没有）'
    } else {
      note = '（包内缺）'
    }
    missing.push(rel + note)
  }
  if (missing.length) fail('package core files', '包 ' + PKG_ROOT + ' 缺 ' + missing.length + '/' + PKG_FILES.length + '：' + missing.join('；'))
  else pass('package core files', PKG_FILES.length + '/' + PKG_FILES.length + ' 齐：lib 3 个 + scripts 8 个（含 tactics.md、py.cmd）')

  const cp = path.join(PKG_ROOT, 'lib', 'client.js')
  let txt
  try { txt = fs.readFileSync(cp, 'utf8') } catch (e) { return fail('client tabs', '读不到 ' + cp + '：' + String((e && e.message) || e)) }
  const miss = TABS.filter((t) => !txt.includes(t))
  if (!txt.includes(TAB_ATTR)) miss.push(TAB_ATTR)
  if (miss.length) fail('client tabs', 'lib/client.js 缺标识：' + miss.join('、'))
  else pass('client tabs', 'lib/client.js 含五页签标识（' + TABS.join('、') + '）与 ' + TAB_ATTR)
}

// ---------- e) environment warnings ----------

function checkEnv(home) {
  const xu = (process.env.XU_CORE_HOME || '').trim()
  const legacySet = LEGACY_ROOT_ENVS.filter((n) => (process.env[n] || '').trim())
  let emitted = false
  if (legacySet.length && xu) {
    warn('env legacy aliases', '旧变量被忽略（低于 XU_CORE_HOME）：' + legacySet.join(', '))
    emitted = true
  } else if (legacySet.length) {
    pass('env', '未设 XU_CORE_HOME；旧根别名仍生效（回退顺序，不告警）：' + legacySet.join(', '))
  }
  if (xu && !samePath(xu, home)) {
    warn('env home mismatch', 'XU_CORE_HOME=' + xu + ' 与 --home=' + home + ' 不一致')
    emitted = true
  }
  if (!emitted) {
    pass('env', xu ? 'XU_CORE_HOME 与 --home 一致；未设旧根别名冲突' : '未设 XU_CORE_HOME；未设旧根别名')
  }
}

// ---------- f) optional backup-manifest.json (sha256) ----------

const SENSITIVE_NAMES = new Set([
  '.credentials.yaml', 'credentials.yaml', '.credentials.yml', 'credentials.yml',
  '.env',
])
function looksSensitiveName(p) {
  const b = path.basename(p).toLowerCase()
  if (SENSITIVE_NAMES.has(b)) return true
  if (b === '.env' || b.startsWith('.env.')) return true
  if (/secret|token|apikey|api[_-]?key|password|credential/i.test(b)) return true
  if (/\.(txt|json|ya?ml|ini|cfg|conf|env)$/.test(b) && /(key|cookie|passwd|auth)/i.test(b)) return true
  return false
}

function manifestEntries(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { error: '顶层不是对象' }
  const norm = (p, v) => {
    if (typeof v === 'string') return { path: p, sha256: v.toLowerCase() }
    if (v && typeof v === 'object') {
      return { path: p, sha256: typeof v.sha256 === 'string' ? v.sha256.toLowerCase() : '', size: Number.isFinite(v.size) ? v.size : undefined }
    }
    return null
  }
  if (Array.isArray(j.files)) {
    let invalid = 0
    const entries = []
    for (const f of j.files) {
      if (!f || typeof f !== 'object' || typeof f.path !== 'string') { invalid += 1; continue }
      entries.push({ path: f.path, sha256: String(f.sha256 || '').toLowerCase(), size: Number.isFinite(f.size) ? f.size : undefined })
    }
    return { entries, invalid }
  }
  if (j.files && typeof j.files === 'object') {
    const entries = Object.entries(j.files).map(([p, v]) => norm(p, v)).filter(Boolean)
    return { entries, invalid: Object.keys(j.files).length - entries.length }
  }
  const keys = Object.keys(j)
  if (keys.length && keys.every((k) => typeof j[k] === 'string' || (j[k] && typeof j[k] === 'object' && typeof j[k].sha256 === 'string'))) {
    const entries = Object.entries(j).map(([p, v]) => norm(p, v)).filter(Boolean)
    return { entries, invalid: keys.length - entries.length }
  }
  return { error: 'files 既不是数组也不是 map（也不是顶层 path→sha256 map）' }
}

function resolveManifestEntry(manifestDir, pkgRoot, home, rel) {
  const n = String(rel).replace(/\\/g, '/')
  if (n.startsWith('/') || /^[A-Za-z]:/.test(n) || n.split('/').includes('..')) return { error: '路径非法（绝对路径或含 ..），跳过不读' }
  const p = n.replace(/^\.\//, '')
  const cands = []
  const push = (base, r) => { if (r) cands.push(path.join(base, ...r.split('/').filter(Boolean))) }
  push(manifestDir, p)
  push(pkgRoot, p)
  push(home, p)
  if (p.startsWith('code/')) {
    const rest = p.slice('code/'.length)
    push(pkgRoot, rest)
    push(path.join(home, 'tools', 'dsh-xu-core'), rest)
  }
  if (p.startsWith('data/')) push(home, p.slice('data/'.length))
  const seen = new Set()
  for (const c of cands) {
    const key = normPath(c)
    if (seen.has(key)) continue
    seen.add(key)
    if (isFile(c)) return { file: c }
  }
  return { error: '文件不存在（已按 manifest 目录 / 包根 / 数据根及 code、data 前缀映射查找）' }
}

function checkManifests(home) {
  const homeManifest = path.resolve(home, 'backup-manifest.json')
  const cands = [
    { label: 'package', p: path.resolve(PKG_ROOT, 'backup-manifest.json') },
    { label: 'home', p: homeManifest },
  ]
  const seen = new Set()
  const existing = cands.filter((c) => {
    const k = normPath(c.p)
    if (seen.has(k)) return false
    seen.add(k)
    return isFile(c.p)
  })
  if (!existing.length) {
    skip('backup manifest', '包根与数据根下都没有 backup-manifest.json（skip，不算失败）')
    return
  }
  for (const { label, p } of existing) {
    const name = 'backup manifest (' + label + ')'
    const r = safeJson(p)
    if (!r.ok) { fail(name, '解析失败 ' + p + '：' + r.error); continue }
    const parsed = manifestEntries(r.value)
    if (parsed.error) { fail(name, p + '：' + parsed.error); continue }
    const total = parsed.entries.length
    if (total === 0) { fail(name, p + '：files 为空'); continue }
    const manifestDir = path.dirname(p)
    let okN = 0
    const missing = []
    const bad = []
    let skippedSensitive = 0
    if (parsed.invalid) bad.push(parsed.invalid + ' 条格式无效')
    for (const e of parsed.entries) {
      const rel = String(e.path).replace(/\\/g, '/')
      if (looksSensitiveName(rel)) { skippedSensitive += 1; continue }
      if (!/^[0-9a-f]{64}$/.test(e.sha256)) { bad.push(rel + '（sha256 字段无效）'); continue }
      const res = resolveManifestEntry(manifestDir, PKG_ROOT, home, rel)
      if (res.error) { missing.push(rel + '（' + res.error + '）'); continue }
      let h
      let sz
      try {
        const buf = fs.readFileSync(res.file)
        h = crypto.createHash('sha256').update(buf).digest('hex')
        sz = buf.length
      } catch (err) {
        bad.push(rel + '（读取失败：' + String((err && err.message) || err) + '）')
        continue
      }
      if (h !== e.sha256) bad.push(rel + '（sha256 不一致）')
      else if (e.size !== undefined && sz !== e.size) bad.push(rel + '（size 不一致：' + sz + ' ≠ ' + e.size + '）')
      else okN += 1
    }
    const tail = skippedSensitive ? '；跳过凭据名 ' + skippedSensitive + ' 条（不读内容）' : ''
    if (missing.length || bad.length) {
      const parts = []
      if (bad.length) parts.push('不一致/无效 ' + bad.length + '：' + bad.slice(0, 3).join('；') + (bad.length > 3 ? ' …' : ''))
      if (missing.length) parts.push('缺失 ' + missing.length + '：' + missing.slice(0, 3).join('；') + (missing.length > 3 ? ' …' : ''))
      fail(name, p + '：' + okN + '/' + total + ' 一致；' + parts.join('；') + tail)
    } else {
      pass(name, p + '：' + okN + '/' + total + ' 个文件 sha256 一致' + tail)
    }
  }
}

// ---------- h) $DSH_HOME/cerebrum/config.json ----------

function checkDshConfig(dshHome) {
  const p = path.join(dshHome, 'cerebrum', 'config.json')
  if (!isFile(p)) { warn('dsh-home cerebrum config', '未找到 ' + p + '（warn，不算失败）'); return }
  const r = safeJson(p)
  if (!r.ok) { fail('dsh-home cerebrum config', '存在但解析失败 ' + p + '：' + r.error); return }
  const j = r.value || {}
  const port = j && j.api ? j.api.port : undefined
  const portTxt = Number.isFinite(port) && port > 0 ? 'api.port=' + port : 'api.port 未配置'
  pass('dsh-home cerebrum config', p + ' 可解析；' + portTxt + '（token 不打印）')
}

// ---------- g) optional online checks (GET only, 5s timeout) ----------

async function fetchText(url, cookie) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS)
  try {
    const headers = { accept: '*/*' }
    if (cookie) headers.cookie = cookie
    // 带 cookie 的后续请求不自动跟随重定向（避免把 Cookie 带到别的 host）；3xx 原样返回，调用方按 !ok 判 fail。
    const res = await fetch(url, { method: 'GET', redirect: cookie ? 'manual' : 'follow', signal: ctrl.signal, headers })
    const text = await res.text()
    let setCookie = []
    try {
      setCookie = typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : [])
    } catch {}
    return { status: res.status, ok: res.ok, text, setCookie }
  } catch (e) {
    const msg = e && e.name === 'AbortError' ? '超时（' + FETCH_TIMEOUT_MS + 'ms）' : String((e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || e)
    const safe = redactErrorText(msg)
    return { error: safe }
  } finally {
    clearTimeout(timer)
  }
}

async function checkWeb(webUrl) {
  if (!webUrl) {
    skip('web /api/xu-core/config', '未传 --web-url（skip）')
    skip('web page', '未传 --web-url（skip）')
    return
  }
  // Optional: XU_DOCTOR_WEB_TOKEN=<token from the DSH web URL>. Never passed on the
  // command line and never printed. Page fetch with ?token= yields a session cookie,
  // which is then sent to the config API (DSH web answers 401 without it).
  const token = (process.env.XU_DOCTOR_WEB_TOKEN || '').trim()
  if (token) {
    let host = ''
    try { host = new URL(webUrl).hostname } catch {}
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
      fail('web auth', 'XU_DOCTOR_WEB_TOKEN 仅允许回环地址（127.0.0.1 / localhost / ::1）；拒绝把 token 发往 ' + host)
      skip('web /api/xu-core/config', 'token 未发送（非回环地址）')
      skip('web page', 'token 未发送（非回环地址）')
      return
    }
  }
  const pageUrl = webUrl + '/'
  let cookieHeader = ''
  if (token) {
    // DSH web: GET /?token=... answers 303 + Set-Cookie. `redirect: 'follow'` drops that
    // intermediate Set-Cookie, so do the login hop manually and keep only the cookie.
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS)
    try {
      const res = await fetch(pageUrl + '?token=' + encodeURIComponent(token), { method: 'GET', redirect: 'manual', signal: ctrl.signal, headers: { accept: '*/*' } })
      const sc = typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : [])
      cookieHeader = sc.map(function (c) { return String(c).split(';')[0] }).join('; ')
    } catch {
      cookieHeader = ''
    } finally {
      clearTimeout(timer)
    }
  }
  const redirectNote = (r) => (cookieHeader && r.status >= 300 && r.status < 400 ? '（带 cookie 的请求不自动跟随重定向）' : '')
  const page = await fetchText(pageUrl, cookieHeader)
  const cfgUrl = webUrl + '/api/xu-core/config'
  const cfg = await fetchText(cfgUrl, cookieHeader)
  if (cfg.error) fail('web /api/xu-core/config', 'GET ' + cfgUrl + ' 失败：' + cfg.error)
  else if (!cfg.ok) fail('web /api/xu-core/config', 'GET ' + cfgUrl + ' → HTTP ' + cfg.status + redirectNote(cfg))
  else {
    let j = null
    try { j = JSON.parse(cfg.text) } catch { j = null }
    if (!j || typeof j !== 'object' || Array.isArray(j)) fail('web /api/xu-core/config', 'GET ' + cfgUrl + ' → HTTP ' + cfg.status + '，响应不是 JSON 对象')
    else pass('web /api/xu-core/config', 'GET ' + cfgUrl + ' → HTTP ' + cfg.status + '，JSON ok（cerebrumApiPorts=' + JSON.stringify(j.cerebrumApiPorts) + '）')
  }
  if (page.error) fail('web page', 'GET ' + pageUrl + ' 失败：' + page.error)
  else if (!page.ok) fail('web page', 'GET ' + pageUrl + ' → HTTP ' + page.status + redirectNote(page))
  else if (!page.text.includes('dsh-xu-core')) fail('web page', 'GET ' + pageUrl + ' → HTTP ' + page.status + '，HTML 不含 dsh-xu-core（' + page.text.length + ' 字符）')
  else pass('web page', 'GET ' + pageUrl + ' → HTTP ' + page.status + '，HTML 含 dsh-xu-core（' + page.text.length + ' 字符）')
}

async function checkBrain(base, minEpisodes = 0) {
  if (!base) { skip('cerebrum api', '未传 --cerebrum-api（skip）'); return }
  const url = base + '/state'
  const r = await fetchText(url)
  if (r.error) return fail('cerebrum api', 'GET ' + url + ' 失败：' + r.error)
  if (!r.ok) return fail('cerebrum api', 'GET ' + url + ' → HTTP ' + r.status)
  let j = null
  try { j = JSON.parse(r.text) } catch { j = null }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return fail('cerebrum api', 'GET ' + url + ' → HTTP ' + r.status + '，响应不是 JSON 对象')
  const ep = j.memory ? j.memory.episodes : undefined
  const n = typeof ep === 'number' ? ep : NaN
  if (Number.isFinite(n) && n >= minEpisodes) {
    const mem = j.memory || {}
    const extra = 'concepts=' + (mem.concepts ?? '?') + ', resident=' + (mem.resident ?? '?') + ', permastore=' + (mem.permastore ?? '?')
    pass('cerebrum api', 'GET ' + url + ' → HTTP ' + r.status + '，memory.episodes=' + n + '（≥' + minEpisodes + '；' + extra + '）')
  } else {
    fail('cerebrum api', 'GET ' + url + ' → HTTP ' + r.status + '，memory.episodes=' + JSON.stringify(ep) + '（不是 ≥' + minEpisodes + ' 的数字）')
  }
}

// ---------- main ----------

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write('doctor.mjs: ' + e.message + '\n\n' + USAGE + '\n')
      process.exitCode = 2
      return
    }
    throw e
  }
  if (args.help) {
    process.stdout.write(USAGE + '\n')
    return
  }
  const home = path.resolve(args.home)
  const dshHome = path.resolve(args.dshHome)

  checkPackageJson({ packageJson: args.packageJson, dshVersion: args.dshVersion })
  checkPatch()
  checkPatchTemplate()
  checkData(home, { allowEmpty: args.allowEmpty })
  checkPackageFiles(home)
  checkEnv(home)
  checkManifests(home)
  checkDshConfig(dshHome)
  await checkWeb(args.webUrl)
  await checkBrain(args.cerebrumApi, args.minEpisodes)

  const counts = { pass: 0, fail: 0, warn: 0, skip: 0 }
  for (const c of checks) counts[c.status] = (counts[c.status] || 0) + 1
  const warnings = checks.filter((c) => c.status === 'warn').map((c) => ({ name: c.name, detail: c.detail }))
  const ok = counts.fail === 0

  if (args.json) {
    const payload = { ok, home, dshHome, packageRoot: PKG_ROOT, counts, checks, warnings }
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n')
  } else {
    const mark = { pass: '✓', fail: '✗', warn: '⚠', skip: '·' }
    const lines = [
      'dsh-xu-core doctor（只读）',
      'home:     ' + home,
      'dsh-home: ' + dshHome,
      'package:  ' + PKG_ROOT,
      '',
    ]
    for (const c of checks) lines.push((mark[c.status] || '?') + ' [' + c.status + '] ' + c.name + ' — ' + c.detail)
    lines.push('')
    lines.push('总结：pass ' + counts.pass + ' · fail ' + counts.fail + ' · warn ' + counts.warn + ' · skip ' + counts.skip + ' → ' + (ok ? '通过' : '有失败项'))
    process.stdout.write(lines.join('\n') + '\n')
  }
  process.exitCode = ok ? 0 : 1
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false
  const self = fileURLToPath(metaUrl)
  try { return normPath(fs.realpathSync(process.argv[1])) === normPath(fs.realpathSync(self)) } catch { return samePath(process.argv[1], self) }
}

// 只有直接运行时才执行 main；被 import 时只暴露纯函数（测试用）。
if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    process.stderr.write('doctor.mjs 内部错误：' + String((e && e.stack) || e) + '\n')
    process.exitCode = 2
  })
}
