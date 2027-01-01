// dsh-our-sense-private — Host 半（观听·见微 自用私有增强；不进公开包）
//
// 职责：
//   1. 注册 6 个私有 Agent 工具：
//      - 人脸库：face_library_add / face_library_list / face_library_name /
//                face_library_delete / face_library_match
//      - 面部可见线索：facial_cues（纯可见外观，不判断真实情绪）
//   2. 实现方式：child_process.spawn 调 <python> -X utf8 <cli> <args>（解析见 pythonLauncher），
//      读 stdout JSON（CLI 全部输出 JSON）；不打印、不记录图片内容。
//      Windows 上 .cmd 不能直接 shell:false spawn：这里走 cmd.exe /d /s /c + 手工引号 +
//      windowsVerbatimArguments（实测 shell:true 会把含空格的中文路径拆坏）。
//   3. 每次调用独立短命进程，超时默认 25s、上限 30s，超时杀进程树。
//   4. 数据：人脸库默认 <包根>\data\faces\gallery.json（可用 env
//      FACE_DATA_DIR 覆盖；本轮测试只用临时目录，不污染正式库）。
//
// 边界：仅自用、仅本地；结果只作线索；不代替真实情绪/身份核实。

import path from 'node:path'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-our-sense-private'
export const inject = ['tools', 'webServer']

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORKSPACE_ROOT = path.resolve(PKG_ROOT, '..', '..') // 旧布局兼容：<workspace>/tools/our-sense-private
const LEGACY_PY = path.join(WORKSPACE_ROOT, 'tools', 'py.cmd')
const FACE_CLI = path.join(PKG_ROOT, 'face_cli.py')
const CUE_CLI = path.join(PKG_ROOT, 'cue_cli.py')
const DEFAULT_TIMEOUT_MS = 25000
const MAX_TIMEOUT_MS = 30000

export const TOOL_NAMES = [
  'face_library_add',
  'face_library_list',
  'face_library_name',
  'face_library_delete',
  'face_library_match',
  'facial_cues',
]

function trimEnv(v) {
  if (v === undefined || v === null) return ''
  return String(v).trim()
}

const IS_WIN = process.platform === 'win32'

/** 是否像路径（含分隔符/盘符）；不像路径的裸命令交给 cmd / PATH 解析。 */
function looksLikePath(p) {
  const s = String(p || '')
  return path.isAbsolute(s) || /[\\/]/.test(s)
}

function isFile(p) {
  try { return fs.existsSync(p) && fs.statSync(p).isFile() } catch { return false }
}

/** 在 PATH 里找真实存在的可执行文件（不执行它）；Windows 跳过 WindowsApps 商店占位符。 */
function findOnPath(names) {
  const raw = String(process.env.PATH || process.env.Path || '')
  const dirs = raw.split(path.delimiter).map((d) => d.replace(/^"|"$/g, '')).filter(Boolean)
  const exts = IS_WIN ? String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean) : ['']
  for (const d of dirs) {
    if (IS_WIN && /\\WindowsApps$/i.test(d)) continue
    for (const name of names) {
      if (IS_WIN ? path.extname(name) : '') {
        const cand = path.join(d, name)
        if (isFile(cand)) return cand
        continue
      }
      for (const ext of exts) {
        const cand = path.join(d, name + ext)
        if (isFile(cand)) return cand
      }
    }
  }
  return null
}

/** DSH 运行时自带的 python.exe 候选（按可信度；只在需要直接起 python.exe 时用）。 */
function dshRuntimePythons() {
  const out = []
  const dp = trimEnv(process.env.DSH_PYTHON)
  if (dp) out.push(dp)
  try {
    // 正在跑 DSH 的 node：<runtime>/primary-runtime/dependencies/node/bin/node.exe
    if (IS_WIN && /^node(\.exe)?$/i.test(path.basename(process.execPath))) {
      out.push(path.resolve(path.dirname(process.execPath), '..', '..', 'python', 'python.exe'))
    }
  } catch { /* ignore */ }
  const up = trimEnv(process.env.USERPROFILE) || trimEnv(process.env.HOME)
  if (up) {
    const rt = path.join(up, '.dsh', 'dsh-runtimes')
    out.push(path.join(rt, 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'))
    try {
      if (fs.existsSync(rt)) {
        for (const d of fs.readdirSync(rt)) {
          if (/\.previous$/i.test(d)) continue
          out.push(path.join(rt, d, 'dependencies', 'python', 'python.exe'))
        }
      }
    } catch { /* ignore */ }
  }
  return out
}

/**
 * Python 解析（每次现读 env，不缓存）：
 *   OUR_SENSE_PRIVATE_PY 显式覆盖 -> 旧布局 <workspace>/tools/py.cmd（存在时，本机默认不变）
 *   -> PATH 上的 python/python3 -> DSH 运行时 python -> 兜底 'python'（交给系统 PATH）。
 */
export function pythonLauncher() {
  const explicit = trimEnv(process.env.OUR_SENSE_PRIVATE_PY)
  if (explicit) return explicit
  if (isFile(LEGACY_PY)) return LEGACY_PY
  const onPath = findOnPath(['python', 'python3'])
  if (onPath) return onPath
  for (const c of dshRuntimePythons()) {
    if (c && isFile(c)) return c
  }
  return 'python'
}

/** CLI 超时（ms）：env OUR_SENSE_PRIVATE_TIMEOUT_MS，范围 1000..30000，默认 25000。 */
export function cliTimeoutMs() {
  const n = Number(process.env.OUR_SENSE_PRIVATE_TIMEOUT_MS)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS
  return Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.floor(n)))
}

function quoteCmd(s) {
  return '"' + String(s).replace(/"/g, '""') + '"'
}

function tryParseJson(text) {
  const t = String(text || '').trim()
  if (!t) return null
  try {
    const v = JSON.parse(t)
    return v && typeof v === 'object' ? v : null
  } catch {
    return null
  }
}

/**
 * 跑一次私有 CLI（face_cli.py / cue_cli.py）。永不抛错。
 * @returns {Promise<{ok:boolean, code:number|null, data:any, error:string|null}>}
 */
export function runCli(cliPath, args, { timeoutMs = cliTimeoutMs() } = {}) {
  return new Promise((resolve) => {
    const py = pythonLauncher()
    if (looksLikePath(py) && !fs.existsSync(py)) {
      resolve({ ok: false, code: null, data: null, error: `找不到 Python 启动器：${py}` })
      return
    }
    if (!fs.existsSync(cliPath)) {
      resolve({ ok: false, code: null, data: null, error: `找不到脚本：${cliPath}` })
      return
    }
    const full = [py, '-X', 'utf8', cliPath, ...args.map((a) => String(a))]
    // cmd.exe /s /c：外层再加一对引号包住整条命令，/s 会剥掉这对，余下按常规解析。
    const line = '"' + full.map(quoteCmd).join(' ') + '"'
    let child
    try {
      child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], {
        windowsHide: true,
        windowsVerbatimArguments: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      })
    } catch (e) {
      resolve({ ok: false, code: null, data: null, error: `启动失败：${String((e && e.message) || e)}` })
      return
    }

    let out = ''
    let err = ''
    let settled = false
    let timedOut = false

    const finish = (r) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }

    const timer = setTimeout(() => {
      timedOut = true
      try {
        // 杀进程树：cmd.exe → python。kill 仅杀 cmd，子进程用 taskkill /t 清掉。
        spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
      } catch { /* 忽略 */ }
      try { child.kill() } catch { /* 忽略 */ }
    }, timeoutMs)

    if (child.stdout) child.stdout.setEncoding('utf8')
    if (child.stderr) child.stderr.setEncoding('utf8')
    if (child.stdout) child.stdout.on('data', (d) => { if (out.length < 2_000_000) out += d })
    if (child.stderr) child.stderr.on('data', (d) => { if (err.length < 200_000) err += d })
    child.on('error', (e) => {
      if (timedOut) return
      finish({ ok: false, code: null, data: null, error: `子进程启动失败：${String((e && e.message) || e)}` })
    })
    child.on('close', (code) => {
      if (timedOut) {
        finish({ ok: false, code: null, data: null, error: `命令超时（${Math.round(timeoutMs / 1000)} 秒），已终止。` })
        return
      }
      const parsedOut = tryParseJson(out)
      if (code === 0 && parsedOut) {
        const failed = parsedOut.ok === false
        finish({
          ok: !failed,
          code,
          data: parsedOut,
          error: failed ? String(parsedOut.error || '命令返回 ok=false') : null,
        })
        return
      }
      if (parsedOut) {
        // 非 0 退出但 stdout 是合法 JSON（如 enroll：一个脸都没入库，带 skipped 说明）
        finish({ ok: false, code, data: parsedOut, error: null })
        return
      }
      const errJson = tryParseJson(err)
      const msg =
        (errJson && typeof errJson.error === 'string' && errJson.error) ||
        String(err || '').trim().slice(0, 500) ||
        String(out || '').trim().slice(0, 500) ||
        `退出码 ${code}`
      finish({ ok: false, code, data: null, error: msg })
    })
  })
}

// ---------------------------------------------------------------------------
// 参数校验
// ---------------------------------------------------------------------------

// cmd 会展开 %VAR%；py.cmd 开了 delayedexpansion，成对 !...! 也会被吃。名字/令牌一律禁掉。
const CMD_UNSAFE_TOKEN = /["%!]/
const CONTROL_CHAR = /[\u0000-\u001f]/

function validatePersonName(raw, label) {
  if (typeof raw !== 'string') return { error: `${label} 需要是字符串` }
  const v = raw.trim()
  if (!v) return { error: `${label} 不能为空` }
  if (v.length > 64) return { error: `${label} 太长（最多 64 字符）` }
  if (CONTROL_CHAR.test(v)) return { error: `${label} 不能包含控制字符` }
  if (CMD_UNSAFE_TOKEN.test(v)) return { error: `${label} 不能包含 % ! "（命令行敏感字符）` }
  return { value: v }
}

function validateOptionalName(raw, label) {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'string') return { error: `${label} 需要是字符串` }
  const v = raw.trim()
  if (!v) return {}
  if (v.length > 64) return { error: `${label} 太长（最多 64 字符）` }
  if (CONTROL_CHAR.test(v)) return { error: `${label} 不能包含控制字符` }
  if (CMD_UNSAFE_TOKEN.test(v)) return { error: `${label} 不能包含 % ! "（命令行敏感字符）` }
  return { value: v }
}

function validatePersonId(raw) {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'string') return { error: 'person_id 需要是字符串' }
  const v = raw.trim()
  if (!v) return {}
  if (!/^p_[0-9a-f]{12}$/.test(v)) return { error: 'person_id 格式不对（应为 p_ + 12 位十六进制，如 p_0123456789ab）' }
  return { value: v }
}

function validateImagePath(raw, label) {
  if (typeof raw !== 'string') return { error: `${label} 需要是本地图片路径字符串` }
  const v = raw.trim()
  if (!v) return { error: `${label} 不能为空` }
  if (CONTROL_CHAR.test(v)) return { error: `${label} 不能包含控制字符` }
  if (CMD_UNSAFE_TOKEN.test(v)) return { error: `${label} 路径里不能包含 % ! "（命令行敏感字符），请改路径` }
  const abs = path.resolve(v)
  if (!fs.existsSync(abs)) return { error: `图像不存在：${abs}` }
  if (!fs.statSync(abs).isFile()) return { error: `不是文件：${abs}` }
  return { value: abs }
}

function validateDirPath(raw) {
  if (typeof raw !== 'string') return { error: 'dir 需要是目录路径字符串' }
  const v = raw.trim()
  if (!v) return { error: 'dir 不能为空' }
  if (CONTROL_CHAR.test(v)) return { error: 'dir 不能包含控制字符' }
  if (CMD_UNSAFE_TOKEN.test(v)) return { error: 'dir 路径里不能包含 % ! "（命令行敏感字符），请改路径' }
  const abs = path.resolve(v)
  if (!fs.existsSync(abs)) return { error: `目录不存在：${abs}` }
  if (!fs.statSync(abs).isDirectory()) return { error: `不是目录：${abs}` }
  return { value: abs }
}

function toList(v) {
  if (v === undefined || v === null) return []
  return Array.isArray(v) ? v : [v]
}

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

// ---------------------------------------------------------------------------
// 文本格式化
// ---------------------------------------------------------------------------

function fmtMs(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n.toFixed(2) : '—'
}

export function formatAddText(d) {
  if (!d || typeof d !== 'object') return '入库失败：没有返回结果。'
  const skipped = Array.isArray(d.skipped) ? d.skipped : []
  const t = (d.timings_ms && typeof d.timings_ms === 'object') ? d.timings_ms : {}
  if (d.ok === true) {
    const parts = [
      `已入库：${d.name}（${d.person_id}）`,
      d.created ? '新建人物' : '追加到已有条目',
      `新增 ${d.added} 张人脸`,
    ]
    if (skipped.length) parts.push(`跳过 ${skipped.length} 张`)
    parts.push(`detect ${fmtMs(t.detect)} ms / embed ${fmtMs(t.embed)} ms`)
    let text = parts.join('；')
    if (skipped.length) {
      const reasons = skipped.slice(0, 3).map((s) => (s && s.reason) || 'unknown')
      text += `\n跳过原因：${reasons.join('；')}${skipped.length > 3 ? ' …' : ''}`
    }
    return text
  }
  const reasons = skipped.slice(0, 3).map((s) => (s && s.reason) || 'unknown')
  return `入库失败：${d.name || '—'} 没有可用人脸（新增 ${d.added ?? 0} 张，跳过 ${skipped.length} 张${reasons.length ? `：${reasons.join('；')}` : ''}）。`
}

export function formatListText(d) {
  if (!d || typeof d !== 'object') return '人脸库：没有返回结果。'
  const persons = Array.isArray(d.persons) ? d.persons : []
  const count = Number.isFinite(Number(d.count)) ? Number(d.count) : persons.length
  const lines = []
  if (!count) {
    lines.push(`人脸库为空（0 人）：${d.gallery || '—'}`)
    return lines.join('\n')
  }
  lines.push(`人脸库：${count} 人（${d.gallery || '—'}）`)
  for (const p of persons) {
    lines.push(`- ${p.name}（${p.person_id}）：${p.count} 张脸`)
  }
  return lines.join('\n')
}

export function formatRenameText(d) {
  return `已改名：${d.old_name} → ${d.new_name}（${d.person_id}）`
}

export function formatDeleteText(d) {
  const deleted = Array.isArray(d.deleted) ? d.deleted : []
  return `已删除 ${deleted.length} 人：${deleted.map((x) => `${x.name}（${x.person_id}）`).join('、')}`
}

export function formatMatchJson(d) {
  return JSON.stringify(d)
}

export function formatCuesJson(d) {
  return JSON.stringify(d)
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

function outputWrap() {
  return {
    schema: { type: 'object' },
    render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
  }
}

function guarded(toolName, fn) {
  return async (rawArgs) => {
    try {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
      return await fn(args)
    } catch (e) {
      return { ok: false, text: `私有增强工具（${toolName}）出错：${String((e && e.message) || e)}` }
    }
  }
}

function cliFailure(action, r) {
  const msg = r && r.error ? String(r.error) : '未知错误'
  return { ok: false, text: `${action}失败：${msg}` }
}

export function buildTools() {
  // ---- face_library_add ----
  const addTool = {
    name: 'face_library_add',
    description:
      '把本地图片里的人脸加入自用人脸库（face_lib：YuNet+SFace）。同名 = 追加 embeddings。' +
      'images 可传单条路径或路径数组（也接受目录），dir 递归取图；all=true 时每张图取所有检出人脸（默认只取主脸，多人图慎用 all）。' +
      '库默认在 <our-sense-private>/data/faces/gallery.json（env FACE_DATA_DIR 可覆盖）；数据只在本机、不上传。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '人物名字（1–64 字符；同名追加）' },
        images: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: '图片路径（单个字符串或字符串数组）',
        },
        dir: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: '可选：目录（递归取图片）',
        },
        all: { type: 'boolean', description: '可选：每张图取所有检出人脸（默认 false=只取主脸）' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    execute: guarded('face_library_add', async (args) => {
      const nm = validatePersonName(args.name, 'name')
      if (nm.error) return { ok: false, text: `face_library_add 参数不对：${nm.error}` }
      if (args.all !== undefined && typeof args.all !== 'boolean') {
        return { ok: false, text: 'face_library_add 参数不对：all 需要是布尔值' }
      }
      const imgs = toList(args.images)
      const dirs = toList(args.dir)
      if (!imgs.length && !dirs.length) {
        return { ok: false, text: 'face_library_add 参数不对：至少给出 images（图片路径）或 dir（目录）之一。' }
      }
      const imgArgs = []
      for (const p of imgs) {
        const v = validateImagePath(p, 'images')
        if (v.error) return { ok: false, text: `face_library_add 失败：${v.error}` }
        imgArgs.push('--image', v.value)
      }
      const dirArgs = []
      for (const p of dirs) {
        const v = validateDirPath(p)
        if (v.error) return { ok: false, text: `face_library_add 失败：${v.error}` }
        dirArgs.push('--dir', v.value)
      }
      const cliArgs = ['enroll', '--name', nm.value, ...imgArgs, ...dirArgs]
      if (args.all === true) cliArgs.push('--all')
      const r = await runCli(FACE_CLI, cliArgs)
      if (r.data) {
        const d = r.data
        if (r.ok && d.ok === true) return { ok: true, text: formatAddText(d) }
        const text = d.ok === false && d.added === 0 && Array.isArray(d.skipped)
          ? formatAddText(d)
          : (r.error ? `入库失败：${r.error}` : formatAddText(d))
        return { ok: false, text }
      }
      return cliFailure('入库', r)
    }),
    output: outputWrap(),
  }

  // ---- face_library_list ----
  const listTool = {
    name: 'face_library_list',
    description: '列出本机自用人脸库里的人物（person_id / 名字 / 人脸数 / 来源路径数量 / 时间戳）。空库返回 0 人。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    execute: guarded('face_library_list', async () => {
      const r = await runCli(FACE_CLI, ['list'])
      if (!r.ok) return cliFailure('读取人脸库', r)
      return { ok: true, text: formatListText(r.data) }
    }),
    output: outputWrap(),
  }

  // ---- face_library_name（rename）----
  const nameTool = {
    name: 'face_library_name',
    description: '给人脸库里的某个人改名。用 name（当前名字）或 person_id 二选一定位，to 为新名字；新名字不能与他人重名。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '当前名字（或省略，改用 person_id）' },
        person_id: { type: 'string', description: 'person_id，如 p_0123456789ab（或省略，改用 name）' },
        to: { type: 'string', description: '新名字（1–64 字符）' },
      },
      required: ['to'],
      additionalProperties: false,
    },
    execute: guarded('face_library_name', async (args) => {
      const to = validatePersonName(args.to, 'to')
      if (to.error) return { ok: false, text: `face_library_name 参数不对：${to.error}` }
      const nm = validateOptionalName(args.name, 'name')
      if (nm.error) return { ok: false, text: `face_library_name 参数不对：${nm.error}` }
      const pid = validatePersonId(args.person_id)
      if (pid.error) return { ok: false, text: `face_library_name 参数不对：${pid.error}` }
      if (!nm.value && !pid.value) {
        return { ok: false, text: 'face_library_name 参数不对：需要给 name（当前名字）或 person_id 之一。' }
      }
      const cliArgs = ['rename']
      if (nm.value) cliArgs.push('--name', nm.value)
      if (pid.value) cliArgs.push('--person-id', pid.value)
      cliArgs.push('--to', to.value)
      const r = await runCli(FACE_CLI, cliArgs)
      if (!r.ok) return cliFailure('改名', r)
      return { ok: true, text: formatRenameText(r.data) }
    }),
    output: outputWrap(),
  }

  // ---- face_library_delete ----
  const deleteTool = {
    name: 'face_library_delete',
    description: '从人脸库删除某个人（含其库图目录）。用 name 或 person_id 定位；可同时给，命中的都删。不可撤销。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '名字' },
        person_id: { type: 'string', description: 'person_id，如 p_0123456789ab' },
      },
      required: [],
      additionalProperties: false,
    },
    execute: guarded('face_library_delete', async (args) => {
      const nm = validateOptionalName(args.name, 'name')
      if (nm.error) return { ok: false, text: `face_library_delete 参数不对：${nm.error}` }
      const pid = validatePersonId(args.person_id)
      if (pid.error) return { ok: false, text: `face_library_delete 参数不对：${pid.error}` }
      if (!nm.value && !pid.value) {
        return { ok: false, text: 'face_library_delete 参数不对：需要给 name 或 person_id 之一。' }
      }
      const cliArgs = ['delete']
      if (nm.value) cliArgs.push('--name', nm.value)
      if (pid.value) cliArgs.push('--person-id', pid.value)
      const r = await runCli(FACE_CLI, cliArgs)
      if (!r.ok) return cliFailure('删除', r)
      return { ok: true, text: formatDeleteText(r.data) }
    }),
    output: outputWrap(),
  }

  // ---- face_library_match ----
  const matchTool = {
    name: 'face_library_match',
    description:
      '在自用人脸库里匹配一张本地图片，输出 JSON 文本：state 为 matched / uncertain / unknown / no_face，带 score、det_score、候选 faces 与阈值。' +
      '宁可不认不硬认：uncertain 只表示疑似候选，unknown 表示库里没有足够相似的。阈值默认 0.45 / 0.30（未校准）。',
    parameters: {
      type: 'object',
      properties: {
        image: { type: 'string', description: '本地图片路径' },
        match_t: { type: 'number', description: '可选：matched 阈值（0..1，默认 0.45）' },
        uncertain_t: { type: 'number', description: '可选：uncertain 阈值（0..1，默认 0.30，须 ≤ match_t）' },
        top_k: { type: 'integer', description: '可选：候选人数（默认 3）' },
      },
      required: ['image'],
      additionalProperties: false,
    },
    execute: guarded('face_library_match', async (args) => {
      const im = validateImagePath(args.image, 'image')
      if (im.error) return { ok: false, text: `face_library_match 失败：${im.error}` }
      const cliArgs = ['match', im.value]
      let mt = null
      let ut = null
      if (args.match_t !== undefined) {
        mt = numOrNull(args.match_t)
        if (mt === null || mt < 0 || mt > 1) return { ok: false, text: 'face_library_match 参数不对：match_t 需要是 0..1 的数字' }
        cliArgs.push('--match-t', String(mt))
      }
      if (args.uncertain_t !== undefined) {
        ut = numOrNull(args.uncertain_t)
        if (ut === null || ut < 0 || ut > 1) return { ok: false, text: 'face_library_match 参数不对：uncertain_t 需要是 0..1 的数字' }
        cliArgs.push('--uncertain-t', String(ut))
      }
      if (mt !== null && ut !== null && ut > mt) {
        return { ok: false, text: `face_library_match 参数不对：uncertain_t（${ut}）必须 ≤ match_t（${mt}）。` }
      }
      if (args.top_k !== undefined) {
        if (!Number.isInteger(args.top_k) || args.top_k < 1 || args.top_k > 20) {
          return { ok: false, text: 'face_library_match 参数不对：top_k 需要是 1..20 的整数' }
        }
        cliArgs.push('--top-k', String(args.top_k))
      }
      const r = await runCli(FACE_CLI, cliArgs)
      if (!r.ok) return cliFailure('匹配', r)
      return { ok: true, text: formatMatchJson(r.data) }
    }),
    output: outputWrap(),
  }

  // ---- facial_cues ----
  const cuesTool = {
    name: 'facial_cues',
    description:
      '给一张本地图片输出面部可见外观线索（facial_cue，JSON 文本）：smile / head_turn_away / surprise / neutral / unclear 等纯外观标签，' +
      '字段 {faces:[{bbox, det_score, cue:{label, raw_scores, state}}], disclaimer, model:{name, license}}。' +
      '这不是情绪识别：只作 model_inference 的表情线索，不判断真实情绪；拒识门（人脸宽 < 64px、低检测分、大侧脸）→ unclear；无脸 → state=no_face。' +
      '只支持本地静态图片（image）+ all 多脸；media_id + t0/t1 视频时间窗本轮未接入。模型为 FER+ ONNX（MIT，仅自用私有）。',
    parameters: {
      type: 'object',
      properties: {
        image: { type: 'string', description: '本地图片路径' },
        all: { type: 'boolean', description: '可选：是否分析所有检出人脸（默认 false=只取主脸）' },
        media_id: { type: 'string', description: '保留参数：媒体 id（本轮未接入，给了会明确报未实现）' },
        t0: { type: 'number', description: '保留参数：窗口起点秒（本轮未接入）' },
        t1: { type: 'number', description: '保留参数：窗口终点秒（本轮未接入）' },
      },
      required: [],
      additionalProperties: false,
    },
    execute: guarded('facial_cues', async (args) => {
      const hasImage = typeof args.image === 'string' && args.image.trim().length > 0
      if (!hasImage) {
        if (args.media_id !== undefined || args.t0 !== undefined || args.t1 !== undefined) {
          return {
            ok: false,
            text: 'facial_cues 暂只支持 image（本地静态图片）：media_id + t0/t1 的视频时间窗模式本轮未接入，未产生任何结果。',
          }
        }
        return { ok: false, text: 'facial_cues 需要一张本地图片：image（路径字符串）。' }
      }
      if (args.all !== undefined && typeof args.all !== 'boolean') {
        return { ok: false, text: 'facial_cues 参数不对：all 需要是布尔值' }
      }
      const im = validateImagePath(args.image, 'image')
      if (im.error) return { ok: false, text: `facial_cues 失败：${im.error}` }
      const cliArgs = [im.value]
      if (args.all === true) cliArgs.push('--all')
      const r = await runCli(CUE_CLI, cliArgs)
      if (!r.ok) return cliFailure('面部线索分析', r)
      return { ok: true, text: formatCuesJson(r.data) }
    }),
    output: outputWrap(),
  }

  return [addTool, listTool, nameTool, deleteTool, matchTool, cuesTool]
}

// ---------------------------------------------------------------------------
// Web 同源代理（/api/our-sense-private/*）
//
// 浏览器只打同源 /api/our-sense-private/*，由这里转发：
//   - 人脸库：/faces* → face_cli.py / cue_cli.py（spawn，参数校验后才拼命令行）
//   - 摄像头：/camera/* → 127.0.0.1:<OUR_SENSE_CAM_PORT|18780>/*（白名单），补
//     X-Cam-Token（从 <data>/camera/.cam-token 现读，不打印、不记录、不落日志）。
// 只代理白名单内的路径；不代理任意路径；/snapshot 流式转 JPEG、不缓存。
// 没有任何 Agent 工具能开摄像头：open 只能由面板同源 POST /camera/open 触发。
// ---------------------------------------------------------------------------

export const PROXY_PREFIX = '/api/our-sense-private'
export const CAMERA_DEFAULT_PORT = 18780
const DESKTOP_SESSION_COOKIE = 'dsh-desktop-session'

// 摄像头白名单：name → 上游 /name、允许方法与超时
export const CAMERA_ROUTES = [
  { name: 'health', method: 'GET', timeoutMs: 5000 },
  { name: 'status', method: 'GET', timeoutMs: 5000 },
  { name: 'cues', method: 'GET', timeoutMs: 8000 },
  { name: 'open', method: 'POST', timeoutMs: 20000 },
  { name: 'lease', method: 'POST', timeoutMs: 5000 },
  { name: 'close', method: 'POST', timeoutMs: 10000 },
  { name: 'panic', method: 'POST', timeoutMs: 10000 },
  { name: 'snapshot', method: 'GET', timeoutMs: 10000, stream: true },
  { name: 'detect', method: 'POST', timeoutMs: 60000 },
  { name: 'stash', method: 'GET', timeoutMs: 5000 },
  { name: 'stash/clear', method: 'POST', timeoutMs: 5000 },
  { name: 'stash/pin', method: 'POST', timeoutMs: 5000 },
  { name: 'stash/policy', method: 'POST', timeoutMs: 5000 },
]

// 人脸库白名单：路由路径 → CLI 动作
export const FACES_ROUTES = [
  { path: '/faces', method: 'GET', action: 'list' },
  { path: '/faces/enroll', method: 'POST', action: 'enroll' },
  { path: '/faces/delete', method: 'POST', action: 'delete' },
  { path: '/faces/rename', method: 'POST', action: 'rename' },
  { path: '/faces/match', method: 'POST', action: 'match' },
  { path: '/faces/cluster', method: 'POST', action: 'cluster' },
  { path: '/faces/cues', method: 'POST', action: 'cues' },
]

export const CAMERA_OFFLINE_BODY = Object.freeze({
  ok: false,
  code: 'ERR_CAMERA_OFFLINE',
  error: '摄像头服务未启动',
})

/** 摄像头服务端口：env OUR_SENSE_CAM_PORT，默认 18780（1..65535）。 */
export function cameraPort() {
  const n = Number(process.env.OUR_SENSE_CAM_PORT)
  if (Number.isInteger(n) && n >= 1 && n <= 65535) return n
  return CAMERA_DEFAULT_PORT
}

/**
 * 摄像头令牌文件：默认 <our-sense-private>/data/camera/.cam-token。
 * env OUR_SENSE_CAM_TOKEN_FILE 仅供测试/隔离覆盖，不改变默认契约。
 */
export function cameraTokenFile() {
  const ov = trimEnv(process.env.OUR_SENSE_CAM_TOKEN_FILE)
  if (ov) return ov
  return path.join(PKG_ROOT, 'data', 'camera', '.cam-token')
}

/** 读摄像头令牌；读不到返回 ''。绝不打印/记录内容。 */
export function readCameraToken() {
  try {
    const f = cameraTokenFile()
    if (!fs.existsSync(f)) return ''
    if (!fs.statSync(f).isFile()) return ''
    const tok = fs.readFileSync(f, 'utf8').trim()
    if (!tok || tok.length > 512 || /[\u0000-\u001f]/.test(tok)) return ''
    return tok
  } catch {
    return ''
  }
}

function loopbackHostOk(host) {
  if (typeof host !== 'string') return false
  const m = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/i.exec(host.trim())
  if (!m) return false
  const port = Number(m[2])
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

function hasDesktopSessionCookie(req) {
  try {
    const raw = req && req.headers ? req.headers.cookie : undefined
    if (typeof raw !== 'string' || !raw) return false
    let found = 0
    let value = ''
    for (const part of raw.split(';')) {
      const eq = part.indexOf('=')
      if (eq < 0 || part.slice(0, eq).trim() !== DESKTOP_SESSION_COOKIE) continue
      found += 1
      value = part.slice(eq + 1).trim()
    }
    return found === 1 && /^[A-Za-z0-9_-]{43}$/.test(value)
  } catch {
    return false
  }
}

function originSameHost(host, origin) {
  if (origin === 'dsh-app://app') return true
  try {
    const u = new URL(origin)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    return String(u.host || '').toLowerCase() === host
  } catch {
    return false
  }
}

function originAllowed(req, allowMissingOrigin) {
  try {
    const host = String((req && req.headers && req.headers.host) || '').trim().toLowerCase()
    if (!loopbackHostOk(host)) return false
    const origin = req && req.headers ? req.headers.origin : undefined
    if (origin === undefined || origin === null || origin === '') {
      return !!allowMissingOrigin || hasDesktopSessionCookie(req)
    }
    return originSameHost(host, String(origin))
  } catch {
    return false
  }
}

function sendJson(res, code, obj) {
  if (res.headersSent) {
    try { res.end() } catch { /* already gone */ }
    return
  }
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(obj))
}

function readBody(req, limitBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limitBytes) {
        reject(Object.assign(new Error('请求体太大（上限 1 MiB）'), { code: 'TOO_LARGE' }))
        try { req.destroy() } catch { /* ignore */ }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function readJsonObject(req, res) {
  let raw = ''
  try {
    raw = await readBody(req)
  } catch (e) {
    if (e && e.code === 'TOO_LARGE') {
      sendJson(res, 413, { ok: false, error: '请求体太大（上限 1 MiB）', code: 'ERR_TOO_LARGE' })
      return null
    }
    sendJson(res, 400, { ok: false, error: '读取请求体失败', code: 'ERR_BAD_REQUEST' })
    return null
  }
  let obj
  try {
    obj = raw.trim() ? JSON.parse(raw) : {}
  } catch {
    sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON', code: 'ERR_BAD_REQUEST' })
    return null
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象', code: 'ERR_BAD_REQUEST' })
    return null
  }
  return obj
}

// ---------------- 摄像头代理 ----------------

function sendCameraOffline(res, extra) {
  sendJson(res, 503, Object.assign({}, CAMERA_OFFLINE_BODY, extra || {}))
}

function proxyCameraJson(route, body, res) {
  const token = readCameraToken()
  if (!token) {
    sendCameraOffline(res)
    return
  }
  const payload = body === null || body === undefined ? null : JSON.stringify(body)
  const headers = { accept: 'application/json', 'X-Cam-Token': token }
  if (payload !== null) {
    headers['content-type'] = 'application/json'
    headers['content-length'] = Buffer.byteLength(payload)
  }
  let finished = false
  const upReq = http.request(
    { host: '127.0.0.1', port: cameraPort(), path: '/' + route.name, method: route.method, headers },
    (up) => {
      const chunks = []
      let size = 0
      let over = false
      up.on('data', (c) => {
        size += c.length
        if (size > 2 * 1024 * 1024) {
          over = true
          try { up.destroy() } catch { /* ignore */ }
          return
        }
        chunks.push(c)
      })
      up.on('end', () => {
        if (finished) return
        finished = true
        if (over) {
          sendJson(res, 502, { ok: false, code: 'ERR_CAMERA_BAD_RESPONSE', error: '摄像头服务响应过大' })
          return
        }
        const raw = Buffer.concat(chunks)
        let data = null
        try { data = JSON.parse(raw.toString('utf8')) } catch { data = null }
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          sendJson(res, up.statusCode || 502, data)
        } else {
          sendJson(res, 502, {
            ok: false,
            code: 'ERR_CAMERA_BAD_RESPONSE',
            error: `摄像头服务返回了非 JSON（HTTP ${up.statusCode || 502}）`,
          })
        }
      })
      up.on('error', () => {
        if (finished) return
        finished = true
        sendJson(res, 502, { ok: false, code: 'ERR_CAMERA_BAD_RESPONSE', error: '摄像头服务响应中断' })
      })
      up.on('aborted', () => {
        if (finished) return
        finished = true
        sendJson(res, 502, { ok: false, code: 'ERR_CAMERA_BAD_RESPONSE', error: '摄像头服务响应中断' })
      })
    },
  )
  upReq.setTimeout(route.timeoutMs || 10000, () => {
    try { upReq.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })) } catch { /* ignore */ }
  })
  upReq.on('error', (e) => {
    if (finished) return
    finished = true
    if (e && (e.code === 'ETIMEDOUT' || /timeout/i.test(String(e.message || '')))) {
      sendJson(res, 504, { ok: false, code: 'ERR_CAMERA_TIMEOUT', error: '摄像头服务没有响应' })
      return
    }
    sendCameraOffline(res, { error: '摄像头服务未启动或连不上' })
  })
  res.on('close', () => { try { upReq.destroy() } catch { /* ignore */ } })
  if (payload !== null) upReq.write(payload)
  upReq.end()
}

function proxyCameraSnapshot(req, res) {
  const token = readCameraToken()
  if (!token) {
    sendCameraOffline(res)
    return
  }
  let finished = false
  const upReq = http.request(
    {
      host: '127.0.0.1',
      port: cameraPort(),
      path: '/snapshot',
      method: 'GET',
      headers: { accept: 'image/jpeg', 'X-Cam-Token': token },
    },
    (up) => {
      const code = up.statusCode || 502
      const ct = String(up.headers['content-type'] || '')
      if (code === 200 && /^image\//i.test(ct)) {
        finished = true
        res.writeHead(200, {
          'content-type': 'image/jpeg',
          'cache-control': 'no-store, no-cache, must-revalidate',
          pragma: 'no-cache',
        })
        up.on('error', () => { try { res.destroy() } catch { /* ignore */ } })
        up.pipe(res)
        return
      }
      // 非 200 / 非图片：读成 JSON（409 ERR_CAMERA_CLOSED 等），不丢错误码
      const chunks = []
      let size = 0
      up.on('data', (c) => {
        size += c.length
        if (size <= 200 * 1024) chunks.push(c)
      })
      up.on('end', () => {
        if (finished) return
        finished = true
        let data = null
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { data = null }
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          sendJson(res, code, data)
          return
        }
        if (code === 409) {
          sendJson(res, 409, { ok: false, code: 'ERR_CAMERA_CLOSED', error: '摄像头已关闭或暂无画面' })
          return
        }
        sendJson(res, code === 200 ? 502 : code, {
          ok: false,
          code: 'ERR_CAMERA_BAD_RESPONSE',
          error: `摄像头快照不可用（HTTP ${code}）`,
        })
      })
      up.on('error', () => {
        if (finished) return
        finished = true
        sendJson(res, 502, { ok: false, code: 'ERR_CAMERA_BAD_RESPONSE', error: '摄像头服务响应中断' })
      })
    },
  )
  upReq.setTimeout(10000, () => {
    try { upReq.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })) } catch { /* ignore */ }
  })
  upReq.on('error', (e) => {
    if (finished) return
    finished = true
    if (e && (e.code === 'ETIMEDOUT' || /timeout/i.test(String(e.message || '')))) {
      sendJson(res, 504, { ok: false, code: 'ERR_CAMERA_TIMEOUT', error: '摄像头服务没有响应' })
      return
    }
    sendCameraOffline(res, { error: '摄像头服务未启动或连不上' })
  })
  res.on('close', () => { try { upReq.destroy() } catch { /* ignore */ } })
  upReq.end()
}

// ---------------- 摄像头回看代理（/camera/recordings*） ----------------
// GET  /camera/recordings                       -> 回看清单（JSON）
// GET  /camera/recordings/<rec_id>              -> 单条记录（JSON）
// GET  /camera/recordings/<rec_id>/<idx>.mp4    -> 段视频（流式，透传 Range，200/206/416）
// POST /camera/recordings/delete {rec_id}       -> 删除一条已结束的录像（物理删段 + 撤 media 登记）

const CAM_REC_SEG_RE = /^\/recordings\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/(\d{1,6})\.mp4$/
const CAM_REC_ITEM_RE = /^\/recordings(?:\/([A-Za-z0-9][A-Za-z0-9._-]{0,63}))?$/

function proxyCameraVideo(req, res, upstreamPath) {
  const token = readCameraToken()
  if (!token) {
    sendCameraOffline(res)
    return
  }
  const headers = { accept: 'video/mp4,*/*', 'X-Cam-Token': token }
  if (req.headers.range) headers.range = String(req.headers.range)
  if (req.headers['if-range']) headers['if-range'] = String(req.headers['if-range'])
  let finished = false
  const upReq = http.request(
    { host: '127.0.0.1', port: cameraPort(), path: upstreamPath, method: 'GET', headers },
    (up) => {
      const code = up.statusCode || 502
      if (code === 200 || code === 206) {
        finished = true
        const out = { 'content-type': 'video/mp4', 'cache-control': 'no-store', 'accept-ranges': 'bytes' }
        if (up.headers['content-length']) out['content-length'] = up.headers['content-length']
        if (up.headers['content-range']) out['content-range'] = up.headers['content-range']
        res.writeHead(code, out)
        up.on('error', () => { try { res.destroy() } catch { /* ignore */ } })
        up.pipe(res)
        return
      }
      const chunks = []
      let size = 0
      up.on('data', (c) => {
        size += c.length
        if (size <= 64 * 1024) chunks.push(c)
      })
      up.on('end', () => {
        if (finished) return
        finished = true
        let data = null
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { data = null }
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          sendJson(res, code, data)
          return
        }
        sendJson(res, code === 200 ? 502 : code, {
          ok: false, code: 'ERR_CAMERA_BAD_RESPONSE', error: `回看视频不可用（HTTP ${code}）`,
        })
      })
      up.on('error', () => {
        if (finished) return
        finished = true
        sendJson(res, 502, { ok: false, code: 'ERR_CAMERA_BAD_RESPONSE', error: '摄像头服务响应中断' })
      })
      up.on('aborted', () => {
        if (finished) return
        finished = true
        sendJson(res, 502, { ok: false, code: 'ERR_CAMERA_BAD_RESPONSE', error: '摄像头服务响应中断' })
      })
    },
  )
  upReq.setTimeout(30000, () => {
    try { upReq.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })) } catch { /* ignore */ }
  })
  upReq.on('error', (e) => {
    if (finished || res.headersSent) return
    finished = true
    if (e && (e.code === 'ETIMEDOUT' || /timeout/i.test(String(e.message || '')))) {
      sendJson(res, 504, { ok: false, code: 'ERR_CAMERA_TIMEOUT', error: '摄像头服务没有响应' })
      return
    }
    sendCameraOffline(res, { error: '摄像头服务未启动或连不上' })
  })
  res.on('close', () => { try { upReq.destroy() } catch { /* ignore */ } })
  upReq.end()
}

async function cameraReplayProxy(req, res, sub) {
  try {
    const method = String(req.method || 'GET').toUpperCase()
    const segM = CAM_REC_SEG_RE.exec(sub)
    if (segM) {
      if (method !== 'GET') {
        res.setHeader('allow', 'GET')
        sendJson(res, 405, { ok: false, code: 'ERR_METHOD', error: 'method not allowed（只允许 GET）' })
        return
      }
      if (!originAllowed(req, true)) {
        sendJson(res, 403, { ok: false, code: 'ERR_ORIGIN', error: 'cross-origin rejected（只接受同源请求）' })
        return
      }
      proxyCameraVideo(req, res, sub)
      return
    }
    if (sub === '/recordings/delete') {
      if (method !== 'POST') {
        res.setHeader('allow', 'POST')
        sendJson(res, 405, { ok: false, code: 'ERR_METHOD', error: 'method not allowed（只允许 POST）' })
        return
      }
      if (!originAllowed(req, false)) {
        sendJson(res, 403, { ok: false, code: 'ERR_ORIGIN', error: 'cross-origin rejected（只接受同源请求）' })
        return
      }
      const body = await readJsonObject(req, res)
      if (body === null) return
      proxyCameraJson({ name: 'recordings/delete', method: 'POST', timeoutMs: 10000 }, body, res)
      return
    }
    const itemM = CAM_REC_ITEM_RE.exec(sub)
    if (itemM) {
      if (method !== 'GET') {
        res.setHeader('allow', 'GET')
        sendJson(res, 405, { ok: false, code: 'ERR_METHOD', error: 'method not allowed（只允许 GET）' })
        return
      }
      if (!originAllowed(req, true)) {
        sendJson(res, 403, { ok: false, code: 'ERR_ORIGIN', error: 'cross-origin rejected（只接受同源请求）' })
        return
      }
      const upstreamName = itemM[1] ? `recordings/${itemM[1]}` : 'recordings'
      proxyCameraJson({ name: upstreamName, method: 'GET', timeoutMs: 8000 }, null, res)
      return
    }
    sendJson(res, 404, { ok: false, code: 'ERR_NOT_FOUND', error: '代理白名单之外的路由' })
  } catch {
    if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'ERR_PROXY', error: '代理内部错误' })
    else { try { res.end() } catch { /* ignore */ } }
  }
}

async function cameraProxyHandler(req, res, name) {
  try {
    const method = String(req.method || 'GET').toUpperCase()
    const route = CAMERA_ROUTES.find((r) => r.name === name)
    if (!route) {
      sendJson(res, 404, { ok: false, code: 'ERR_NOT_FOUND', error: '代理白名单之外的路由' })
      return
    }
    if (method !== route.method) {
      res.setHeader('allow', route.method)
      sendJson(res, 405, { ok: false, code: 'ERR_METHOD', error: `method not allowed（只允许 ${route.method}）` })
      return
    }
    if (!originAllowed(req, route.method === 'GET')) {
      sendJson(res, 403, { ok: false, code: 'ERR_ORIGIN', error: 'cross-origin rejected（只接受同源请求）' })
      return
    }
    if (route.stream) {
      proxyCameraSnapshot(req, res)
      return
    }
    let body = null
    if (route.method === 'POST') {
      const obj = await readJsonObject(req, res)
      if (obj === null) return
      body = obj
      if (route.name === 'open' || route.name === 'lease') {
        // 只有面板 holder 能开/续租；没给 holder 时补 'panel'
        if (body.holder === undefined) body = Object.assign({}, body, { holder: 'panel' })
        else if (body.holder !== 'panel') {
          sendJson(res, 400, { ok: false, code: 'ERR_BAD_REQUEST', error: 'holder 只能是 panel（只有本面板能开/续租摄像头）' })
          return
        }
      }
    }
    proxyCameraJson(route, body, res)
  } catch {
    if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'ERR_PROXY', error: '代理内部错误' })
    else { try { res.end() } catch { /* ignore */ } }
  }
}

// ---------------- 人脸库代理 ----------------

function httpImagePath(raw, label) {
  if (typeof raw === 'string' && /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw.trim())) {
    return { error: `${label} 只接受本地图片路径，不接受 URL` }
  }
  return validateImagePath(raw, label)
}

function httpDirPath(raw) {
  if (typeof raw === 'string' && /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw.trim())) {
    return { error: 'dir 只接受本地目录路径，不接受 URL' }
  }
  return validateDirPath(raw)
}

/** 把 HTTP body 转成 CLI 参数（校验先于 spawn）；返回 {args, cli} 或 {status, error}。 */
export function buildFacesCliArgs(action, body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
  if (action === 'list') return { args: ['list'] }
  if (action === 'enroll') {
    const nm = validatePersonName(b.name, 'name')
    if (nm.error) return { status: 400, error: nm.error }
    const im = httpImagePath(b.image, 'image')
    if (im.error) return { status: 400, error: im.error }
    return { args: ['enroll', '--name', nm.value, '--image', im.value] }
  }
  if (action === 'delete') {
    const nm = validateOptionalName(b.name, 'name')
    if (nm.error) return { status: 400, error: nm.error }
    const pid = validatePersonId(b.person_id)
    if (pid.error) return { status: 400, error: pid.error }
    if (!nm.value && !pid.value) return { status: 400, error: '需要给 name 或 person_id 之一' }
    const args = ['delete']
    if (nm.value) args.push('--name', nm.value)
    if (pid.value) args.push('--person-id', pid.value)
    return { args }
  }
  if (action === 'rename') {
    const to = validatePersonName(b.new_name, 'new_name')
    if (to.error) return { status: 400, error: to.error }
    const nm = validateOptionalName(b.name, 'name')
    if (nm.error) return { status: 400, error: nm.error }
    const pid = validatePersonId(b.person_id)
    if (pid.error) return { status: 400, error: pid.error }
    if (!nm.value && !pid.value) return { status: 400, error: '需要给 name（当前名字）或 person_id 之一' }
    const args = ['rename']
    if (nm.value) args.push('--name', nm.value)
    if (pid.value) args.push('--person-id', pid.value)
    args.push('--to', to.value)
    return { args }
  }
  if (action === 'match') {
    const im = httpImagePath(b.image, 'image')
    if (im.error) return { status: 400, error: im.error }
    const args = ['match', im.value]
    let mt = null
    let ut = null
    if (b.match_t !== undefined) {
      mt = numOrNull(b.match_t)
      if (mt === null || mt < 0 || mt > 1) return { status: 400, error: 'match_t 需要是 0..1 的数字' }
      args.push('--match-t', String(mt))
    }
    if (b.uncertain_t !== undefined) {
      ut = numOrNull(b.uncertain_t)
      if (ut === null || ut < 0 || ut > 1) return { status: 400, error: 'uncertain_t 需要是 0..1 的数字' }
      args.push('--uncertain-t', String(ut))
    }
    if (mt !== null && ut !== null && ut > mt) {
      return { status: 400, error: `uncertain_t（${ut}）必须 ≤ match_t（${mt}）` }
    }
    if (b.top_k !== undefined) {
      if (!Number.isInteger(b.top_k) || b.top_k < 1 || b.top_k > 20) {
        return { status: 400, error: 'top_k 需要是 1..20 的整数' }
      }
      args.push('--top-k', String(b.top_k))
    }
    return { args }
  }
  if (action === 'cluster') {
    const dir = httpDirPath(b.dir)
    if (dir.error) return { status: 400, error: dir.error }
    return { args: ['cluster', dir.value] }
  }
  if (action === 'cues') {
    const im = httpImagePath(b.image, 'image')
    if (im.error) return { status: 400, error: im.error }
    if (b.all !== undefined && typeof b.all !== 'boolean') return { status: 400, error: 'all 需要是布尔值' }
    const args = [im.value]
    if (b.all === true) args.push('--all')
    return { args, cli: 'cues' }
  }
  return { status: 404, error: '未知的人脸库动作' }
}

function classifyCliFailure(r) {
  const msg = String((r && r.error) || '未知错误')
  if (/超时/.test(msg)) return 504
  if (/不存在|not found/i.test(msg)) return 404
  if (r && (r.code === 2 || r.code === 1)) return 400
  return 500
}

async function facesProxyHandler(req, res, action) {
  try {
    const method = String(req.method || 'GET').toUpperCase()
    const route = FACES_ROUTES.find((r) => r.action === action)
    if (!route) {
      sendJson(res, 404, { ok: false, code: 'ERR_NOT_FOUND', error: '代理白名单之外的路由' })
      return
    }
    if (method !== route.method) {
      res.setHeader('allow', route.method)
      sendJson(res, 405, { ok: false, code: 'ERR_METHOD', error: `method not allowed（只允许 ${route.method}）` })
      return
    }
    if (!originAllowed(req, route.method === 'GET')) {
      sendJson(res, 403, { ok: false, code: 'ERR_ORIGIN', error: 'cross-origin rejected（只接受同源请求）' })
      return
    }
    let body = {}
    if (route.method === 'POST') {
      const obj = await readJsonObject(req, res)
      if (obj === null) return
      body = obj
    }
    let built
    try {
      built = buildFacesCliArgs(action, body)
    } catch (e) {
      sendJson(res, 400, { ok: false, error: String((e && e.message) || e) })
      return
    }
    if (built.error) {
      sendJson(res, built.status || 400, { ok: false, error: built.error })
      return
    }
    const r = built.cli === 'cues'
      ? await runCli(CUE_CLI, built.args)
      : await runCli(FACE_CLI, built.args)
    if (r.data) {
      // CLI stdout JSON 原样透传（enroll 无脸时 ok:false + skipped 也保留）
      sendJson(res, 200, r.data)
      return
    }
    sendJson(res, classifyCliFailure(r), { ok: false, error: String(r.error || '未知错误') })
  } catch {
    if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'ERR_PROXY', error: '代理内部错误' })
    else { try { res.end() } catch { /* ignore */ } }
  }
}

export async function privateProxyHandler(req, res) {
  try {
    let parsed
    try {
      parsed = new URL(req.url || '/', 'http://127.0.0.1')
    } catch {
      sendJson(res, 400, { ok: false, error: 'bad url', code: 'ERR_BAD_URL' })
      return
    }
    const pathname = parsed.pathname
    if (pathname !== PROXY_PREFIX && !pathname.startsWith(PROXY_PREFIX + '/')) {
      sendJson(res, 404, { ok: false, error: 'not found', code: 'ERR_NOT_FOUND' })
      return
    }
    const sub = pathname.slice(PROXY_PREFIX.length) || '/'
    const faceHit = FACES_ROUTES.find((r) => r.path === sub)
    if (faceHit) {
      await facesProxyHandler(req, res, faceHit.action)
      return
    }
    if (sub === '/camera/recordings' || sub.startsWith('/camera/recordings/')) {
      await cameraReplayProxy(req, res, sub.slice('/camera'.length))
      return
    }
    const camM = /^\/camera\/([a-z][a-z0-9]*(?:\/[a-z][a-z0-9]*)*)$/.exec(sub)
    if (camM) {
      await cameraProxyHandler(req, res, camM[1])
      return
    }
    sendJson(res, 404, { ok: false, error: '代理白名单之外的路由', code: 'ERR_NOT_FOUND' })
  } catch {
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: '代理内部错误', code: 'ERR_PROXY' })
    else { try { res.end() } catch { /* ignore */ } }
  }
}

// ---------------------------------------------------------------------------
// camera_server 生命周期（只为同源代理服务；只起 HTTP 服务，绝不 open 摄像头）
// ---------------------------------------------------------------------------

const CAMERA_SCRIPT = path.join(PKG_ROOT, 'camera', 'camera_server.py')
const CAMERA_PROBE_TIMEOUT_MS = 800

// 只记 pid / 警告 / spawn 次数，不记任何 token 或请求内容。
const cameraLifecycle = {
  ownedPid: null,
  warning: null,
  spawned: 0,
}

/** camera_server.py 的路径。 */
export function cameraServerScript() {
  return CAMERA_SCRIPT
}

/** 生命周期状态（不含 token）：own 的 pid / 最近一条警告 / spawn 次数。 */
export function cameraServerState() {
  return { ownedPid: cameraLifecycle.ownedPid, warning: cameraLifecycle.warning, spawned: cameraLifecycle.spawned }
}

/** 探测 127.0.0.1:<port> 是否在监听。连接成功 → true；拒绝/超时/出错 → false。永不抛。 */
export function probeCameraPort(port = cameraPort(), timeoutMs = CAMERA_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false
    let sock = null
    let timer = null
    const finish = (v) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try { if (sock) sock.destroy() } catch { /* ignore */ }
      resolve(v)
    }
    try {
      sock = net.connect({ host: '127.0.0.1', port })
    } catch {
      finish(false)
      return
    }
    timer = setTimeout(() => finish(false), timeoutMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
  })
}

/** 找一个可直接执行的 python.exe（不经 cmd/py.cmd，避免弹控制台窗口）；找不到返回 null。 */
function cameraPythonExe() {
  const cands = []
  const explicit = trimEnv(process.env.OUR_SENSE_PRIVATE_PYTHON)
  if (explicit) cands.push(explicit)
  const explicitPy = trimEnv(process.env.OUR_SENSE_PRIVATE_PY)
  if (explicitPy && looksLikePath(explicitPy) && /\.exe$/i.test(explicitPy)) cands.push(explicitPy)
  for (const c of cands) {
    if (c && isFile(c)) return c
  }
  for (const c of dshRuntimePythons()) {
    if (c && isFile(c)) return c
  }
  const onPath = findOnPath(['python', 'python3'])
  if (onPath && /\.exe$/i.test(onPath)) return onPath
  return null
}

/** 隐藏起一个 camera_server 子进程（detached + stdio ignore）；失败返回 null 并记警告。 */
function launchCameraServer(port) {
  const py = pythonLauncher()
  if (looksLikePath(py) && !fs.existsSync(py)) {
    cameraLifecycle.warning = `找不到 Python 启动器：${py}`
    return null
  }
  if (!fs.existsSync(CAMERA_SCRIPT)) {
    cameraLifecycle.warning = `找不到摄像头服务脚本：${CAMERA_SCRIPT}`
    return null
  }
  const full = [py, '-X', 'utf8', CAMERA_SCRIPT]
  const line = '"' + full.map(quoteCmd).join(' ') + '"'
  const directExe = cameraPythonExe()
  let child = null
  try {
    if (directExe) {
      // 直接起 python.exe：windowsHide + 无控制台窗口；dispose 用 taskkill /T 仍能杀这棵树
      child = spawn(directExe, ['-X', 'utf8', CAMERA_SCRIPT], {
        cwd: PKG_ROOT,
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      })
    } else {
      child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], {
        cwd: PKG_ROOT,
        detached: true,
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio: 'ignore',
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      })
    }
  } catch (e) {
    cameraLifecycle.warning = `camera_server 子进程启动失败：${String((e && e.message) || e)}`
    return null
  }
  if (!child || !child.pid) {
    cameraLifecycle.warning = 'camera_server 子进程未能启动（无 pid）'
    return null
  }
  child.on('error', (e) => {
    cameraLifecycle.warning = `camera_server 子进程启动失败：${String((e && e.message) || e)}`
  })
  child.on('exit', () => {
    if (cameraLifecycle.ownedPid === child.pid) cameraLifecycle.ownedPid = null
  })
  try { child.unref() } catch { /* ignore */ }
  cameraLifecycle.ownedPid = child.pid
  cameraLifecycle.spawned += 1
  return child
}

/** 只杀自己 spawn 的进程树（cmd.exe → py.cmd → python）。 */
function killOwnedCameraTree(pid) {
  try {
    const k = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
    if (k && typeof k.on === 'function') k.on('error', () => {})
    if (k && typeof k.unref === 'function') k.unref()
  } catch { /* ignore */ }
}

/**
 * 确保 camera_server 在跑：先探 127.0.0.1:<port>，已在监听则不动；不在则 spawn 一次。
 * 返回 dispose：只结束自己 spawn 的子进程；别人起的（端口早已监听）不碰。
 * opts.{ port, probe, launch, killTree, warn } 仅供离线测试注入。
 */
export function ensureCameraServer(opts = {}) {
  const port = opts.port || cameraPort()
  const probe = typeof opts.probe === 'function' ? opts.probe : () => probeCameraPort(port)
  const launch = typeof opts.launch === 'function' ? opts.launch : () => launchCameraServer(port)
  const killTree = typeof opts.killTree === 'function' ? opts.killTree : killOwnedCameraTree
  const warn = typeof opts.warn === 'function'
    ? opts.warn
    : (msg) => { cameraLifecycle.warning = String(msg) }
  let cancelled = false
  let child = null

  Promise.resolve()
    .then(() => probe())
    .then((listening) => {
      if (cancelled || listening) return
      let c = null
      try { c = launch() } catch (e) {
        warn(`camera_server 子进程启动失败：${String((e && e.message) || e)}`)
        return
      }
      if (!c) return
      child = c
    })
    .catch((e) => {
      warn(`camera_server 端口探测失败：${String((e && e.message) || e)}`)
    })

  return function dispose() {
    cancelled = true
    const c = child
    child = null
    if (c && c.pid) {
      try { killTree(c.pid) } catch { /* ignore */ }
      try { if (typeof c.kill === 'function') c.kill() } catch { /* ignore */ }
      if (cameraLifecycle.ownedPid === c.pid) cameraLifecycle.ownedPid = null
    }
  }
}

// ---------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------

export function apply(ctx) {
  for (const tool of buildTools()) {
    ctx.effect(() => ctx.tools.register(tool), `our-sense-private:tool:${tool.name}`)
  }
  let webServer = null
  let viaGet = false
  try {
    if (ctx.get && typeof ctx.get === 'function') {
      webServer = ctx.get('webServer') || null
      viaGet = !!webServer
    }
    if (!webServer) webServer = ctx.webServer || null
  } catch {
    webServer = null
  }
  if (!webServer || typeof webServer.register !== 'function') return
  ctx.effect(
    () => webServer.register({ kind: 'prefix', path: PROXY_PREFIX, handler: privateProxyHandler, auth: 'required' }),
    'our-sense-private:route',
  )
  // camera_server 生命周期：只在真实 DSH ctx（ctx.get 能拿到 webServer）下自动起；
  // 只带 ctx.webServer 的 mock ctx（test_proxy / test_plugin）不会触发真实 spawn。
  // env OUR_SENSE_PRIVATE_CAM_AUTOSTART=1 可显式打开（供 lead 在 mock 场景验）。
  if ((viaGet || process.env.OUR_SENSE_PRIVATE_CAM_AUTOSTART === '1') && typeof ctx.effect === 'function') {
    ctx.effect(() => ensureCameraServer(), 'our-sense-private:camera-server')
  }
}
