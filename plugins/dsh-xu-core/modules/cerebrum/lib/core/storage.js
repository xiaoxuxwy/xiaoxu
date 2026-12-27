/**
 * Local persistence for the cerebrum.
 *
 * The store is intentionally boring: JSON documents plus append-only JSONL.
 * Memory is the most valuable state in the system, so every write is atomic
 * (temp file + rename) and every load tolerates a truncated last line.
 *
 * Layout (per workspace):
 *   $DSH_HOME/cerebrum/<workspace-slug>/
 *     personality.json  affect.json  self.json  concepts.json  edges.json
 *     episodes.jsonl    meta.json
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const resolveHome = () => process.env.DSH_HOME || path.join(os.homedir(), '.dsh')

export const workspaceSlug = (cwd) => {
  const base = path.basename(cwd || process.cwd()).replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '') || 'workspace'
  let hash = 0
  const input = String(cwd || '')
  for (let i = 0; i < input.length; i++) hash = (Math.imul(hash, 31) + input.charCodeAt(i)) >>> 0
  return `${base.slice(0, 48)}-${hash.toString(36).slice(0, 6)}`
}

export const ensureDir = (dir) => {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

// ---- corrupt-file protection (2026-12-20, CA-09) ---------------------------
// A JSON file that exists but cannot be parsed must NOT be silently replaced by
// an empty default. Keep a copy of the raw bytes as `<file>.corrupt-*` and
// refuse to write that path until the file is restored/repaired.
const corruptFiles = new Map() // resolvedPath -> { file, backup, error, at }

/** Plain JSON object = non-null, typeof object, not an array (the shape every state document must have). */
export const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Byte-for-byte copy of the original file to a unique `<file>.corrupt-<ts>-<pid>-<rand>` sibling.
 * Phase 2.5 (C3): random suffix prevents a second corruption in the same millisecond from
 * overwriting the first evidence file. Returns the backup path, or null when unreadable.
 */
export const backupCorruptFile = (file) => {
  try {
    const stamp = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    const backup = `${file}.corrupt-${stamp}`
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL)
    return backup
  } catch {
    return null
  }
}

const corruptError = (file, info) => {
  const error = new Error(`[storage] 拒绝使用损坏文件 ${path.basename(file)}（${info?.error ?? 'corrupt'}；备份：${info?.backup ? path.basename(info.backup) : '无'}；请先修复/恢复原文件）`)
  error.code = 'ECORRUPT'
  error.backup = info?.backup ?? null
  error.file = file
  return error
}

const markCorrupt = (file, raw, error) => {
  const key = path.resolve(file)
  const existing = corruptFiles.get(key)
  if (existing) return existing
  // Always back up the ORIGINAL FILE BYTES (never a re-encoded string, never silently skipped).
  const backup = backupCorruptFile(file)
  const info = { file, backup, error: String(error?.message ?? error), at: Date.now() }
  corruptFiles.set(key, info)
  try {
    console.error(`[storage] ${path.basename(file)} 内容损坏（${info.error}）：${backup ? `已备份到 ${path.basename(backup)}` : '备份失败'}；拒绝用默认值覆盖原文件`)
  } catch { /* logging must never throw */ }
  return info
}

/** Info for a file that was read while corrupt (null when healthy / unknown). */
export const corruptInfo = (file) => corruptFiles.get(path.resolve(file)) ?? null

/** Explicitly forget a corruption mark (call after restoring/repairing the file by hand). */
export const clearCorrupt = (file) => corruptFiles.delete(path.resolve(file))

const assertWritable = (file) => {
  const key = path.resolve(file)
  let info = corruptFiles.get(key)
  if (info) {
    // The corrupt original is gone (owner deleted it): there is nothing left to
    // protect, so forget the mark and let the path be written again.
    let stillThere = true
    try { fs.statSync(file) } catch (error) { if (error?.code === 'ENOENT') stillThere = false }
    if (!stillThere) {
      corruptFiles.delete(key)
      info = null
    }
  }
  if (info) {
    const error = new Error(`[storage] 拒绝覆盖损坏文件 ${path.basename(file)}（损坏备份：${info.backup ? path.basename(info.backup) : '无'}；请先修复/恢复原文件）`)
    error.code = 'ECORRUPT'
    error.backup = info.backup
    throw error
  }
  // Phase 2.5 (C3) cross-process guard: a fresh process has an empty corruptFiles map, but the
  // evidence on disk (a `<file>.corrupt-*` sibling) still tells us the original JSON document
  // was corrupt. Refuse to overwrite a .json file while such evidence exists AND the file is
  // still not parseable; once the owner repairs/replaces the original (or removes the evidence),
  // normal writes resume. JSONL logs are excluded — their whole-file JSON.parse is meaningless.
  if (!/\.json$/i.test(file)) return
  let hasCorruptSibling = false
  try {
    const dir = path.dirname(file)
    const base = path.basename(file)
    hasCorruptSibling = fs.readdirSync(dir).some((n) => n.startsWith(base + '.corrupt-'))
  } catch { hasCorruptSibling = false }
  if (!hasCorruptSibling) return
  let healthy = false
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    JSON.parse(raw)
    healthy = true
  } catch (error) {
    // A missing original (ENOENT) cannot be overwritten — the owner cleared it.
    healthy = error?.code === 'ENOENT'
  }
  if (healthy) return
  const error = new Error(`[storage] 拒绝覆盖损坏文件 ${path.basename(file)}（发现 .corrupt-* 备份且原文件仍不可解析；请先修复/恢复原文件）`)
  error.code = 'ECORRUPT'
  error.backup = null
  throw error
}

export const readJson = (file, fallback) => {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      corruptFiles.delete(path.resolve(file)) // removed original: stale corrupt mark must not block writes
      return fallback // absent = legitimately empty
    }
    markCorrupt(file, null, error)
    return fallback
  }
  const text = raw.replace(/^\uFEFF/, '')
  if (text.trim().length === 0) {
    markCorrupt(file, raw, new Error('empty file'))
    return fallback
  }
  let value
  try {
    value = JSON.parse(text)
  } catch (error) {
    markCorrupt(file, raw, error)
    return fallback
  }
  // Type check driven by the caller's fallback container shape: a state file
  // that parses to the wrong top-level type is corruption, not data.
  const expectArray = Array.isArray(fallback)
  const expectObject = isPlainObject(fallback)
  if ((expectArray && !Array.isArray(value)) || (expectObject && !isPlainObject(value))) {
    markCorrupt(file, raw, new Error(`wrong JSON type: expected ${expectArray ? 'array' : 'object'}`))
    return fallback
  }
  corruptFiles.delete(path.resolve(file))
  return value
}

/**
 * Phase 2.5 (C3): strict reader for the three core state documents (affect / personality / self).
 *   - file does not exist → null (legitimate fresh install; caller supplies defaults);
 *   - exists but empty / whitespace-only / unparseable / not a plain JSON object →
 *     backup original bytes + register corrupt (so atomicWrite refuses) + THROW ECORRUPT.
 * Unlike readJson() it never returns a fallback that could later be flushed over the original.
 */
export const readStrictObject = (file) => {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    const info = markCorrupt(file, null, error)
    throw corruptError(file, info)
  }
  const text = raw.replace(/^\uFEFF/, '')
  if (text.trim().length === 0) {
    const info = markCorrupt(file, raw, new Error('empty file'))
    throw corruptError(file, info)
  }
  let value
  try {
    value = JSON.parse(text)
  } catch (error) {
    const info = markCorrupt(file, raw, error)
    throw corruptError(file, info)
  }
  if (!isPlainObject(value)) {
    const info = markCorrupt(file, raw, new Error('not a plain JSON object'))
    throw corruptError(file, info)
  }
  corruptFiles.delete(path.resolve(file))
  return value
}

const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) { /* busy wait */ }
  }
}

/**
 * Cross-process file lock (2026-11-08, hardened 2026-12-20 CA-05).
 *
 * Why: two sessions (e.g. desktop + external bridge) may run at once. Writes were already
 * atomic (tmp + rename), but each process rewrote the whole file from its own
 * in-memory copy — so the later writer silently dropped the other's additions.
 * The lock serialises the whole read-merge-write, not just the rename.
 *
 * Rules after the 2026-12-20 fix:
 *   - On timeout we THROW (code ELOCKTIMEOUT). We never run `fn` without the
 *     lock and never delete a lock we did not create.
 *   - A lock file carries {pid, token, at}. Only the owner (matching token)
 *     removes it in `finally`.
 *   - A lock older than `staleMs` is only removed when its pid is no longer
 *     alive (or its content is unreadable, i.e. crashed mid-create). A live
 *     slow writer keeps its lock.
 *   - Re-entrant within one process (same resolved file path): nested calls run
 *     inline and only the outermost call removes the lock file. Calls are
 *     synchronous, so this cannot interleave two same-process critical sections.
 */
const heldLocks = new Map() // resolvedPath -> { depth, token }

const pidAlive = (pid) => {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    return error?.code === 'EPERM'
  }
}

const readLockInfo = (lock) => {
  try {
    const raw = fs.readFileSync(lock, 'utf8').trim()
    if (!raw) return null
    if (raw.startsWith('{')) {
      try {
        const info = JSON.parse(raw)
        return info && typeof info === 'object' ? info : null
      } catch {
        return null
      }
    }
    // Legacy format written by older builds: "<pid> <timestamp>\n"
    const m = /^(\d+)\s+(\d+)/.exec(raw)
    return m ? { pid: Number(m[1]), at: Number(m[2]), legacy: true } : null
  } catch {
    return null
  }
}

const removeStaleLock = (lock, staleMs) => {
  let st
  try { st = fs.statSync(lock) } catch { return false }
  if (Date.now() - st.mtimeMs <= staleMs) return false
  const info = readLockInfo(lock)
  // A live pid (including our own, a slow writer) is never treated as stale.
  if (info && pidAlive(info.pid)) return false
  // Unreadable / empty content older than staleMs = crashed mid-create: stale.
  const tomb = `${lock}.stale-${process.pid}-${crypto.randomBytes(3).toString('hex')}`
  try {
    fs.renameSync(lock, tomb)
  } catch {
    return false
  }
  const moved = readLockInfo(tomb)
  if (moved && pidAlive(moved.pid)) {
    // The lock was re-created between our read and the rename: put it back.
    try { fs.linkSync(tomb, lock) } catch { /* lock path already exists again */ }
    try { fs.unlinkSync(tomb) } catch { /* ignore */ }
    return false
  }
  try { fs.unlinkSync(tomb) } catch { /* ignore */ }
  return true
}

export const withFileLock = (file, fn, { timeoutMs = 5000, staleMs = 15000 } = {}) => {
  ensureDir(path.dirname(file))
  const key = path.resolve(file)
  const held = heldLocks.get(key)
  if (held) {
    held.depth++
    try {
      return fn()
    } finally {
      held.depth--
    }
  }
  const lock = `${file}.lock`
  const token = `${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`
  const start = Date.now()
  for (;;) {
    let created = false
    try {
      const fd = fs.openSync(lock, 'wx')
      try {
        created = true
        fs.writeSync(fd, `${JSON.stringify({ pid: process.pid, token, at: Date.now() })}\n`)
        try { fs.fsyncSync(fd) } catch { /* fsync unsupported on some filesystems */ }
      } finally {
        fs.closeSync(fd)
      }
      break
    } catch (error) {
      if (created) {
        // We created the lock but failed to write its body: remove our own file.
        try { fs.unlinkSync(lock) } catch { /* ignore */ }
      }
      // Windows: CreateFile for a file another process is creating/deleting can
      // transiently fail with EPERM/EACCES (delete-pending) instead of EEXIST.
      // Treat all three as "lock busy" and retry until the timeout below; any
      // other error (bad path, disk error, ...) is propagated immediately.
      const busy = error?.code === 'EEXIST' || error?.code === 'EPERM' || error?.code === 'EACCES'
      if (!busy) throw error
      const removedStale = removeStaleLock(lock, staleMs)
      if (removedStale) continue
      if (Date.now() - start > timeoutMs) {
        const timeout = new Error(`[storage] lock timeout on ${path.basename(file)} after ${Date.now() - start}ms (refusing to write unlocked)`)
        timeout.code = 'ELOCKTIMEOUT'
        timeout.lock = lock
        timeout.cause = error
        throw timeout
      }
      sleepSync(15 + Math.floor(Math.random() * 20))
    }
  }
  heldLocks.set(key, { depth: 1, token })
  try {
    return fn()
  } finally {
    const entry = heldLocks.get(key)
    if (entry) {
      entry.depth--
      if (entry.depth <= 0) heldLocks.delete(key)
    }
    // Only remove the lock file if it still carries our token.
    try {
      const current = readLockInfo(lock)
      if (current && current.token === token) fs.unlinkSync(lock)
    } catch { /* already gone / replaced: never delete blindly */ }
  }
}

export const atomicWrite = (file, text) => {
  ensureDir(path.dirname(file))
  return withFileLock(file, () => {
    // Checked INSIDE the lock so a corrupt mark registered by a concurrent
    // reader cannot slip in between the check and the rename.
    assertWritable(file)
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
    try {
      fs.writeFileSync(tmp, text, 'utf8')
      fs.renameSync(tmp, file)
    } catch (error) {
      try { fs.unlinkSync(tmp) } catch { /* ignore */ }
      throw error
    }
  })
}

export const writeJson = (file, value) => atomicWrite(file, JSON.stringify(value, null, 2))

/** Read a JSONL file, skipping malformed lines (e.g. a torn final append). */
export const readJsonl = (file) => {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const out = []
  const badLines = []
  let skipped = 0
  for (const line of raw.replace(/^\uFEFF/, '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      out.push(JSON.parse(trimmed))
    } catch {
      skipped++
      badLines.push(line)
    }
  }
  if (skipped > 0) {
    out.skipped = skipped
    out.badLines = badLines
  }
  return out
}

/**
 * Append-only log with an in-memory mirror. Appends are cheap; compaction
 * rewrites the whole file through an atomic rename. Both append and rewrite
 * take the cross-process lock on the log file (2026-12-20, CA-01).
 */
export class JsonlLog {
  constructor(file) {
    this.file = file
    this.items = readJsonl(file)
    this.skipped = this.items.skipped ?? 0
    delete this.items.skipped
  }

  append(item) {
    ensureDir(path.dirname(this.file))
    const line = JSON.stringify(item)
    withFileLock(this.file, () => {
      // A torn last line (no trailing \n) would glue the new record onto the
      // garbage and make the whole appended JSONL line unparseable. Terminate
      // the old tail first, then append our own complete line.
      let prefix = ''
      try {
        const stat = fs.statSync(this.file)
        if (stat.size > 0) {
          const fd = fs.openSync(this.file, 'r')
          try {
            const last = Buffer.alloc(1)
            fs.readSync(fd, last, 0, 1, stat.size - 1)
            if (last[0] !== 0x0a) prefix = '\n'
          } finally {
            fs.closeSync(fd)
          }
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      fs.appendFileSync(this.file, `${prefix}${line}\n`, 'utf8')
    })
    this.items.push(item)
    return item
  }

  rewrite(items) {
    atomicWrite(this.file, items.map((item) => JSON.stringify(item)).join('\n') + (items.length > 0 ? '\n' : ''))
    this.items = items.slice()
  }
}

/**
 * Debounced writer. The host may be killed at any time, so callers also flush
 * on dispose; the debounce only protects against write amplification.
 */
export class DebouncedWriter {
  constructor({ delayMs = 400, label = 'cerebrum' } = {}) {
    this.delayMs = delayMs
    this.label = label
    this.timer = null
    this.pending = new Map()
    this.closed = false
  }

  schedule(key, write) {
    if (this.closed) return
    this.pending.set(key, write)
    if (this.timer !== null) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, this.delayMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  flush() {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    for (const [key, write] of this.pending) {
      try {
        write()
      } catch (error) {
        // Persistence failures must not take down the agent loop; they are logged once.
        console.error(`[${this.label}] failed to persist ${key}:`, error?.message ?? error)
      }
    }
    this.pending.clear()
  }

  close() {
    this.flush()
    this.closed = true
  }
}
