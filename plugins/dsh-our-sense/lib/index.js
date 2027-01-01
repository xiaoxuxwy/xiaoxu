// dsh-our-sense — Host 半（P1 公开骨架）
//
// 职责：
//   1. 注册 22 个公开 Agent 工具：11 个「观听」工具（sense_analyze / sense_window /
//      sense_relations / sense_judge / sense_deep_look / sense_models_status /
//      sense_release / sense_micro_probe / sense_outline / sense_search / sense_objects）
//      + 11 个合并进来的「侧耳」工具
//      （ear_analyze / ear_window / ear_frames / ear_ask / ear_fetch / ear_recent /
//      ear_live_status / ear_system_status / ear_pipeline_status / ear_models_status /
//      ear_release；实现见 ./ear-tools.js，侧耳源码保留在 tools/our-ear 不动）。
//   2. 全部经 HTTP 调本地 Sense sidecar（默认 127.0.0.1:18770，env SENSE_PORT 可覆盖）；
//      token 从 <data>/.auth-token 现读并放 X-Sense-Token 头（不硬编码、不打印）。
//   3. 插件本身不启动 sidecar（由用户/脚本启动 sidecar/sense_server.py）。
//   4. 失败/超时返回人可读文本，不抛错。
//
// 边界：公开版只处理公开音画时间轴（tracks.audio / tracks.visual），不含任何私有增强。

import path from 'node:path'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { buildEarTools, createEarClient, earProxyRoutes, EAR_PROXY_PREFIX } from './ear-tools.js'

export const name = 'dsh-our-sense'
export const inject = ['tools', 'webServer']

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_PORT = 18770
const START_HINT = '观听 sidecar 未启动：先运行 tools\\our-sense\\sidecar\\sense_server.py（默认 127.0.0.1:18770）'
const AUTH_HINT = '观听 sidecar 鉴权失败（UNAUTHORIZED）：确认 SENSE_DATA_DIR 与 sidecar 一致，且 <data>\\.auth-token 可读。'

function envNumber(name, fallback) {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** Sense sidecar 端口：env SENSE_PORT（1..65535）否则 18770。 */
export function sidecarPort() {
  const n = Number(process.env.SENSE_PORT)
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT
}

function trimEnv(v) {
  if (v === undefined || v === null) return null
  const s = String(v).trim()
  return s ? s : null
}

/** 数据根：env SENSE_DATA_DIR 否则 <包根>/data（每次现读 env，不缓存）。 */
export function resolveDataRoot(env, pkgRoot) {
  const e = env || {}
  const pkg = pkgRoot || PKG_ROOT
  const v = trimEnv(e.SENSE_DATA_DIR)
  if (v) return path.resolve(v)
  return path.join(pkg, 'data')
}

export function dataRoot() {
  return resolveDataRoot(process.env, PKG_ROOT)
}

/** 每次请求前现读 <data>/.auth-token（trim 换行）；读不到 → ''（不带头）。 */
export function readAuthToken() {
  try {
    return fs.readFileSync(path.join(dataRoot(), '.auth-token'), 'utf8').trim()
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// 工具总开关（0.3.1+）：真的从工具注册表摘除 / 恢复 24 个工具
// 状态文件：<data>/tools-switch.json；文件缺失或损坏时按「开」处理（沿用旧行为）。
// ---------------------------------------------------------------------------

export function toolsSwitchFile() {
  return path.join(dataRoot(), 'tools-switch.json')
}

export function readToolsSwitch() {
  try {
    // 容忍 Windows 记事本/PowerShell 写入的 UTF-8 BOM；坏文件仍按「开」处理
    const obj = JSON.parse(fs.readFileSync(toolsSwitchFile(), 'utf8').replace(/^\uFEFF/, ''))
    return !(obj && obj.enabled === false)
  } catch {
    return true
  }
}

/** 原子写开关状态；失败抛错（调用方负责不改变内存状态）。 */
export function writeToolsSwitch(enabled) {
  const file = toolsSwitchFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now()
  fs.writeFileSync(tmp, JSON.stringify({ enabled: enabled === true, updated_at: new Date().toISOString() }, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, file)
  return enabled === true
}

const toolSwitchState = {
  enabled: true,
  registered: 0,
  total: 0,
  apply: null,
}

export function getToolSwitchState() {
  return {
    enabled: toolSwitchState.enabled === true,
    registered: toolSwitchState.registered,
    total: toolSwitchState.total,
    available: typeof toolSwitchState.apply === 'function',
  }
}

/** 拨动总开关（对当前已加载的插件实例生效）；返回新状态。 */
export function setToolsEnabled(enabled) {
  if (typeof toolSwitchState.apply !== 'function') {
    const err = new Error('工具总开关控制器未就绪（Host 半未加载）')
    err.code = 'ERR_TOOLS_SWITCH_UNAVAILABLE'
    throw err
  }
  return toolSwitchState.apply(enabled === true)
}

// ---------------------------------------------------------------------------
// sidecar HTTP 客户端
// ---------------------------------------------------------------------------

/**
 * 调 sidecar 的 JSON 端点。永不抛错。
 * @returns {Promise<{ok:boolean,status:number,data:any,error?:string,code?:string}>}
 */
async function callSidecar(endpoint, { method = 'GET', body, timeoutMs = 30000 } = {}) {
  const port = sidecarPort()
  const headers = { accept: 'application/json' }
  const token = readAuthToken()
  if (token) headers['X-Sense-Token'] = token
  let payload
  if (body !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8'
    payload = JSON.stringify(body)
  }
  let resp
  try {
    resp = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    const nm = String((e && e.name) || '')
    if (nm === 'TimeoutError' || nm === 'AbortError') {
      return {
        ok: false, status: 0, data: null, code: 'ERR_SENSE_TIMEOUT',
        error: `观听 sidecar 超时（${Math.round(timeoutMs / 1000)} 秒没有响应，127.0.0.1:${port}）。`,
      }
    }
    return {
      ok: false, status: 0, data: null, code: 'ERR_SENSE_OFFLINE',
      error: `ERR_SENSE_OFFLINE：${START_HINT}（连不上 127.0.0.1:${port}）`,
    }
  }
  let text = ''
  try { text = await resp.text() } catch { /* 忽略读体失败 */ }
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = null }
  if (resp.status === 401 || (data && typeof data === 'object' && data.code === 'UNAUTHORIZED')) {
    return { ok: false, status: resp.status || 401, data: (data && typeof data === 'object' && !Array.isArray(data)) ? data : null, code: 'ERR_SENSE_AUTH', error: AUTH_HINT }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: false, status: resp.status, data: null, code: 'ERR_SENSE_BAD_RESPONSE',
      error: `观听 sidecar 返回了非 JSON 响应（HTTP ${resp.status}）`,
    }
  }
  if (resp.ok && data.ok !== false) return { ok: true, status: resp.status, data }
  return {
    ok: false, status: resp.status, data,
    code: typeof data.code === 'string' ? data.code : 'ERR_SENSE_ERROR',
    error: String(data.error || `观听 sidecar 返回错误（HTTP ${resp.status}）`),
  }
}

// ---------------------------------------------------------------------------
// 文本格式化（紧凑可读中文；tools 与测试共用）
// ---------------------------------------------------------------------------

function fmtNum(value, digits = 3) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  return n.toFixed(digits)
}

function clip(s, n) {
  const str = String(s)
  return str.length > n ? str.slice(0, n) + '…' : str
}

function asArray(v) {
  return Array.isArray(v) ? v : []
}

function formatFailure(action, r) {
  const code = r && r.code ? String(r.code) : ''
  const err = r && r.error ? String(r.error) : '未知错误'
  const prefix = code && !err.startsWith(code) ? `${code}：` : ''
  return `${action}失败：${prefix}${err}`
}

// §6.2 v3 硬预算：默认每字段最多 8 条、总字符 ≤ 4000；超出写截断尾注
const WINDOW_MAX_CHARS = 4000
const WINDOW_MAX_ITEMS = 8
const DETAIL_LEVELS = new Set(['summary', 'normal', 'full'])

function parseFieldsOpt(fields) {
  if (fields === undefined || fields === null) return null
  const arr = Array.isArray(fields) ? fields : String(fields).split(',')
  const out = []
  for (const raw of arr) {
    const s = String(raw || '').trim().toLowerCase()
    if (s) out.push(s)
  }
  return out.length ? out : null
}

function fieldMatches(track, field, filters) {
  if (!filters) return true
  for (const f of filters) {
    if (f === `${track}.${field}` || f === field || f === track) return true
  }
  return false
}

/** summary 档单条摘要：只留关键字段（不给 bbox/states 全量 JSON）。 */
function summaryItem(track, field, it) {
  if (it === null || typeof it !== 'object') return clip(String(it), 120)
  const t0 = it.t0 ?? it.t
  const t1 = it.t1 ?? it.t ?? it.t0
  const hasT = t0 !== undefined && t0 !== null
  const time = hasT ? `[${fmtNum(t0, 2)}–${fmtNum(t1, 2)}s] ` : ''
  if (field === 'speech') return `${time}${it.speaker ? `${it.speaker}: ` : ''}${clip(it.text || '', 180)}`
  if (field === 'ocr') return `${time}${clip(it.text || '', 140)}${it.conf !== undefined && it.conf !== null ? `（conf ${fmtNum(it.conf, 2)}）` : ''}`
  if (field === 'events') {
    let lab = it.label || it.event || it.class || ''
    if (!lab && Array.isArray(it.top) && it.top.length) {
      const first = it.top[0]
      lab = Array.isArray(first) ? first[0] : (first && typeof first === 'object' ? (first.label || first.name || '') : first)
    }
    return `${time}${clip(String(lab || 'event'), 60)}${it.confidence ? `（${it.confidence}）` : ''}`
  }
  if (field === 'speakers') return `${time}说话人 ${it.id ?? it.speaker ?? '—'}`
  if (field === 'objects') return `${time}${it.cls || it.label || 'object'}${it.track_id ? ` ${it.track_id}` : ''}${it.conf !== undefined && it.conf !== null ? `（conf ${fmtNum(it.conf, 2)}）` : ''}`
  if (field === 'shots') return `${time}${it.label || it.text || 'shot'}${it.score !== undefined && it.score !== null ? `（score ${fmtNum(it.score, 2)}）` : ''}`
  if (field === 'keyframes') return `${time}${it.path || it.file || '—'}${it.why ? `（${it.why}）` : ''}`
  if (field === 'acoustics') {
    const bits = []
    if (it.rms_db !== undefined && it.rms_db !== null) bits.push(`rms ${fmtNum(it.rms_db, 1)} dB`)
    if (it.peak_db !== undefined && it.peak_db !== null) bits.push(`peak ${fmtNum(it.peak_db, 1)} dB`)
    if (it.f0_hz !== undefined && it.f0_hz !== null) bits.push(`f0 ${fmtNum(it.f0_hz, 1)} Hz`)
    return `${time}${bits.length ? bits.join(' · ') : clip(JSON.stringify(it), 120)}`
  }
  if (field === 'vad') return `${time}vad`
  return `${time}${clip(JSON.stringify(it), 140)}`
}

/**
 * 窗口查询结果 → 人可读文本（与测试共用）。
 * opts: { fields?: string[]|string, detail?: 'summary'|'normal'|'full',
 *         max_items_per_track?: number, max_chars?: number }
 * 默认走 summary 档 + 每字段 8 条 + 总字符 4000（硬上限，含截断尾注）。
 */
export function formatWindowText(id, d, opts) {
  const o = (opts && typeof opts === 'object') ? opts : {}
  const detail = DETAIL_LEVELS.has(o.detail) ? o.detail : 'summary'
  const maxPer = Math.max(1, Math.floor(Number(o.max_items_per_track) || WINDOW_MAX_ITEMS))
  const maxChars = Math.max(200, Math.floor(Number(o.max_chars) || WINDOW_MAX_CHARS))
  const filters = parseFieldsOpt(o.fields)
  const w = (d && d.window) || {}
  const tr = (d && d.tracks) || {}
  const counts = (d && d.counts) || {}
  const RESERVE = 96
  const budget = maxChars - RESERVE
  let head = `窗口 [${fmtNum(w.t0, 3)}s, ${fmtNum(w.t1, 3)}s]（id：${id}）：命中 ${counts.total ?? 0} 条（audio ${counts.audio ?? 0} / visual ${counts.visual ?? 0}）`
  if (head.length > budget) head = clip(head, Math.max(20, budget))
  let out = head
  let omitted = 0
  let shownFields = 0
  for (const track of ['audio', 'visual']) {
    const fields = (tr && tr[track]) || {}
    for (const [field, list] of Object.entries(fields)) {
      const arr = Array.isArray(list) ? list : []
      if (!arr.length) continue
      if (!fieldMatches(track, field, filters)) continue
      shownFields += 1
      const header = `\n  ${track}.${field}（${arr.length}）：`
      if (out.length + header.length + 1 > budget) {
        omitted += arr.length
        continue
      }
      const shown = arr.slice(0, maxPer)
      let chunk = header
      let added = 0
      for (let i = 0; i < shown.length; i++) {
        const text = detail === 'full' ? clip(JSON.stringify(shown[i]), 1200)
          : detail === 'normal' ? clip(JSON.stringify(shown[i]), 600)
            : summaryItem(track, field, shown[i])
        const sep = added ? '；' : ''
        if (out.length + chunk.length + sep.length + text.length > budget) break
        chunk += sep + text
        added += 1
      }
      out += chunk
      omitted += arr.length - added
    }
  }
  if (shownFields === 0) {
    const msg = filters
      ? '  （所选 fields 在该窗口没有命中的公开音画证据）'
      : '  （该窗口没有命中的公开音画证据）'
    if (out.length + msg.length + 1 <= maxChars) out += `\n${msg}`
  }
  if (d && d.skipped) {
    const skippedLine = `\n  另有 ${d.skipped} 条缺可用时间字段的条目被跳过。`
    if (out.length + skippedLine.length <= maxChars) out += skippedLine
  }
  if (omitted > 0) {
    const note = `\n…还有 ${omitted} 条（已截断；请缩窗、指定 fields 或用 sense_search）`
    if (out.length + note.length <= maxChars) out += note
    else {
      const short = `\n…还有 ${omitted} 条（已截断）`
      if (out.length + short.length <= maxChars) out += short
    }
  }
  if (out.length > maxChars) out = out.slice(0, maxChars)
  return out
}

/** 分析结果 → 人可读文本（与测试共用）。 */
export function formatAnalyzeText(d) {
  const data = d && typeof d === 'object' ? d : {}
  const id = data.media_id || data.id || '—'
  const s = data.summary && typeof data.summary === 'object' ? data.summary : {}
  const q = data.quality && typeof data.quality === 'object' ? data.quality : {}
  const a = data.alignment_check && typeof data.alignment_check === 'object' ? data.alignment_check : {}
  const parts = [
    `分析完成（id：${id}）`,
    s.schema_version ? `schema ${s.schema_version}` : null,
    s.duration_s !== undefined && s.duration_s !== null ? `时长 ${fmtNum(s.duration_s, 3)}s` : null,
    `shots ${s.shots ?? 0} / keyframes ${s.keyframes ?? 0} / ocr ${s.ocr ?? 0}`,
    (s.objects !== undefined || s.objects_status !== undefined)
      ? `objects ${s.objects ?? 0}${s.objects_status && s.objects_status !== 'ok' ? `（${s.objects_status}）` : ''}`
      : null,
    (q.visual || q.audio) ? `quality：visual ${q.visual ?? '—'} / audio ${q.audio ?? '—'}` : null,
    a.state ? `alignment：${a.state}（residual ${a.residual_ms ?? '—'} ms）` : null,
    s.audio_track ? `audio 轨：${s.audio_track}` : null,
    data.timeline_path ? `timeline：${data.timeline_path}` : null,
  ].filter(Boolean)
  const warns = Array.isArray(data.warnings) ? data.warnings : (Array.isArray(s.warnings) ? s.warnings : [])
  if (warns.length) parts.push(`warnings：${warns.map((w) => String(w)).join('；')}`)
  return parts.join('；')
}

function fmtBytes(n) {
  const v = Number(n)
  if (!Number.isFinite(v) || v < 0) return '—'
  const gib = v / (1024 ** 3)
  return `${gib.toFixed(2)} GiB（${v} B）`
}

/** 模型/侧耳/重模型锁状态 → 人可读文本（与测试共用）。 */
export function formatModelsText(d) {
  const data = d && typeof d === 'object' ? d : {}
  const models = asArray(data.models)
  const lines = []
  if (!models.length) {
    lines.push(`观听 sidecar 模型：当前没有可用模型信息（${data.note || '无'}）。`)
  } else {
    lines.push(`观听 sidecar 模型（${models.length} 个，按需短命子进程、不常驻）：`)
    for (const m of models) {
      if (typeof m === 'string') { lines.push(`  ${m}`); continue }
      if (!m || typeof m !== 'object') continue
      if (m.id === 'vlm' || m.model_path) {
        const avail = m.available === true ? '可用' : '不可用'
        const miss = asArray(m.missing).length ? `，缺 ${asArray(m.missing).join('/')}` : ''
        lines.push(`  VLM：${m.name || 'Qwen3-VL-2B-Instruct'}（${avail}${miss}；evidence_kind=model_inference、低置信）`)
        lines.push(`    model：${m.model_path || '—'}（${m.model_exists ? '存在' : '缺失'}，${fmtBytes(m.model_size_bytes)}）`)
        lines.push(`    mmproj：${m.mmproj_path || '—'}（${m.mmproj_exists ? '存在' : '缺失'}，${fmtBytes(m.mmproj_size_bytes)}）`)
        lines.push(`    llama-cli：${m.llama_cli_path || '—'}（${m.llama_cli_exists ? '存在' : '缺失'}）`)
      } else {
        lines.push(`  ${JSON.stringify(m)}`)
      }
    }
  }
  const rt = data.vlm_runtime && typeof data.vlm_runtime === 'object' ? data.vlm_runtime : null
  if (rt) {
    const blocked = asArray(rt.blocked_by)
    const avail = rt.available_gib === null || rt.available_gib === undefined ? '未知' : `${fmtNum(rt.available_gib, 2)} GiB`
    lines.push(`  内存门：可用 ${avail} / 需 ≥ ${fmtNum(rt.min_available_gib, 1)} GiB；当前${rt.can_run ? '可运行' : `不可运行（${blocked.join('、') || '未知原因'}）`}`)
    if (rt.inference_running) lines.push('  本进程深看推理：进行中')
    if (rt.timeout_s !== undefined && rt.timeout_s !== null) lines.push(`  深看参数：超时 ${fmtNum(rt.timeout_s, 0)}s，最多 ${rt.max_frames ?? '—'} 帧，-n ${rt.max_tokens ?? '—'}`)
  }
  const ear = data.ear && typeof data.ear === 'object' ? data.ear : null
  if (ear) {
    if (ear.ok) lines.push(`  侧耳：在线，版本 ${ear.version}（最低要求 ${ear.min_version || '0.2.4'}）`)
    else lines.push(`  侧耳：离线或不可用（${ear.code || 'UNKNOWN'}：${ear.error || '—'}）`)
  }
  const hl = data.heavy_lock && typeof data.heavy_lock === 'object' ? data.heavy_lock : null
  if (hl) {
    if (hl.held) {
      const h = hl.holder && typeof hl.holder === 'object' ? hl.holder : {}
      lines.push(`  重模型锁：被持有（owner=${h.owner ?? '—'} pid=${h.pid ?? '—'} model=${h.model ?? '—'}；${hl.reason || 'held'}，剩余 ${fmtNum(hl.remaining_s, 1)}s）`)
    } else if (hl.exists) {
      lines.push(`  重模型锁：无活锁（${hl.state || 'stale'}：${hl.reason || '—'}，可被安全回收）`)
    } else {
      lines.push('  重模型锁：空闲')
    }
  }
  if (data.note) lines.push(`  说明：${String(data.note)}`)
  return lines.join('\n')
}

/** 释放结果 → 人可读文本（与测试共用）。 */
export function formatReleaseText(d) {
  const data = d && typeof d === 'object' ? d : {}
  const released = asArray(data.released)
  const cleaned = asArray(data.cleaned_stale)
  const describe = (it) => {
    if (typeof it === 'string') return it
    if (!it || typeof it !== 'object') return String(it)
    return `heavy_model.lock（owner=${it.owner ?? '—'} pid=${it.pid ?? '—'} model=${it.model ?? '—'}，${it.reason || 'released'}）`
  }
  const lines = [`释放重模型锁：本进程持锁释放 ${released.length} 个，清理过期/僵尸锁 ${cleaned.length} 个。`]
  for (const it of released) lines.push(`  - 已释放：${describe(it)}`)
  for (const it of cleaned) lines.push(`  - 已清理：${describe(it)}`)
  const hl = data.heavy_lock && typeof data.heavy_lock === 'object' ? data.heavy_lock : null
  if (hl) {
    if (hl.held) {
      const h = hl.holder && typeof hl.holder === 'object' ? hl.holder : {}
      lines.push(`  当前重模型锁：被占用（owner=${h.owner ?? '—'} pid=${h.pid ?? '—'} model=${h.model ?? '—'}）——别的进程的活锁不会被强删。`)
    } else lines.push('  当前重模型锁：空闲。')
  }
  if (data.note) lines.push(`  语义：${String(data.note)}`)
  return lines.join('\n')
}

/** 深看结果 → 人可读文本（与测试共用）。 */
export function formatDeepLookText(id, d) {
  const data = d && typeof d === 'object' ? d : {}
  const win = Array.isArray(data.window) ? data.window : null
  const lines = [
    `按需深看（id：${id}，窗口 ${fmtWindow(win)}，模型 ${data.model || '—'}，耗时 ${fmtNum(data.elapsed_ms, 0)} ms）：`,
    String(data.answer || '（无回答）'),
  ]
  const frames = asArray(data.frames)
  if (frames.length) {
    lines.push(`  关键帧（${frames.length} 张）：${frames.map((f) => (f && typeof f === 'object' ? `${fmtNum(f.t, 3)}s（${f.path || '—'}${f.why ? `，${f.why}` : ''}）` : String(f))).join('、')}`)
  }
  lines.push(`  证据：${data.evidence_kind || 'model_inference'}（置信 ${data.confidence || 'low'}）——只是本地小 VLM 的模型描述，可能看错/漏看，不是事实；默认深看仍由宿主 read_image 承担。`)
  if (data.caveat) lines.push(`  注意：${String(data.caveat)}`)
  return lines.join('\n')
}

function fmtWindow(win) {
  return Array.isArray(win) ? `[${fmtNum(win[0], 3)}s, ${fmtNum(win[1], 3)}s]` : '全片'
}

/** 显微探针结果 → 人可读文本（与测试共用；tracks/audio/align 缺字段容错，不伪造数字）。 */
export function formatMicroProbeText(id, d) {
  const data = d && typeof d === 'object' ? d : {}
  const result = data.result && typeof data.result === 'object' && !Array.isArray(data.result) ? data.result : {}
  const pickNum = (v) => {
    if (typeof v === 'number' && Number.isFinite(v)) return v
    const n = Number(v)
    return v !== null && v !== undefined && v !== '' && Number.isFinite(n) ? n : null
  }
  const probeId = data.probe_id !== undefined && data.probe_id !== null && data.probe_id !== ''
    ? String(data.probe_id)
    : (result.probe_id !== undefined && result.probe_id !== null && result.probe_id !== '' ? String(result.probe_id) : '—')
  const t0 = pickNum(data.t0) ?? pickNum(result.t0)
  const t1 = pickNum(data.t1) ?? pickNum(result.t1)
  const fps = pickNum(data.fps) ?? pickNum(result.fps_requested) ?? pickNum(result.fps)
  // tracks：result.tracks 或 result.track（兼容两种摘要形状；samples 可能已被瘦身成 samples_len + valid_ratio）
  const trackRaw = result.tracks && typeof result.tracks === 'object' && !Array.isArray(result.tracks)
    ? result.tracks
    : (result.track && typeof result.track === 'object' && !Array.isArray(result.track) ? result.track : {})
  const seeds = asArray(trackRaw.seeds)
  const countOf = (obj, names) => {
    for (const n of names) {
      const v = obj[n]
      if (Array.isArray(v)) return v.length
      const num = pickNum(v)
      if (num !== null) return num
    }
    return null
  }
  const trackCount = seeds.length
    ? seeds.length
    : countOf(trackRaw, ['track_count', 'n_tracks', 'tracks_len', 'count'])
  let validPoints = null
  for (const n of ['valid_points', 'valid_frames', 'valid_points_total', 'valid_frames_total']) {
    const v = pickNum(trackRaw[n])
    if (v !== null) { validPoints = v; break }
  }
  if (validPoints === null && seeds.length) {
    let sum = 0
    let any = false
    for (const sd of seeds) {
      if (!sd || typeof sd !== 'object') continue
      const vf = pickNum(sd.valid_frames)
      if (vf !== null) { sum += vf; any = true; continue }
      if (Array.isArray(sd.samples)) {
        sum += sd.samples.filter((p) => p && p.valid === true).length
        any = true
        continue
      }
      const sl = pickNum(sd.samples_len)
      if (sl !== null) {
        const ratio = pickNum(sd.valid_ratio)
        sum += Math.round(sl * (ratio === null ? 0 : ratio))
        any = true
      }
    }
    if (any) validPoints = sum
  }
  const audio = result.audio && typeof result.audio === 'object' && !Array.isArray(result.audio) ? result.audio : {}
  const onsetCount = countOf(audio, ['onset_count', 'onset_times', 'onset_times_len', 'onsets', 'n_onsets'])
  const activeCount = countOf(audio, ['active_count', 'active_intervals', 'active_intervals_len', 'active', 'n_active_intervals'])
  const al = result.align && typeof result.align === 'object' && !Array.isArray(result.align) ? result.align : null
  let alignText = '未对齐（无对齐数据）'
  if (al) {
    const lag = pickNum(al.lag_ms)
    const corr = pickNum(al.peak_corr) ?? pickNum(al.corr) ?? pickNum(al.max_corr)
    if (lag === null) {
      alignText = `未对齐（${String(al.reason || '无可靠峰值')}）`
    } else {
      alignText = `lag ${fmtNum(lag, 2)} ms / corr ${fmtNum(corr, 3)} / reliable ${al.reliable === true ? 'true' : 'false'}`
      if (al.reliable !== true && al.reason) alignText += `（${String(al.reason)}）`
    }
  }
  const arts = asArray(data.artifacts).map((a) => {
    const o = a && typeof a === 'object' ? a : {}
    const nm = String(o.name || '')
    const kind = String(o.kind || '')
    let url = String(o.url || '')
    if (!url && nm && probeId !== '—') {
      url = `/api/sense/media/${encodeURIComponent(id)}/micro_probe/${encodeURIComponent(probeId)}/${encodeURIComponent(nm)}`
    }
    return { name: nm || '—', kind, url }
  })
  const warnings = asArray(data.warnings).length ? asArray(data.warnings) : asArray(result.warnings)
  const evidenceKind = result.evidence_kind || data.evidence_kind || 'measured'
  const proj = result.projection && typeof result.projection === 'object' ? result.projection : {}
  const projKind = proj.evidence_kind || 'derived_geometry'
  const t0Text = t0 === null ? '—' : fmtNum(t0, 3)
  const t1Text = t1 === null ? '—' : fmtNum(t1, 3)
  const lines = [
    `显微探针（id：${id}，窗口 [${t0Text}s, ${t1Text}s]，fps ${fps !== null ? fps : '—'}，probe_id：${probeId}）：`,
    `  轨迹：${trackCount !== null ? trackCount : '—'} 条；有效点：${validPoints !== null ? validPoints : '—'}${trackRaw.seed_mode ? `；seed_mode=${trackRaw.seed_mode}` : ''}`,
    `  声学：onset ${onsetCount !== null ? onsetCount : '—'} 个 / active ${activeCount !== null ? activeCount : '—'} 段`,
    `  对齐：${alignText}`,
    `  证据：${evidenceKind}（投影 ${projKind}）——纯物理量测/几何投影，不输出识字结论`,
  ]
  if (arts.length) {
    lines.push(`  artifacts（${arts.length}）：`)
    for (const a of arts) lines.push(`  - ${a.name}${a.kind ? `（${a.kind}）` : ''} → ${a.url || '—'}`)
  } else {
    lines.push('  artifacts（0）：无')
  }
  if (warnings.length) lines.push(`  warnings（${warnings.length}）：${warnings.map((w) => String(w)).join('；')}`)
  return lines.join('\n')
}

/**
 * 事件图与候选关系 → 人可读文本（与测试共用）。
 * opts: { page?: number, limit?: number, max_chars?: number }
 * 默认每页 20 条 + 总字符 ≤ 4000 + 截断尾注；后端已分页（data.page/data.limit）时直接用当页 links，
 * 否则在 lib 端对全量 links 本地切片。
 */
export function formatRelationsText(id, d, opts) {
  const o = (opts && typeof opts === 'object') ? opts : {}
  const maxChars = Math.max(300, Math.floor(Number(o.max_chars) || 4000))
  const data = d && typeof d === 'object' ? d : {}
  const rel = data.relations && typeof data.relations === 'object' ? data.relations : {}
  const allLinks = asArray(rel.links).filter((l) => l && typeof l === 'object')
  const counts = data.counts && typeof data.counts === 'object' ? data.counts : {}
  const serverPaged = Number.isFinite(Number(data.page)) && Number.isFinite(Number(data.limit))
  const page = Math.max(1, Math.floor(Number(serverPaged ? data.page : (o.page ?? 1))))
  const limit = Math.max(1, Math.min(100, Math.floor(Number(serverPaged ? data.limit : (o.limit ?? 20)))))
  const totalRaw = serverPaged ? Number(data.total_links ?? counts.links) : Number(counts.links ?? allLinks.length)
  const total = Number.isFinite(totalRaw) ? totalRaw : allLinks.length
  let links
  if (serverPaged) {
    links = allLinks
  } else {
    const start = (page - 1) * limit
    links = allLinks.slice(start, start + limit)
  }
  const pages = Math.max(1, Math.ceil(total / limit))
  const gateOk = rel.gate_ok === true
  const lines = [
    `事件图（id：${id}，窗口 ${fmtWindow(data.window)}）：事件 ${counts.events ?? 0} 条，候选关系 ${total} 条，降级 ${rel.downgraded_count ?? 0}（schema_gate ${gateOk ? 'ok' : '未过'}）`,
  ]
  if (serverPaged || data.page !== undefined || data.limit !== undefined) {
    lines.push(`  第 ${page}/${pages} 页（本页 ${links.length} 条，每页 ${limit} 条）`)
  }
  const kinds = {}
  for (const ev of asArray(data.events)) {
    const k = (ev && ev.kind) || 'unknown'
    kinds[k] = (kinds[k] || 0) + 1
  }
  if (Object.keys(kinds).length) {
    lines.push(`  事件类型：${Object.entries(kinds).map(([k, n]) => `${k}×${n}`).join('、')}`)
  }
  if (!links.length) {
    lines.push(total > 0
      ? `  （第 ${page} 页没有候选关系；共 ${total} 条，${pages} 页）`
      : '  （该窗口没有生成候选关系；没有证据的边不建）')
  }
  // 硬预算：逐条 link 加入，预留尾注空间
  const RESERVE = 80
  let out = lines.join('\n')
  let shown = 0
  for (const l of links) {
    const main = `  ${l.from ?? '—'} → ${l.to ?? '—'} ${l.relation ?? '—'}（${l.confidence ?? 'low'}/${l.evidence_kind ?? 'detector'}）：${clip(l.rationale || '', 240)}`
    const alts = asArray(l.alternatives)
    const altLine = alts.length ? `\n    ↳ 替代解释：${alts.map((a) => String(a)).join('；')}` : ''
    const extra = `\n${main}${altLine}`
    const moreAfter = total - shown - 1
    if (out.length + extra.length > maxChars - (moreAfter > 0 ? RESERVE : 96)) break
    out += extra
    shown += 1
  }
  const shownTotal = serverPaged ? (page - 1) * limit + shown : shown
  const remaining = Math.max(0, total - shownTotal)
  const tailCount = Math.max(remaining, links.length - shown)
  if (tailCount > 0) {
    const note = `\n…还有 ${tailCount} 条，请分页(page/limit)或缩窗`
    if (out.length + note.length <= maxChars) out += note
    else {
      const short = `\n…还有 ${tailCount} 条（已截断）`
      if (out.length + short.length <= maxChars) out += short
    }
  }
  if (out.length > maxChars) out = out.slice(0, maxChars)
  return out
}

/** 整片目录（L0+L1+L4 登记）→ 紧凑文本（硬上限 ~2000 字符）。 */
export function formatOutlineText(id, d) {
  const data = d && typeof d === 'object' ? d : {}
  const secs = asArray(data.sections).filter((s) => s && typeof s === 'object')
  const counts = data.counts && typeof data.counts === 'object' ? data.counts : {}
  const l4 = data.l4 && typeof data.l4 === 'object' ? data.l4 : {}
  const rel = l4.relations && typeof l4.relations === 'object' ? l4.relations : null
  const judgments = asArray(l4.judgments)
  const maxChars = 2000
  const RESERVE = 80
  const budget = maxChars - RESERVE
  let out = `整片目录（id：${id}，schema ${data.schema_version || '0.8'}，时长 ${fmtNum(data.duration_s, 1)}s，${data.section_s ?? 30}s 一段）：共 ${counts.sections ?? secs.length} 段`
  let shown = 0
  for (const s of secs) {
    const body = s.summary || s.title || s.text || s.label || '（无摘要）'
    const kws = asArray(s.keywords).slice(0, 3).join('、')
    const spk = asArray(s.speakers).slice(0, 2).join('、')
    const extra = []
    if (kws) extra.push(`关键词 ${kws}`)
    if (spk) extra.push(`说话人 ${spk}`)
    const line = `\n  [${fmtNum(s.t0, 1)}–${fmtNum(s.t1, 1)}s] ${clip(String(body), 160)}${extra.length ? `（${extra.join('；')}）` : ''}`
    if (out.length + line.length > budget) break
    out += line
    shown += 1
  }
  if (!secs.length) out += '\n  （没有可用的分段；该素材可能没有可检索内容）'
  const l4Line = (rel || judgments.length)
    ? `\nL4 登记：关系 ${rel && rel.exists ? `${rel.count} 条（${rel.updated_at || '—'}）` : '未生成'}；判断卡 ${judgments.length} 张${l4.judgments_total ? `（仅列 ${judgments.length}，共 ${l4.judgments_total}）` : ''}`
    : ''
  if (l4Line && out.length + l4Line.length <= maxChars) out += l4Line
  const hidden = secs.length - shown
  let tail = ''
  if (hidden > 0) tail = `…还有 ${hidden} 段（已截断；请用 sense_search 或 sense_window 缩窗）`
  else if (data.truncated) tail = String(data.note || '已截断')
  if (tail) {
    const line = `\n${tail.startsWith('…') ? tail : `注：${tail}`}`
    if (out.length + line.length <= maxChars) out += line
  }
  if (out.length > maxChars) out = out.slice(0, maxChars)
  return out
}

/** 分层检索结果 → 紧凑文本（硬上限 ~2500 字符）。 */
export function formatSearchText(id, query, d) {
  const data = d && typeof d === 'object' ? d : {}
  const hits = asArray(data.hits).filter((h) => h && typeof h === 'object')
  const total = Number.isFinite(Number(data.total)) ? Number(data.total) : hits.length
  const maxChars = 2500
  const RESERVE = 90
  const budget = maxChars - RESERVE
  const q = data.query !== undefined && data.query !== null ? String(data.query) : String(query ?? '')
  let out = `检索「${q}」（id：${id}）：命中 ${total} 条，返回 ${hits.length} 条${data.limit ? `（limit ${data.limit}）` : ''}`
  if (Array.isArray(data.tracks) && data.tracks.length) out += `；过滤 ${data.tracks.join(',')}`
  let shown = 0
  for (const h of hits) {
    const line = `\n  [${fmtNum(h.t0, 2)}–${fmtNum(h.t1, 2)}s] ${h.track || '—'}：${clip(String(h.snippet || h.text || h.summary || ''), 300)}`
    const moreAfter = total - shown - 1
    if (out.length + line.length > (moreAfter > 0 ? budget : maxChars - 60)) break
    out += line
    shown += 1
  }
  if (!hits.length) out += '\n  （没有命中）'
  const tailCount = Math.max(total - shown, hits.length - shown)
  if (tailCount > 0) {
    const note = data.note ? String(data.note) : `…还有 ${tailCount} 条（已截断；请加 tracks 过滤、提高 limit 或缩窄关键词）`
    const line = `\n${note.startsWith('…') ? note : `…${note}`}`
    if (out.length + line.length <= maxChars) out += line
    else {
      const short = `\n…还有 ${tailCount} 条（已截断）`
      if (out.length + short.length <= maxChars) out += short
    }
  }
  if (out.length > maxChars) out = out.slice(0, maxChars)
  return out
}

/** 物体轨查询结果 → 紧凑文本（硬上限 ~2500 字符）。 */
export function formatObjectsText(id, d) {
  const data = d && typeof d === 'object' ? d : {}
  const tracks = asArray(data.tracks).filter((t) => t && typeof t === 'object')
  const total = Number.isFinite(Number(data.total)) ? Number(data.total) : tracks.length
  const returned = Number.isFinite(Number(data.returned)) ? Number(data.returned) : tracks.length
  const maxChars = 2500
  const head = `物体轨（id：${id}，返回 ${returned}/${total} 条${data.truncated ? '，已截断' : ''}）：`
  let out = head
  let shown = 0
  for (const t of tracks) {
    const line = `\n  - ${t.cls || 'object'} ${t.track_id ?? '—'} [${fmtNum(t.t0, 2)}–${fmtNum(t.t1, 2)}s]` +
      `${t.conf !== undefined && t.conf !== null ? ` conf ${fmtNum(t.conf, 2)}` : ''}` +
      `${t.n_states !== undefined && t.n_states !== null ? `（${t.n_states} 个采样）` : ''}`
    const rest = total - shown - 1
    if (out.length + line.length > maxChars - (rest > 0 ? 70 : 0)) break
    out += line
    shown += 1
  }
  if (!tracks.length) out += '\n  （没有命中物体轨）'
  const tailCount = Math.max(total - shown, tracks.length - shown)
  if (tailCount > 0) {
    const note = `\n…还有 ${tailCount} 条（已截断；请缩窗或指定 track_id）`
    if (out.length + note.length <= maxChars) out += note
    else {
      const short = `\n…还有 ${tailCount} 条（已截断）`
      if (out.length + short.length <= maxChars) out += short
    }
  }
  if (out.length > maxChars) out = out.slice(0, maxChars)
  return out
}

/** 判断卡 → 人可读文本（与测试共用）。 */
export function formatJudgeText(id, d) {
  const data = d && typeof d === 'object' ? d : {}
  const card = data.card && typeof data.card === 'object' ? data.card : {}
  const gate = data.gate && typeof data.gate === 'object' ? data.gate : {}
  const lines = [
    `判断卡（id：${id}，模板 ${data.template || '—'}，窗口 ${fmtWindow(card.window)}）：${card.answer || '（无结论）'}`,
    `  离线判断（reviewed_by_agent=${card.reviewed_by_agent === true}）；schema_gate ${gate.ok ? 'ok' : `未过（needs_rewrite=${gate.needs_rewrite === true}）`}`,
  ]
  const claims = asArray(card.claims)
  if (claims.length) {
    lines.push(`  依据（${claims.length} 条）：`)
    for (const c of claims) {
      if (!c || typeof c !== 'object') continue
      const mods = asArray(c.modalities).join('+') || 'unknown'
      lines.push(`  - [${c.confidence || 'low'}/${c.kind || 'detector'}｜${mods}] ${clip(c.claim || '', 200)}（证据 ${asArray(c.evidence).length} 条）`)
      const alts = asArray(c.alternatives)
      if (alts.length) lines.push(`    ↳ 替代解释：${alts.map((a) => String(a)).join('；')}`)
      const rev = c.review && typeof c.review === 'object' ? c.review : null
      if (rev && rev.t !== undefined && rev.t !== null) {
        const frames = asArray(rev.frames)
        lines.push(`    ↳ 回看：${fmtNum(rev.t, 3)}s${frames.length ? `（${frames.join('、')}）` : ''}`)
      }
    }
  }
  const unsure = asArray(card.unsure)
  if (unsure.length) lines.push(`  拿不准：${unsure.map((s) => String(s)).join('；')}`)
  const missing = asArray(card.missing_evidence)
  if (missing.length) lines.push(`  缺证据：${missing.map((s) => String(s)).join('；')}`)
  if (card.caveat) lines.push(`  卡面：${String(card.caveat)}`)
  return lines.join('\n')
}

/** 跨素材库检索结果 → 人可读文本。 */
export function formatLibrarySearchText(d) {
  const data = d && typeof d === 'object' ? d : {}
  const hits = asArray(data.hits)
  const total = typeof data.total === 'number' ? data.total : hits.length
  const scanned = typeof data.scanned_media === 'number' ? data.scanned_media : null
  const lines = [`全库检索「${String(data.query || '')}」：命中 ${total} 条${scanned !== null ? `（扫描 ${scanned} 条素材）` : ''}`]
  if (!hits.length) lines.push('  （没有命中；全库检索是关键词 + 时间窗的词面匹配，不是语义检索）')
  for (const h of hits) {
    if (!h || typeof h !== 'object') continue
    const t0 = toNumber(h.t0)
    const tc = t0 === null ? '—' : `${fmtNum(t0, 1)}s`
    const mid = h.id || h.media_id || '?'
    const title = h.media_title ? `《${clip(String(h.media_title), 24)}》` : ''
    lines.push(`  - [${mid}${title}｜${h.track || h.modality || '?'}｜${tc}] ${clip(String(h.text || h.snippet || ''), 180)}`)
  }
  const warn = asArray(data.warnings)
  if (warn.length) lines.push(`  警告：${warn.map(String).join('；')}`)
  return lines.join('\n')
}

/** 高光候选与剪辑点 → 人可读文本。 */
export function formatHighlightsText(id, d) {
  const data = d && typeof d === 'object' ? d : {}
  const hl = asArray(data.highlights)
  const cps = asArray(data.cut_points)
  const lines = [`高光候选（id：${id}${data.preset ? `｜preset ${data.preset}` : ''}）：${hl.length} 段`]
  if (!hl.length) lines.push('  （没有找到明显的候选；可能该素材没有可用的转写/事件/镜头信号）')
  for (const h of hl) {
    if (!h || typeof h !== 'object') continue
    const sc = toNumber(h.score)
    const why = Array.isArray(h.reasons) && h.reasons.length ? h.reasons.map(String).join('；') : String(h.reason || '')
    const cid = h.clip_id ? `${String(h.clip_id)}｜` : ''
    lines.push(`  - [${cid}${fmtNum(toNumber(h.t0), 1)}s–${fmtNum(toNumber(h.t1), 1)}s｜分 ${sc === null ? '—' : fmtNum(sc, 1)}] ${clip(why, 180)}`)
  }
  lines.push(`剪辑点：${cps.length} 个${cps.length ? '（显示前 12 个）' : ''}`)
  for (const c of cps.slice(0, 12)) {
    if (!c || typeof c !== 'object') continue
    lines.push(`  - [${fmtNum(toNumber(c.t), 1)}s｜${c.kind || '?'}] ${clip(String(c.reason || ''), 120)}`)
  }
  const notes = asArray(data.notes)
  if (notes.length) lines.push(`说明：${notes.map(String).join('；')}`)
  return lines.join('\n')
}

/** VLM 复核判断卡 → 人可读文本（兼容新 vlm_review 与旧 review）。 */
export function formatJudgeReviewText(id, d) {
  const data = d && typeof d === 'object' ? d : {}
  if (data.ok === false) {
    return `VLM 复核失败（id：${id}）：${data.code || 'ERR'}${data.error ? `：${data.error}` : ''}`
  }
  const rev = data.vlm_review && typeof data.vlm_review === 'object' ? data.vlm_review : (data.review && typeof data.review === 'object' ? data.review : {})
  const lines = [`VLM 复核判断卡（id：${id}）`]
  if (data.question) lines.push(`  问题：${clip(String(data.question), 200)}`)
  const checks = asArray(rev.claim_checks)
  if (checks.length) {
    const vlabel = { visual_consistent: '视觉一致', visual_conflict: '视觉冲突', visual_insufficient: '证据不足' }
    for (const c of checks) {
      if (!c || typeof c !== 'object') continue
      const ft = c.frame_t !== undefined && c.frame_t !== null ? `（帧 ${fmtNum(toNumber(c.frame_t), 1)}s）` : ''
      lines.push(`  - 第 ${c.claim_index ?? '?'} 条：${vlabel[c.verdict] || c.verdict || '证据不足'}｜依据：${clip(String(c.visible_basis || '—'), 200)}${ft}`)
    }
  } else if (rev.verdict) {
    const labels = { supports: '支持', contradicts: '矛盾', insufficient: '证据不足', unclear: '看不准' }
    lines.push(`  结论：${labels[rev.verdict] || String(rev.verdict)}`)
  }
  if (rev.answer) lines.push(`  复核意见：${clip(String(rev.answer), 400)}`)
  lines.push(`  口径：${rev.evidence_kind || 'model_inference'} · ${rev.confidence || 'low'} 置信 · ${rev.reviewed_by || 'vlm_local'}${rev.model ? ` · ${rev.model}` : ''}${rev.memory_tier ? ` · memory_tier=${rev.memory_tier}` : ''}；不是已核准结论`)
  if (rev.caveat) lines.push(`  注意：${clip(String(rev.caveat), 200)}`)
  return lines.join('\n')
}

/** 抽取式纪要 → 人可读文本。 */
export function formatNotesText(id, d) {
  const data = d && typeof d === 'object' ? d : {}
  const pts = asArray(data.points)
  const kws = asArray(data.keywords)
  const lines = [`抽取式纪要（id：${id}）：${data.extractive !== false ? '抽取式' : '生成式'}，非生成式总结`]
  if (Array.isArray(data.window)) lines.push(`  窗口：${fmtWindow(data.window)}`)
  if (!pts.length) lines.push('  （没有可用的转写句子）')
  for (const p of pts) {
    if (!p || typeof p !== 'object') continue
    lines.push(`  - [${fmtNum(toNumber(p.t0), 1)}s] ${clip(String(p.text || ''), 140)}`)
  }
  if (kws.length) lines.push(`  关键词：${kws.map(String).join('、')}`)
  if (Array.isArray(data.event_labels) && data.event_labels.length) {
    lines.push(`  声音事件：${data.event_labels.slice(0, 8).map((e) => `${e.label || '?'}×${e.count ?? '?'}`).join('、')}`)
  }
  if (data.note) lines.push(`  注：${String(data.note)}`)
  return lines.join('\n')
}

/** 实时分节纪要 → 人可读文本（硬预算 ~3500 字符）。 */
export function formatMinutesText(d) {
  const data = d && typeof d === 'object' ? d : {}
  const sections = asArray(data.sections)
  const lines = [`实时纪要（抽取式）：${sections.length} 节`]
  if (!sections.length) lines.push('  （当前没有分节纪要；实时会话未开始或还没有可用转写）')
  for (const s of sections) {
    if (!s || typeof s !== 'object') continue
    lines.push(`  - [${fmtNum(toNumber(s.t0), 1)}s–${fmtNum(toNumber(s.t1), 1)}s] §${String(s.section_id || '?')}`)
    for (const p of asArray(s.rule_extract).slice(0, 5)) {
      if (p && typeof p === 'object') lines.push(`      · ${clip(String(p.text || ''), 120)}（${fmtNum(toNumber(p.t0), 1)}s）`)
    }
    for (const o of asArray(s.ocr_points).slice(0, 3)) {
      const t = o && typeof o === 'object' ? String(o.text || '') : String(o || '')
      if (t) lines.push(`      [画面文字] ${clip(t, 80)}`)
    }
    if (Array.isArray(s.speaker_changes) && s.speaker_changes.length) lines.push(`      说话人变化：${s.speaker_changes.map(String).join('、')}`)
  }
  if (data.note) lines.push(`  注：${String(data.note)}`)
  let out = lines.join('\n')
  if (out.length > 3500) out = out.slice(0, 3500) + '\n…（已截断）'
  return out
}

// ---------------------------------------------------------------------------
// 参数校验小工具
// ---------------------------------------------------------------------------

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function validateId(value) {
  if (typeof value !== 'string' || !value.trim()) return 'id 需要是非空媒体 id'
  if (!SAFE_ID.test(value.trim())) return 'id 不合法：需为以字母数字开头的安全标识（不允许路径分隔符）'
  return ''
}

function toNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function validateOptionalWindow(t0raw, t1raw) {
  const t0 = t0raw === undefined ? null : toNumber(t0raw)
  const t1 = t1raw === undefined ? null : toNumber(t1raw)
  if (t0raw !== undefined && t0 === null) return { error: 't0 需要是数字（单位：秒）' }
  if (t1raw !== undefined && t1 === null) return { error: 't1 需要是数字（单位：秒）' }
  if (t0 !== null && t1 !== null && t1 < t0) return { error: `区间不对：t1（${t1}）必须 ≥ t0（${t0}）` }
  const out = {}
  if (t0 !== null) out.t0 = t0
  if (t1 !== null) out.t1 = t1
  return out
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
      return { ok: false, text: `观听工具（${toolName}）出错：${String((e && e.message) || e)}` }
    }
  }
}

export function buildTools() {
  const analyze = {
    name: 'sense_analyze',
    description: '让「观听·见微」分析一个本地视频文件的公开音画时间轴。P1：sidecar 调视觉轻轨原型（镜头切分 / 关键帧 / OCR / 画质 / 对齐检查 / 通用物体轨迹 objects：CFR 2 fps、VFR 跳过并标 skipped_vfr），写 <data>/media/<media_id>/sense_timeline.json；再尝试把侧耳(dsh-our-ear)音频 timeline 合流进 tracks.audio（speech/vad/acoustics/events/speakers，audio_track="ok"|"missing"+warnings，侧耳离线时不阻塞视觉）。纯音频/无视频轨返回 ERR_NO_VIDEO_TRACK。按需深看（本地小 VLM）用 sense_deep_look；离线关系与判断卡用 sense_relations / sense_judge；面板见 DSH「观听·见微」页签（顶栏「工具：开/关」可整体摘除/恢复这些工具）。需要本机 Sense sidecar 已启动（sidecar\\sense_server.py）。',
    parameters: {
      type: 'object',
      properties: {
        src: { type: 'string', description: '本地视频文件的绝对路径' },
        deep: { type: 'boolean', description: '是否请求深度分析（P1 暂不使用、原样透传；默认 false）' },
      },
      required: ['src'],
      additionalProperties: false,
    },
    execute: guarded('sense_analyze', async (args) => {
      const src = typeof args.src === 'string' ? args.src.trim() : ''
      if (!src) return { ok: false, text: 'sense_analyze 需要一个非空的 src（本地音频/视频的绝对路径）。' }
      const body = args.deep === true ? { src, deep: true } : { src }
      const r = await callSidecar('/api/sense/analyze', {
        method: 'POST', body, timeoutMs: envNumber('SENSE_ANALYZE_TIMEOUT_MS', 120000),
      })
      if (!r.ok) return { ok: false, text: formatFailure('分析', r) }
      return { ok: true, text: formatAnalyzeText(r.data || {}) }
    }),
    output: outputWrap(),
  }

  const windowTool = {
    name: 'sense_window',
    description: '按时间段查看某条公开时间轴的音画证据：窗口 [t0, t1] 内命中的 tracks.audio（speech / vad / acoustics / events / speakers …）与 tracks.visual（shots / keyframes / ocr / objects / scenes …）；闭区间重叠即返回，时间保留 3 位小数，缺字段容错。返回文本走硬预算：默认 summary 档、每字段最多 8 条、总字符 ≤ 4000，超出写截断尾注。P1 只读已存在的 <data>/media/<id>/sense_timeline.json。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '媒体 id（对应 <data>/media/<id>/sense_timeline.json）' },
        t0: { type: 'number', description: '窗口起点（秒）' },
        t1: { type: 'number', description: '窗口终点（秒，≥ t0）' },
        fields: { type: 'array', items: { type: 'string' }, description: '可选：只展示这些轨道字段（如 ["audio.speech","visual.ocr"]，也接受逗号分隔字符串）；省略=全部' },
        detail: { type: 'string', enum: ['summary', 'normal', 'full'], description: '可选：summary（默认，关键字段）/ normal（JSON 截 600）/ full（JSON 截 1200）' },
        max_items_per_track: { type: 'number', description: '可选：每字段最多展示几条（默认 8，最小 1）' },
        max_chars: { type: 'number', description: '可选：文本总字符硬上限（默认 4000，最小 200）' },
      },
      required: ['id', 't0', 't1'],
      additionalProperties: false,
    },
    execute: guarded('sense_window', async (args) => {
      const idErr = validateId(args.id)
      if (idErr) return { ok: false, text: `sense_window 参数不对：${idErr}` }
      const id = args.id.trim()
      const t0 = toNumber(args.t0)
      const t1 = toNumber(args.t1)
      if (t0 === null || t1 === null) return { ok: false, text: 'sense_window 需要数字型的 t0 和 t1（单位：秒）。' }
      if (t1 < t0) return { ok: false, text: `sense_window 的区间不对：t1（${t1}）必须 ≥ t0（${t0}）。` }
      const opts = {}
      if (args.fields !== undefined) {
        if (typeof args.fields === 'string') opts.fields = args.fields
        else if (Array.isArray(args.fields) && args.fields.every((x) => typeof x === 'string')) opts.fields = args.fields
        else return { ok: false, text: 'sense_window 的 fields 需要是字符串数组或逗号分隔字符串，或省略。' }
      }
      if (args.detail !== undefined) {
        if (typeof args.detail !== 'string' || !['summary', 'normal', 'full'].includes(args.detail)) {
          return { ok: false, text: 'sense_window 的 detail 只能是 summary / normal / full，或省略。' }
        }
        opts.detail = args.detail
      }
      if (args.max_items_per_track !== undefined) {
        const n = toNumber(args.max_items_per_track)
        if (n === null || !Number.isInteger(n) || n < 1) {
          return { ok: false, text: 'sense_window 的 max_items_per_track 需要是正整数（默认 8），或省略。' }
        }
        opts.max_items_per_track = Math.min(200, n)
      }
      if (args.max_chars !== undefined) {
        const n = toNumber(args.max_chars)
        if (n === null || !Number.isInteger(n) || n < 200) {
          return { ok: false, text: 'sense_window 的 max_chars 需要是不小于 200 的整数（默认 4000），或省略。' }
        }
        opts.max_chars = Math.min(20000, n)
      }
      const r = await callSidecar('/api/sense/window', { method: 'POST', body: { id, t0, t1 }, timeoutMs: 30000 })
      if (!r.ok) return { ok: false, text: formatFailure('读取窗口', r) }
      return { ok: true, text: formatWindowText(id, r.data, opts) }
    }),
    output: outputWrap(),
  }

  const relations = {
    name: 'sense_relations',
    description: '查看某条已分析素材在时间段内的事件图与候选关系（precedes / co-occurs / responds / supports / contradicts / likely_contributes 等，含替代解释 alternatives 与 gate 状态）。离线规则运行时（未经 VLM 复核）：读 <data>/media/<id>/sense_timeline.json，t0/t1 可选（省略=全片）；候选关系不等于因果。分页返回：page 默认 1、limit 默认 20（上限 100），返回文本总字符 ≤ 4000，超出写截断尾注。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '媒体 id' },
        t0: { type: 'number', description: '窗口起点（秒，可选）' },
        t1: { type: 'number', description: '窗口终点（秒，可选）' },
        page: { type: 'number', description: '可选：分页页码（默认 1）' },
        limit: { type: 'number', description: '可选：每页候选关系条数（默认 20，上限 100）' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    execute: guarded('sense_relations', async (args) => {
      const idErr = validateId(args.id)
      if (idErr) return { ok: false, text: `sense_relations 参数不对：${idErr}` }
      const range = validateOptionalWindow(args.t0, args.t1)
      if (range.error) return { ok: false, text: `sense_relations 参数不对：${range.error}` }
      const body = { id: args.id.trim() }
      if (range.t0 !== undefined) body.t0 = range.t0
      if (range.t1 !== undefined) body.t1 = range.t1
      const opts = {}
      if (args.page !== undefined) {
        const n = toNumber(args.page)
        if (n === null || !Number.isInteger(n) || n < 1) {
          return { ok: false, text: 'sense_relations 的 page 需要是正整数（默认 1），或省略。' }
        }
        body.page = n
        opts.page = n
      }
      if (args.limit !== undefined) {
        const n = toNumber(args.limit)
        if (n === null || !Number.isInteger(n) || n < 1) {
          return { ok: false, text: 'sense_relations 的 limit 需要是正整数（默认 20，上限 100），或省略。' }
        }
        body.limit = Math.min(100, n)
        opts.limit = Math.min(100, n)
      }
      const r = await callSidecar('/api/sense/relations', { method: 'POST', body, timeoutMs: 30000 })
      if (!r.ok) return { ok: false, text: formatFailure('读取事件图与候选关系', r) }
      return { ok: true, text: formatRelationsText(args.id.trim(), r.data, opts) }
    }),
    output: outputWrap(),
  }

  const judge = {
    name: 'sense_judge',
    description: '针对某条已分析素材与问题产出离线判断卡（结论 + 证据 + 置信 + 替代解释 + 回看点，经 Schema Gate 后置校验；离线卡 reviewed_by_agent=false、confidence ≤ medium）。模板 T1..T7 可选（省略按问题关键词选）。读 <data>/media/<id>/sense_timeline.json，t0/t1 可选（省略=全片）。可选二段 VLM 复核：显式传 review_with_vlm=true（配 judgment_id 复核旧卡，或配 question 现算卡再复核）才拉起本地 2B VLM（≥6 GiB 内存门、重模型锁、侧耳不忙），复核写回原卡 vlm_review 独立字段（confidence 封顶 low、model_inference）。需要本机 Sense sidecar。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '媒体 id' },
        question: { type: 'string', description: '要回答的问题（review_with_vlm + judgment_id 时可省略）' },
        template: { type: 'string', description: '判断模板（可选）' },
        t0: { type: 'number', description: '窗口起点（秒，可选）' },
        t1: { type: 'number', description: '窗口终点（秒，可选）' },
        judgment_id: { type: 'string', description: '可选：已有判断卡 id（如 j-20270101-...）' },
        review_with_vlm: { type: 'boolean', description: '可选：显式要求本机 VLM 复核（默认 false = 纯离线规则秒出）' },
        max_frames: { type: 'number', description: '复核最多抽帧数（默认 3；tight 档 1 帧）' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    execute: guarded('sense_judge', async (args) => {
      const idErr = validateId(args.id)
      if (idErr) return { ok: false, text: `sense_judge 参数不对：${idErr}` }
      const id = args.id.trim()
      const question = typeof args.question === 'string' ? args.question.trim() : ''
      if (args.question !== undefined && typeof args.question !== 'string') {
        return { ok: false, text: 'sense_judge 的 question 需要是字符串，或省略。' }
      }
      if (args.template !== undefined && typeof args.template !== 'string') {
        return { ok: false, text: 'sense_judge 的 template 需要是字符串（如 T4），或省略。' }
      }
      const jid = typeof args.judgment_id === 'string' ? args.judgment_id.trim() : ''
      if (args.judgment_id !== undefined && typeof args.judgment_id !== 'string') {
        return { ok: false, text: 'sense_judge 的 judgment_id 需要是字符串，或省略。' }
      }
      if (args.review_with_vlm !== undefined && typeof args.review_with_vlm !== 'boolean') {
        return { ok: false, text: 'sense_judge 的 review_with_vlm 需要是布尔值，或省略。' }
      }
      const range = validateOptionalWindow(args.t0, args.t1)
      if (range.error) return { ok: false, text: `sense_judge 参数不对：${range.error}` }
      let maxFrames
      if (args.max_frames !== undefined) {
        const n = toNumber(args.max_frames)
        if (n === null || !Number.isInteger(n) || n < 1) {
          return { ok: false, text: 'sense_judge 的 max_frames 需要是正整数（默认 3，上限 4），或省略。' }
        }
        maxFrames = Math.min(4, n)
      }
      if (args.review_with_vlm === true) {
        if (!question && !jid) return { ok: false, text: 'sense_judge 的 review_with_vlm=true 时需要 question（非空）或 judgment_id。' }
        const rbody = { id }
        if (question) rbody.question = question
        if (jid) rbody.judgment_id = jid
        if (typeof args.template === 'string' && args.template.trim()) rbody.template = args.template.trim()
        if (range.t0 !== undefined) rbody.t0 = range.t0
        if (range.t1 !== undefined) rbody.t1 = range.t1
        if (maxFrames !== undefined) rbody.max_frames = maxFrames
        const rr = await callSidecar('/api/sense/judge/review', { method: 'POST', body: rbody, timeoutMs: envNumber('SENSE_JUDGE_REVIEW_TIMEOUT_MS', 200000) })
        if (!rr.ok) return { ok: false, text: formatFailure('VLM 复核', rr) }
        if (rr.data && rr.data.ok === false) {
          return { ok: false, text: `VLM 复核失败：${rr.data.code || 'ERR'}${rr.data.error ? `：${rr.data.error}` : ''}` }
        }
        return { ok: true, text: formatJudgeReviewText(id, rr.data) }
      }
      if (jid) {
        return { ok: false, text: 'sense_judge 的 judgment_id 只在 review_with_vlm=true 时使用；纯离线判断请用 question。' }
      }
      if (!question) return { ok: false, text: 'sense_judge 需要一个非空的 question。' }
      const body = { id, question }
      if (typeof args.template === 'string' && args.template.trim()) body.template = args.template.trim()
      if (range.t0 !== undefined) body.t0 = range.t0
      if (range.t1 !== undefined) body.t1 = range.t1
      const r = await callSidecar('/api/sense/judge', { method: 'POST', body, timeoutMs: 60000 })
      if (!r.ok) return { ok: false, text: formatFailure('生成判断卡', r) }
      return { ok: true, text: formatJudgeText(id, r.data) }
    }),
    output: outputWrap(),
  }

  const deepLook = {
    name: 'sense_deep_look',
    description: '按需对某个时间窗口做「深看」（可选增强）：sidecar 取 [t0,t1] 内最多 4 张关键帧，写中文提示词到 UTF-8 文件，调本地小 VLM（Qwen3-VL-2B-Instruct Q4_K_M + mmproj，llama-cli 短命子进程，串行）回答「画面里有什么、在做什么」；只描述可见场景/动作/物体，不做身份/情绪结论。输出标 evidence_kind="model_inference"、confidence="low"（可能看错/漏看）；默认深看仍由宿主 read_image 承担。需过内存门（可用 ≥6.0 GiB；6–7 GiB tight 档单帧降载）、侧耳不忙、heavy_model.lock 可抢；失败返回明确错误码（ERR_MEMORY_LOW / ERR_VLM_UNAVAILABLE / ERR_HEAVY_LOCK_BUSY / ERR_EAR_BUSY / ERR_NO_KEYFRAMES / ERR_MEDIA_NOT_FOUND 等）。单次可能 8–20s。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '媒体 id' },
        t0: { type: 'number', description: '窗口起点（秒）' },
        t1: { type: 'number', description: '窗口终点（秒，≥ t0）' },
        question: { type: 'string', description: '想就该窗口问的问题（可选）' },
      },
      required: ['id', 't0', 't1'],
      additionalProperties: false,
    },
    execute: guarded('sense_deep_look', async (args) => {
      const idErr = validateId(args.id)
      if (idErr) return { ok: false, text: `sense_deep_look 参数不对：${idErr}` }
      const t0 = toNumber(args.t0)
      const t1 = toNumber(args.t1)
      if (t0 === null || t1 === null) return { ok: false, text: 'sense_deep_look 需要数字型的 t0 和 t1（单位：秒）。' }
      if (t1 < t0) return { ok: false, text: `sense_deep_look 的区间不对：t1（${t1}）必须 ≥ t0（${t0}）。` }
      if (args.question !== undefined && typeof args.question !== 'string') {
        return { ok: false, text: 'sense_deep_look 的 question 需要是字符串，或省略。' }
      }
      const body = { id: args.id.trim(), t0, t1 }
      if (typeof args.question === 'string' && args.question.trim()) {
        if (args.question.trim().length > 2000) return { ok: false, text: 'sense_deep_look 的 question 过长（最多 2000 字）。' }
        body.question = args.question.trim()
      }
      const r = await callSidecar('/api/sense/deep_look', { method: 'POST', body, timeoutMs: envNumber('SENSE_DEEP_LOOK_TIMEOUT_MS', 200000) })
      if (!r.ok) return { ok: false, text: formatFailure('按需深看', r) }
      return { ok: true, text: formatDeepLookText(args.id.trim(), r.data) }
    }),
    output: outputWrap(),
  }

  const models = {
    name: 'sense_models_status',
    description: '查看「观听·见微」sidecar 的真实模型状态：本地小 VLM（Qwen3-VL-2B-Instruct）模型/mmproj/llama-cli 路径、是否存在与大小、当前内存门是否满足；侧耳在线与版本；heavy_model.lock 当前持有者（pid/owner/model/心跳）。本地 VLM 是按需短命子进程、不常驻。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    execute: guarded('sense_models_status', async () => {
      const r = await callSidecar('/models', { method: 'GET', timeoutMs: 15000 })
      if (!r.ok) return { ok: false, text: formatFailure('读取模型状态', r) }
      return { ok: true, text: formatModelsText(r.data) }
    }),
    output: outputWrap(),
  }

  const release = {
    name: 'sense_release',
    description: '释放重模型锁：释放【本进程（观听 sidecar）】持有的 heavy_model.lock，并清理已过期/僵尸（pid 已死或超 ttl）的锁。语义：绝不释放别的进程的活锁；深看推理进行中时不会释放自己正在用的锁（避免并发顶爆内存）；本地 VLM 是短命子进程，没有常驻模型可卸载。可选 model 过滤（只释放本进程 model 匹配的锁）。',
    parameters: {
      type: 'object',
      properties: {
        model: { type: 'string', description: '要释放的模型 id；省略 = 全部可释放的' },
      },
      required: [],
      additionalProperties: false,
    },
    execute: guarded('sense_release', async (args) => {
      const body = {}
      if (typeof args.model === 'string' && args.model.trim()) body.model = args.model.trim()
      const r = await callSidecar('/release', { method: 'POST', body, timeoutMs: 30000 })
      if (!r.ok) return { ok: false, text: formatFailure('释放模型', r) }
      return { ok: true, text: formatReleaseText(r.data) }
    }),
    output: outputWrap(),
  }

  const microProbe = {
    name: 'sense_micro_probe',
    description: '显微探针：局部高帧率 ROI 解帧 + 10ms 高频声学 + 亚像素光流 + 刚体投影；纯物理量测、0 新模型权重；只给轨迹/声学量，不输出识字结论。时间窗口 ≤15 秒，fps ∈ {15,30,60}（可省略，默认 30）；可选 roi=[x,y,w,h] 与 seed_points=[[x,y],[x,y]]（两点刚体 A=tail / B=body，省略则自动角点且仅启发式）。调 POST /api/sense/micro_probe，返回 probe_id、tracks/audio/align 摘要与 projection.png 产物（白底黑轨迹几何投影，evidence_kind=measured/derived_geometry）。需要本机 Sense sidecar。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '媒体 id（已分析过、能解析到本地源视频）' },
        t0: { type: 'number', description: '窗口起点（秒）' },
        t1: { type: 'number', description: '窗口终点（秒，≥ t0，且 t1 - t0 ≤ 15）' },
        fps: { type: 'number', description: '局部解帧帧率：15 / 30 / 60（可省略，默认 30）' },
        roi: { type: 'array', items: { type: 'number' }, description: '可选 ROI [x, y, w, h]（输入帧像素坐标）' },
        seed_points: { type: 'array', items: { type: 'array', items: { type: 'number' } }, description: '可选两点种子 [[x,y],[x,y]]（tail=A, body=B；省略则自动角点，仅启发式）' },
      },
      required: ['id', 't0', 't1'],
      additionalProperties: false,
    },
    execute: guarded('sense_micro_probe', async (args) => {
      const idErr = validateId(args.id)
      if (idErr) return { ok: false, text: `sense_micro_probe 参数不对：${idErr}` }
      const id = args.id.trim()
      const t0 = toNumber(args.t0)
      const t1 = toNumber(args.t1)
      if (t0 === null || t1 === null) return { ok: false, text: 'sense_micro_probe 需要数字型的 t0 和 t1（单位：秒）。' }
      if (t1 < t0) return { ok: false, text: `sense_micro_probe 的区间不对：t1（${t1}）必须 ≥ t0（${t0}）。` }
      if (t1 === t0) return { ok: false, text: `sense_micro_probe 的窗口为空：t1（${t1}）必须 > t0（${t0}）。` }
      if (t0 < 0) return { ok: false, text: `sense_micro_probe 的 t0 不能为负（当前 ${t0} 秒）。` }
      if (t1 - t0 > 15) {
        return { ok: false, text: `sense_micro_probe 的窗口过长：t1 - t0 必须 ≤ 15 秒（当前 ${Number((t1 - t0).toFixed(3))} 秒，ERR_WINDOW_TOO_LONG）。` }
      }
      let fps = 30
      if (args.fps !== undefined) {
        const f = toNumber(args.fps)
        if (f !== 15 && f !== 30 && f !== 60) {
          return { ok: false, text: 'sense_micro_probe 的 fps 只能是 15 / 30 / 60，或省略（默认 30）。' }
        }
        fps = f
      }
      const body = { id, t0, t1, fps }
      if (args.roi !== undefined) {
        const roi = args.roi
        if (!Array.isArray(roi) || roi.length !== 4 || !roi.every((v) => toNumber(v) !== null)) {
          return { ok: false, text: 'sense_micro_probe 的 roi 需要是 [x, y, w, h]（4 个数字），或省略。' }
        }
        if (roi[2] <= 0 || roi[3] <= 0) return { ok: false, text: 'sense_micro_probe 的 roi 宽高（w, h）必须为正数。' }
        body.roi = roi.map((v) => Number(v))
      }
      if (args.seed_points !== undefined) {
        const sp = args.seed_points
        const okPt = (p) => Array.isArray(p) && p.length === 2 && toNumber(p[0]) !== null && toNumber(p[1]) !== null
        if (!Array.isArray(sp) || sp.length < 2 || sp.length > 16 || !sp.every(okPt)) {
          return { ok: false, text: 'sense_micro_probe 的 seed_points 需要是至少 2 个 [x, y] 数字点（最多 16 个），或省略。' }
        }
        body.seed_points = sp.map((p) => [Number(p[0]), Number(p[1])])
      }
      const r = await callSidecar('/api/sense/micro_probe', {
        method: 'POST', body, timeoutMs: envNumber('SENSE_MICRO_PROBE_TIMEOUT_MS', 120000),
      })
      if (!r.ok) return { ok: false, text: formatFailure('显微探针', r) }
      return { ok: true, text: formatMicroProbeText(id, r.data || {}) }
    }),
    output: outputWrap(),
  }

  const outlineTool = {
    name: 'sense_outline',
    description: '整片目录（L0 manifest + L1 index + L4 登记）：按 30s 分段给出每段摘要/关键词/说话人/计数，以及关系与判断卡登记；旧素材首次调用会惰性生成分层产物。返回文本硬上限 ~2000 字符，超出写截断尾注。需要本机 Sense sidecar。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '媒体 id' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    execute: guarded('sense_outline', async (args) => {
      const idErr = validateId(args.id)
      if (idErr) return { ok: false, text: `sense_outline 参数不对：${idErr}` }
      const id = args.id.trim()
      const r = await callSidecar(`/api/sense/outline/${encodeURIComponent(id)}`, { method: 'GET', timeoutMs: 8000 })
      if (!r.ok) return { ok: false, text: formatFailure('读取整片目录', r) }
      return { ok: true, text: formatOutlineText(id, r.data) }
    }),
    output: outputWrap(),
  }

  const searchTool = {
    name: 'sense_search',
    description: '检索关键词（子串、大小写不敏感；词面匹配，不是语义检索）。单素材：传 id（搜 speech/ocr/events/speakers/objects/shots/scenes/摘要，命中带时间码，文本上限 2500 字符）。跨素材库：传 scope:"all"（或 id:"*"），搜遍 <data>/media/ 下所有已分析素材；可按 ids 限定子集、per_media_limit（默认 3，防单条霸屏）、max_chars（默认 3500）；命中带 media_id、media_title、t0/t1、modality、snippet、match_field。tracks 可选；limit 默认 10/20（上限 50）。需要本机 Sense sidecar。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '媒体 id（单素材必填；scope:"all" 或 "*" 表示全库）' },
        scope: { type: 'string', description: '"single"（默认，需 id）或 "all"（跨素材库）' },
        ids: { type: 'array', items: { type: 'string' }, description: '全库模式下限定子集（可选）' },
        q: { type: 'string', description: '检索关键词（非空，最多 200 字）' },
        tracks: { type: 'array', items: { type: 'string' }, description: '可选：限定轨道（如 ["speech","ocr"]）；省略=全部' },
        limit: { type: 'number', description: '返回条数（默认 10/20，上限 50）' },
        per_media_limit: { type: 'number', description: '全库模式每素材最多命中条数（默认 3）' },
        max_chars: { type: 'number', description: '全库模式文本预算（默认 3500）' },
      },
      required: ['q'],
      additionalProperties: false,
    },
    execute: guarded('sense_search', async (args) => {
      const q = typeof args.q === 'string' ? args.q.trim() : ''
      if (!q) return { ok: false, text: 'sense_search 需要一个非空的 q（关键词）。' }
      if (q.length > 200) return { ok: false, text: 'sense_search 的 q 过长（最多 200 字）。' }
      const rawId = typeof args.id === 'string' ? args.id.trim() : ''
      if (args.scope !== undefined && (typeof args.scope !== 'string' || !['single', 'all'].includes(args.scope))) {
        return { ok: false, text: 'sense_search 的 scope 只能是 single 或 all，或省略。' }
      }
      const isAll = args.scope === 'all' || rawId === '*'
      let tracksV = null
      if (args.tracks !== undefined) {
        if (typeof args.tracks === 'string') tracksV = args.tracks
        else if (Array.isArray(args.tracks) && args.tracks.every((x) => typeof x === 'string')) tracksV = args.tracks
        else return { ok: false, text: 'sense_search 的 tracks 需要是字符串数组或逗号分隔字符串，或省略。' }
      }
      let limit = isAll ? 20 : 10
      if (args.limit !== undefined) {
        const n = toNumber(args.limit)
        if (n === null || !Number.isInteger(n) || n < 1) {
          return { ok: false, text: 'sense_search 的 limit 需要是正整数（默认 10/20，上限 50），或省略。' }
        }
        limit = Math.min(50, n)
      }
      if (isAll) {
        const body = { q, scope: 'all', limit }
        if (tracksV !== null) body.tracks = Array.isArray(tracksV) ? tracksV : tracksV.split(',').map((s) => s.trim()).filter(Boolean)
        if (args.ids !== undefined) {
          if (!Array.isArray(args.ids) || !args.ids.every((x) => typeof x === 'string')) {
            return { ok: false, text: 'sense_search 的 ids 需要是字符串数组，或省略。' }
          }
          body.ids = args.ids
        }
        if (args.per_media_limit !== undefined) {
          const n = toNumber(args.per_media_limit)
          if (n === null || !Number.isInteger(n) || n < 1) {
            return { ok: false, text: 'sense_search 的 per_media_limit 需要是正整数（默认 3），或省略。' }
          }
          body.per_media_limit = Math.min(50, n)
        }
        if (args.max_chars !== undefined) {
          const n = toNumber(args.max_chars)
          if (n === null || !Number.isInteger(n) || n < 200) {
            return { ok: false, text: 'sense_search 的 max_chars 需要是不小于 200 的整数（默认 3500），或省略。' }
          }
          body.max_chars = Math.min(20000, n)
        }
        const r = await callSidecar('/api/sense/search', { method: 'POST', body, timeoutMs: 30000 })
        if (!r.ok) return { ok: false, text: formatFailure('全库检索', r) }
        return { ok: true, text: formatLibrarySearchText(r.data) }
      }
      const idErr = validateId(args.id)
      if (idErr) return { ok: false, text: `sense_search 参数不对：${idErr}` }
      const qs = new URLSearchParams()
      qs.set('q', q)
      if (tracksV !== null) qs.set('tracks', Array.isArray(tracksV) ? tracksV.join(',') : tracksV)
      qs.set('limit', String(limit))
      const id = args.id.trim()
      const r = await callSidecar(`/api/sense/search/${encodeURIComponent(id)}?${qs.toString()}`, { method: 'GET', timeoutMs: 15000 })
      if (!r.ok) return { ok: false, text: formatFailure('检索分层索引', r) }
      return { ok: true, text: formatSearchText(id, q, r.data) }
    }),
    output: outputWrap(),
  }

  const objectsTool = {
    name: 'sense_objects',
    description: '查询某条已分析素材的物体轨迹（L2.5 tracks/objects.json，按 track_id 聚合的长时物体轨：cls / t0 / t1 / 置信）。可按 track_id 或窗口 [t0, t1] 过滤，limit 默认 15（上限 50）；返回紧凑文本（硬上限 ~2500 字符）。旧素材首次查询会惰性生成分层产物。需要本机 Sense sidecar。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '媒体 id' },
        track_id: { type: 'string', description: '物体轨迹 id（如 obj1；可选）' },
        t0: { type: 'number', description: '窗口起点（秒，可选）' },
        t1: { type: 'number', description: '窗口终点（秒，可选，需 ≥ t0）' },
        limit: { type: 'number', description: '返回条数（默认 15，上限 50）' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    execute: guarded('sense_objects', async (args) => {
      const idErr = validateId(args.id)
      if (idErr) return { ok: false, text: `sense_objects 参数不对：${idErr}` }
      const id = args.id.trim()
      const range = validateOptionalWindow(args.t0, args.t1)
      if (range.error) return { ok: false, text: `sense_objects 参数不对：${range.error}` }
      if (args.track_id !== undefined && typeof args.track_id !== 'string') {
        return { ok: false, text: 'sense_objects 的 track_id 需要是字符串，或省略。' }
      }
      let limit = 15
      if (args.limit !== undefined) {
        const n = toNumber(args.limit)
        if (n === null || !Number.isInteger(n) || n < 1) {
          return { ok: false, text: 'sense_objects 的 limit 需要是正整数（默认 15，上限 50），或省略。' }
        }
        limit = Math.min(50, n)
      }
      const qs = new URLSearchParams()
      if (typeof args.track_id === 'string' && args.track_id.trim()) qs.set('track_id', args.track_id.trim())
      if (range.t0 !== undefined) qs.set('t0', String(range.t0))
      if (range.t1 !== undefined) qs.set('t1', String(range.t1))
      qs.set('limit', String(limit))
      const r = await callSidecar(`/api/sense/objects/${encodeURIComponent(id)}?${qs.toString()}`, { method: 'GET', timeoutMs: 15000 })
      if (!r.ok) return { ok: false, text: formatFailure('查询物体轨', r) }
      return { ok: true, text: formatObjectsText(id, r.data) }
    }),
    output: outputWrap(),
  }

  // ---- 2027-01-01 扩展（0.3.0）：高光与剪辑点 + 实时/抽取式纪要 ----
  const highlightsTool = {
    name: 'sense_highlights',
    description: '高光与剪辑点自动挑：读已有时间轴，按 preset（general 均衡 / speech 偏语音信息密度 / action 偏镜头声音动作）做相对本片基线归一化的滑窗打分（声学能量、声音事件、语音密度+说话人切换、镜头切分、OCR 变化、物体运动），相邻高分窗合并并把边界在 ±1.5s 内吸附到静音/句尾或镜头切点，产出带 0–100 相对分与理由的高光候选（evidence_kind:"derived_score"，不是质量结论）+ 剪辑点建议。纯启发式、不跑模型。top_n 默认 8、上限 50。需要本机 Sense sidecar。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '媒体 id' },
        preset: { type: 'string', enum: ['general', 'speech', 'action'], description: '权重预设（默认 general）' },
        top_n: { type: 'number', description: '返回高光片段条数（默认 8，上限 50）' },
        min_clip_s: { type: 'number', description: '候选片段最短时长秒（可选）' },
        max_clip_s: { type: 'number', description: '候选片段最长时长秒（可选）' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    execute: guarded('sense_highlights', async (args) => {
      const idErr = validateId(args.id)
      if (idErr) return { ok: false, text: `sense_highlights 参数不对：${idErr}` }
      const id = args.id.trim()
      let topN = 8
      if (args.top_n !== undefined) {
        const n = toNumber(args.top_n)
        if (n === null || !Number.isInteger(n) || n < 1) {
          return { ok: false, text: 'sense_highlights 的 top_n 需要是正整数（默认 8，上限 50），或省略。' }
        }
        topN = Math.min(50, n)
      }
      const body = { id, top_n: topN }
      if (args.preset !== undefined) {
        if (!['general', 'speech', 'action'].includes(args.preset)) {
          return { ok: false, text: 'sense_highlights 的 preset 只能是 general / speech / action，或省略。' }
        }
        body.preset = args.preset
      }
      for (const k of ['min_clip_s', 'max_clip_s']) {
        if (args[k] !== undefined) {
          const n = toNumber(args[k])
          if (n === null || n <= 0) return { ok: false, text: `sense_highlights 的 ${k} 需要是正数（秒），或省略。` }
          body[k] = n
        }
      }
      if (body.min_clip_s !== undefined && body.max_clip_s !== undefined && body.max_clip_s < body.min_clip_s) {
        return { ok: false, text: 'sense_highlights 的 max_clip_s 需要 ≥ min_clip_s。' }
      }
      const r = await callSidecar('/api/sense/highlights', { method: 'POST', body, timeoutMs: 30000 })
      if (!r.ok) return { ok: false, text: formatFailure('高光分析', r) }
      if (r.data && r.data.ok === false) {
        return { ok: false, text: `高光分析失败：${r.data.code || 'ERR'}${r.data.error ? `：${r.data.error}` : ''}` }
      }
      return { ok: true, text: formatHighlightsText(id, r.data) }
    }),
    output: outputWrap(),
  }

  const liveNotesTool = {
    name: 'sense_live_notes',
    description: '读取实时字幕/纪要或已落盘素材的抽取式纪要：不给 id 时读当前实时会话的分节纪要（GET /api/sense/live/minutes，按 VAD 静默≥6s / 镜头或 OCR 变化 / 单节时长上限分节，rule_extract 保留原始引用句与时间码）；给 id 时读该素材时间轴的抽取式纪要（transcript-based points、关键词、事件标签）。extractive=true、generated=false——不假装 LLM 润色。返回文本硬预算 ~3500 字符。需要本机 Sense sidecar。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '可选：已落盘媒体 id；省略则读当前实时会话纪要' },
        t0: { type: 'number', description: '可选窗口起点（秒）' },
        t1: { type: 'number', description: '可选窗口终点（秒，≥ t0）' },
        max_points: { type: 'number', description: '要点条数（默认 12，上限 50）' },
      },
      required: [],
      additionalProperties: false,
    },
    execute: guarded('sense_live_notes', async (args) => {
      const range = validateOptionalWindow(args.t0, args.t1)
      if (range.error) return { ok: false, text: `sense_live_notes 参数不对：${range.error}` }
      if (args.id === undefined || args.id === '') {
        const r = await callSidecar('/api/sense/live/minutes', { method: 'GET', timeoutMs: 15000 })
        if (!r.ok) return { ok: false, text: formatFailure('读取实时纪要', r) }
        if (r.data && r.data.ok === false) {
          return { ok: false, text: `读取实时纪要失败：${r.data.code || 'ERR'}${r.data.error ? `：${r.data.error}` : ''}` }
        }
        return { ok: true, text: formatMinutesText(r.data) }
      }
      const idErr = validateId(args.id)
      if (idErr) return { ok: false, text: `sense_live_notes 参数不对：${idErr}` }
      const id = args.id.trim()
      const body = { id }
      if (range.t0 !== undefined) body.t0 = range.t0
      if (range.t1 !== undefined) body.t1 = range.t1
      if (args.max_points !== undefined) {
        const n = toNumber(args.max_points)
        if (n === null || !Number.isInteger(n) || n < 1) {
          return { ok: false, text: 'sense_live_notes 的 max_points 需要是正整数（默认 12，上限 50），或省略。' }
        }
        body.max_points = Math.min(50, n)
      }
      const r = await callSidecar('/api/sense/notes', { method: 'POST', body, timeoutMs: 30000 })
      if (!r.ok) return { ok: false, text: formatFailure('生成纪要', r) }
      if (r.data && r.data.ok === false) {
        return { ok: false, text: `纪要生成失败：${r.data.code || 'ERR'}${r.data.error ? `：${r.data.error}` : ''}` }
      }
      return { ok: true, text: formatNotesText(id, r.data) }
    }),
    output: outputWrap(),
  }

  // 合并进来的 11 个侧耳工具（ear_*）：同一 sidecar、同一 X-Sense-Token、同一数据根
  const earClient = createEarClient({ sidecarPort, readAuthToken })
  const earTools = buildEarTools({ callEar: earClient.callEar, envNumber, dataRoot })
  return [analyze, windowTool, relations, judge, deepLook, models, release, microProbe, outlineTool, searchTool, objectsTool,
    highlightsTool, liveNotesTool, ...earTools]
}

// ---------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Web 同源代理（/api/our-sense/* → sidecar；公开端点白名单）
//
// 浏览器只打同源 /api/our-sense/*，由这里转发到 127.0.0.1:<SENSE_PORT> 并补
// X-Sense-Token（从 <data>/.auth-token 现读，不打印、不落日志）。
// 只允许公开端点：/health /status /models /release 与 /api/sense/* 白名单；
// 绝不代理任意路径。媒体 file / 帧 frame 走流式转发（保留 Range / 206 /
// Content-Range / Accept-Ranges）。
// ---------------------------------------------------------------------------

const PROXY_PREFIX = '/api/our-sense'
const DESKTOP_SESSION_COOKIE = 'dsh-desktop-session'

const JSON_PROXY_ROUTES = [
  { method: 'GET', upstream: '/health', timeoutMs: 5000 },
  { method: 'GET', upstream: '/status', timeoutMs: 5000 },
  { method: 'GET', upstream: '/models', timeoutMs: 15000 },
  { method: 'POST', upstream: '/release', timeoutMs: 30000 },
  { method: 'GET', upstream: '/api/sense/media', timeoutMs: 10000 },
  { method: 'GET', upstream: '/api/sense/config', timeoutMs: 5000 },
  { method: 'POST', upstream: '/api/sense/config', timeoutMs: 5000 },
  { method: 'POST', upstream: '/api/sense/window', timeoutMs: 30000 },
  { method: 'POST', upstream: '/api/sense/relations', timeoutMs: 30000 },
  { method: 'POST', upstream: '/api/sense/judge', timeoutMs: 60000 },
  // 2027-01-01 扩展（0.3.0）：跨素材库检索 / 高光导出 / VLM 复核 / 纪要导出
  { method: 'POST', upstream: '/api/sense/search', timeoutMs: 30000 },
  { method: 'GET', upstream: '/api/sense/library', timeoutMs: 8000 },
  { method: 'GET', upstream: '/api/sense/library/search', timeoutMs: 15000 },
  { method: 'POST', upstream: '/api/sense/highlights', timeoutMs: 30000 },
  { method: 'POST', upstream: '/api/sense/judge/review', timeoutMs: 200000 },
  { method: 'POST', upstream: '/api/sense/judge_review', timeoutMs: 200000 },
  { method: 'POST', upstream: '/api/sense/notes', timeoutMs: 30000 },
  { method: 'GET', upstream: '/api/sense/live/minutes', timeoutMs: 15000 },
  { method: 'POST', upstream: '/api/sense/live/export', timeoutMs: 30000 },
  { method: 'POST', upstream: '/api/sense/storage/clear', timeoutMs: 30000 },
  { method: 'POST', upstream: '/api/sense/panic', timeoutMs: 15000 },
  { method: 'GET', upstream: '/api/sense/system', timeoutMs: 8000 },
  // 实时轻型（R1 采集 / R2 轻检）：状态轮询 + 开始 + 停止
  { method: 'GET', upstream: '/api/sense/live', timeoutMs: 8000 },
  { method: 'POST', upstream: '/api/sense/live/start', timeoutMs: 30000 },
  { method: 'POST', upstream: '/api/sense/live/stop', timeoutMs: 30000 },
]

const STREAM_SKIP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
])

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

function proxyStream(req, res, upstream, method) {
  if (method !== 'GET' && method !== 'HEAD') {
    res.setHeader('allow', 'GET, HEAD')
    sendJson(res, 405, { ok: false, error: 'method not allowed（只允许 GET/HEAD）', code: 'ERR_METHOD' })
    return
  }
  if (!originAllowed(req, true)) {
    sendJson(res, 403, { ok: false, error: 'cross-origin rejected（只接受同源请求）', code: 'ERR_ORIGIN' })
    return
  }
  const headers = { accept: '*/*' }
  if (req.headers.range) headers.range = String(req.headers.range)
  if (req.headers['if-range']) headers['if-range'] = String(req.headers['if-range'])
  const token = readAuthToken()
  if (token) headers['X-Sense-Token'] = token
  const upReq = http.request(
    { host: '127.0.0.1', port: sidecarPort(), path: upstream, method, headers },
    (up) => {
      if (res.headersSent) { up.resume(); return }
      const out = {}
      for (const [k, v] of Object.entries(up.headers)) {
        if (v === undefined) continue
        if (STREAM_SKIP_HEADERS.has(k.toLowerCase())) continue
        out[k] = v
      }
      out['cache-control'] = 'no-store'
      res.writeHead(up.statusCode || 502, out)
      if (method === 'HEAD') { up.resume(); res.end(); return }
      up.pipe(res)
    },
  )
  upReq.on('error', () => {
    if (!res.headersSent) {
      sendJson(res, 502, {
        ok: false, code: 'ERR_SENSE_OFFLINE',
        error: `观听 sidecar 未启动或连不上（127.0.0.1:${sidecarPort()}）`,
      })
    } else {
      try { res.destroy() } catch { /* ignore */ }
    }
  })
  res.on('close', () => { try { upReq.destroy() } catch { /* ignore */ } })
  upReq.end()
}

/** 解析 /api/our-sense/* → sidecar 白名单路由；不在白名单返回 null。 */
function matchProxyRoute(upstream, method) {
  const SAFE_SEG = '([A-Za-z0-9][A-Za-z0-9._-]{0,127})'
  const fileM = new RegExp(`^/api/sense/media/${SAFE_SEG}/file$`).exec(upstream)
  if (fileM) return { kind: 'stream', upstream, method, allow: ['GET', 'HEAD'] }
  const frameM = new RegExp(`^/api/sense/media/${SAFE_SEG}/frame/${SAFE_SEG}$`).exec(upstream)
  if (frameM) return { kind: 'stream', upstream, method, allow: ['GET', 'HEAD'] }
  // P6 显微探针产物（projection.png）：二进制流式转发（image/png，支持 HEAD / Range 透传）
  const microArtifactM = new RegExp(`^/api/sense/media/${SAFE_SEG}/micro_probe/${SAFE_SEG}/${SAFE_SEG}$`).exec(upstream)
  if (microArtifactM) return { kind: 'stream', upstream, method, allow: ['GET', 'HEAD'] }
  // P6 显微探针：POST JSON（其他方法交给 handler 报 405）
  // 高光导出（GET，?format=edl|srt|md；JSON 返回 content）
  if (new RegExp(`^/api/sense/media/${SAFE_SEG}/highlights/export$`).test(upstream)) {
    return { kind: 'json', upstream, method: 'GET', timeoutMs: 15000 }
  }
  if (upstream === '/api/sense/micro_probe') {
    return { kind: 'json', upstream, method: 'POST', timeoutMs: envNumber('SENSE_MICRO_PROBE_TIMEOUT_MS', 120000) }
  }
  if (new RegExp(`^/api/sense/timeline/${SAFE_SEG}$`).test(upstream)) {
    return { kind: 'json', upstream, method: 'GET', timeoutMs: 15000 }
  }
  if (new RegExp(`^/api/sense/task/${SAFE_SEG}$`).test(upstream)) {
    return { kind: 'json', upstream, method: 'GET', timeoutMs: 8000 }
  }
  // v3 分层检索（GET JSON；查询串在 senseProxyHandler 里透传）
  if (new RegExp(`^/api/sense/outline/${SAFE_SEG}$`).test(upstream)) {
    return { kind: 'json', upstream, method: 'GET', timeoutMs: 8000 }
  }
  if (new RegExp(`^/api/sense/search/${SAFE_SEG}$`).test(upstream)) {
    return { kind: 'json', upstream, method: 'GET', timeoutMs: 15000 }
  }
  if (new RegExp(`^/api/sense/objects/${SAFE_SEG}$`).test(upstream)) {
    return { kind: 'json', upstream, method: 'GET', timeoutMs: 8000 }
  }
  // 取消任务（协作式：置位 cancel Event；POST JSON）
  if (new RegExp(`^/api/sense/task/${SAFE_SEG}/cancel$`).test(upstream)) {
    return { kind: 'json', upstream, method: 'POST', timeoutMs: 8000 }
  }
  // 给已有素材补合音频轨（异步：返回 task_id 供轮询）
  if (new RegExp(`^/api/sense/media/${SAFE_SEG}/attach_audio$`).test(upstream)) {
    return { kind: 'json', upstream, method: 'POST', timeoutMs: 15000 }
  }
  // 任务列表（面板恢复/接管显示后台任务：外部脚本/重载/换页提交的也能看到阶段与动效）
  if (upstream === '/api/sense/tasks') {
    return { kind: 'json', upstream, method: 'GET', timeoutMs: 8000 }
  }
  if (upstream === '/api/sense/analyze' && method === 'POST') {
    // async 会立即返回；但保留同步兼容时可能很久，超时取 env（默认 120s）
    return { kind: 'json', upstream, method: 'POST', timeoutMs: envNumber('SENSE_ANALYZE_TIMEOUT_MS', 120000) }
  }
  if (upstream === '/api/sense/deep_look' && method === 'POST') {
    return { kind: 'json', upstream, method: 'POST', timeoutMs: envNumber('SENSE_DEEP_LOOK_TIMEOUT_MS', 200000) }
  }
  const hit = JSON_PROXY_ROUTES.find((r) => r.upstream === upstream && r.method === method)
  if (hit) return { kind: 'json', upstream, method: hit.method, timeoutMs: hit.timeoutMs }
  // 路径在白名单但方法不对：返回该路径允许的方法，交给 handler 报 405（而不是 404）
  const anyHit = JSON_PROXY_ROUTES.find((r) => r.upstream === upstream)
  if (anyHit) return { kind: 'json', upstream, method: anyHit.method, timeoutMs: anyHit.timeoutMs }
  return null
}

// Host 本地路由：工具总开关（不经 sidecar；面板与 sidecar 都不受影响）
async function handleToolsSwitch(req, res, method) {
  if (method !== 'GET' && method !== 'POST') {
    res.setHeader('allow', 'GET, POST')
    sendJson(res, 405, { ok: false, code: 'ERR_METHOD', error: '工具总开关只支持 GET / POST' })
    return
  }
  if (!originAllowed(req, method === 'GET')) {
    sendJson(res, 403, { ok: false, code: 'ERR_ORIGIN', error: 'cross-origin rejected（只接受同源请求）' })
    return
  }
  if (method === 'GET') {
    sendJson(res, 200, { ok: true, ...getToolSwitchState() })
    return
  }
  let raw = ''
  try {
    raw = await readBody(req)
  } catch (e) {
    if (e && e.code === 'TOO_LARGE') {
      sendJson(res, 413, { ok: false, code: 'ERR_TOO_LARGE', error: '请求体太大（上限 1 MiB）' })
      return
    }
    sendJson(res, 400, { ok: false, code: 'ERR_BAD_REQUEST', error: '读取请求体失败' })
    return
  }
  let obj
  try {
    obj = raw.trim() ? JSON.parse(raw) : {}
  } catch {
    sendJson(res, 400, { ok: false, code: 'ERR_BAD_REQUEST', error: '请求体不是合法 JSON' })
    return
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || typeof obj.enabled !== 'boolean') {
    sendJson(res, 400, { ok: false, code: 'ERR_BAD_REQUEST', error: '请求体需要 {"enabled": true 或 false}' })
    return
  }
  try {
    const out = setToolsEnabled(obj.enabled)
    sendJson(res, 200, {
      ok: true, ...out,
      note: out.enabled
        ? ('已开启：' + out.registered + ' / ' + out.total + ' 个工具已注册，下一轮模型步起可见')
        : ('已关闭：' + out.total + ' 个工具已全部从注册表摘除（当前注册 ' + out.registered + ' 个），下一轮模型步起不可见；面板与 sidecar 照常'),
    })
  } catch (e) {
    sendJson(res, (e && e.code === 'ERR_TOOLS_SWITCH_UNAVAILABLE') ? 503 : 500, {
      ok: false,
      code: (e && e.code) || 'ERR_TOOLS_SWITCH_FAILED',
      error: '切换工具总开关失败：' + String((e && e.message) || e),
    })
  }
}

async function senseProxyHandler(req, res) {
  try {
    const method = String(req.method || 'GET').toUpperCase()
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
    const upstream = pathname.slice(PROXY_PREFIX.length) || '/'
    if (upstream === '/api/tools-switch') {
      await handleToolsSwitch(req, res, method)
      return
    }
    const route = matchProxyRoute(upstream, method)
    if (!route) {
      sendJson(res, 404, { ok: false, error: '代理白名单之外的路由', code: 'ERR_NOT_FOUND' })
      return
    }
    if (route.kind === 'stream') {
      proxyStream(req, res, route.upstream, method)
      return
    }
    if (method !== route.method) {
      res.setHeader('allow', route.method)
      sendJson(res, 405, { ok: false, error: `method not allowed（只允许 ${route.method}）`, code: 'ERR_METHOD' })
      return
    }
    if (!originAllowed(req, route.method === 'GET')) {
      sendJson(res, 403, { ok: false, error: 'cross-origin rejected（只接受同源请求）', code: 'ERR_ORIGIN' })
      return
    }
    let body
    if (route.method === 'POST') {
      let raw = ''
      try {
        raw = await readBody(req)
      } catch (e) {
        if (e && e.code === 'TOO_LARGE') {
          sendJson(res, 413, { ok: false, error: '请求体太大（上限 1 MiB）', code: 'ERR_TOO_LARGE' })
          return
        }
        sendJson(res, 400, { ok: false, error: '读取请求体失败', code: 'ERR_BAD_REQUEST' })
        return
      }
      let obj
      try {
        obj = raw.trim() ? JSON.parse(raw) : {}
      } catch {
        sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON', code: 'ERR_BAD_REQUEST' })
        return
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象', code: 'ERR_BAD_REQUEST' })
        return
      }
      body = obj
    }
    // 查询串透传（search 的 q/tracks/limit、objects 的 track_id/t0/t1/limit 都走 query）
    const upstreamTarget = route.upstream + (parsed.search || '')
    const r = await callSidecar(upstreamTarget, { method: route.method, body, timeoutMs: route.timeoutMs || 30000 })
    if (r.data && typeof r.data === 'object') {
      // sidecar JSON 原样透传（含 200+ok:false 与 4xx 错误体）；超时/连不上时 data=null 走下面
      sendJson(res, r.status > 0 ? r.status : (r.ok ? 200 : 502), r.data)
      return
    }
    const isTimeout = r.code === 'ERR_SENSE_TIMEOUT' || /超时/.test(r.error || '')
    const outStatus = r.status === 401 ? 401 : (isTimeout ? 504 : 502)
    sendJson(res, outStatus, {
      ok: false,
      code: r.code || 'ERR_SENSE_OFFLINE',
      error: r.error || '观听 sidecar 没有响应',
    })
  } catch {
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: '代理内部错误', code: 'ERR_PROXY' })
    else { try { res.end() } catch { /* ignore */ } }
  }
}

// ---------------------------------------------------------------------------
// 侧耳同源代理（/api/our-ear/* → 18770/api/ear/*；公开白名单）
//
// 把旧 dsh-our-ear 的全部同源路由（health / models / media / live / live/start /
// live/stop / fetch / analyze / window / frames / ask / release / system /
// pipeline / switch / limits / file）接到合并后的 sidecar：
//   • JSON 路由：方法 / body / 超时 (EAR_*_TIMEOUT_MS) / 状态透传照旧；
//   • 鉴权：X-Sense-Token 从 sense 数据根 <data>/.auth-token 现读，不打印；
//   • /file：node:http 流式转发，只透传 id/name/t 查询参数，保留
//     Range / If-Range → 206 / Content-Range / Accept-Ranges；
//   • 白名单之外一律 404，不代理任意路径。
// ---------------------------------------------------------------------------

const EAR_JSON_ROUTES = earProxyRoutes(envNumber)
const EAR_FILE_PARAMS = new Set(['id', 'name', 't'])
const EAR_STREAM_SKIP_HEADERS = new Set([...STREAM_SKIP_HEADERS, 'content-encoding', 'set-cookie'])
const callEarProxy = createEarClient({ sidecarPort, readAuthToken }).callEar

function matchEarRoute(rest) {
  return EAR_JSON_ROUTES.find((r) => r.rest === rest) || null
}

function proxyEarFile(req, res, parsedUrl, method) {
  if (method !== 'GET' && method !== 'HEAD') {
    res.setHeader('allow', 'GET, HEAD')
    sendJson(res, 405, { ok: false, error: 'method not allowed（只允许 GET/HEAD）' })
    return
  }
  if (!originAllowed(req, true)) {
    sendJson(res, 403, { ok: false, error: 'cross-origin rejected（只接受同源请求）' })
    return
  }
  const qs = new URLSearchParams()
  for (const key of EAR_FILE_PARAMS) {
    const v = parsedUrl.searchParams.get(key)
    if (v !== null && v !== '') qs.set(key, v)
  }
  const q = qs.toString()
  const upstreamPath = `/api/ear/file${q ? `?${q}` : ''}`
  const headers = { accept: '*/*' }
  if (req.headers.range) headers.range = String(req.headers.range)
  if (req.headers['if-range']) headers['if-range'] = String(req.headers['if-range'])
  const token = readAuthToken()
  if (token) headers['X-Sense-Token'] = token
  const port = sidecarPort()
  const upReq = http.request(
    { host: '127.0.0.1', port, path: upstreamPath, method, headers },
    (up) => {
      if (res.headersSent) { up.resume(); return }
      const out = {}
      for (const [k, v] of Object.entries(up.headers)) {
        if (v === undefined) continue
        if (EAR_STREAM_SKIP_HEADERS.has(k.toLowerCase())) continue
        out[k] = v
      }
      out['cache-control'] = 'no-store'
      res.writeHead(up.statusCode || 502, out)
      if (method === 'HEAD') { up.resume(); res.end(); return }
      up.pipe(res)
    },
  )
  upReq.on('error', () => {
    if (!res.headersSent) {
      sendJson(res, 502, {
        ok: false,
        error: `观听 sidecar（侧耳服务）未启动或连不上（127.0.0.1:${port}）：/api/our-ear/file 代理失败`,
      })
    } else {
      try { res.destroy() } catch { /* ignore */ }
    }
  })
  res.on('close', () => { try { upReq.destroy() } catch { /* ignore */ } })
  upReq.end()
}

async function earProxyHandler(req, res) {
  try {
    const method = String(req.method || 'GET').toUpperCase()
    let parsed
    try {
      parsed = new URL(req.url || '/', 'http://127.0.0.1')
    } catch {
      sendJson(res, 400, { ok: false, error: 'bad url' })
      return
    }
    const pathname = parsed.pathname
    if (pathname !== EAR_PROXY_PREFIX && !pathname.startsWith(EAR_PROXY_PREFIX + '/')) {
      sendJson(res, 404, { ok: false, error: 'not found', code: 'ERR_NOT_FOUND' })
      return
    }
    const rest = pathname.slice(EAR_PROXY_PREFIX.length) || '/'
    if (rest === '/file') {
      proxyEarFile(req, res, parsed, method)
      return
    }
    const route = matchEarRoute(rest)
    if (!route) {
      sendJson(res, 404, { ok: false, error: '代理白名单之外的路由', code: 'ERR_NOT_FOUND' })
      return
    }
    if (!route.methods.includes(method)) {
      res.setHeader('allow', route.methods.join(', '))
      sendJson(res, 405, { ok: false, error: `method not allowed（只允许 ${route.methods.join(' / ')}）` })
      return
    }
    const isRead = method === 'GET' || method === 'HEAD'
    if (!originAllowed(req, isRead)) {
      sendJson(res, 403, { ok: false, error: 'cross-origin rejected（只接受同源请求）' })
      return
    }
    let body
    if (method === 'POST') {
      let raw = ''
      try {
        raw = await readBody(req)
      } catch (e) {
        if (e && e.code === 'TOO_LARGE') { sendJson(res, 413, { ok: false, error: '请求体太大（上限 1 MiB）' }); return }
        sendJson(res, 400, { ok: false, error: '读取请求体失败' })
        return
      }
      try {
        body = raw.trim() ? JSON.parse(raw) : {}
      } catch {
        sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' })
        return
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' })
        return
      }
    }
    const r = await callEarProxy(route.rest, { method, body, timeoutMs: route.timeoutMs() })
    if (r.status > 0 && r.data) {
      // sidecar 的 JSON 响应原样透传（含 200+ok:false 占位返回、4xx/5xx 错误体）；
      // 超时/连不上时 status=0 → 走下面 502/504。
      const code = r.ok ? 200 : (r.status >= 400 ? r.status : 200)
      sendJson(res, code, r.data)
      return
    }
    const code = /超时/.test(r.error || '') ? 504 : 502
    sendJson(res, code, { ok: false, error: r.error || 'sidecar 没有响应' })
  } catch {
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: '代理内部错误', code: 'ERR_PROXY' })
    else { try { res.end() } catch { /* ignore */ } }
  }
}

// ---------------------------------------------------------------------------
// sidecar 生命周期：插件加载时自动拉起 sense_server.py（仅当端口未监听）
// ---------------------------------------------------------------------------

const SIDECAR_SCRIPT = path.join(PKG_ROOT, 'sidecar', 'sense_server.py')
const SIDECAR_PROBE_TIMEOUT_MS = 800
const SIDECAR_BOOT_LOG = 'sidecar-boot.log'

// 只记 pid / 警告 / spawn 次数，不记任何 token 或请求内容。
const sidecarLifecycle = {
  ownedPid: null,
  warning: null,
  spawned: 0,
  inflight: null,
}

/** sense_server.py 的路径。 */
export function sidecarServerScript() {
  return SIDECAR_SCRIPT
}

/** 生命周期状态（不含 token）：own 的 pid / 最近一条警告 / spawn 次数。 */
export function sidecarLifecycleState() {
  return { ownedPid: sidecarLifecycle.ownedPid, warning: sidecarLifecycle.warning, spawned: sidecarLifecycle.spawned }
}

/** 追加一行启动/退出日志到 <data>/logs/sidecar-boot.log；日志失败不影响 host。 */
function bootLog(message) {
  try {
    const dir = path.join(dataRoot(), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, SIDECAR_BOOT_LOG), `[${new Date().toISOString()}] [our-sense] ${String(message)}\n`, 'utf8')
  } catch { /* ignore */ }
}

/** 探测 127.0.0.1:<port> 是否在监听。连接成功 → true；拒绝/超时/出错 → false。永不抛。 */
export function probeSidecarPort(port = sidecarPort(), timeoutMs = SIDECAR_PROBE_TIMEOUT_MS) {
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
function sidecarPythonExe() {
  const cands = []
  const explicit = trimEnv(process.env.SENSE_PYTHON) || trimEnv(process.env.DSH_PYTHON)
  if (explicit) cands.push(explicit)
  const up = trimEnv(process.env.USERPROFILE)
  if (up) {
    cands.push(path.join(up, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'))
    try {
      const root = path.join(up, '.dsh', 'dsh-runtimes')
      for (const n of fs.readdirSync(root)) {
        if (/\.previous$/i.test(n)) continue
        cands.push(path.join(root, n, 'dependencies', 'python', 'python.exe'))
      }
    } catch { /* ignore */ }
  }
  for (const c of cands) {
    try { if (c && fs.existsSync(c)) return c } catch { /* ignore */ }
  }
  return null
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

/** 隐藏起一个 sense_server.py 子进程（detached + windowsHide）；stdout/stderr 落盘到启动日志。失败返回 null 并记警告。 */
function launchSidecarServer(port) {
  const py = sidecarPythonExe()
  if (!py) {
    sidecarLifecycle.warning = '找不到 Python 解释器（SENSE_PYTHON / DSH_PYTHON / dsh-runtimes 均不可用），未自动拉起 sense_server.py'
    bootLog(sidecarLifecycle.warning)
    return null
  }
  if (!fs.existsSync(SIDECAR_SCRIPT)) {
    sidecarLifecycle.warning = `找不到 sense_server.py：${SIDECAR_SCRIPT}`
    bootLog(sidecarLifecycle.warning)
    return null
  }
  let logFd = null
  try {
    const dir = path.join(dataRoot(), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    logFd = fs.openSync(path.join(dir, SIDECAR_BOOT_LOG), 'a')
  } catch { logFd = null }
  const stdio = logFd === null ? 'ignore' : ['ignore', logFd, logFd]
  let child = null
  try {
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', SENSE_PORT: String(port) }
    if (!trimEnv(env.SENSE_DATA_DIR)) env.SENSE_DATA_DIR = dataRoot()
    child = spawn(py, ['-X', 'utf8', SIDECAR_SCRIPT, '--port', String(port)], {
      cwd: PKG_ROOT,
      detached: true,
      windowsHide: true,
      stdio,
      env,
    })
  } catch (e) {
    sidecarLifecycle.warning = `sense_server 子进程启动失败：${String((e && e.message) || e)}`
    bootLog(sidecarLifecycle.warning)
    return null
  } finally {
    if (logFd !== null) { try { fs.closeSync(logFd) } catch { /* ignore */ } }
  }
  if (!child || !child.pid) {
    sidecarLifecycle.warning = 'sense_server 子进程未能启动（无 pid）'
    bootLog(sidecarLifecycle.warning)
    return null
  }
  const pid = child.pid
  child.on('error', (e) => {
    sidecarLifecycle.warning = `sense_server 子进程启动失败：${String((e && e.message) || e)}`
    bootLog(sidecarLifecycle.warning)
  })
  child.on('exit', (code, signal) => {
    bootLog(`sense_server pid=${pid} 退出 code=${code} signal=${signal}`)
    if (sidecarLifecycle.ownedPid === pid) sidecarLifecycle.ownedPid = null
  })
  try { child.unref() } catch { /* ignore */ }
  sidecarLifecycle.ownedPid = pid
  sidecarLifecycle.spawned += 1
  sidecarLifecycle.warning = null
  bootLog(`已拉起 sense_server.py pid=${pid} port=${port}`)
  return child
}

/**
 * 确保 sense sidecar 在监听：先探 127.0.0.1:<port>，已在监听就不动；不在才 spawn 一次。
 * 并发调用合并（默认路径同一时刻最多一个探测/拉起流程）；返回值永不 reject、绝不抛出。
 * opts.{ port, probe, launch, warn } 仅供离线测试注入（注入时不做去重、不写真实日志）。
 * @returns {Promise<{ok:boolean, listening:boolean, spawned:boolean, pid:number|null, waiting?:boolean}>}
 */
export function ensureSidecarServer(opts = {}) {
  const injected = typeof opts.probe === 'function' || typeof opts.launch === 'function'
  if (!injected && sidecarLifecycle.inflight) return sidecarLifecycle.inflight
  const port = opts.port || sidecarPort()
  const probe = typeof opts.probe === 'function' ? opts.probe : () => probeSidecarPort(port)
  const launch = typeof opts.launch === 'function' ? opts.launch : () => launchSidecarServer(port)
  const warn = typeof opts.warn === 'function' ? opts.warn : (msg) => { sidecarLifecycle.warning = String(msg) }
  const run = Promise.resolve()
    .then(() => probe())
    .then((listening) => {
      if (listening) return { ok: true, listening: true, spawned: false, pid: null }
      if (!injected && sidecarLifecycle.ownedPid && pidAlive(sidecarLifecycle.ownedPid)) {
        return { ok: true, listening: false, spawned: false, waiting: true, pid: sidecarLifecycle.ownedPid }
      }
      let c = null
      try {
        c = launch()
      } catch (e) {
        const msg = `sense_server 子进程启动失败：${String((e && e.message) || e)}`
        warn(msg)
        if (!injected) bootLog(msg)
        return { ok: false, listening: false, spawned: false, pid: null }
      }
      if (!c) return { ok: false, listening: false, spawned: false, pid: null }
      return { ok: true, listening: false, spawned: true, pid: c.pid || null }
    })
    .catch((e) => {
      const msg = `sense sidecar 端口探测失败：${String((e && e.message) || e)}`
      warn(msg)
      if (!injected) bootLog(msg)
      return { ok: false, listening: false, spawned: false, pid: null }
    })
  if (!injected) {
    sidecarLifecycle.inflight = run
    run.then(() => { if (sidecarLifecycle.inflight === run) sidecarLifecycle.inflight = null })
  }
  return run
}

export function apply(ctx) {
  // ---- 工具总开关：默认开；关 → 逐个调 register() 返回的 disposer，真从工具表消失 ----
  const disposers = []
  let tools = []
  try { tools = buildTools() } catch { tools = [] }
  let enabled = true
  try { enabled = readToolsSwitch() } catch { enabled = true }
  const unmountTools = () => {
    while (disposers.length) {
      const d = disposers.pop()
      try { if (typeof d === 'function') d() } catch { /* ignore */ }
    }
    if (toolSwitchState.apply === applySwitch) toolSwitchState.registered = 0
  }
  const mountTools = () => {
    if (disposers.length) return
    for (const tool of tools) {
      try {
        const d = ctx.tools.register(tool)
        disposers.push(d)
      } catch { /* 单个注册失败不拖垮其余工具 */ }
    }
    toolSwitchState.registered = disposers.length
  }
  const applySwitch = (next) => {
    const want = next === true
    const before = disposers.length
    writeToolsSwitch(want) // 先持久化；写失败就抛错，内存与注册表保持原样
    if (want) mountTools(); else unmountTools()
    enabled = want
    toolSwitchState.enabled = want
    toolSwitchState.registered = disposers.length
    return { enabled: want, registered: disposers.length, total: tools.length, changed: before !== disposers.length }
  }
  toolSwitchState.total = tools.length
  toolSwitchState.enabled = enabled
  toolSwitchState.registered = 0
  toolSwitchState.apply = applySwitch
  ctx.effect(() => () => {
    unmountTools()
    if (toolSwitchState.apply === applySwitch) {
      toolSwitchState.apply = null
      toolSwitchState.registered = 0
      toolSwitchState.enabled = readToolsSwitch()
    }
  }, 'our-sense:tools-switch')
  if (enabled) mountTools()
  toolSwitchState.enabled = enabled
  toolSwitchState.registered = disposers.length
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
    () => webServer.register({ kind: 'prefix', path: PROXY_PREFIX, handler: senseProxyHandler, auth: 'required' }),
    'our-sense:route',
  )
  ctx.effect(
    () => webServer.register({ kind: 'prefix', path: EAR_PROXY_PREFIX, handler: earProxyHandler, auth: 'required' }),
    'our-sense:ear-route',
  )
  // sidecar 自动拉起：只在真实 DSH ctx（ctx.get 能拿到 webServer）下生效；
  // 只带 ctx.webServer 的 mock ctx（test_client_proxy / test_plugin）不会触发真实探测/拉起。
  // env OUR_SENSE_AUTOSTART=1 可显式打开（供测试/离线场景验证）。失败只记警告/日志，不阻塞插件加载、不影响 host。
  if ((viaGet || process.env.OUR_SENSE_AUTOSTART === '1') && typeof ctx.effect === 'function') {
    ctx.effect(() => {
      ensureSidecarServer().catch(() => {}) // 永不 reject；双保险
      // 不返回杀进程的 dispose：sidecar 是独立常驻服务（detached），热重载/DSH 重启不打断正在跑的任务；
      // 下一次插件加载会用端口探测复用已在监听的实例。
      return () => {}
    }, 'our-sense:sidecar-autostart')
  }
}
