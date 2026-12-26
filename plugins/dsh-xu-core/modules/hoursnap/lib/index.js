// snapshot_memory.py — 每小时给记忆拍一张快照
//
// 为什么做成插件：
//   插件随 `~/.dsh/profiles/desktop` 走，迁移或重装环境时不易遗漏定时快照能力。
//
// 只做一件事：到点调 `scripts/snapshot_memory.py`。
// 不做：删旧快照（那是脚本自己保留 24 份）、不做整库全量备份。

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { workspaceRoot, resolvePython } from '../../../lib/shared/paths.js'

export const name = 'dsh-hoursnap'
export const inject = []

const ROOT = workspaceRoot()
const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const SCRIPT = process.env.XU_CORE_SNAPSHOT_SCRIPT || path.join(PKG_ROOT, 'scripts', 'snapshot_memory.py')
const SNAP_DIR = path.join(ROOT, 'memory', 'snapshots')
const LOG = path.join(SNAP_DIR, 'snapshot.log')
const HOUR = 60 * 60 * 1000
const STALE_HOURS = 2

function findPython() {
  const py = resolvePython()
  try { if (py && fs.existsSync(py)) return py } catch {}
  return null
}

function lastSnapshotAgeMs() {
  try {
    const files = fs.readdirSync(SNAP_DIR).filter((f) => f.startsWith('snapshot-') && f.endsWith('.zip'))
    if (!files.length) return Infinity
    let newest = 0
    for (const f of files) {
      const t = fs.statSync(path.join(SNAP_DIR, f)).mtimeMs
      if (t > newest) newest = t
    }
    return Date.now() - newest
  } catch {
    return Infinity
  }
}

function logLine(msg) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true })
    fs.appendFileSync(LOG, `[hoursnap ${new Date().toISOString()}] ${msg}\n`, 'utf8')
  } catch {}
}

// Phase 2.5: 进程内单飞重入锁——5s 启动补跑 / 1h 定时 / 外部手动同时触发时只跑一个。
// 进行中再来 → 只记 logLine 并跳过（不重复起 python，不让两个进程同小时写同一个 zip）。
let inflight = false

function runOnce(reason) {
  if (inflight) {
    logLine(`跳过（${reason}）：上一次快照还在跑，不重复起进程`)
    return false
  }
  const py = findPython()
  if (!py) { logLine('跳过：没找到 bundled python'); return false }
  if (!fs.existsSync(SCRIPT)) { logLine('跳过：没有 snapshot_memory.py'); return false }
  inflight = true
  try {
    execFile(py, ['-X', 'utf8', SCRIPT], { timeout: 180000 }, (err, stdout, stderr) => {
      inflight = false
      if (err) {
        logLine(`失败（${reason}）：${String(err.message).slice(0, 200)}`)
        return
      }
      const last = String(stdout || '').trim().split('\n').filter(Boolean).pop() || '(无输出)'
      logLine(`完成（${reason}）：${last.slice(0, 120)}`)
      if (stderr) logLine(`stderr：${String(stderr).slice(0, 200)}`)
    })
  } catch (e) {
    inflight = false
    logLine(`失败（${reason}）：${String((e && e.message) || e).slice(0, 200)}`)
    return false
  }
  return true
}

export function apply(ctx) {
  // 加载即留痕：否则"插件到底有没有被宿主加载"只能靠等一小时才看出来
  logLine(`插件已加载 pid=${process.pid}，Python=${findPython() ? '找到' : '没找到'}，快照脚本=${fs.existsSync(SCRIPT) ? '在' : '缺'}`)

  // 启动时补一次：上次快照超过 2 小时（刚开机 / DSH 刚起 / 换机后第一次）
  let bootTimer = null
  const age = lastSnapshotAgeMs()
  if (age > STALE_HOURS * HOUR) {
    const desc = Number.isFinite(age) ? `${Math.round((age / HOUR) * 10) / 10} 小时前` : '从来没有'
    logLine(`启动补快照（上次 ${desc}）`)
    bootTimer = setTimeout(() => { bootTimer = null; runOnce('启动补跑') }, 5000) // 等宿主起稳再动
    if (typeof bootTimer.unref === 'function') bootTimer.unref()
  }

  const timer = setInterval(() => runOnce('每小时'), HOUR)
  if (typeof timer.unref === 'function') timer.unref()

  ctx.effect(() => () => { clearInterval(timer); if (bootTimer) { clearTimeout(bootTimer); bootTimer = null } }, 'hoursnap:timer')
}
