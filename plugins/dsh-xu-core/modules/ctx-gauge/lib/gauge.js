/**
 * gauge.js — 会话仪表的核心逻辑（无依赖）。
 *
 * 数据源（2026-11-23 更正）：
 *   ✅ ~/.dsh/storages/session_projcache/sessions/<sessionId>.json
 *      —— DSH 自己的投影缓存，界面上那些数就是它算的，**全部是真值**：
 *         tokenMeasurement.val.anchor.usage.totalTokens  最后一次请求的上下文总量
 *         contextPressure.val.contextWindow              上下文窗口
 *         contextBreakdown.val.breakdown                 system / tools / message 占比
 *         tokenUsage.val.totals                          累计 input / output / cacheRead
 *   ✅ 会话日志 session.v4.jsonl.zstd —— 精确计数：轮次/步数/工具/注入/压缩/剪枝
 *   ❌ ~/.dsh/.dshw-usage.json —— **停更于 2026-11-14 15:07**，别再拿它估上下文
 *      （2026-11-23 深夜我曾用它 ×0.53 编出"326k"，纯属巧合对上，认错并删掉那条路）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

function home(...parts) {
  if (parts[0] === '.dsh') {
    const dh = process.env.DSH_HOME && String(process.env.DSH_HOME).trim()
    if (dh) return path.join(dh, ...parts.slice(1))
  }
  return path.join(os.homedir(), ...parts)
}

export function projCacheFile(sessionId) {
  const dir = home('.dsh', 'storages', 'session_projcache', 'sessions')
  if (sessionId) {
    // C31：缓存文件名与传入 id 的 `session-` 前缀不一定一致（findSessionFile 已归一化，这里以前没跟上）
    const raw = String(sessionId).trim()
    if (!raw) return null
    const bare = raw.replace(/^session-/, '')
    for (const name of new Set([raw, bare, `session-${bare}`])) {
      const p = path.join(dir, `${name}.json`)
      try { if (fs.existsSync(p)) return p } catch { /* 试下一个写法 */ }
    }
    return null
  }
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m)
    return files.length ? path.join(dir, files[0].f) : null
  } catch {
    return null
  }
}

/** 从投影缓存读真值。 */
export function readProjection(sessionId) {
  const file = projCacheFile(sessionId)
  if (!file) return null
  let rows
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    rows = j?.record?.rows
  } catch {
    return null
  }
  if (!rows) return null
  const val = (k) => rows[k]?.val ?? null
  const measure = val('tokenMeasurement')
  const pressure = val('contextPressure')
  const breakdown = val('contextBreakdown')
  const usage = val('tokenUsage')
  const anchor = measure?.anchor?.usage ?? null
  return {
    file,
    actualTokens: anchor?.totalTokens ?? null,
    inputTokens: anchor?.inputTokens ?? null,
    outputTokens: anchor?.outputTokens ?? null,
    cacheReadTokens: anchor?.cacheReadTokens ?? null,
    window: pressure?.contextWindow ?? null,
    surfaceTokens: pressure?.surfaceTokens ?? null,
    pressureTokens: pressure?.pressureTokens ?? null,
    split: breakdown?.breakdown ?? null,
    totals: usage?.totals ?? null,
    at: measure?.stepStart && typeof measure.stepStart.turn === 'number'
      ? { turn: measure.stepStart.turn, step: measure.stepStart.step }
      : null,
  }
}

/** 会话日志：精确计数。 */
export function findSessionFile(sessionId) {
  const root = home('.dsh', 'sessions')
  let best = null
  let workspaces
  try {
    workspaces = fs.readdirSync(root)
  } catch {
    return null
  }
  // 2026-11-25 修：目录名带 "session-" 前缀，传进来的 id 常常不带——两边都归一化再比
  const norm = (x) => String(x || '').replace(/^session-/, '')
  for (const ws of workspaces) {
    let entries
    try {
      entries = fs.readdirSync(path.join(root, ws))
    } catch {
      continue
    }
    for (const sid of entries) {
      if (sessionId && norm(sid) !== norm(sessionId)) continue
      const file = path.join(root, ws, sid, 'session.v4.jsonl.zstd')
      let st
      try {
        st = fs.statSync(file)
      } catch {
        continue
      }
      if (!best || st.mtimeMs > best.mtimeMs) best = { file, mtimeMs: st.mtimeMs, sid }
    }
  }
  return best ? best.file : null
}

/**
 * 读文件尾部：大文件不全读，只读最后 maxBytes。
 * 2026-11-25 修：之前 countEvents 直接 readFileSync 整个文件，
 * 遇到 42 MB 的会话日志会把 host 拖死（实测崩过一次）。
 */
function readTail(file, maxBytes) {
  let st
  try {
    st = fs.statSync(file)
  } catch {
    return null
  }
  if (st.size <= maxBytes) {
    try {
      return { buf: fs.readFileSync(file), truncated: false, bytes: st.size }
    } catch {
      return null
    }
  }
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const start = st.size - maxBytes
    const buf = Buffer.alloc(maxBytes)
    fs.readSync(fd, buf, 0, maxBytes, start)
    return { buf, truncated: true, bytes: st.size }
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 解压 zstd 多帧。
 * 2026-11-25 修：原实现对每个帧位置都「解压到文件末尾」= O(n²)，
 * 42 MB 的文件能解出 GB 级文本，直接把宿主撑死。
 * 现在：每次解压的输入限制在 frameCap 内，且累计输出有上限。
 */
/**
 * 按 RFC 8878 走一遍帧头 + block 头，算出从 start 开始这一帧的结束偏移（不含后续帧）。
 * 返回 -1 表示不是合法帧头 / 被切片截断。只读长度，不解压。
 * 为什么需要它：zlib.zstdDecompressSync 会一次解压输入里的所有连续帧，
 * 只给 `buf.subarray(k, k+frameCap)` 会把后面的帧也吞进来 → 逐帧统计重复计数。
 */
function zstdFrameEnd(buf, start) {
  let p = start + 4
  if (p >= buf.length) return -1
  const fhd = buf[p]
  p += 1
  if (fhd & 0x08) return -1 // Reserved_bit 必须为 0 → 多半是压缩数据里的伪 magic
  const fcsFlag = fhd >> 6
  const singleSegment = (fhd >> 5) & 1
  const hasChecksum = (fhd >> 2) & 1
  const dictFlag = fhd & 3
  if (!singleSegment) p += 1 // Window_Descriptor
  p += [0, 1, 2, 4][dictFlag] // Dictionary_ID
  const fcsSize = [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag]
  p += fcsSize // Frame_Content_Size
  if (p > buf.length) return -1
  let last = false
  while (!last) {
    if (p + 3 > buf.length) return -1
    const h = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16)
    p += 3
    last = (h & 1) === 1
    const blockType = (h >> 1) & 3
    const blockSize = h >>> 3
    if (blockType === 3) return -1 // Reserved block type
    if (blockType === 0 || blockType === 2) p += blockSize // Raw_Block / Compressed_Block
    else if (blockType === 1) p += 1 // RLE_Block：1 字节
    if (p > buf.length) return -1
  }
  if (hasChecksum) p += 4
  if (p > buf.length) return -1
  return p
}

export function decodeRecords(buf, opts = {}) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const maxChars = opts.maxChars ?? 8 * 1024 * 1024 // 累计解压上限 8M 字符（约 8 MB 中文）
  const frameCap = opts.frameCap ?? 512 * 1024 // 单帧最多喂 512 KB
  const maxFrames = Math.max(1, Math.trunc(opts.maxFrames ?? 300))
  // C31：先把切片内所有帧偏移扫完。旧实现从切片起点最多解 maxFrames 帧：
  // 大日志只读尾部 1 MB 后，帧数远超 300 → 最新的事件永远轮不到，统计停在旧帧上。
  // 现在超限时从尾部倒数取最近 maxFrames 个可解帧；返回仍保持旧→新正序。
  const offsets = []
  for (let k = buf.indexOf(magic, 0); k >= 0; k = buf.indexOf(magic, k + 4)) offsets.push(k)
  const out = []
  let total = 0
  let frames = 0
  for (let i = offsets.length - 1; i >= 0 && frames < maxFrames && total < maxChars; i--) {
    const k = offsets[i]
    const frameEnd = zstdFrameEnd(buf, k)
    if (frameEnd < 0 || frameEnd - k > frameCap) continue
    let text
    try {
      text = zlib.zstdDecompressSync(buf.subarray(k, frameEnd)).toString('utf8')
    } catch {
      // 伪 magic / 帧被帧上限或切片起点截断：跳过这一帧，继续往前找
      continue
    }
    total += text.length
    out.push(text)
    frames++
  }
  out.reverse()
  return out
}

export function countEvents(sessionId) {
  const file = findSessionFile(sessionId)
  if (!file) return null
  // 2026-11-25 修：大日志只读尾部 1 MB，别全量读
  // （实测：42.6 MB 的 session.v4.jsonl.zstd 全量读 + 逐帧解压会把 host 拖死）
  const MAX_LOG_READ = 1024 * 1024
  const tail = readTail(file, MAX_LOG_READ)
  if (!tail) return null
  const c = {
    file,
    truncated: tail.truncated,
    logBytes: tail.bytes,
    sessionId: null,
    startedAt: null,
    turns: 0,
    steps: 0,
    tools: 0,
    toolNames: {},
    inject: 0,
    compact: 0,
    prune: 0,
    userMsgs: 0,
    asstMsgs: 0,
    toolResults: 0,
  }
  for (const chunk of decodeRecords(tail.buf)) {
    for (const line of chunk.split('\n')) {
      if (!line) continue
      let o
      try {
        o = JSON.parse(line)
      } catch {
        continue
      }
      switch (o.type) {
        case 'session':
          c.sessionId = o.id
          c.startedAt = o.createdAt
          break
        case 'turn/start':
          c.turns++
          break
        case 'step/start':
          c.steps++
          break
        case 'tool/call': {
          c.tools++
          const n = (o.data && o.data.name) || (o.tool && (o.tool.name || o.tool.tool)) || '?'
          c.toolNames[n] = (c.toolNames[n] || 0) + 1
          break
        }
        case 'tool/result':
          c.toolResults++
          break
        case 'agent/inbox/spliced':
          c.inject++
          break
        case 'compaction/start':
          c.compact++
          break
        case 'compaction/prune':
          c.prune++
          break
        case 'user/message':
          c.userMsgs++
          break
        case 'assistant/message':
          c.asstMsgs++
          break
        default:
          break
      }
    }
  }
  return c
}

/** 汇总：真值优先，日志补计数。 */
export function collect(sessionId) {
  const proj = readProjection(sessionId)
  const derived = proj?.file ? path.basename(proj.file, '.json') : null
  const counts = countEvents(sessionId ?? derived)
  if (!proj && !counts) return null
  const pct = proj?.actualTokens && proj?.window ? Math.round((proj.actualTokens / proj.window) * 1000) / 10 : null
  return {
    session: counts?.sessionId || sessionId || null,
    startedAt: counts?.startedAt ?? null,
    turns: counts?.turns ?? null,
    steps: counts?.steps ?? null,
    tools: counts?.tools ?? null,
    topTools: Object.entries(counts?.toolNames ?? {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6),
    inject: counts?.inject ?? null,
    compact: counts?.compact ?? null,
    prune: counts?.prune ?? null,
    ctxTokens: proj?.actualTokens ?? null,
    window: proj?.window ?? null,
    ctxPct: pct,
    split: proj?.split ?? null,
    totals: proj?.totals ?? null,
    at: proj?.at ?? null,
    projFile: proj?.file ?? null,
    logFile: counts?.file ?? null,
    truncated: counts?.truncated ?? null,
    logBytes: counts?.logBytes ?? null,
    source: 'projection-cache + session-log（真值，无估算）',
  }
}

const n = (v) => (typeof v === 'number' ? v.toLocaleString('en-US') : '?')

export function render(s) {
  if (!s) return '读不到数据（投影缓存与会话日志都没找到）。'
  const mins = s.startedAt ? Math.round((Date.now() - s.startedAt) / 60000) : null
  const dur = mins === null ? '?' : mins >= 60 ? `${(mins / 60).toFixed(1)} 小时` : `${mins} 分钟`
  const lines = []
  lines.push(`会话 ${s.session ?? '?'}  创建至今 ${dur}`)
  lines.push(`轮次 ${s.turns ?? '?'} ｜ 步数 ${s.steps ?? '?'} ｜ 工具调用 ${s.tools ?? '?'}`)
  lines.push(`注入 ${s.inject ?? '?'} 次 ｜ 压缩 ${s.compact ?? '?'} 次 ｜ 剪枝 ${s.prune ?? '?'} 次`)
  if (s.truncated) {
    lines.push('（计数只取日志尾部 1 MB：轮次/步数/工具是部分值；上下文与构成是真值）')
  }
  if (s.ctxTokens && s.window) {
    lines.push(
      `上下文 ${n(s.ctxTokens)} / ${n(s.window)}（${s.ctxPct}%）${s.at ? `  ← 第 ${s.at.turn} 轮第 ${s.at.step} 步的请求` : ''}`,
    )
  }
  if (s.split) {
    lines.push(
      `构成：系统 ${n(s.split.systemTokens)} ｜ 工具定义 ${n(s.split.toolsTokens)} ｜ 消息 ${n(s.split.messageTokens)}`,
    )
  }
  if (s.totals) {
    const t = s.totals
    lines.push(
      `累计：未命中输入 ${n(t.uncachedInputTokens)} ｜ 输出 ${n(t.outputTokens)} ｜ 缓存读取 ${n(t.cacheReadTokens)}`,
    )
  }
  if (s.topTools?.length) lines.push('工具 Top: ' + s.topTools.map(([k, v]) => `${k} ${v}`).join(' ｜ '))
  lines.push(`来源：${s.source}`)
  return lines.join('\n')
}
