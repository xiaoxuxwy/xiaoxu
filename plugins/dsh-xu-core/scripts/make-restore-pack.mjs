#!/usr/bin/env node
// dsh-xu-core — make-restore-pack.mjs (Phase 1b / Phase 3 rehearsal)
//
// 独立的恢复打包脚本（不调用、不修改日常 memory\backup\backup.ps1 / backup.cmd）。
//
//   node scripts/make-restore-pack.mjs --home <root> --out <dir> --dsh-home <dir> [--profile-dir <dir>]
//
// 产物：<out>\<时间戳>-xu-core-restore\
//   code\                   dsh-xu-core 整包副本（排除 node_modules / __pycache__ / .git / 凭据文件名 / symlink）
//   backup-manifest.json    files:[{path,sha256,size}]（code/... 包文件 + data/... 关键数据文件的只读哈希）
//                           + counts 文本统计基准 + skippedSensitive 等
//   profile-metadata.json   profile 元数据快照（bundles / dsh-* dependencies / node_modules link 目标；
//                           cordis.patch.yml 只记 sha256+size，不复制正文）
//   RESTORE.md              恢复手册副本
//   cordis.patch.yml.template / requirements.txt / CREDENTIALS.md   副本（code\ 内也有）
//   README-FIRST.txt        一句话边界说明
//
// 边界（诚实说明）：
//   - 数据大备份由既有 backup.cmd 产出；本脚本只负责代码 + 清单 + 配置模板，不复制凭据。
//   - 不直接复制活的 cerebrum 数据（episodes.jsonl 等只读、只记 sha256/size/行数），
//     也不复制任何凭据文件；命中凭据文件名或 --home 之外的路径一律跳过、不读内容。
//   - 只读 --home / --dsh-home / --profile-dir 与包目录；只写 --out 下新建的恢复包目录。
//   - --out 不允许位于 --home 或包目录之内（防止把恢复包写进真身）。

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(HERE, '..')

const DSH_VERSION_TARGET = '0.4.0-rc.1' // 主测宿主；同包兼容 0.3.0-rc.2（见 engines.dsh 双区间）
const SKIP_DIRS = new Set(['node_modules', '__pycache__', '.git', '.pnpm-store'])
// 通用凭据文件名集合（另含 .env / 敏感模式正则匹配）；命中只跳过、不读内容。
const SENSITIVE_NAMES = new Set([
  '.credentials.yaml', 'credentials.yaml', '.credentials.yml', 'credentials.yml',
  '.env',
])

const USAGE = [
  'dsh-xu-core make-restore-pack（独立恢复打包；Phase 3 演练用，不改日常 backup.ps1）',
  '',
  '用法：',
  '  ELECTRON_RUN_AS_NODE=1 node scripts/make-restore-pack.mjs --home <root> --out <dir> --dsh-home <dir> [--profile-dir <dir>]',
  '',
  '必填：',
  '  --home <root>        数据根 XU_CORE_HOME（只读；不会复制活数据）',
  '  --out <dir>          输出父目录（只写这里；不能位于 --home 或包目录之内）；本次新建 <时间戳>-xu-core-restore\\',
  '  --dsh-home <dir>     DSH 配置根（只读；定位默认 profile）',
  '可选：',
  '  --profile-dir <dir>  显式指定 profile 目录（默认 <dsh-home>\\profiles\\desktop，或唯一的 profile）',
  '  --help, -h           显示本帮助',
  '',
  '说明：数据大备份由既有 backup.cmd 产出；本脚本只负责 代码 + 清单 + 配置模板；不复制凭据，不复制活的 cerebrum 数据。',
  '退出码：0 成功 · 2 用法/环境错 · 1 其它错误',
].join('\n')

class UsageError extends Error {}

// 报错文案脱敏：不回显 argv 里的 token/cookie 等敏感值（原始值仍用于校验）。
function sanitizeArgForMessage(raw) {
  let s = String(raw).replace(/[\r\n\t\u0000-\u001f\u007f]/g, ' ')
  const cut = s.search(/[?#]/)
  if (cut < 0) return s
  if (s[cut] === '#') return s.slice(0, cut) + '#…'
  const rest = s.slice(cut + 1)
  const hash = rest.indexOf('#')
  return s.slice(0, cut) + '?…' + (hash >= 0 ? '#…' : '')
}
function redactArgForMessage(raw) {
  let s = sanitizeArgForMessage(raw)
  s = s.replace(/([?&](?:access_)?token=)[^&\s]*/gi, '$1***')
  s = s.replace(/\b((?:access_)?token)\s*([:=])\s*[^\s&]+/gi, '$1$2***')
  s = s.replace(/\b(set-cookie|cookie)\s*[:=]\s*[^\r\n]+/gi, '$1: ***')
  return s
}

function parseArgs(argv) {
  const out = { home: '', out: '', dshHome: '', profileDir: '', help: false }
  const takes = new Set(['--home', '--out', '--dsh-home', '--profile-dir'])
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
    if (takes.has(a)) {
      if (v === undefined) {
        i += 1
        v = argv[i]
        if (v === undefined) throw new UsageError('缺少 ' + a + ' 的参数值')
      }
      if (a === '--home') out.home = v
      else if (a === '--out') out.out = v
      else if (a === '--dsh-home') out.dshHome = v
      else if (a === '--profile-dir') out.profileDir = v
      continue
    }
    throw new UsageError('未知参数：' + redactArgForMessage(raw))
  }
  if (out.help) return out
  for (const [k, label] of [['home', '--home'], ['out', '--out'], ['dshHome', '--dsh-home']]) {
    if (!out[k] || !String(out[k]).trim()) throw new UsageError('缺少必填参数 ' + label)
  }
  return out
}

// ---------- small helpers ----------

function normPath(p) {
  let r = path.resolve(p)
  if (process.platform === 'win32') r = r.toLowerCase()
  return r
}
const samePath = (a, b) => normPath(a) === normPath(b)

function isInside(parent, child) {
  const rel = path.relative(normPath(parent), normPath(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// 只在 baseDir 内解析目标路径：绝对路径 / 盘符 / .. 解析后越界 → 抛错；返回解析后的绝对路径。
// 所有写出（目录、文件）都经它兜底，防止把目标写到 packDir / outDir 之外。
function resolveInside(baseDir, ...parts) {
  const base = path.resolve(baseDir)
  const dest = path.resolve(base, ...parts)
  if (!isInside(base, dest)) throw new Error('拒绝写出目标目录之外：' + parts.join('/'))
  return dest
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory() } catch { return false }
}
function isFile(p) {
  try { return fs.statSync(p).isFile() } catch { return false }
}
function safeJson(p) {
  try {
    const text = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
    return { ok: true, value: JSON.parse(text) }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}
function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}
function stamp(d = new Date()) {
  const p2 = (n) => String(n).padStart(2, '0')
  return String(d.getFullYear()) + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds())
}

// 凭据文件名判定：只用于「跳过」，命中即不读内容。
// 通用模式匹配 secret/token/apikey/api_key/password/credential/cookie/key 等敏感文件名。
export function isSensitiveName(name) {
  const b = path.basename(name).toLowerCase()
  if (SENSITIVE_NAMES.has(b)) return true
  if (b === '.env' || b.startsWith('.env.')) return true
  if (/secret|token|apikey|api[_-]?key|password|credential/i.test(b)) return true
  if (/\.(txt|json|ya?ml|ini|cfg|conf|env)$/.test(b) && /(key|cookie|passwd|auth)/i.test(b)) return true
  return false
}

// 解析 --home 下的相对路径；越出 --home 或绝对路径 / .. → 拒绝（不读）。
export function resolveUnderHome(homeAbs, rel) {
  const clean = String(rel).replace(/\\/g, '/').replace(/^\.\//, '')
  if (clean.startsWith('/') || /^[A-Za-z]:/.test(clean) || clean.split('/').includes('..')) return { error: '路径越界或非法（绝对路径或含 ..）' }
  const abs = path.resolve(homeAbs, ...clean.split('/').filter(Boolean))
  if (!isInside(homeAbs, abs) || samePath(homeAbs, abs)) return { error: '路径不在 --home 之内' }
  return { abs, rel: clean }
}

// ---------- copy the package (code/) ----------

function copyTree(srcDir, destDir, relBase, skippedSensitive, skippedOther) {
  fs.mkdirSync(destDir, { recursive: true })
  const entries = fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const ent of entries) {
    const rel = relBase ? relBase + '/' + ent.name : ent.name
    const src = path.join(srcDir, ent.name)
    let dst
    try { dst = resolveInside(destDir, ent.name) } catch { skippedOther.push(rel + '（目的路径越界，拒绝写出）'); continue }
    if (samePath(dst, destDir)) { skippedOther.push(rel + '（目的路径非法，拒绝写出）'); continue }
    let st
    try { st = fs.lstatSync(src) } catch { skippedOther.push(rel + '（lstat 失败）'); continue }
    if (st.isSymbolicLink()) { skippedOther.push(rel + '（symlink/junction，不跟随）'); continue }
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) { skippedOther.push(rel + '/（目录，按规则跳过）'); continue }
      // 双保险：realpath 仍须在源目录内（防 lstat 没认出的重解析点把遍历带出包外）
      let realSrc
      let realDir
      try { realSrc = fs.realpathSync(src); realDir = fs.realpathSync(srcDir) } catch { skippedOther.push(rel + '（realpath 失败，不跟随）'); continue }
      if (!isInside(realDir, realSrc)) { skippedOther.push(rel + '（realpath 越出源目录，不跟随）'); continue }
      copyTree(src, dst, rel, skippedSensitive, skippedOther)
      continue
    }
    if (!st.isFile()) { skippedOther.push(rel + '（非普通文件）'); continue }
    if (ent.name.toLowerCase() === 'backup-manifest.json') { skippedOther.push(rel + '（旧 manifest，不嵌套进 code/）'); continue }
    if (isSensitiveName(ent.name)) { skippedSensitive.push('code/' + rel); continue }
    fs.copyFileSync(src, dst)
  }
}

function collectCodeFiles(dir, prefix, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const ent of entries) {
    const abs = path.join(dir, ent.name)
    const st = fs.lstatSync(abs)
    const rel = prefix + '/' + ent.name
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) collectCodeFiles(abs, rel, out)
    else if (st.isFile()) {
      const buf = fs.readFileSync(abs)
      out.push({ path: rel, sha256: sha256Buf(buf), size: buf.length, kind: 'code' })
    }
  }
}

// ---------- text counts (never copies data) ----------

function scanJsonl(p) {
  const text = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
  let lines = 0
  let parsed = 0
  let bad = 0
  let resident = 0
  let stability180 = 0
  for (const raw of text.split(/\r?\n/)) {
    const s = raw.trim()
    if (!s) continue
    lines += 1
    try {
      const o = JSON.parse(s)
      parsed += 1
      if (o && o.resident === true) resident += 1
      if (o && typeof o.stability === 'number' && o.stability >= 180) stability180 += 1
    } catch {
      bad += 1
    }
  }
  return { lines, parsed, bad, resident, stability180 }
}

function lineCount(p) {
  let n = 0
  for (const raw of fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) if (raw.trim()) n += 1
  return n
}

// ---------- profile metadata (names / hashes only; never copies config bodies or credentials) ----------

function pickProfileDir(dshHomeAbs, explicit) {
  if (explicit) {
    const p = path.resolve(explicit)
    if (!isDir(p)) throw new UsageError('--profile-dir 不存在或不是目录：' + p)
    return { dir: p, notes: [] }
  }
  const profiles = path.join(dshHomeAbs, 'profiles')
  if (!isDir(profiles)) return { dir: '', notes: ['profiles 目录不存在：' + profiles] }
  let dirs
  try { dirs = fs.readdirSync(profiles, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort() } catch (e) {
    return { dir: '', notes: ['读 profiles 失败：' + String((e && e.message) || e)] }
  }
  if (dirs.includes('desktop')) return { dir: path.join(profiles, 'desktop'), notes: [] }
  if (dirs.length === 1) return { dir: path.join(profiles, dirs[0]), notes: [] }
  if (dirs.length === 0) return { dir: '', notes: ['profiles 下没有 profile 目录：' + profiles] }
  return { dir: '', notes: ['profiles 下有多个 profile（' + dirs.join(', ') + '），未指定 --profile-dir → 不写 profile 快照'] }
}

// 依赖规格写进 profile-metadata.json 前脱敏：裸版本范围/别名原样；
// URL/git 规格去掉 userinfo、query、fragment（可能含 token / 私仓凭据 / commit hash）。
export function redactDependencySpec(value) {
  const s = String(value == null ? '' : value).trim()
  if (!s) return s
  const urlLike = /^(?:git\+|git:|https?:|ssh:|file:|github:|gitlab:|bitbucket:|git@)/i.test(s) || s.includes('://')
  if (!urlLike) return s
  if (/^file:/i.test(s)) return 'file:***'
  if (/^(?:github|gitlab|bitbucket):/i.test(s) || /^git@[^:]+:/i.test(s)) return s.replace(/[?#].*$/, '')
  try {
    const u = new URL(s)
    if (u.username || u.password) { u.username = '***'; u.password = '' }
    u.search = ''
    u.hash = ''
    return u.toString()
  } catch {
    return s.replace(/[?#].*$/, '').replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1***@')
  }
}

function buildProfileMetadata(profileDir, dshHomeAbs, pickNotes) {
  const meta = {
    capturedAt: new Date().toISOString(),
    dshHome: dshHomeAbs,
    profileDir: profileDir || null,
    profileFound: false,
    packageName: null,
    bundles: null,
    dshDependencies: {},
    nodeModulesLinks: {},
    cordisPatchYml: null,
    notes: [...(pickNotes || [])],
  }
  if (!profileDir) return meta
  meta.profileFound = true

  const pj = safeJson(path.join(profileDir, 'package.json'))
  if (!pj.ok) meta.notes.push('profile package.json 读不到或不可解析（不记内容）')
  else {
    const j = pj.value || {}
    meta.packageName = j.name ?? null
    const bundles = j && j.dsh && j.dsh.profile ? j.dsh.profile.bundles : undefined
    meta.bundles = Array.isArray(bundles) ? bundles : null
    const deps = j && j.dependencies && typeof j.dependencies === 'object' ? j.dependencies : {}
    for (const [k, v] of Object.entries(deps)) {
      if (k.startsWith('dsh-') || k.includes('xu-core')) meta.dshDependencies[k] = redactDependencySpec(v)
    }
  }

  const nm = path.join(profileDir, 'node_modules')
  if (isDir(nm)) {
    try {
      const ents = fs.readdirSync(nm, { withFileTypes: true }).filter((e) => e.name.startsWith('dsh-') || e.name.includes('xu-core')).sort((a, b) => a.name.localeCompare(b.name))
      for (const ent of ents) {
        let target = null
        try { target = fs.readlinkSync(path.join(nm, ent.name)) } catch { target = null }
        meta.nodeModulesLinks[ent.name] = target
      }
    } catch (e) {
      meta.notes.push('读 node_modules 失败：' + String((e && e.message) || e))
    }
  } else {
    meta.notes.push('profile 下没有 node_modules 目录')
  }

  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  if (isFile(patchPath)) {
    const buf = fs.readFileSync(patchPath)
    meta.cordisPatchYml = {
      path: 'cordis.patch.yml',
      sha256: sha256Buf(buf),
      size: buf.length,
      copied: false,
      note: '只记哈希与大小，不复制正文（可能含本机配置与 token）',
    }
  } else {
    meta.notes.push('profile 下没有 cordis.patch.yml')
  }
  return meta
}

// ---------- main ----------

function run(args) {
  const homeAbs = path.resolve(args.home)
  const outAbs = path.resolve(args.out)
  const dshHomeAbs = path.resolve(args.dshHome)

  if (!isDir(homeAbs)) throw new UsageError('--home 不存在或不是目录：' + homeAbs)
  if (!isDir(dshHomeAbs)) throw new UsageError('--dsh-home 不存在或不是目录：' + dshHomeAbs)
  if (isInside(homeAbs, outAbs)) throw new UsageError('--out 不能位于 --home 之内（防止把恢复包写进数据根）：' + outAbs)
  if (isInside(PKG_ROOT, outAbs)) throw new UsageError('--out 不能位于包目录之内：' + outAbs)

  // store: zero or one directory under <home>/memory/cerebrum that contains episodes.jsonl
  const cerebrumBase = path.join(homeAbs, 'memory', 'cerebrum')
  const storeCands = isDir(cerebrumBase)
    ? fs.readdirSync(cerebrumBase, { withFileTypes: true })
        .filter((d) => d.isDirectory() && isFile(path.join(cerebrumBase, d.name, 'episodes.jsonl')))
        .map((d) => d.name)
        .sort()
    : []
  if (storeCands.length > 1) throw new UsageError('多个 store（' + storeCands.join(', ') + '）都含 episodes.jsonl，无法确定基准；请指定只含一个 store 的 --home')

  const hasStore = storeCands.length === 1
  const store = hasStore ? storeCands[0] : null
  const storeRel = hasStore ? ('memory/cerebrum/' + store) : ''
  const storeAbs = hasStore ? path.join(cerebrumBase, store) : ''
  const episodesRel = hasStore ? (storeRel + '/episodes.jsonl') : ''
  const episodesAbs = hasStore ? path.join(storeAbs, 'episodes.jsonl') : ''
  const epScan = hasStore ? scanJsonl(episodesAbs) : { lines: 0, parsed: 0, bad: 0, resident: 0, stability180: 0 }

  const picked = pickProfileDir(dshHomeAbs, args.profileDir)
  const profileMeta = buildProfileMetadata(picked.dir, dshHomeAbs, picked.notes)

  // create output dirs (only under --out)
  fs.mkdirSync(outAbs, { recursive: true })
  const baseName = stamp(new Date()) + '-xu-core-restore'
  let packDir = resolveInside(outAbs, baseName)
  let suffix = 2
  while (fs.existsSync(packDir)) { packDir = resolveInside(outAbs, baseName + '-' + suffix); suffix += 1 }
  fs.mkdirSync(packDir, { recursive: false })

  try {
    const skippedSensitive = []
    const skippedOther = []
    const warnings = []
    const dataKeyFilesMissing = []
    const files = []

    // 1) code/ — whole package copy, filtered
    const codeDir = resolveInside(packDir, 'code')
    copyTree(PKG_ROOT, codeDir, '', skippedSensitive, skippedOther)
    collectCodeFiles(codeDir, 'code', files)

    // 2) data/ — NOT copied; only read-only sha256/size manifest of key files (all resolved under --home, no credentials)
    const keyDataRel = [
      'memory/wiki/SOUL.md',
      'memory/wiki/pages/us.md',
      'memory/wiki/pages/tone.md',
      'memory/wiki/index.md',
    ]
    if (hasStore) {
      keyDataRel.push(
        episodesRel,
        storeRel + '/affect.json',
        storeRel + '/personality.json',
        storeRel + '/self.json',
        storeRel + '/concepts.json',
      )
    } else {
      warnings.push('全新空库：未找到 cerebrum store，仅打包代码、清单与配置模板（无存量记忆元数据）')
    }
    for (const rel of keyDataRel) {
      if (isSensitiveName(rel)) { skippedSensitive.push('data/' + rel); continue }
      const r = resolveUnderHome(homeAbs, rel)
      if (r.error) { skippedOther.push('data/' + rel + '（' + r.error + '；跳过不读）'); continue }
      if (!isFile(r.abs)) { dataKeyFilesMissing.push(rel); continue }
      const buf = fs.readFileSync(r.abs)
      files.push({ path: 'data/' + r.rel, sha256: sha256Buf(buf), size: buf.length, kind: 'data-hash-only' })
    }

    // 3) counts (text statistics; null + note where no such file exists)
    const counts = {
      episodes: epScan.lines,
      episodeLinesParsed: epScan.parsed,
      episodeBadLines: epScan.bad,
      resident: epScan.resident,
      episodeStability180: epScan.stability180,
      concepts: null,
      permastore: null,
    }
    const countNotes = {
      episodes: hasStore
        ? 'episodes.jsonl 非空行数（解析成功 ' + epScan.parsed + '，坏行 ' + epScan.bad + '；resident=true ' + epScan.resident + ' 条；stability>=180 ' + epScan.stability180 + ' 条）'
        : '全新空库：尚未创建 cerebrum store / episodes.jsonl',
      concepts: '',
      permastore: '',
    }
    const conceptsJsonl = hasStore ? path.join(storeAbs, 'concepts.jsonl') : ''
    if (hasStore && isFile(conceptsJsonl)) {
      counts.concepts = lineCount(conceptsJsonl)
      countNotes.concepts = 'concepts.jsonl 非空行数'
    } else {
      countNotes.concepts = hasStore
        ? 'concepts.jsonl 不存在 → skip（null）；本 store 用 concepts.json（对象），运行期概念数以 /state 的 memory.concepts 为准'
        : '全新空库 → skip（null）'
    }
    const permastoreFiles = hasStore ? fs.readdirSync(storeAbs).filter((n) => /^permastore.*\.jsonl$/i.test(n)).sort() : []
    if (permastoreFiles.length) {
      let sum = 0
      for (const n of permastoreFiles) sum += lineCount(path.join(storeAbs, n))
      counts.permastore = sum
      countNotes.permastore = 'permastore*.jsonl 非空行合计（' + permastoreFiles.join(', ') + '）'
    } else {
      countNotes.permastore = hasStore
        ? '无独立 permastore*.jsonl 文件 → skip（null）；运行期 memory.permastore 是 episodes 中 stability>=180 的派生量（文本侧参考 counts.episodeStability180）'
        : '全新空库 → skip（null）'
    }

    // 4) profile metadata snapshot
    fs.writeFileSync(resolveInside(packDir, 'profile-metadata.json'), JSON.stringify(profileMeta, null, 2) + '\n', 'utf8')

    // 5) copies of RESTORE.md / template / requirements / CREDENTIALS at the pack root (code/ already contains them)
    const copyIfExists = (srcRel, dstName, required) => {
      if (dstName !== path.basename(dstName)) throw new Error('拒绝写出：目标名含路径分隔符 ' + dstName)
      const dst = resolveInside(packDir, dstName)
      if (samePath(dst, packDir)) throw new Error('拒绝写出：目标路径非法 ' + dstName)
      const src = path.join(PKG_ROOT, ...srcRel.split('/'))
      if (!isFile(src)) {
        if (required) warnings.push('缺源文件 ' + srcRel + '（未复制到恢复包根）')
        return false
      }
      fs.copyFileSync(src, dst)
      return true
    }
    copyIfExists('docs/RESTORE.md', 'RESTORE.md', true)
    copyIfExists('cordis.patch.yml.template', 'cordis.patch.yml.template', true)
    copyIfExists('requirements.txt', 'requirements.txt', true)
    copyIfExists('CREDENTIALS.md', 'CREDENTIALS.md', true)

    // 6) manifest
    const manifest = {
      schema: 'xu-core-restore-manifest/1',
      createdAt: new Date().toISOString(),
      producedBy: 'scripts/make-restore-pack.mjs',
      dshVersionTarget: DSH_VERSION_TARGET,
      sourceHome: homeAbs,
      packageRoot: PKG_ROOT,
      store,
      files,
      counts,
      countNotes,
      countMethod: '文本统计（不启动 DSH、不调用真实真身进行写操作）：episodes=episodes.jsonl 非空行数；concepts=concepts.jsonl 非空行数（不存在则 null）；permastore=permastore*.jsonl 非空行数（不存在则 null）',
      dataPolicy: {
        cerebrumDataCopied: false,
        credentialsCopied: false,
        note: '数据大备份由既有 backup.cmd 产出，本脚本只负责代码+清单+配置模板；不复制凭据。files 里的 data/... 条目只是关键数据文件的 sha256/size 清单（不读入恢复包）；恢复数据请用 memory\\backup\\backup.cmd 产出的 dsh-backup-*.zip。',
      },
      skippedSensitive,
      skippedOther,
      dataKeyFilesMissing,
      warnings,
      profileMetadata: 'profile-metadata.json',
    }
    fs.writeFileSync(resolveInside(packDir, 'backup-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')

    const readme = [
      'dsh-xu-core 恢复包（独立恢复打包脚本产出；Phase 3 演练用）',
      '',
      '数据大备份由既有 memory\\backup\\backup.cmd 产出；本包只负责 代码 + 清单 + 配置模板；不复制凭据。',
      '本包不包含活的 cerebrum 数据内容：backup-manifest.json 的 data/... 条目只是关键数据文件的 sha256/size 与文本计数基准。',
      'code\\ 是 dsh-xu-core 整包副本（node_modules / __pycache__ / symlink / 凭据文件名已跳过）。',
      'profile-metadata.json 只记 profile 元数据（bundles / dsh-* dependencies / node_modules link 目标）；cordis.patch.yml 只记 sha256+size，不复制正文。',
      '恢复步骤见 RESTORE.md（code\\docs\\RESTORE.md 同文）；凭据清单见 CREDENTIALS.md（只列名字/位置，无值）。',
      '',
    ].join('\r\n')
    fs.writeFileSync(resolveInside(packDir, 'README-FIRST.txt'), readme, 'utf8')

    // 7) stdout summary
    const codeCount = files.filter((f) => f.kind === 'code').length
    const dataCount = files.filter((f) => f.kind === 'data-hash-only').length
    const lines = [
      'dsh-xu-core make-restore-pack（独立恢复打包；不改 backup.ps1）',
      'home:     ' + homeAbs,
      'dsh-home: ' + dshHomeAbs,
      'profile:  ' + (profileMeta.profileFound ? profileMeta.profileDir : '（未找到 / 未指定）'),
      'code/:    ' + codeCount + ' 个文件已复制；跳过凭据名 ' + skippedSensitive.length + ' 个，跳过其它 ' + skippedOther.length + ' 项',
      'data/:    不复制活数据；关键文件哈希 ' + dataCount + ' 个，缺失 ' + dataKeyFilesMissing.length + ' 个',
      'counts:   episodes=' + counts.episodes + '（parsed ' + counts.episodeLinesParsed + ', bad ' + counts.episodeBadLines + ', resident ' + counts.resident + '） concepts=' + (counts.concepts === null ? 'null(skip)' : counts.concepts) + ' permastore=' + (counts.permastore === null ? 'null(skip)' : counts.permastore),
      'profile-metadata.json: ' + (profileMeta.profileFound ? '已写' : '已写（profileFound=false）') + (profileMeta.notes.length ? '；notes: ' + profileMeta.notes.join('；') : ''),
      '说明：数据大备份由既有 backup.cmd 产出，本脚本只负责 代码+清单+配置模板；不复制凭据。',
      '输出目录：' + packDir,
    ]
    for (const w of warnings) lines.push('warn: ' + w)
    return { packDir, manifest, lines }
  } catch (e) {
    // only remove the directory we just created in this run
    try { fs.rmSync(packDir, { recursive: true, force: true }) } catch {}
    throw e
  }
}

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write('make-restore-pack.mjs: ' + e.message + '\n\n' + USAGE + '\n')
      process.exitCode = 2
      return
    }
    throw e
  }
  if (args.help) {
    process.stdout.write(USAGE + '\n')
    return
  }
  try {
    const { lines } = run(args)
    process.stdout.write(lines.join('\n') + '\n')
    process.exitCode = 0
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write('make-restore-pack.mjs: ' + e.message + '\n\n' + USAGE + '\n')
      process.exitCode = 2
      return
    }
    process.stderr.write('make-restore-pack.mjs 错误：' + String((e && e.stack) || e) + '\n')
    process.exitCode = 1
  }
}

export { isInside, resolveInside, parseArgs, UsageError }

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false
  const self = fileURLToPath(metaUrl)
  try { return normPath(fs.realpathSync(process.argv[1])) === normPath(fs.realpathSync(self)) } catch { return samePath(process.argv[1], self) }
}

// 只有直接运行时才执行 main；被 import 时只暴露 helper（测试用）。
if (isMainModule(import.meta.url)) main()
