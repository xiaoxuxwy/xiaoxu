/**
 * dsh-redact-panel — local document redaction panel (Host half).
 *
 * Local data dir: ~/.dsh/redact-panel/  (override: DSH_REDACT_DATA_DIR)
 *   redact-settings.json  { enabled, dirs:{pending,masked,restored,maps}, scanDirs:[], customTerms:[] }
 *   redact-job.json, redact-hits.json
 * Default dirs: ~/RedactPanel/{1.未脱密, 2.已脱密, 3.处理还原后的材料, 4.映射表}
 * The redaction engine ships inside this package: engine/redact.py
 * Python is resolved from DSH_REDACT_PYTHON, the DSH bundled runtime under
 * ~/.dsh/dsh-runtimes/<runtime>/dependencies/python, or python / python3 on PATH.
 *
 * Routes: GET /api/redact/state, POST /api/redact/set, POST /api/redact/batch
 * Tool:   redact_status
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-redact-panel'
export const inject = ['webServer', 'tools']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(HERE, '..')
const REDACT_PY = path.join(PKG_ROOT, 'engine', 'redact.py')
const INNER = process.env.DSH_REDACT_DATA_DIR || path.join(os.homedir(), '.dsh', 'redact-panel')
const SETTINGS = path.join(INNER, 'redact-settings.json')
const JOB_FILE = path.join(INNER, 'redact-job.json')
const HITS_FILE = path.join(INNER, 'redact-hits.json')

const API = '/api/redact/state'
const API_SET = '/api/redact/set'
const API_BATCH = '/api/redact/batch'

// 面板列出来的文件类型（redact.py 能读的只有 docx/xlsx/pdf/txt/md/csv）
const LIST_EXTS = new Set(['.docx', '.xlsx', '.pdf', '.doc'])
// 批量能跑的：office 两个 + PDF（PDF 走 OCR 分支，产物是 docx）
const DOC_EXTS = new Set(['.docx', '.xlsx'])

const MAX_TERMS = 50
const MAX_TERM_LEN = 40

const DEFAULT_BASE = path.join(os.homedir(), 'RedactPanel')
const DEFAULT_DIRS = {
  pending: path.join(DEFAULT_BASE, '1.未脱密'),
  masked: path.join(DEFAULT_BASE, '2.已脱密'),
  restored: path.join(DEFAULT_BASE, '3.处理还原后的材料'),
  maps: path.join(DEFAULT_BASE, '4.映射表'),
}
const DIR_KEYS = ['pending', 'masked', 'restored', 'maps']
const STALE_MS = 30 * 60_000 // job 文件 30 分钟没动 = 按中断处理

// ---------------------------------------------------------------- 杂项

function msgOf(e) {
  return String((e && e.message) || e)
}

function readText(p) {
  return fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
}

function pad(n) {
  return String(n).padStart(2, '0')
}

/** 本地 YYYY-MM-DD HH:mm:ss（显示用，不写 UTC） */
function stampSec(d) {
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  )
}

function normDir(p) {
  let s = String(p || '').trim()
  if (!s) return ''
  s = s.replace(/[\\/]+$/, '')
  if (/^[A-Za-z]:$/.test(s)) s += '\\'
  return s
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- 配置

function readSettings() {
  let s = null
  try {
    s = JSON.parse(readText(SETTINGS))
  } catch {
    s = null
  }
  if (!s || typeof s !== 'object') s = {}

  const rawDirs = s.dirs && typeof s.dirs === 'object' ? s.dirs : {}
  const dirs = {}
  for (const k of DIR_KEYS) {
    dirs[k] = normDir(rawDirs[k]) || DEFAULT_DIRS[k]
  }

  const extra = []
  const seen = new Set([dirs.pending.toLowerCase()])
  for (const raw of Array.isArray(s.scanDirs) ? s.scanDirs : []) {
    const d = normDir(raw)
    if (!d) continue
    const k = d.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    extra.push(d)
    if (extra.length >= 20) break
  }

  return { enabled: s.enabled !== false, dirs, scanDirs: extra, customTerms: normTerms(s.customTerms) }
}

/** 自定义脱敏词：去空、去重（不区分大小写）、单条 ≤40 字、最多 50 条 */
function normTerms(v) {
  const out = []
  if (!Array.isArray(v)) return out
  const seen = new Set()
  for (const raw of v) {
    if (typeof raw !== 'string') continue
    const t = raw.trim()
    if (!t || t.length > MAX_TERM_LEN) continue
    const k = t.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(t)
    if (out.length >= MAX_TERMS) break
  }
  return out
}

function writeSettings(v) {
  fs.mkdirSync(INNER, { recursive: true })
  const dirs = {}
  for (const k of DIR_KEYS) dirs[k] = v.dirs[k] || DEFAULT_DIRS[k]
  const body = JSON.stringify(
    {
      enabled: v.enabled !== false,
      dirs,
      scanDirs: v.scanDirs || [],
      customTerms: normTerms(v.customTerms),
    },
    null,
    2,
  )
  fs.writeFileSync(SETTINGS, body + '\n', 'utf8')
}

// ---------------------------------------------------------------- hash 缓存
// 每读一次状态都给整目录算 sha256 太贵。key 用 path+size+mtime，文件一动就失效。
const hashCache = new Map()

function sha256File(fp, st) {
  if (st.size > 200 * 1024 * 1024) return ''
  const key = `${fp}|${st.size}|${Math.round(st.mtimeMs)}`
  const hit = hashCache.get(key)
  if (hit) return hit
  try {
    const h = crypto.createHash('sha256')
    h.update(fs.readFileSync(fp))
    const v = h.digest('hex')
    if (hashCache.size > 2000) hashCache.clear()
    hashCache.set(key, v)
    return v
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------- 已脱敏（4.映射表）

function listFiles(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile())
  } catch {
    return []
  }
}

/**
 * 扫 dirs.maps 里的 *.json（不递归）。
 *
 * map.json 的真实键（2026-12-01 用 Get-Content 看过原件，不是猜的）：
 *   version / created / source / source_sha256 / terms_file / masked_out /
 *   designation_collisions / entities[{designation,original,type,label,count}]
 *
 * 「files」map.json 里没有 → 从 map.masked_out 取脱敏产物；
 * 没有 masked_out 就按约定推 dirs.masked\<原名>.masked.txt。这是推断项。
 */
function scanMasked(mapsDir, maskedDir) {
  const items = []
  const hashes = new Set()

  for (const e of listFiles(mapsDir)) {
    if (!/\.json$/i.test(e.name)) continue
    const mapPath = path.join(mapsDir, e.name)
    let map = null
    try {
      map = JSON.parse(readText(mapPath))
    } catch {
      items.push({
        map: e.name,
        mapPath,
        createdAt: '',
        source: '',
        entities: 0,
        files: [],
        error: '这个 json 读不出来（不是合法 JSON）',
      })
      continue
    }
    if (!map || typeof map !== 'object') continue

    const sha = typeof map.source_sha256 === 'string' ? map.source_sha256 : ''
    if (sha) hashes.add(sha)

    const candidates = []
    if (typeof map.masked_out === 'string' && map.masked_out) candidates.push(map.masked_out)
    if (typeof map.source === 'string' && map.source) {
      candidates.push(path.join(maskedDir, path.basename(map.source) + '.masked.txt'))
    }
    const files = []
    const seen = new Set()
    for (const c of candidates) {
      const key = c.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      try {
        const st = fs.statSync(c)
        if (st.isFile()) files.push({ name: path.basename(c), at: stampSec(st.mtime), path: c })
      } catch {
        /* 产物被删/挪走了：不报错，只是这一栏空 */
      }
    }

    items.push({
      map: e.name,
      mapPath,
      createdAt: typeof map.created === 'string' ? map.created : '',
      source: typeof map.source === 'string' ? map.source : '',
      entities: Array.isArray(map.entities) ? map.entities.length : 0,
      files,
      error: null,
    })
  }

  items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  return { items, hashes }
}

// ---------------------------------------------------------------- 未脱敏（1 + scanDirs）

function scanPending(dirsList, maskedHashes) {
  const out = []
  for (const dir of dirsList) {
    const group = { dir, error: null, files: [] }
    let st = null
    try {
      st = fs.statSync(dir)
    } catch {
      group.error = '目录不存在'
      out.push(group)
      continue
    }
    if (!st.isDirectory()) {
      group.error = '不是目录'
      out.push(group)
      continue
    }
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (e) {
      group.error = '读不到：' + msgOf(e)
      out.push(group)
      continue
    }
    for (const e of entries) {
      if (!e.isFile()) continue
      if (e.name.startsWith('~$') || e.name.startsWith('.')) continue // Office 锁文件 / 隐藏文件
      const ext = path.extname(e.name).toLowerCase()
      if (!LIST_EXTS.has(ext)) continue
      const fp = path.join(dir, e.name)
      let s = null
      try {
        s = fs.statSync(fp)
      } catch {
        continue
      }
      const sha = sha256File(fp, s)
      group.files.push({
        name: e.name,
        path: fp,
        sizeKB: Math.round(s.size / 102.4) / 10,
        mtime: stampSec(s.mtime),
        masked: !!sha && maskedHashes.has(sha),
      })
    }
    group.files.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)))
    out.push(group)
  }
  return out
}

// ---------------------------------------------------------------- 批量任务

let jobBusy = false

function normHits(v) {
  const out = {}
  if (!v || typeof v !== 'object') return out
  for (const [k, n] of Object.entries(v)) {
    const c = Number(n)
    if (typeof k === 'string' && k && Number.isFinite(c) && c > 0) out[k] = c
  }
  return out
}

function writeJob(j) {
  try {
    fs.mkdirSync(INNER, { recursive: true })
    const body = {
      total: Number(j.total) || 0,
      done: Number(j.done) || 0,
      totalDocs: Number(j.totalDocs) || 0,
      doneDocs: Number(j.doneDocs) || 0,
      totalPdf: Number(j.totalPdf) || 0,
      donePdf: Number(j.donePdf) || 0,
      current: String(j.current || ''),
      kind: j.kind === 'pdf' ? 'pdf' : '',
      page: Number(j.page) || 0,
      pages: Number(j.pages) || 0,
      termHits: normHits(j.termHits),
      startedAt: String(j.startedAt || ''),
      finishedAt: j.finishedAt ? String(j.finishedAt) : null,
      errors: Array.isArray(j.errors) ? j.errors.slice(-200) : [],
    }
    fs.writeFileSync(JOB_FILE, JSON.stringify(body, null, 2) + '\n', 'utf8')
  } catch {
    /* 写不了就只是没有进度，任务照跑 */
  }
}

function readJob() {
  let j = null
  let mtime = 0
  try {
    j = JSON.parse(readText(JOB_FILE))
    mtime = fs.statSync(JOB_FILE).mtimeMs
  } catch {
    return null
  }
  if (!j || typeof j !== 'object') return null
  const out = {
    total: Number(j.total) || 0,
    done: Number(j.done) || 0,
    totalDocs: Number(j.totalDocs) || 0,
    doneDocs: Number(j.doneDocs) || 0,
    totalPdf: Number(j.totalPdf) || 0,
    donePdf: Number(j.donePdf) || 0,
    current: String(j.current || ''),
    kind: j.kind === 'pdf' ? 'pdf' : '',
    page: Number(j.page) || 0,
    pages: Number(j.pages) || 0,
    termHits: normHits(j.termHits),
    startedAt: String(j.startedAt || ''),
    finishedAt: j.finishedAt ? String(j.finishedAt) : null,
    errors: Array.isArray(j.errors) ? j.errors : [],
  }
  // 没写 finishedAt 但文件已经半小时没动 → DSH 重启/插件重载把它丢了，按中断收尾。
  if (!out.finishedAt && mtime > 0 && Date.now() - mtime > STALE_MS) {
    out.finishedAt = new Date().toISOString()
    out.current = ''
    out.kind = ''
    out.page = 0
    out.pages = 0
    out.errors = [...out.errors, { file: '', error: '超过 30 分钟没有进度，按中断处理' }].slice(-200)
    writeJob(out)
  }
  return out
}

function quoteArg(s) {
  return '"' + String(s).replace(/"/g, '') + '"'
}

/**
 * 产物路径：2.已脱密\<原文件名>.masked.txt（PDF 是 .masked.docx）+ 4.映射表\<原文件名>.map.json
 * 「原文件名」带扩展名（test.docx → test.docx.map.json），这样 a.docx / a.xlsx 不会撞。
 * 撞名（同名文件又脱一次）就加 -2/-3…，映射表长期保留，绝不覆盖旧的。
 */
function outTargets(srcPath, dirs) {
  const base = path.basename(srcPath)
  const isPdf = path.extname(srcPath).toLowerCase() === '.pdf'
  const suffix = isPdf ? '.masked.docx' : '.masked.txt'
  for (let n = 1; n <= 99; n++) {
    const stem = n === 1 ? base : `${base}-${n}`
    const mapPath = path.join(dirs.maps, stem + '.map.json')
    const outPath = path.join(dirs.masked, stem + suffix)
    if (!fs.existsSync(mapPath) && !fs.existsSync(outPath)) return { outPath, mapPath, isPdf }
  }
  return {
    outPath: path.join(dirs.masked, base + suffix),
    mapPath: path.join(dirs.maps, base + '.map.json'),
    isPdf,
  }
}

function readHitsFile() {
  try {
    return normHits(JSON.parse(readText(HITS_FILE)))
  } catch {
    return {}
  }
}

let resolvedPython = null

/** Resolve a Python interpreter: env override, DSH bundled runtime, or PATH names. */
function resolvePython() {
  if (resolvedPython !== null) return resolvedPython || null
  const cands = []
  if (process.env.DSH_REDACT_PYTHON) cands.push(process.env.DSH_REDACT_PYTHON)
  if (process.platform === 'win32') {
    const rt = path.join(os.homedir(), '.dsh', 'dsh-runtimes')
    const names = []
    try {
      const dirs = fs.readdirSync(rt)
      if (dirs.includes('dsh-primary-runtime')) names.push('dsh-primary-runtime')
      for (const d of dirs) if (!/\.previous$/i.test(d) && !names.includes(d)) names.push(d)
    } catch { /* no bundled runtime */ }
    for (const d of names) {
      const p = path.join(rt, d, 'dependencies', 'python', 'python.exe')
      if (fs.existsSync(p)) cands.push(p)
    }
    for (const n of ['python.exe', 'py.exe']) cands.push(n)
  } else {
    for (const n of ['python3', 'python']) cands.push(n)
  }
  for (const c of cands) {
    const isPath = c.includes(path.sep) || c.includes('/')
    if (!isPath || fs.existsSync(c)) { resolvedPython = c; return c }
  }
  resolvedPython = ''
  return null
}

/** onPage({page,pages})：PDF 每页开始时报一次（redact.py 打 PROGRESS 行）。成功返回 { ok:true, hits } */
function runMask(srcPath, dirs, onPage) {
  return new Promise((resolve) => {
    let t = null
    try {
      t = outTargets(srcPath, dirs)
    } catch (e) {
      return resolve({ ok: false, error: '算输出路径失败：' + msgOf(e) })
    }
    try {
      fs.unlinkSync(HITS_FILE)
    } catch {
      /* 没有上一次的命中文件 */
    }
    const py = resolvePython()
    if (!py) return resolve({ ok: false, error: '找不到 Python 解释器：安装 Python 3 并放到 PATH，或设置环境变量 DSH_REDACT_PYTHON' })
    const args = ['-X', 'utf8', REDACT_PY, 'mask', srcPath, '--out', t.outPath, '--map', t.mapPath, '--hits', HITS_FILE]
    let child = null
    try {
      child = spawn(py, args, {
        cwd: PKG_ROOT,
        windowsHide: true,
        env: { ...process.env, DSH_REDACT_SETTINGS: SETTINGS, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      })
    } catch (e) {
      return resolve({ ok: false, error: '起进程失败：' + msgOf(e) })
    }
    let errText = ''
    let settled = false
    const finish = (v) => {
      if (!settled) {
        settled = true
        resolve(v)
      }
    }
    // PDF 要 OCR，给足时间
    const timer = setTimeout(
      () => {
        try {
          child.kill()
        } catch {
          /* 已经没了 */
        }
        finish({ ok: false, error: '单个文件超时，放弃' })
      },
      t.isPdf ? 20 * 60_000 : 10 * 60_000,
    )

    // stdout 只用来读页进度，别的一律不落盘（防真名进日志）
    try {
      const rl = createInterface({ input: child.stdout })
      rl.on('line', (ln) => {
        const m = /^PROGRESS page (\d+) (\d+)\s*$/.exec(String(ln).trim())
        if (m && typeof onPage === 'function') {
          try {
            onPage({ page: Number(m[1]) || 0, pages: Number(m[2]) || 0 })
          } catch {
            /* 进度写失败不影响脱敏 */
          }
        }
      })
    } catch {
      /* 拿不到 stdout 就只是没有页进度 */
    }
    if (child.stderr) child.stderr.on('data', (d) => (errText += String(d)))
    child.on('error', (e) => {
      clearTimeout(timer)
      finish({ ok: false, error: '起进程失败：' + msgOf(e) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) return finish({ ok: true, hits: readHitsFile() })
      const tail = errText.replace(/\s+/g, ' ').trim()
      finish({ ok: false, error: `exit ${code}${tail ? '：' + tail.slice(0, 240) : ''}` })
    })
  })
}

function startBatch() {
  if (jobBusy) return { ok: false, error: '已经有一批在跑，等它跑完' }
  const s = readSettings()
  if (!s.enabled) return { ok: false, error: '脱敏开关是关的（面板里打开）' }

  const { hashes } = scanMasked(s.dirs.maps, s.dirs.masked)
  const groups = scanPending([s.dirs.pending, ...s.scanDirs], hashes)
  const docTodo = []
  const pdfTodo = []
  const errors = []
  for (const g of groups) {
    if (g.error) {
      errors.push({ file: g.dir, error: g.error })
      continue
    }
    for (const f of g.files) {
      if (f.masked) continue
      const ext = path.extname(f.name).toLowerCase()
      if (ext === '.pdf') {
        pdfTodo.push(f)
        continue
      }
      if (DOC_EXTS.has(ext)) {
        docTodo.push(f)
        continue
      }
      errors.push({ file: f.path, error: '.doc 要先另存成 .docx' })
    }
  }

  const todo = [...docTodo, ...pdfTodo]

  const now = new Date()
  const job = {
    total: todo.length,
    done: 0,
    totalDocs: docTodo.length,
    doneDocs: 0,
    totalPdf: pdfTodo.length,
    donePdf: 0,
    current: '',
    kind: '',
    page: 0,
    pages: 0,
    termHits: {},
    startedAt: now.toISOString(),
    finishedAt: todo.length ? null : now.toISOString(),
    errors,
  }
  writeJob(job)
  if (!todo.length) return { ok: true, job, note: '没有要脱敏的文件' }

  jobBusy = true
  const dirs = s.dirs
  ;(async () => {
    try {
      for (const f of todo) {
        const isPdf = path.extname(f.name).toLowerCase() === '.pdf'
        job.current = f.path
        job.kind = isPdf ? 'pdf' : ''
        job.page = 0
        job.pages = 0
        writeJob(job) // 每次写都是一次心跳（mtime）
        const r = await runMask(
          f.path,
          dirs,
          isPdf
            ? (p) => {
                job.page = p.page
                job.pages = p.pages
                writeJob(job)
              }
            : null,
        )
        if (r.ok) {
          job.done++
          if (isPdf) job.donePdf++
          else job.doneDocs++
          for (const [k, n] of Object.entries(r.hits || {})) {
            job.termHits[k] = (job.termHits[k] || 0) + n
          }
        } else if (job.errors.length < 200) {
          job.errors.push({ file: f.path, error: r.error || '失败' })
        }
        job.kind = ''
        job.page = 0
        job.pages = 0
        writeJob(job)
      }
    } catch (e) {
      job.errors.push({ file: '', error: '任务中断：' + msgOf(e) })
    } finally {
      job.current = ''
      job.kind = ''
      job.page = 0
      job.pages = 0
      job.finishedAt = new Date().toISOString()
      writeJob(job)
      jobBusy = false
    }
  })()

  return { ok: true, job }
}

// ---------------------------------------------------------------- 状态

function snapshot() {
  const s = readSettings()
  const { items, hashes } = scanMasked(s.dirs.maps, s.dirs.masked)
  const dirsExist = {}
  for (const k of DIR_KEYS) dirsExist[k] = isDir(s.dirs[k])
  return {
    ok: true,
    enabled: s.enabled,
    dirs: s.dirs,
    dirsExist,
    scanDirs: s.scanDirs,
    customTerms: s.customTerms,
    masked: items,
    pending: scanPending([s.dirs.pending, ...s.scanDirs], hashes),
    job: readJob(),
  }
}

// ---------------------------------------------------------------- HTTP 小工具

function sameOrigin(req) {
  try {
    const origin = req.headers.origin
    if (!origin) return true
    const host = req.headers.host
    return !!host && origin.endsWith(host)
  } catch {
    return true
  }
}

function send(reply, code, obj) {
  try {
    reply.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    reply.end(JSON.stringify(obj))
  } catch {
    /* 连接已断 */
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let buf = ''
    let done = false
    const finish = (v) => {
      if (!done) {
        done = true
        resolve(v)
      }
    }
    try {
      req.on('data', (c) => {
        buf += c
        if (buf.length > 64_000) finish(null)
      })
      req.on('end', () => {
        try {
          finish(buf ? JSON.parse(buf) : {})
        } catch {
          finish(null)
        }
      })
      req.on('error', () => finish(null))
    } catch {
      finish(null)
    }
  })
}

function mergeSettings(patch) {
  const cur = readSettings()
  const next = {
    enabled: cur.enabled,
    dirs: { ...cur.dirs },
    scanDirs: cur.scanDirs.slice(),
    customTerms: cur.customTerms.slice(),
  }
  if (patch && typeof patch === 'object') {
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
    if (patch.dirs && typeof patch.dirs === 'object') {
      // 面板这一版不暴露出入口，但接口允许改（换盘/换目录时不必手改 JSON）
      for (const k of DIR_KEYS) {
        const d = normDir(patch.dirs[k])
        if (d) next.dirs[k] = d
      }
    }
    if (Array.isArray(patch.scanDirs)) {
      const extra = []
      const seen = new Set([next.dirs.pending.toLowerCase()])
      for (const raw of patch.scanDirs) {
        const d = normDir(raw)
        if (!d) continue
        const key = d.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        extra.push(d)
        if (extra.length >= 20) break
      }
      next.scanDirs = extra
    }
    if (Array.isArray(patch.customTerms)) next.customTerms = normTerms(patch.customTerms)
  }
  writeSettings(next)
  return next
}

// ---------------------------------------------------------------- 工具

function buildTools() {
  return [
    {
      name: 'redact_status',
      description:
        '脱敏系统状态：开关是否打开、四个固定目录（1.未脱密 / 2.已脱密 / 3.处理还原后 / 4.映射表）在不在、' +
        '已脱敏材料（4.映射表里的 *.json 汇总）、自定义脱敏词（customTerms）与各自命中数、' +
        '1.未脱密与额外扫描目录里还没脱敏的 .docx/.xlsx/.pdf/.doc、批量任务进度（文档 / PDF 两条）。' +
        'PDF 走 200dpi 渲染 + 文字层优先/OCR 兜底，产物是 2.已脱密 里的 .docx。' +
        '开关关着时 redact.py 引擎会拒绝执行（exit 4）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
      },
      execute: async () => snapshot(),
    },
  ]
}

// ---------------------------------------------------------------- 入口

export function apply(ctx) {
  const disposers = []

  // ---- HTTP ----
  let routeOk = false
  try {
    const ws = ctx.get?.('webServer') ?? ctx.webServer
    if (ws && typeof ws.register === 'function') {
      const onState = async (req, reply) => {
        if (!sameOrigin(req)) return send(reply, 403, { ok: false, error: 'cross-origin rejected' })
        try {
          return send(reply, 200, snapshot())
        } catch (e) {
          return send(reply, 500, { ok: false, error: msgOf(e) })
        }
      }
      const onSet = async (req, reply) => {
        if (!sameOrigin(req)) return send(reply, 403, { ok: false, error: 'cross-origin rejected' })
        const body = await readBody(req)
        if (!body) return send(reply, 400, { ok: false, error: 'bad json body' })
        try {
          mergeSettings(body)
          return send(reply, 200, snapshot())
        } catch (e) {
          return send(reply, 500, { ok: false, error: msgOf(e) })
        }
      }
      const onBatch = async (req, reply) => {
        if (!sameOrigin(req)) return send(reply, 403, { ok: false, error: 'cross-origin rejected' })
        await readBody(req) // 目前不收参数，等读完免得连接挂着
        try {
          const r = startBatch()
          return send(reply, r.ok ? 200 : 409, { ...r, job: readJob() })
        } catch (e) {
          return send(reply, 500, { ok: false, error: msgOf(e) })
        }
      }
      disposers.push(ws.register({ kind: 'exact', path: API, handler: onState }))
      disposers.push(ws.register({ kind: 'exact', path: API_SET, handler: onSet }))
      disposers.push(ws.register({ kind: 'exact', path: API_BATCH, handler: onBatch }))
      routeOk = true
    }
  } catch {
    routeOk = false
  }

  // ---- 工具 ----
  let toolOk = false
  try {
    if (ctx.tools && typeof ctx.tools.register === 'function') {
      for (const def of buildTools()) {
        ctx.effect(() => ctx.tools.register(def), `redact:tool:${def.name}`)
      }
      toolOk = true
    }
  } catch {
    toolOk = false
  }

  try {
    ctx.logger?.info?.(`[dsh-redact-panel] 路由 ${routeOk ? 'OK' : '不可用'} · 工具 ${toolOk ? 'OK' : '不可用'} · ${SETTINGS}`)
  } catch {
    /* 没 logger */
  }

  return () => {
    for (const d of disposers) {
      try {
        d()
      } catch {
        /* 已释放 */
      }
    }
  }
}
