// dsh-our-ear — Host 半
//
// 职责（契约见 ../docs/CONTRACT.md §2）：
//   1. 注册 11 个 Agent 工具：ear_analyze / ear_window / ear_frames / ear_ask / ear_fetch / ear_recent / ear_live_status / ear_system_status / ear_pipeline_status / ear_models_status / ear_release。
//      全部经 HTTP 调本地 sidecar（默认 127.0.0.1:18760，env EAR_PORT 可覆盖）；失败/超时返回中文可读文本，不抛错。
//   2. 给 Web 面板挂同源代理路由 /api/our-ear/*：浏览器 → 本插件（Host）→ sidecar。
//      浏览器直接打 18760 会跨域（sidecar 是否给 CORS 头不在契约里），所以面板只认同源 /api/our-ear/*。
//      /api/our-ear/file 用 node:http 流式透传（Range 原样转发，播放器 seek 依赖它）。
//   3. 插件本身不启动 sidecar（由用户/脚本运行 start-ear.cmd 启动）。

import path from 'node:path'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-our-ear'
export const inject = ['tools', 'webServer']

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_PORT = 18760
const NOT_STARTED_MSG = '侧耳 sidecar 未启动：见 docs/INSTALL.md 或运行 start-ear.cmd'
const AUTH_HINT = '侧耳 sidecar 需要鉴权（UNAUTHORIZED）：请重启 sidecar（运行 start-ear.cmd）以生成或刷新 .auth-token 后再试。'

const UPSTREAM_FORBIDDEN_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
  'content-encoding', 'set-cookie',
])

function envNumber(name, fallback) {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function sidecarPort() {
  const n = Number(process.env.EAR_PORT)
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT
}

function userHome() {
  const up = process.env.USERPROFILE
  if (up) return up
  try { return os.homedir() } catch { return '' }
}

function trimEnvValue(v) {
  if (v === undefined || v === null) return null
  const s = String(v).trim()
  return s ? s : null
}

/**
 * 与 sidecar/ear_paths.py 的 data_dir() 完全一致（每次现读 env，不缓存）：
 *   EAR_DATA_DIR → 显式 EAR_HOME 时 <EAR_HOME>\data（不再 fallback legacy）→
 *   legacy（PKG_ROOT 上两级存在 models\ 或 tools\our-ear\data）→ <userhome>\.dsh\our-ear\data。
 * env / pkgRoot / home 可注入（纯函数，便于测试）。
 */
export function resolveDataRoot(env, pkgRoot, home) {
  const e = env || {}
  const pkg = pkgRoot || PKG_ROOT
  const hm = home || userHome()
  const ed = trimEnvValue(e.EAR_DATA_DIR)
  if (ed) return path.resolve(ed)
  const eh = trimEnvValue(e.EAR_HOME)
  const earHome = eh ? path.resolve(eh) : path.join(hm, '.dsh', 'our-ear')
  if (eh) return path.join(earHome, 'data')
  const lr = path.resolve(pkg, '..', '..')
  let legacy = false
  try { legacy = fs.statSync(path.join(lr, 'models')).isDirectory() } catch { legacy = false }
  if (!legacy) {
    try { legacy = fs.statSync(path.join(lr, 'tools', 'our-ear', 'data')).isDirectory() } catch { legacy = false }
  }
  if (legacy) return path.join(lr, 'tools', 'our-ear', 'data')
  return path.join(earHome, 'data')
}

/** 当前 sidecar 数据目录（EAR_DATA_DIR → 显式 EAR_HOME/data → legacy → 默认 ~/.dsh/our-ear/data）。 */
export function dataRoot() {
  return resolveDataRoot(process.env, PKG_ROOT, userHome())
}

/** media 根：EAR_MEDIA_DIR 覆盖；否则 <dataRoot()>/media（与 sidecar 同一 data dir）。 */
export function resolveMediaRoot(env, pkgRoot, home) {
  const e = env || {}
  const v = trimEnvValue(e.EAR_MEDIA_DIR)
  if (v) return path.resolve(v)
  return path.join(resolveDataRoot(e, pkgRoot, home), 'media')
}

export function mediaRoot() {
  return resolveMediaRoot(process.env, PKG_ROOT, userHome())
}

/** 每次请求前现读 <data_dir>\\.auth-token（trim 换行）；文件不存在/读不到 → ''（不带头）。 */
export function readAuthToken() {
  try {
    return fs.readFileSync(path.join(dataRoot(), '.auth-token'), 'utf8').trim()
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// sidecar HTTP 客户端
// ---------------------------------------------------------------------------

/**
 * 调 sidecar 的 JSON 端点。永不抛错。
 * @returns {Promise<{ok:boolean,status:number,data:any,error?:string}>}
 */
async function callSidecar(endpoint, { method = 'GET', body, timeoutMs = 30000 } = {}) {
  const port = sidecarPort()
  const headers = { accept: 'application/json' }
  const token = readAuthToken()
  if (token) headers['X-Ear-Token'] = token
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
        ok: false, status: 0, data: null,
        error: `侧耳 sidecar 超时（${Math.round(timeoutMs / 1000)} 秒没有响应，127.0.0.1:${port}）。可以检查它是否卡住，或稍后重试。`,
      }
    }
    return { ok: false, status: 0, data: null, error: `${NOT_STARTED_MSG}（连不上 127.0.0.1:${port}）` }
  }
  let text = ''
  try { text = await resp.text() } catch { /* 忽略读体失败 */ }
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = null }
  if (resp.status === 401 || (data && typeof data === 'object' && data.code === 'UNAUTHORIZED')) {
    return { ok: false, status: resp.status || 401, data: (data && typeof data === 'object' && !Array.isArray(data)) ? data : null, error: AUTH_HINT }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: false, status: resp.status, data: null,
      error: `侧耳 sidecar 返回了非 JSON 响应（HTTP ${resp.status}）`,
    }
  }
  if (resp.ok && data.ok !== false) return { ok: true, status: resp.status, data }
  return {
    ok: false, status: resp.status, data,
    error: String(data.error || `侧耳 sidecar 返回错误（HTTP ${resp.status}）`),
  }
}

// ---------------------------------------------------------------------------
// 文本格式化（紧凑可读中文；tools 与测试共用）
// ---------------------------------------------------------------------------

function pad2(n) {
  return String(n).padStart(2, '0')
}

/** 秒 → "mm:ss.s"（负数/非数防御为 "?"）。 */
export function secToClock(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '?'
  const sign = n < 0 ? '-' : ''
  const a = Math.abs(n)
  const m = Math.floor(a / 60)
  const s = a - m * 60
  return `${sign}${pad2(m)}:${s.toFixed(1).padStart(4, '0')}`
}

function fmtNum(value, digits = 1) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  return n.toFixed(digits)
}

function numOrDash(value, digits, unit) {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'number') return fmtNum(value, digits) + unit
  return String(value)
}

function fmtSpeech(s) {
  const lang = s.lang ? ` · ${s.lang}` : ''
  const conf = s.conf === null || s.conf === undefined ? '' : ` · 置信 ${fmtNum(s.conf, 2)}`
  return `[${speakerTag(s.speaker)}] [${secToClock(s.t0)}–${secToClock(s.t1)}] ${String(s.text || '（无文本）')}${lang}${conf}`
}

/** 说话人标签：'A' → 'A'；'U' 或缺失 → '?'（M1 字段：speech[].speaker / speakers[].id）。 */
export function speakerTag(sp) {
  const v = sp === null || sp === undefined ? '' : String(sp).trim()
  if (!v || v.toUpperCase() === 'U') return '?'
  return v
}

/** 事件 top → [{label, pct}]；score 0..1 → 置信% 0..100（越界 clamp），非数字分数 → pct:null。 */
export function eventTop(ev) {
  const out = []
  for (const pair of asArray(ev && ev.top)) {
    if (!Array.isArray(pair) || !pair.length) continue
    const label = String(pair[0] === null || pair[0] === undefined ? '' : pair[0]).trim()
    if (!label) continue
    const score = pair.length > 1 ? Number(pair[1]) : NaN
    let pct = null
    if (Number.isFinite(score)) pct = Math.round(Math.max(0, Math.min(1, score)) * 100)
    out.push({ label, pct })
  }
  return out
}

/** 事件 top → "标签 82% · 标签2 12%"；空 → "（无标签）"。 */
export function eventTopText(ev) {
  const top = eventTop(ev)
  if (!top.length) return '（无标签）'
  return top.map((x) => x.label + (x.pct === null ? '' : ` ${x.pct}%`)).join(' · ')
}

// ---------------------------------------------------------------------------
// M2 · /ask 语义深听（成功/失败格式化）
//   成功：{ok:true, answer, backend, model, elapsed_s, disclaimer}
//   失败：{ok:false, code:'INSUFFICIENT_MEMORY|MODEL_NOT_CONFIGURED|TIMEOUT|...', error}
// ---------------------------------------------------------------------------

export const ASK_EMPTY_ANSWER = '（模型没有返回文本）'

export const ASK_FAILURE_HINTS = {
  INSUFFICIENT_MEMORY: '语义分析失败：内存不足（INSUFFICIENT_MEMORY）——按需加载模型需要更多可用内存；先释放一些内存（关掉吃内存的程序），或稍后重试。',
  MODEL_NOT_CONFIGURED: '语义层未启用：模型未配置（MODEL_NOT_CONFIGURED）。',
  TIMEOUT: '语义分析超时（TIMEOUT）：模型加载或推理超过时限；可以稍后重试，或换更短的窗口。',
  MODEL_LOAD_FAILED: '模型加载失败（MODEL_LOAD_FAILED）。',
  BACKEND_UNAVAILABLE: '推理后端不可用（BACKEND_UNAVAILABLE）——检查 Vulkan/CPU 后端是否可用。',
  INFERENCE_FAILED: '推理失败（INFERENCE_FAILED）。',
  LLM_FAILED: '模型推理失败（LLM_FAILED）——可稍后重试。',
  MEMORY_PROBE_FAILED: '语义分析失败：读不到可用内存（MEMORY_PROBE_FAILED）——无法决定走 Vulkan 还是 CPU。',
  WINDOW_TOO_SHORT: '窗口太短（WINDOW_TOO_SHORT）——换一个更长的窗口再试。',
  AUDIO_CUT_FAILED: '音频切片失败（AUDIO_CUT_FAILED）——ffmpeg 没能切出这段音频。',
  QUESTION_TOO_LONG: '问题太长（QUESTION_TOO_LONG）——缩短问题再试。',
  MEDIA_NOT_FOUND: '媒体文件缺失（MEDIA_NOT_FOUND）——先重新分析这个文件。',
  PLUGIN_DISABLED: '语义分析失败：侧耳总开关已关闭（PLUGIN_DISABLED）——到后台设置打开总开关后再试。',
  BUDGET_EXCEEDED: '超出你设置的内存预算：到后台设置 → 资源限制里调大',
}

/** /ask 成功返回 → 可读中文文本（含 backend、模型、耗时、免责声明「模型推断·不可当字轨」）。 */
export function formatAskText(d, t0, t1) {
  const data = d || {}
  const raw = data.answer === null || data.answer === undefined ? '' : String(data.answer).trim()
  const answer = raw || ASK_EMPTY_ANSWER
  const meta = []
  if (data.backend) meta.push(`backend：${data.backend}`)
  if (data.model) meta.push(`模型：${data.model}`)
  const hasElapsed = data.elapsed_s !== null && data.elapsed_s !== undefined && data.elapsed_s !== ''
  const elapsed = Number(data.elapsed_s)
  if (hasElapsed && Number.isFinite(elapsed)) meta.push(`耗时：${elapsed.toFixed(2)}s`)
  const lines = []
  lines.push(`语义回答（窗口 ${secToClock(t0)}–${secToClock(t1)}）：`)
  lines.push(answer)
  lines.push('')
  if (meta.length) lines.push(meta.join(' · '))
  const sidecarDisclaimer = data.disclaimer ? `；sidecar: ${data.disclaimer}` : ''
  lines.push(`免责声明：模型推断·不可当字轨（模型推断，可能不准${sidecarDisclaimer}）`)
  return lines.join('\n')
}

/** /ask 失败返回（或传输超时/连不上）→ 中文可读提示；已知 code 用映射，未知 code 带原码与 sidecar 原文。 */
export function formatAskFailure(d, fallbackError) {
  const data = d && typeof d === 'object' ? d : {}
  const code = typeof data.code === 'string' ? data.code.trim() : ''
  const why = String(data.error || fallbackError || '').trim()
  if (code && ASK_FAILURE_HINTS[code]) {
    return why ? `${ASK_FAILURE_HINTS[code]}\n（sidecar：${why}）` : ASK_FAILURE_HINTS[code]
  }
  if (code) return `语义分析失败（${code}）：${why || '未知错误'}`
  if (/超时|timed out|timeout/i.test(why)) return `语义分析超时（TIMEOUT）：${why}`
  return `语义分析失败：${why || '未知错误'}`
}

// ---------------------------------------------------------------------------
// M3 · /fetch 互联网视频入口 + /live 实时听状态
// ---------------------------------------------------------------------------

export const FETCH_FAILURE_HINTS = {
  DOWNLOAD_FAILED: '抓取失败：下载失败（DOWNLOAD_FAILED）——yt-dlp / 直接下载没能拿到这个链接，或平台不支持。',
  DOWNLOAD_TIMEOUT: '抓取失败：下载超时（DOWNLOAD_TIMEOUT）——下载超过时限，可稍后重试或换直链。',
  TIMEOUT: '抓取失败：超时（TIMEOUT）——下载或分析超过时限。',
  INVALID_URL: '抓取失败：链接无效（INVALID_URL）——只接受 http:// 或 https:// 链接。',
  UNSUPPORTED_URL: '抓取失败：不支持的链接（UNSUPPORTED_URL）——既不是 yt-dlp 能解的平台，也不是直链媒体。',
  ANALYZE_FAILED: '抓取失败：分析失败（ANALYZE_FAILED）——下载成功了，但转写/分析管线失败。',
  PLUGIN_DISABLED: '抓取失败：侧耳总开关已关闭（PLUGIN_DISABLED）——到后台设置打开总开关后再试。',
}

/** /fetch 失败返回（或传输错误）→ 中文可读提示。 */
export function formatFetchFailure(d, fallbackError) {
  const data = d && typeof d === 'object' ? d : {}
  const code = typeof data.code === 'string' ? data.code.trim() : ''
  const why = String(data.error || fallbackError || '').trim()
  if (code && FETCH_FAILURE_HINTS[code]) {
    return why ? `${FETCH_FAILURE_HINTS[code]}\n（sidecar：${why}）` : FETCH_FAILURE_HINTS[code]
  }
  if (code) return `抓取失败（${code}）：${why || '未知错误'}`
  return `抓取失败：${why || '未知错误'}`
}

/** GET /live → 紧凑中文摘要（active / 来源 / elapsed / 电平 / partial / 最近 3 句）。 */
export function formatLiveText(d) {
  const data = d || {}
  const active = data.active === true
  const srcLabel = data.source === 'mic' ? '麦克风' : data.source === 'loopback' ? '系统回环' : (data.source ? String(data.source) : null)
  const lines = []
  lines.push(`实时听：${active ? '进行中' : '未开始'}${srcLabel ? ` · 来源：${srcLabel}` : ''}`)
  const meta = []
  const elapsed = Number(data.elapsed_s)
  if (data.elapsed_s !== null && data.elapsed_s !== undefined && data.elapsed_s !== '' && Number.isFinite(elapsed)) {
    meta.push(`已持续 ${elapsed.toFixed(1)}s`)
  }
  const hasLevel = data.level_db !== null && data.level_db !== undefined && data.level_db !== ''
  if (hasLevel && Number.isFinite(Number(data.level_db))) meta.push(`电平 ${Number(data.level_db).toFixed(1)} dB`)
  if (meta.length) lines.push(meta.join(' · '))
  if (data.partial) lines.push(`在途（未断句）：${String(data.partial)}`)
  const segs = asArray(data.segments)
  if (segs.length) {
    lines.push(`最近 ${Math.min(segs.length, 3)} 句（共 ${segs.length} 段）：`)
    for (const s of segs.slice(-3)) lines.push(`  [${secToClock(s.t0)}–${secToClock(s.t1)}] ${String(s.text || '（无文本）')}`)
  } else {
    lines.push('还没有识别出句子。')
  }
  return lines.join('\n')
}

function fmtAcoustic(a) {
  const parts = [
    `RMS ${numOrDash(a.rms_db, 1, ' dB')}`,
    `峰值 ${numOrDash(a.peak_db, 1, ' dB')}`,
    `F0 ${numOrDash(a.f0_hz, 1, ' Hz')}`,
    `F0 斜率 ${numOrDash(a.f0_slope, 2, '')}`,
    `语速 ${numOrDash(a.speech_rate, 1, ' 字/秒')}`,
    `前停顿 ${numOrDash(a.pause_before, 2, ' 秒')}`,
  ]
  return `[${secToClock(a.t0)}–${secToClock(a.t1)}] ${parts.join(' · ')}`
}

function asArray(v) {
  return Array.isArray(v) ? v : []
}

function joinList(items) {
  if (!items.length) return '（无）'
  return `\n${items.map((x) => `  ${x}`).join('\n')}`
}

/** /window 返回 → 可读文本。speakers/events/semantic 有数据就列；没有就写明未检测到/未启用。 */
export function formatWindowText(id, win) {
  const w = win || {}
  const range = w.window || {}
  const lines = []
  lines.push(`侧耳 · 窗口 ${id} [${secToClock(range.t0)}–${secToClock(range.t1)}]`)
  const speech = asArray(w.speech)
  lines.push(`语音（${speech.length} 句）：${joinList(speech.map(fmtSpeech))}`)
  const acoustics = asArray(w.acoustics)
  lines.push(`声学实测（${acoustics.length} 条）：${joinList(acoustics.map(fmtAcoustic))}`)
  const anchors = asArray(w.anchors)
  lines.push(`锚点帧（${anchors.length} 张）：${joinList(anchors.map((a) => `t=${fmtNum(a.t, 2)}s → ${a.file || ''}`))}`)
  const speakers = asArray(w.speakers)
  lines.push(speakers.length
    ? `说话人（${speakers.length}）：${joinList(speakers.map((x) => `[${speakerTag(x && x.id)}] ${secToClock(x && x.t0)}–${secToClock(x && x.t1)}`))}`
    : '说话人：未检测到说话人（轻轨模型可能未启用）')
  const events = asArray(w.events)
  lines.push(events.length
    ? `事件（${events.length}）：${joinList(events.map((x) => `[${secToClock(x && x.t0)}–${secToClock(x && x.t1)}] ${eventTopText(x)}`))}`
    : '事件：未检测到事件（轻轨模型可能未启用）')
  const semantic = asArray(w.semantic)
  lines.push(semantic.length ? `语义推断（${semantic.length} 条）：${joinList(semantic.map((x) => JSON.stringify(x)))}` : '语义推断：语义层未启用')
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// M4 · /system 系统开销 + /pipeline 处理阶段
// ---------------------------------------------------------------------------

export const PIPE_OP_LABELS = { analyze: '分析', ask: '语义深听', fetch: '抓取链接', live: '实时听' }
export const PIPE_STATE_SYMBOLS = { running: '●', done: '✓', pending: '○', error: '✕', skipped: '–' }

function num1Text(v) {
  if (v === null || v === undefined || v === '') return '—'
  const n = Number(v)
  return Number.isFinite(n) ? n.toFixed(1) : '—'
}

function gbText(v) {
  if (v === null || v === undefined || v === '') return '—'
  const n = Number(v)
  return Number.isFinite(n) ? n.toFixed(1) : '—'
}

function pctText(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? `${n.toFixed(1)}%` : null
}

/** GET /system → 紧凑中文摘要（CPU/GPU/内存/硬盘 + IO；不可用字段如实标不可用）。 */
export function formatSystemText(d) {
  const s = d || {}
  const cpu = s.cpu || {}
  const gpu = s.gpu || {}
  const mem = s.memory || {}
  const disk = s.disk || {}
  const lines = ['系统开销（实时）：']
  const cpuPct = pctText(cpu.percent)
  const cores = cpu.cores === null || cpu.cores === undefined || cpu.cores === '' ? NaN : Number(cpu.cores)
  const coresText = Number.isFinite(cores) ? `${cores} 核` : '核数未知'
  lines.push(`  CPU：${cpuPct === null ? '不可用' : cpuPct} · ${coresText}${cpu.source ? `（${cpu.source}）` : ''}`)
  const gpuPct = pctText(gpu.percent)
  if (gpuPct === null) {
    const why = gpu.note || gpu.source || 'unavailable'
    lines.push(`  GPU：不可用（${why}）`)
  } else {
    const gpuTail = gpu.adapter ? String(gpu.adapter) : '—'
    lines.push(`  GPU：${gpuPct} · ${gpuTail}${gpu.source ? `（${gpu.source}）` : ''}`)
  }
  const memPct = pctText(mem.percent)
  lines.push(`  内存：已用 ${gbText(mem.used_gb)} / ${gbText(mem.total_gb)} GB${memPct ? `（${memPct}）` : '（不可用）'}`)
  const vols = asArray(disk.volumes)
  const volText = vols.length
    ? vols.map((v) => `${v.drive || '?'} ${gbText(v.used_gb)}/${gbText(v.total_gb)} GB${pctText(v.percent) ? `（${pctText(v.percent)}）` : ''}`).join(' · ')
    : '（无卷数据）'
  lines.push(`  硬盘：${volText}`)
  const ioText = pctText(disk.io_percent)
  lines.push(`  硬盘 IO：${ioText === null ? '不可用' : ioText}${disk.source ? `（${disk.source}）` : ''}`)
  return lines.join('\n')
}

/** GET /pipeline → 紧凑中文摘要（活跃任务 / 空闲 + 上一次 / 无任务）。 */
export function formatPipelineText(d) {
  const data = d || {}
  const active = data.active === true
  const opLabel = (op) => (op && PIPE_OP_LABELS[op]) ? PIPE_OP_LABELS[op] : (op ? String(op) : '—')
  const who = () => {
    const bits = []
    if (data.media_id) bits.push(String(data.media_id))
    if (data.src) bits.push(`（${data.src}）`)
    return bits.join('')
  }
  const pct = (v) => {
    const t = pctText(v)
    return t === null ? '—' : t
  }
  const stageLines = () => asArray(data.stages).map((st) => {
    const s = st || {}
    const sym = PIPE_STATE_SYMBOLS[s.state] || '○'
    const bits = [`${sym} ${String(s.label || s.key || '?')}`]
    if (s.model) bits.push(`模型 ${String(s.model)}`)
    const ms = s.elapsed_ms === null || s.elapsed_ms === undefined || s.elapsed_ms === '' ? NaN : Number(s.elapsed_ms)
    if (Number.isFinite(ms)) bits.push(`${Math.round(ms)} ms`)
    if (s.detail) bits.push(String(s.detail))
    return `  ${bits.join(' · ')}`
  })
  const lines = []
  if (active) {
    lines.push('处理阶段：进行中')
    lines.push(`操作：${opLabel(data.op)} · ${who() || '—'} · 已耗时 ${num1Text(data.elapsed_s)}s`)
    lines.push(`总进度：${pct(data.percent)}（阶段级）`)
    if (data.error) lines.push(`错误：${String(data.error)}`)
    const sl = stageLines()
    lines.push(`阶段（${asArray(data.stages).length}）：`)
    if (sl.length) lines.push(...sl)
    else lines.push('  暂无阶段信息')
    return lines.join('\n')
  }
  lines.push('处理阶段：空闲')
  const hasLast = data.op || asArray(data.stages).length > 0 || data.error
  if (!hasLast) {
    lines.push('当前没有处理任务。')
    return lines.join('\n')
  }
  lines.push(`上一次：${opLabel(data.op)} · ${who() || '—'} · 进度 ${pct(data.percent)}`)
  const el = num1Text(data.elapsed_s)
  if (el !== '—') lines.push(`已耗时 ${el}s`)
  const faRaw = data.finished_at === null || data.finished_at === undefined || data.finished_at === '' ? NaN : Number(data.finished_at)
  const fa = Number.isFinite(faRaw) ? (faRaw < 1e12 ? faRaw * 1000 : faRaw) : NaN
  if (Number.isFinite(fa)) lines.push(`完成于 ${new Date(fa).toISOString()}`)
  if (data.error) lines.push(`错误：${String(data.error)}`)
  const sl = stageLines()
  if (sl.length) {
    lines.push(`阶段（${asArray(data.stages).length}）：`)
    lines.push(...sl)
  }
  return lines.join('\n')
}

/** /analyze 返回 → 摘要文本。 */
export function formatAnalyzeText(data) {
  const tl = (data && data.timeline) || {}
  const media = (data && data.media) || tl.media || {}
  const speech = asArray(tl.speech)
  const anchors = asArray(tl.anchors)
  const frames = asArray(data && data.frames)
  const anchorCount = Math.max(anchors.length, frames.length)
  const notes = asArray(tl.notes)
  const id = (data && data.id) || media.id || '?'
  const kind = media.kind || (media.has_video ? 'video' : 'audio')
  const dur = secToClock(media.duration)
  const fps = media.fps === null || media.fps === undefined ? '' : ` · fps ${fmtNum(media.fps, 2)}`
  const lines = []
  lines.push(`已分析：${media.source_name || media.source_path || '（未知文件）'}`)
  lines.push(`id：${id}`)
  if (data && data.source_url) lines.push(`来源链接：${data.source_url}`)
  lines.push(`${kind} · 时长 ${dur} · 语音 ${speech.length} 句 · 锚点帧 ${anchorCount} 张${fps}`)
  const head = speech.slice(0, 3)
  if (head.length) {
    lines.push(`转写摘录（前 ${head.length} 句，共 ${speech.length} 句）：`)
    for (const s of head) lines.push(`  ${fmtSpeech(s)}`)
  } else {
    lines.push('转写：没有识别到语音。')
  }
  if (notes.length) lines.push(`notes：${notes.join('；')}`)
  lines.push(`接着看：ear_window(id="${id}", t0=…, t1=…)；ear_frames(id="${id}", t=…)`)
  return lines.join('\n')
}

function summarizeModels(data) {
  const models = asArray(data && data.models)
  if (!models.length) return '侧耳模型状态：sidecar 没有列出任何模型。'
  const lines = ['侧耳模型状态：']
  for (const m of models) {
    const note = m.note ? `（${m.note}）` : ''
    lines.push(`  · ${m.id || '?'} — ${m.state || '?'} · ${m.backend || '—'}${note}`)
  }
  return lines.join('\n')
}

/** 把 sidecar 给的相对帧路径拼成绝对路径；只在 media/<id>/ 目录内。 */
export function resolveFramePath(id, file) {
  const safeId = String(id || '')
  if (!/^[A-Za-z0-9_.-]+$/.test(safeId) || safeId === '.' || safeId === '..') return null
  const idDir = path.resolve(mediaRoot(), safeId)
  const rel = String(file || '').replace(/[\\/]+/g, path.sep)
  const full = path.resolve(idDir, rel)
  if (!full.startsWith(idDir + path.sep)) return null
  return full
}

function toNumber(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function validateId(id) {
  if (typeof id !== 'string' || !id.trim()) return '缺少参数 id（ear_analyze 返回的媒体 id）'
  return null
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

function outputWrap(name) {
  return {
    schema: { type: 'object' },
    render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
  }
}

function guarded(name, fn) {
  return async (rawArgs) => {
    try {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
      return await fn(args)
    } catch (e) {
      return { ok: false, text: `侧耳工具（${name}）出错：${String((e && e.message) || e)}` }
    }
  }
}

function buildTools() {
  const analyze = {
    name: 'ear_analyze',
    description: '让「侧耳」分析一个本地音频或视频文件：转写带时间戳的语音、声学简表、锚点帧，返回媒体 id 与摘要。分析可能较慢；拿到 id 后用 ear_window / ear_frames / ear_ask 细看。需要本机 sidecar 已启动（tools\\our-ear\\start-ear.cmd）。',
    parameters: {
      type: 'object',
      properties: {
        src: { type: 'string', description: '音频或视频文件的绝对路径（ffmpeg 能解的格式）' },
        deep: { type: 'boolean', description: '是否请求深度分析（sidecar 可忽略；默认 false）' },
      },
      required: ['src'],
      additionalProperties: false,
    },
    execute: guarded('ear_analyze', async (args) => {
      const src = typeof args.src === 'string' ? args.src.trim() : ''
      if (!src) return { ok: false, text: 'ear_analyze 需要一个非空的 src（本地音频/视频的绝对路径）。' }
      const body = args.deep === true ? { src, deep: true } : { src }
      const r = await callSidecar('/analyze', {
        method: 'POST', body, timeoutMs: envNumber('EAR_ANALYZE_TIMEOUT_MS', 300000),
      })
      if (!r.ok) {
        const code = r.data && r.data.code
        if (code === 'PLUGIN_DISABLED') {
          return { ok: false, text: '分析失败：侧耳总开关已关闭（PLUGIN_DISABLED）——到后台设置打开总开关后再试。' }
        }
        return { ok: false, text: `分析失败：${r.error}` }
      }
      return { ok: true, text: formatAnalyzeText(r.data) }
    }),
    output: outputWrap('ear_analyze'),
  }

  const windowTool = {
    name: 'ear_window',
    description: '按时间段查看某次分析的结果：窗口内的转写句（带说话人标签）、声学实测（RMS/峰值/基频/语速/停顿）、锚点帧、说话人分段、事件（标签+置信度）；语义推断未启用。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'ear_analyze 返回的媒体 id（如 m-YYYYMMDD-HHMMSS-xxxx）' },
        t0: { type: 'number', description: '窗口起点（秒）' },
        t1: { type: 'number', description: '窗口终点（秒，≥ t0）' },
      },
      required: ['id', 't0', 't1'],
      additionalProperties: false,
    },
    execute: guarded('ear_window', async (args) => {
      const idErr = validateId(args.id)
      if (idErr) return { ok: false, text: `ear_window 参数不对：${idErr}` }
      const t0 = toNumber(args.t0)
      const t1 = toNumber(args.t1)
      if (t0 === null || t1 === null) return { ok: false, text: 'ear_window 需要数字型的 t0 和 t1（单位：秒）。' }
      if (t1 < t0) return { ok: false, text: `ear_window 的区间不对：t1（${t1}）必须 ≥ t0（${t0}）。` }
      const r = await callSidecar('/window', { method: 'POST', body: { id: args.id, t0, t1 }, timeoutMs: 30000 })
      if (!r.ok) return { ok: false, text: `读取窗口失败：${r.error}` }
      return { ok: true, text: formatWindowText(args.id, r.data) }
    }),
    output: outputWrap('ear_window'),
  }

  const frames = {
    name: 'ear_frames',
    description: '按时间点从视频里抽帧（需要视频；sidecar 返回帧文件相对路径），返回 JPEG 的本地绝对路径，可直接用 read_image 查看。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'ear_analyze 返回的媒体 id' },
        t: { type: 'number', description: '时间点（秒）' },
        k: { type: 'integer', minimum: 1, maximum: 6, description: '抽几张（默认 1）' },
      },
      required: ['id', 't'],
      additionalProperties: false,
    },
    execute: guarded('ear_frames', async (args) => {
      const idErr = validateId(args.id)
      if (idErr) return { ok: false, text: `ear_frames 参数不对：${idErr}` }
      const t = toNumber(args.t)
      if (t === null) return { ok: false, text: 'ear_frames 需要数字型的 t（单位：秒）。' }
      const k = Number.isInteger(args.k) && args.k >= 1 ? Math.min(args.k, 6) : 1
      const r = await callSidecar('/frames', { method: 'POST', body: { id: args.id, t, k }, timeoutMs: 120000 })
      if (!r.ok) return { ok: false, text: `抽帧失败：${r.error}` }
      const list = asArray(r.data.frames)
      if (!list.length) {
        return { ok: true, text: `没有抽到帧（id：${args.id}，t=${t}s）。音频没有画面，或这个时间点超出视频时长。` }
      }
      const lines = [`已抽帧（id：${args.id}，t=${fmtNum(t, 2)}s，共 ${list.length} 张）：`]
      let usable = 0
      for (const f of list) {
        const full = resolveFramePath(args.id, f.file)
        if (full) {
          usable += 1
          lines.push(`  t=${fmtNum(f.t, 2)}s → ${full}`)
        } else {
          lines.push(`  t=${fmtNum(f.t, 2)}s → （sidecar 返回的路径不安全或缺失：${String(f.file)}）`)
        }
      }
      if (usable) lines.push('可以直接用 read_image 看上面的绝对路径。')
      return { ok: usable > 0, text: lines.join('\n') }
    }),
    output: outputWrap('ear_frames'),
  }

  const ask = {
    name: 'ear_ask',
    description: '针对某次分析的某个时间窗口做语义深听（如「深听这 10 秒」）：按需加载本地 MiDashengLM 0.6B（Vulkan/CPU），返回模型对窗口音频的文本描述。结果属模型推断，可能不准，不可当字轨。失败时按错误码（内存不足 / 模型未配置 / 超时 等）给出提示。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'ear_analyze 返回的媒体 id' },
        t0: { type: 'number', description: '窗口起点（秒）' },
        t1: { type: 'number', description: '窗口终点（秒）' },
        question: { type: 'string', description: '想就该窗口问的问题' },
      },
      required: ['id', 't0', 't1', 'question'],
      additionalProperties: false,
    },
    execute: guarded('ear_ask', async (args) => {
      const idErr = validateId(args.id)
      if (idErr) return { ok: false, text: `ear_ask 参数不对：${idErr}` }
      const t0 = toNumber(args.t0)
      const t1 = toNumber(args.t1)
      if (t0 === null || t1 === null || t1 < t0) return { ok: false, text: 'ear_ask 需要数字型 t0、t1，且 t1 ≥ t0。' }
      const question = typeof args.question === 'string' ? args.question.trim() : ''
      if (!question) return { ok: false, text: 'ear_ask 需要一个非空的 question。' }
      const r = await callSidecar('/ask', {
        method: 'POST', body: { id: args.id, t0, t1, question }, timeoutMs: envNumber('EAR_ASK_TIMEOUT_MS', 120000),
      })
      const d = r.data || {}
      if (d.ok === true) return { ok: true, text: formatAskText(d, t0, t1) }
      if (r.status > 0 && r.data) return { ok: false, text: formatAskFailure(d) }
      return { ok: false, text: formatAskFailure(null, r.error) }
    }),
    output: outputWrap('ear_ask'),
  }

  const fetchTool = {
    name: 'ear_fetch',
    description: '抓取一个互联网视频/音频链接并分析：转发 POST /fetch——先下载到本地（yt-dlp 或直接媒体 URL，不存 Cookie、不登录），再走与 ear_analyze 相同的分析管线（转写/声学/锚点帧）。返回同 ear_analyze 的摘要文本 + 来源链接。下载+转写可能较慢（超时 300s，EAR_FETCH_TIMEOUT_MS 可覆盖）。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http:// 或 https:// 开头的视频/音频链接' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    execute: guarded('ear_fetch', async (args) => {
      const url = typeof args.url === 'string' ? args.url.trim() : ''
      if (!url) return { ok: false, text: 'ear_fetch 需要一个非空的 url（http:// 或 https:// 链接）。' }
      if (!/^https?:\/\//i.test(url)) return { ok: false, text: 'ear_fetch 只接受 http:// 或 https:// 开头的链接。' }
      const r = await callSidecar('/fetch', {
        method: 'POST', body: { url }, timeoutMs: envNumber('EAR_FETCH_TIMEOUT_MS', 300000),
      })
      if (!r.ok) {
        if (r.status > 0 && r.data) return { ok: false, text: formatFetchFailure(r.data) }
        return { ok: false, text: formatFetchFailure(null, r.error) }
      }
      return { ok: true, text: formatAnalyzeText(r.data) }
    }),
    output: outputWrap('ear_fetch'),
  }

  const recent = {
    name: 'ear_recent',
    description: '列出「侧耳」最近分析过的媒体（用户在面板丢的、或我调 ear_analyze / ear_fetch 的都算）：时间、id、文件名、类型、时长。拿到 id 后用 ear_window / ear_frames 细看，或 ear_ask 深听。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多列几条（默认 10）' },
      },
      additionalProperties: false,
    },
    execute: guarded('ear_recent', async (args) => {
      const r = await callSidecar('/media', { method: 'GET', timeoutMs: 10000 })
      if (!r.ok) return { ok: false, text: `读取最近分析列表失败：${r.error}` }
      const items = asArray(r.data && r.data.items)
      const lim = Math.min(50, Math.max(1, Number(args.limit) || 10))
      const list = items.slice(0, lim)
      if (!list.length) return { ok: true, text: '还没有分析记录。' }
      const lines = [`最近的侧耳分析（${list.length} 条）：`]
      list.forEach((it, i) => {
        const dur = typeof it.duration === 'number' ? `${it.duration.toFixed(2)}s` : '—'
        lines.push(`${i + 1}. ${it.created || '—'} · ${it.source_name || '—'} · ${it.kind || '—'} · ${dur}`)
        lines.push(`   id：${it.id}`)
      })
      return { ok: true, text: lines.join('\n') }
    }),
    output: outputWrap('ear_recent'),
  }

  const liveStatus = {
    name: 'ear_live_status',
    description: '查看「侧耳」实时听的当前状态（只读，不会启动或停止）：是否在听、来源（mic/loopback）、已持续秒数、电平 dB（有则显示）、在途文本与最近 3 句。实时听只能由用户在面板点「开始听」开启。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    execute: guarded('ear_live_status', async () => {
      const r = await callSidecar('/live', { method: 'GET', timeoutMs: 15000 })
      if (!r.ok) return { ok: false, text: `读取实时听状态失败：${r.error}` }
      return { ok: true, text: formatLiveText(r.data) }
    }),
    output: outputWrap('ear_live_status'),
  }

  const systemStatus = {
    name: 'ear_system_status',
    description: '查看「侧耳」所在机器的系统开销快照（只读，来自 GET /system，服务端 1s 缓存）：CPU 负载/核数、GPU 负载/适配器、内存已用/总量/百分比、各硬盘卷容量与硬盘 IO%；不可用字段如实标「不可用」。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    execute: guarded('ear_system_status', async () => {
      const r = await callSidecar('/system', { method: 'GET', timeoutMs: 5000 })
      if (!r.ok) return { ok: false, text: `读取系统开销失败：${r.error}` }
      return { ok: true, text: formatSystemText(r.data) }
    }),
    output: outputWrap('ear_system_status'),
  }

  const pipelineStatus = {
    name: 'ear_pipeline_status',
    description: '查看「侧耳」当前处理阶段（只读，来自 GET /pipeline）：是否有任务在跑、操作名（analyze/ask/fetch/live）、媒体 id/名称、已耗时、阶段级进度%、各阶段状态（● running / ✓ done / ○ pending / ✕ error / – skipped）、模型与耗时/detail；空闲时显示上一次结果（若 sidecar 保留）。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    execute: guarded('ear_pipeline_status', async () => {
      const r = await callSidecar('/pipeline', { method: 'GET', timeoutMs: 5000 })
      if (!r.ok) return { ok: false, text: `读取处理阶段失败：${r.error}` }
      return { ok: true, text: formatPipelineText(r.data) }
    }),
    output: outputWrap('ear_pipeline_status'),
  }

  const models = {
    name: 'ear_models_status',
    description: '查看「侧耳」本机 sidecar 的模型状态（dsp / asr / audio-llm 各自的 state、backend、note）。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    execute: guarded('ear_models_status', async () => {
      const r = await callSidecar('/models', { method: 'GET', timeoutMs: 15000 })
      if (!r.ok) return { ok: false, text: `读取模型状态失败：${r.error}` }
      return { ok: true, text: summarizeModels(r.data) }
    }),
    output: outputWrap('ear_models_status'),
  }

  const release = {
    name: 'ear_release',
    description: '释放「侧耳」sidecar 里加载的模型（可指定模型 id，如 audio-llm；省略则释放全部）。没有可释放的模型时也是无害空操作。',
    parameters: {
      type: 'object',
      properties: {
        model: { type: 'string', description: '要释放的模型 id（如 audio-llm）；省略 = 全部可释放的' },
      },
      additionalProperties: false,
    },
    execute: guarded('ear_release', async (args) => {
      const body = {}
      if (typeof args.model === 'string' && args.model.trim()) body.model = args.model.trim()
      const r = await callSidecar('/release', { method: 'POST', body, timeoutMs: 30000 })
      if (!r.ok) return { ok: false, text: `释放模型失败：${r.error}` }
      const released = asArray(r.data.released)
      if (!released.length) return { ok: true, text: '没有可释放的模型（无害空操作）。' }
      return { ok: true, text: `已释放：${released.join('、')}（无害空操作）` }
    }),
    output: outputWrap('ear_release'),
  }

  return [analyze, windowTool, frames, ask, fetchTool, recent, liveStatus, systemStatus, pipelineStatus, models, release]
}

// ---------------------------------------------------------------------------
// 同源校验（规则同 dsh-xu-core/lib/shared/http-origin.js；这里自带一份，包不跨目录依赖）
//   Host 必须是 loopback 字面量且带端口；Origin 存在时必须同 host（或 DSH Desktop 的 dsh-app://app）。
//   读：允许无 Origin（同源 GET 常不带）；写：无 Origin 只放行带 Desktop 私有会话 cookie 的代理请求。
// ---------------------------------------------------------------------------

const DESKTOP_SESSION_COOKIE = 'dsh-desktop-session'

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

function originSameHost(req, host, origin) {
  if (origin === 'dsh-app://app') return true
  try {
    const u = new URL(origin)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    return String(u.host || '').toLowerCase() === host
  } catch {
    return false
  }
}

function sameOriginStrict(req, { allowMissingOrigin }) {
  try {
    const host = String((req && req.headers && req.headers.host) || '').trim().toLowerCase()
    if (!loopbackHostOk(host)) return false
    const origin = req && req.headers ? req.headers.origin : undefined
    if (origin === undefined || origin === null || origin === '') return !!allowMissingOrigin || hasDesktopSessionCookie(req)
    return originSameHost(req, host, String(origin))
  } catch {
    return false
  }
}

export function readAllowed(req) {
  return sameOriginStrict(req, { allowMissingOrigin: true })
}

export function mutationAllowed(req) {
  return sameOriginStrict(req, { allowMissingOrigin: false })
}

function methodOf(req) {
  return String((req && req.method) || '').toUpperCase()
}

// ---------------------------------------------------------------------------
// Web 路由（同源代理）
// ---------------------------------------------------------------------------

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

async function proxyJson(req, res, route) {
  if (methodOf(req) !== route.method) {
    res.setHeader('allow', route.method)
    sendJson(res, 405, { ok: false, error: `method not allowed（只允许 ${route.method}）` })
    return
  }
  const allowed = route.method === 'GET' ? readAllowed(req) : mutationAllowed(req)
  if (!allowed) {
    sendJson(res, 403, { ok: false, error: 'cross-origin rejected（只接受同源请求）' })
    return
  }
  let body
  if (route.method === 'POST') {
    let raw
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
  const r = await callSidecar(route.upstream, {
    method: route.method, body, timeoutMs: route.timeoutMs ? route.timeoutMs() : 30000,
  })
  if (r.status > 0 && r.data) {
    // sidecar 的 JSON 响应原样透传（含 200+ok:false 的占位返回，如 /ask 的 M0 stub、4xx/5xx 错误体）；
    // 超时/连不上时 status=0 → 走下面 502/504。
    const code = r.ok ? 200 : (r.status >= 400 ? r.status : 200)
    sendJson(res, code, r.data)
    return
  }
  const code = /超时/.test(r.error || '') ? 504 : 502
  sendJson(res, code, { ok: false, error: r.error || 'sidecar 没有响应' })
}

const FILE_PARAMS = new Set(['id', 'name', 't'])

function proxyFile(req, res) {
  const m = methodOf(req)
  if (m !== 'GET' && m !== 'HEAD') {
    res.setHeader('allow', 'GET, HEAD')
    sendJson(res, 405, { ok: false, error: 'method not allowed（只允许 GET/HEAD）' })
    return
  }
  if (!readAllowed(req)) {
    sendJson(res, 403, { ok: false, error: 'cross-origin rejected（只接受同源请求）' })
    return
  }
  let parsed
  try {
    parsed = new URL(req.url || '/', 'http://127.0.0.1')
  } catch {
    sendJson(res, 400, { ok: false, error: 'bad url' })
    return
  }
  const qs = new URLSearchParams()
  for (const key of FILE_PARAMS) {
    const v = parsed.searchParams.get(key)
    if (v !== null && v !== '') qs.set(key, v)
  }
  const upstreamPath = `/file?${qs.toString()}`
  const headers = {}
  if (req.headers.range) headers.range = String(req.headers.range)
  if (req.headers['if-range']) headers['if-range'] = String(req.headers['if-range'])
  headers.accept = '*/*'
  const fileToken = readAuthToken()
  if (fileToken) headers['X-Ear-Token'] = fileToken
  const upReq = http.request(
    { host: '127.0.0.1', port: sidecarPort(), path: upstreamPath, method: m, headers },
    (up) => {
      if (res.headersSent) { up.resume(); return }
      const status = up.statusCode || 502
      const out = {}
      for (const [k, v] of Object.entries(up.headers)) {
        if (v === undefined) continue
        if (UPSTREAM_FORBIDDEN_HEADERS.has(k.toLowerCase())) continue
        out[k] = v
      }
      out['cache-control'] = 'no-store'
      res.writeHead(status, out)
      if (m === 'HEAD') { up.resume(); res.end(); return }
      up.pipe(res)
    },
  )
  upReq.on('error', (e) => {
    if (!res.headersSent) {
      sendJson(res, 502, { ok: false, error: `${NOT_STARTED_MSG}（/file 代理连不上 127.0.0.1:${sidecarPort()}：${String((e && e.message) || e)}）` })
    } else {
      try { res.destroy() } catch { /* ignore */ }
    }
  })
  res.on('close', () => { try { upReq.destroy() } catch { /* ignore */ } })
  upReq.end()
}

function buildRoutes() {
  const jsonRoutes = [
    { path: '/api/our-ear/health', method: 'GET', upstream: '/health', timeoutMs: () => 5000 },
    { path: '/api/our-ear/models', method: 'GET', upstream: '/models', timeoutMs: () => 15000 },
    { path: '/api/our-ear/media', method: 'GET', upstream: '/media', timeoutMs: () => 15000 },
    { path: '/api/our-ear/live', method: 'GET', upstream: '/live', timeoutMs: () => 15000 },
    { path: '/api/our-ear/live/start', method: 'POST', upstream: '/live/start', timeoutMs: () => 30000 },
    { path: '/api/our-ear/live/stop', method: 'POST', upstream: '/live/stop', timeoutMs: () => 30000 },
    { path: '/api/our-ear/fetch', method: 'POST', upstream: '/fetch', timeoutMs: () => envNumber('EAR_FETCH_TIMEOUT_MS', 300000) },
    { path: '/api/our-ear/system', method: 'GET', upstream: '/system', timeoutMs: () => 5000 },
    { path: '/api/our-ear/pipeline', method: 'GET', upstream: '/pipeline', timeoutMs: () => 5000 },
    {
      path: '/api/our-ear/analyze', method: 'POST', upstream: '/analyze',
      timeoutMs: () => envNumber('EAR_ANALYZE_TIMEOUT_MS', 300000),
    },
    { path: '/api/our-ear/window', method: 'POST', upstream: '/window', timeoutMs: () => 30000 },
    { path: '/api/our-ear/frames', method: 'POST', upstream: '/frames', timeoutMs: () => 120000 },
    { path: '/api/our-ear/ask', method: 'POST', upstream: '/ask', timeoutMs: () => envNumber('EAR_ASK_TIMEOUT_MS', 120000) },
    { path: '/api/our-ear/release', method: 'POST', upstream: '/release', timeoutMs: () => 30000 },
  ]
  const routes = jsonRoutes.map((route) => ({
    path: route.path,
    handler: (req, res) => proxyJson(req, res, route).catch((e) => {
      sendJson(res, 500, { ok: false, error: `代理出错：${String((e && e.message) || e)}` })
    }),
  }))
  routes.push({
    path: '/api/our-ear/file',
    handler: (req, res) => {
      try {
        proxyFile(req, res)
      } catch (e) {
        sendJson(res, 500, { ok: false, error: `代理出错：${String((e && e.message) || e)}` })
      }
    },
  })
  // M5 插件总开关：同一路径支持 GET（读状态）与 POST（切开关），短超时 5s；沿用同源校验/状态透传
  const switchProxy = (method) => (req, res) => proxyJson(req, res, {
    path: '/api/our-ear/switch', method, upstream: '/switch', timeoutMs: () => 5000,
  }).catch((e) => {
    sendJson(res, 500, { ok: false, error: `代理出错：${String((e && e.message) || e)}` })
  })
  routes.push({
    path: '/api/our-ear/switch',
    handler: (req, res) => {
      const method = methodOf(req)
      if (method === 'GET') { switchProxy('GET')(req, res); return }
      if (method === 'POST') { switchProxy('POST')(req, res); return }
      res.setHeader('allow', 'GET, POST')
      sendJson(res, 405, { ok: false, error: 'method not allowed（只允许 GET / POST）' })
    },
  })
  // M6 资源限制：同一路径支持 GET（读资源限制）与 POST（保存），短超时 5s；沿用同源校验/状态透传
  const limitsProxy = (method) => (req, res) => proxyJson(req, res, {
    path: '/api/our-ear/limits', method, upstream: '/limits', timeoutMs: () => 5000,
  }).catch((e) => {
    sendJson(res, 500, { ok: false, error: `代理出错：${String((e && e.message) || e)}` })
  })
  routes.push({
    path: '/api/our-ear/limits',
    handler: (req, res) => {
      const method = methodOf(req)
      if (method === 'GET') { limitsProxy('GET')(req, res); return }
      if (method === 'POST') { limitsProxy('POST')(req, res); return }
      res.setHeader('allow', 'GET, POST')
      sendJson(res, 405, { ok: false, error: 'method not allowed（只允许 GET / POST）' })
    },
  })
  return routes
}

// ---------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------

export function apply(ctx) {
  for (const tool of buildTools()) {
    ctx.effect(() => ctx.tools.register(tool), `our-ear:tool:${tool.name}`)
  }
  const webServer = (ctx.get && ctx.get('webServer')) || ctx.webServer
  if (!webServer || typeof webServer.register !== 'function') return
  for (const route of buildRoutes()) {
    ctx.effect(
      () => webServer.register({ kind: 'exact', path: route.path, handler: route.handler }),
      `our-ear:route:${route.path}`,
    )
  }
}
