// dsh-delivery-gate — Host half.
//
// Two tools wrapping the existing delivery-gate preflight.py. The gate logic
// (detectors, fingerprint, snapshot audit) stays in the script; this file
// validates arguments, runs it through the DSH-bundled interpreter, and turns
// its exit code and JSON output into a structured result.
//
// No network, no model calls, no credentials.

import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join, resolve } from 'node:path'
import { resolvePython as resolveSharedPython } from '../../../lib/shared/paths.js'

export const name = 'delivery-gate'
export const inject = ['tools']

function gateDir() {
  const dir = (process.env.DELIVERY_GATE_DIR || '').trim()
  return dir ? resolve(dir) : ''
}

function preflightPath() {
  const dir = gateDir()
  return dir ? join(dir, 'scripts', 'preflight.py') : ''
}

const TIMEOUT_MS = 120_000
const TOOL_OUTPUT = {
  schema: { type: 'object' },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

function resolvePython() {
  const explicit = (process.env.DELIVERY_GATE_PYTHON || '').trim()
  if (explicit && existsSync(explicit)) {
    return { kind: /\.(cmd|bat)$/i.test(explicit) ? 'cmd' : 'exe', path: explicit }
  }
  const py = resolveSharedPython()
  if (!py) return null
  return { kind: /\.(cmd|bat)$/i.test(py) ? 'cmd' : 'exe', path: py }
}

function quoteCmd(value) {
  return `"${String(value).replace(/"/g, '""')}"`
}

// P0-01：待检正文绝不进命令行。preflight.py 不在本包内（外部技能，按 DELIVERY_GATE_DIR 定位），
// 不能假设它支持从 stdin 读正文；改写成随机临时文件，用它本来就支持的 `--file` 传入。
// 这样无论解释器是 exe 还是 .cmd/.bat 包装器，cmd.exe 都只看到固定选项与随机文件名。
function cleanupTemp(dir) {
  if (!dir) return
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* 清理失败不影响结果 */ }
}

function runPython(args, opts = {}) {
  const timeout = opts.timeout ?? TIMEOUT_MS
  const body = opts.body === undefined || opts.body === null ? null : String(opts.body)
  return new Promise((done) => {
    const dir = gateDir()
    if (!dir) {
      done({
        exit_code: null,
        spawn_error: 'E_NOT_CONFIGURED',
        stdout: '',
        stderr: '未配置 DELIVERY_GATE_DIR：请设置环境变量 DELIVERY_GATE_DIR 指向 delivery-gate 技能目录。',
      })
      return
    }
    const preflight = preflightPath()
    if (!existsSync(preflight)) {
      done({
        exit_code: null,
        spawn_error: 'E_PREFLIGHT_NOT_FOUND',
        stdout: '',
        stderr: `未找到 preflight.py（请检查 DELIVERY_GATE_DIR）：${preflight}`,
      })
      return
    }
    const python = resolvePython()
    if (!python) {
      done({
        exit_code: null,
        spawn_error: 'E_PYTHON_NOT_FOUND',
        stdout: '',
        stderr: '未找到可用的 Python 解释器：请设置 DELIVERY_GATE_PYTHON、XU_CORE_PYTHON 或 DSH_PYTHON，或确认 python 在 PATH 中。',
      })
      return
    }

    let tmpDir = null
    let fullArgs = args
    if (body !== null) {
      try {
        tmpDir = mkdtempSync(join(os.tmpdir(), 'xu-gate-'))
        const tmpFile = join(tmpDir, 'body.txt')
        writeFileSync(tmpFile, body, { encoding: 'utf8', mode: 0o600 })
        fullArgs = [...args, '--file', tmpFile]
      } catch (e) {
        cleanupTemp(tmpDir)
        done({
          exit_code: null,
          spawn_error: 'E_TEMP_FAILED',
          stdout: '',
          stderr: `无法创建存放正文的临时文件：${e?.message ?? e}`,
        })
        return
      }
    }

    let file
    let argv
    const options = {
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
    }
    if (python.kind === 'exe') {
      file = python.path
      argv = ['-X', 'utf8', preflight, ...fullArgs]
    } else {
      // .cmd/.bat 经 cmd.exe 解析：路径里若带 cmd 会展开的字符（% " ! 换行）就拒绝，
      // 不把不可信文本交给 cmd.exe 去拼。
      const cmdPaths = [python.path, preflight, ...fullArgs]
      if (cmdPaths.some((v) => /[%"!\r\n]/.test(String(v)))) {
        cleanupTemp(tmpDir)
        done({
          exit_code: null,
          spawn_error: 'E_UNSAFE_PATH',
          stdout: '',
          stderr: 'Python 包装器/脚本路径含 cmd.exe 会展开或截断的字符（% " ! 或换行），已拒绝执行。',
        })
        return
      }
      file = process.env.ComSpec || 'cmd.exe'
      const line = [python.path, '-X', 'utf8', preflight, ...fullArgs].map(quoteCmd).join(' ')
      argv = ['/d', '/s', '/c', `"${line}"`]
      options.windowsVerbatimArguments = true
    }

    execFile(file, argv, options, (error, stdout, stderr) => {
      cleanupTemp(tmpDir)
      if (error?.killed) {
        done({ exit_code: null, spawn_error: 'E_TIMEOUT', stdout: stdout || '', stderr: stderr || '' })
        return
      }
      if (error && typeof error.code !== 'number') {
        done({
          exit_code: null,
          spawn_error: String(error.code || error.message || error),
          stdout: stdout || '',
          stderr: stderr || '',
        })
        return
      }
      done({ exit_code: error ? error.code : 0, stdout: stdout || '', stderr: stderr || '' })
    })
  })
}

function runFailed(r, label) {
  const code = r.spawn_error === 'E_TIMEOUT' ? 'E_TIMEOUT' : (r.spawn_error || 'E_SUBPROCESS')
  const msg = r.spawn_error === 'E_NOT_CONFIGURED'
    ? '未配置 DELIVERY_GATE_DIR（请先设置环境变量 DELIVERY_GATE_DIR 指向 delivery-gate 目录）'
    : r.spawn_error === 'E_PREFLIGHT_NOT_FOUND'
      ? '找不到 preflight.py（请检查 DELIVERY_GATE_DIR 目录）'
      : r.spawn_error === 'E_TIMEOUT'
        ? `${label} timed out`
        : `${label} failed to run`
  return {
    ok: false,
    error_code: code,
    error: msg,
    detail: String(r.stderr || r.stdout || r.spawn_error || '').trim().slice(0, 2000),
  }
}

function optional(value) {
  return value === undefined || value === null || value === '' ? null : String(value)
}

function verdictFrom(stdout) {
  const m = /PREFLIGHT (PASS|HIT)/.exec(stdout || '')
  return m ? m[1] : null
}

function parseJson(text) {
  try {
    return JSON.parse(String(text).trim())
  } catch {
    return null
  }
}

export function buildTools() {
  return [
    {
      name: 'gate_preflight',
      description:
        '交付前闸门（调用 delivery-gate/scripts/preflight.py）：对准备发给用户看的正文做 8 项机器判定 + 4 项人工待判，' +
        '输出正文指纹与快照骨架。传 file 或 msg 二选一；template=true 出 12 项快照骨架，否则返回结构化 JSON。' +
        '退出码 0 = PASS，2 = HIT（先改正文再重跑，别靠解释绕过），3 = 用法错误。',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '待检查的正文文件（UTF-8）；与 msg 二选一' },
          msg: { type: 'string', description: '直接给正文文本；与 file 二选一' },
          template: { type: 'boolean', description: 'true = 输出 12 项快照骨架（机器项已填，人工项给自问句）' },
          strict: { type: 'boolean', description: 'true = 弱信号也算 HIT' },
          no_log: { type: 'boolean', description: 'true = 不写 scripts/.state/preflight_log.jsonl（默认写）' },
        },
        additionalProperties: false,
      },
      output: TOOL_OUTPUT,
      execute: async (input) => {
        const file = optional(input.file)
        const msg = optional(input.msg)
        if (!file && !msg) {
          return { ok: false, error_code: 'E_BAD_ARGS', error: 'pass either file or msg' }
        }
        if (file && msg) {
          return { ok: false, error_code: 'E_BAD_ARGS', error: 'pass file or msg, not both' }
        }
        // P0-01：msg 正文不再走 --msg 命令行参数（见 runPython）
        const base = file ? ['--file', file] : []
        const bodyOpts = msg ? { body: msg } : {}
        if (input.strict === true) base.push('--strict')
        if (input.no_log === true) base.push('--no-log')

        if (input.template === true) {
          const r = await runPython([...base, '--template'], bodyOpts)
          if (r.exit_code === null) return runFailed(r, 'preflight.py')
          if (r.exit_code === 3) {
            return { ok: false, error_code: 'E_USAGE', exit_code: 3, detail: (r.stderr || r.stdout).trim().slice(0, 2000) }
          }
          return {
            ok: r.exit_code === 0,
            exit_code: r.exit_code,
            verdict: verdictFrom(r.stdout) || (r.exit_code === 0 ? 'PASS' : 'HIT'),
            snapshot: r.stdout.trim(),
            stderr: r.stderr.trim(),
            ...(r.exit_code === 2 ? { error_code: 'E_HIT', error: 'gate HIT for the draft; fix it before building the snapshot' } : {}),
          }
        }

        const r = await runPython([...base, '--json'], bodyOpts)
        if (r.exit_code === null) return runFailed(r, 'preflight.py')
        if (r.exit_code === 3) {
          return { ok: false, error_code: 'E_USAGE', exit_code: 3, detail: (r.stderr || r.stdout).trim().slice(0, 2000) }
        }
        const data = parseJson(r.stdout)
        return {
          ok: r.exit_code === 0,
          exit_code: r.exit_code,
          verdict: data?.verdict ?? (r.exit_code === 0 ? 'PASS' : 'HIT'),
          chars: data?.chars ?? null,
          fp: data?.fp ? `#${String(data.fp).slice(0, 8)}` : null,
          fp_full: data?.fp ?? null,
          strong: data?.strong ?? null,
          weak: data?.weak ?? null,
          gate_present: data?.gate_present ?? null,
          gate_issues: data?.gate_issues ?? null,
          hits: data?.hits ?? null,
          manual: data?.manual ?? null,
          stdout: r.stdout.trim().slice(0, 4000),
          stderr: r.stderr.trim(),
          ...(r.exit_code === 2 ? { error_code: 'E_HIT', error: 'gate HIT; fix the text, rerun for a new fingerprint, then ship' } : {}),
        }
      },
    },
    {
      name: 'gate_verify',
      description:
        '抽查闸门指纹（preflight.py --verify）：把快照里贴的 #xxxxxxxx 与当前正文重新计算的指纹比对。' +
        'body 要传正文文件或原文文本；指纹对得上才是真的跑过这一版正文，对不上就是 G4（改了正文没重新取指纹）。',
      parameters: {
        type: 'object',
        properties: {
          hash: { type: 'string', description: '快照里的指纹，可带 #（如 "#90bca10d"）' },
          file: { type: 'string', description: '正文文件（UTF-8）；与 msg 二选一' },
          msg: { type: 'string', description: '正文原文；与 file 二选一' },
        },
        required: ['hash'],
        additionalProperties: false,
      },
      output: TOOL_OUTPUT,
      execute: async (input) => {
        const hash = optional(input.hash)
        const file = optional(input.file)
        const msg = optional(input.msg)
        if (!hash) return { ok: false, error_code: 'E_BAD_ARGS', error: 'missing required argument(s): hash' }
        if (!file && !msg) {
          return { ok: false, error_code: 'E_BAD_ARGS', error: 'pass the body with file or msg' }
        }
        if (file && msg) {
          return { ok: false, error_code: 'E_BAD_ARGS', error: 'pass file or msg, not both' }
        }
        const args = ['--verify', hash, ...(file ? ['--file', file] : [])]
        const r = await runPython(args, msg ? { body: msg } : {})
        if (r.exit_code === null) return runFailed(r, 'preflight.py')
        if (r.exit_code === 3) {
          return { ok: false, error_code: 'E_USAGE', exit_code: 3, detail: (r.stderr || r.stdout).trim().slice(0, 2000) }
        }
        return {
          ok: r.exit_code === 0,
          exit_code: r.exit_code,
          verified: r.exit_code === 0,
          message: (r.stdout || r.stderr).trim(),
          ...(r.exit_code === 2 ? { error_code: 'E_FINGERPRINT_MISMATCH', error: 'the hash does not match this body; rerun preflight for a new fingerprint' } : {}),
        }
      },
    },
  ]
}

export function apply(ctx) {
  const disposers = []
  const tools = ctx.get?.('tools') ?? ctx.tools
  if (!tools || typeof tools.register !== 'function') {
    ctx.logger?.warn?.('delivery-gate: tools service is unavailable; no tool was registered')
    return () => {}
  }

  for (const def of buildTools()) {
    try {
      if (typeof ctx.effect === 'function') {
        const disposer = ctx.effect(() => tools.register(def), `delivery-gate:tool:${def.name}`)
        if (disposer) disposers.push(disposer)
      } else {
        const disposer = tools.register(def)
        if (disposer) disposers.push(disposer)
      }
    } catch (error) {
      ctx.logger?.warn?.(`delivery-gate: cannot register ${def.name}: ${error?.message ?? error}`)
    }
  }

  return () => {
    for (const disposer of disposers.reverse()) {
      try {
        if (typeof disposer === 'function') disposer()
        else if (typeof disposer?.dispose === 'function') disposer.dispose()
      } catch {
        // a failed cleanup must not break unmounting
      }
    }
  }
}
