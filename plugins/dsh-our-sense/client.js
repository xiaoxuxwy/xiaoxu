/**
 * dsh-our-sense — Client 半（「观听 · 见微」公开面板）。
 *
 * 挂载（照侧耳 dsh-our-ear 的方式）：
 *   sidebar.panellist  id='sense'  order=58  → 左侧插件栏入口「观听·见微」
 *   main               key='sense'           → 主区域整页面板
 *
 * 数据面：全部同源 /api/our-sense/*（Host 半 lib/index.js 转发到 127.0.0.1:18770
 * 并补 X-Sense-Token；浏览器不直接打 sidecar，也不接触 token）。
 *
 * 页签：观听分析台 / 见微推理台 / 侧耳（内嵌 dsh-our-ear 原界面）/ 流水线与设置
 *   + 运行时扩展页签（window.__OUR_SENSE_EXT__ 通用注册表）。无 JSX、无构建、无第三方库。
 * 无任何私有能力入口（公开版只做公开音画时间轴）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-our-sense',
  factory: function (require) {
    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef

    var PANEL_ID = 'sense'
    var PANEL_ORDER = 58
    var BASE = '/api/our-sense'

    // P8 扩展注册表：factory 加载即建立（沿用已有）+ 广播 our-sense:ext-ready；实现见下方 ensureExtRegistry
    ensureExtRegistry(typeof window !== 'undefined' ? window : null)

    // =======================================================================
    // 纯函数区（可离线单测：见 test/test_client_logic.mjs）
    // =======================================================================

    function asArray(v) { return Array.isArray(v) ? v : [] }
    function asObj(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : {} }
    function num(v) {
      if (v === null || v === undefined || v === '') return null
      var n = typeof v === 'number' ? v : Number(v)
      return isFinite(n) ? n : null
    }
    function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)) }
    function pad2(n) { return (n < 10 ? '0' : '') + n }

    /** 秒 → 00:17.240 */
    function fmtClock(t) {
      var n = num(t)
      if (n === null) return '--:--.---'
      if (n < 0) n = 0
      var totalMs = Math.round(n * 1000)
      var m = Math.floor(totalMs / 60000)
      var rem = totalMs - m * 60000
      var s = Math.floor(rem / 1000)
      var ms = rem - s * 1000
      return pad2(m) + ':' + pad2(s) + '.' + ('00' + ms).slice(-3)
    }
    /** 秒 → 00:17.2（短时间码，按钮/角标用） */
    function fmtShort(t) {
      var n = num(t)
      if (n === null) return '--:--.-'
      if (n < 0) n = 0
      var tenths = Math.round(n * 10)
      var m = Math.floor(tenths / 600)
      var rem = tenths - m * 600
      var s = Math.floor(rem / 10)
      var d = rem - s * 10
      return pad2(m) + ':' + pad2(s) + '.' + d
    }
    function fmtNum(v, digits) {
      var n = num(v)
      if (n === null) return '—'
      return n.toFixed(digits === undefined ? 1 : digits)
    }
    function fmtMs(ms) {
      var n = num(ms)
      if (n === null) return '—'
      if (n < 1000) return Math.round(n) + ' ms'
      return (n / 1000).toFixed(1) + ' s'
    }
    function fmtBytes(n) {
      var v = num(n)
      if (v === null) return '—'
      if (v < 1024) return v + ' B'
      if (v < 1048576) return (v / 1024).toFixed(1) + ' KB'
      if (v < 1073741824) return (v / 1048576).toFixed(1) + ' MB'
      return (v / 1073741824).toFixed(2) + ' GB'
    }
    function fmtPct(n) {
      var v = num(n)
      if (v === null) return '—'
      return clamp(v, 0, 100).toFixed(v >= 10 ? 0 : 1) + '%'
    }
    function shortError(msg) {
      var s = String(msg === undefined || msg === null ? '' : msg)
      if (/Traceback \(most recent call last\)/.test(s)) return '引擎内部错误（原始 traceback 已隐藏）'
      var line = s.split('\n')[0] || ''
      return line.length > 220 ? line.slice(0, 220) + '…' : line
    }
    function mkErr(msg, code) {
      var e = new Error(String(msg))
      e.code = code || 'ERR_SENSE'
      return e
    }

    /** 条目时间范围：认 t0/t1、start/end、t（t 当作点，+0.3s） */
    function itemSpan(it) {
      if (!it || typeof it !== 'object') return null
      var t0 = num(it.t0)
      if (t0 === null) t0 = num(it.start)
      if (t0 === null) t0 = num(it.start_s)
      if (t0 === null) t0 = num(it.t)
      if (t0 === null) t0 = num(it.time)
      if (t0 === null) return null
      var t1 = num(it.t1)
      if (t1 === null) t1 = num(it.end)
      if (t1 === null) t1 = num(it.end_s)
      if (t1 === null || t1 < t0) t1 = t0 + 0.3
      return { t0: t0, t1: t1 }
    }

    // ---------------- 阶段（A–E）状态映射 ----------------

    var PHASE_DEFS = [
      { id: 'A', title: '阶段 A · L1 解封装与 PTS 标定', nodes: ['fetch / 复用', 'ffprobe PTS · v_start', '16k 解码 · media_meta'], aliases: ['l1', 'demux', 'decode'] },
      { id: 'B', title: '阶段 B · L2A 听觉重载层（侧耳独占）', nodes: ['VAD', '离线 ASR', 'DSP 声学', '说话人', 'CED 事件', '深听（休眠）'], releasesMem: true, aliases: ['l2a', 'audio', 'ear', 'hear'] },
      { id: 'C', title: '阶段 C · L2V 视觉重载层（观听独占）', nodes: ['镜头切分', '关键帧', 'RapidOCR', '画质标记', 'YOLOX-Nano 物体轨迹'], releasesMem: true, aliases: ['l2v', 'visual', 'vision'] },
      { id: 'D', title: '阶段 D · L3 按需重脑与探针（默认休眠）', nodes: ['heavy_model.lock', 'Qwen3-VL-2B 按需深看（≥7GiB 门）', 'micro_probe 显微探针（预留）'], optional: true, aliases: ['l3', 'vlm', 'heavy', 'lock'] },
      { id: 'E', title: '阶段 E · L4 合流、因果与 Schema Gate', nodes: ['对齐残差校验', '两级索引 & 关系图', 'Schema Gate', '分舱落盘'], aliases: ['l4', 'merge', 'schema', 'relations'] },
    ]

    /** 归一化阶段状态：认 done/running/pending/skipped/error/gate，其余一律 unknown（不冒充完成） */
    function normalizePhaseState(raw) {
      var s = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase()
      if (!s) return 'unknown'
      if (s === 'done' || s === 'completed' || s === 'complete' || s === 'ok' || s === 'success' || s === 'finished') return 'done'
      if (s === 'running' || s === 'active' || s === 'in_progress' || s === 'inprogress' || s === 'started') return 'running'
      if (s === 'pending' || s === 'queued' || s === 'waiting' || s === 'todo' || s === 'idle') return 'pending'
      if (s === 'skipped' || s === 'skip' || s === 'disabled' || s === 'not_run' || s === 'notrun') return 'skipped'
      if (s === 'error' || s === 'failed' || s === 'fail' || s === 'crashed') return 'error'
      if (s === 'gate' || s === 'gated' || s === 'degraded' || s === 'degrade') return 'gate'
      return 'unknown'
    }

    /** 宽松阶段 id 归一（A–E / phase_a / L1 / audio 等） */
    function normPhaseId(raw) {
      var s = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase()
      if (!s) return null
      var m = /^(?:phase[_ -]?)?([a-e])$/.exec(s)
      if (m) return m[1].toUpperCase()
      if (/^(l1|demux|decode|fetch|pts)$/.test(s)) return 'A'
      if (/^(l2a|audio|ear|hear)$/.test(s)) return 'B'
      if (/^(l2v|visual|vision|p0)$/.test(s)) return 'C'
      if (/^(l3|vlm|heavy|lock|deep)$/.test(s)) return 'D'
      if (/^(l4|merge|gate|schema|relations|save)$/.test(s)) return 'E'
      return null
    }

    function phaseEntryId(p) {
      if (!p || typeof p !== 'object') return null
      var ids = phaseEntryIds(p)
      return ids.length ? ids[0] : null
    }

    /**
     * 宽松阶段 id → 阶段集合。后端真实任务是合并阶段：id "A+C" 同时覆盖 A 与 C
     * （解封装 + 视觉一起跑），B、E 各自独立；D 当前任务里不出现（按需重脑默认休眠）。
     */
    function normPhaseIds(raw) {
      var s = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase()
      if (!s) return []
      var one = normPhaseId(s)
      if (one) return [one]
      var parts = s.split(/[+&,\s/|]+/)
      var out = []
      for (var i = 0; i < parts.length; i++) {
        var p = normPhaseId(parts[i])
        if (p && out.indexOf(p) < 0) out.push(p)
      }
      return out
    }

    function phaseEntryIds(p) {
      if (!p || typeof p !== 'object') return []
      var keys = [p.id, p.phase, p.name, p.key]
      var out = []
      for (var i = 0; i < keys.length; i++) {
        var ids = normPhaseIds(keys[i])
        for (var j = 0; j < ids.length; j++) if (out.indexOf(ids[j]) < 0) out.push(ids[j])
      }
      return out
    }

    /**
     * task → 五个阶段的视图模型。规则：
     *  - task.phases 里有对应阶段 → 用它的 state（不认的状态 → unknown）
     *  - 没有对应条目但 current_phase 命中：任务 running/queued → running；否则 unknown
     *  - 没有 phases 字段：只有 current_phase 命中时给 running，其余 unknown
     *  - 绝不按「前面完成/任务 done」自动补 done（同步返回结果时也是一样）
     */
    function mapPhases(task) {
      var t = asObj(task)
      var list = asArray(t.phases)
      var curIds = normPhaseIds(t.current_phase)
      var tstate = String(t.state || '').toLowerCase()
      var out = []
      for (var i = 0; i < PHASE_DEFS.length; i++) {
        var def = PHASE_DEFS[i]
        var hit = null
        for (var j = 0; j < list.length; j++) {
          if (phaseEntryIds(list[j]).indexOf(def.id) >= 0) { hit = list[j]; break }
        }
        var st = 'unknown'
        if (hit) {
          st = normalizePhaseState(hit.state !== undefined ? hit.state : hit.status)
        } else if (curIds.indexOf(def.id) >= 0) {
          st = (tstate === 'running' || tstate === 'queued' || tstate === 'pending' || tstate === '') ? 'running' : 'unknown'
        }
        out.push({
          id: def.id, def: def, state: st, raw: hit,
          elapsed_ms: hit ? num(hit.elapsed_ms) : null,
          mem_released: hit ? hit.mem_released : undefined,
          error: hit && hit.error ? String(hit.error) : '',
          warnings: asArray(hit && hit.warnings),
          steps: asArray(hit && hit.steps),
          title: hit && hit.title ? String(hit.title) : def.title,
        })
      }
      return out
    }

    /** 阶段徽章文案（done 不越权说「内存已归还」——只有 releasesMem 阶段且未显式 false 才这么说） */
    function badgeForPhase(state, def, meta) {
      var d = def || {}
      var m = meta || {}
      if (state === 'running') {
        return { cls: 'sense-mem-badge is-busy', text: d.releasesMem ? '独占内存中…' : '运行中…' }
      }
      if (state === 'done') {
        if (d.releasesMem) {
          if (m.mem_released === false) return { cls: 'sense-degrade-chip', text: '完成 · 内存归还未确认' }
          return { cls: 'sense-mem-badge', text: '子进程已退出 · 内存已归还 ✓' }
        }
        return { cls: 'sense-mem-badge', text: '完成 ✓' }
      }
      if (state === 'pending') return { cls: 'sense-chip is-muted', text: '待命' }
      if (state === 'skipped') return { cls: 'sense-chip is-muted', text: '已跳过' }
      if (state === 'error') return { cls: 'sense-chip is-bad', text: '失败' }
      if (state === 'gate') return { cls: 'sense-degrade-chip', text: '门控降级（内存保护）' }
      return { cls: 'sense-chip is-muted', text: '待命' }
    }

    // ---------------- 降级徽章 ----------------

    function alignmentChip(ac) {
      var a = typeof ac === 'string' ? { state: ac } : asObj(ac)
      var state = String(a.state || '')
      if (a.measured === false) {
        return { tone: 'is-muted', text: 'PTS: 未测白闪', title: '对齐未实测，仅估算（measured=false）' }
      }
      if (state === 'ok') return { tone: 'is-ok', text: 'PTS 对齐 ok' }
      if (state === 'minor_drift') return { tone: 'is-warn', text: 'PTS 轻微漂移' }
      if (state === 'alignment_suspect') return { tone: 'is-bad', text: 'PTS 对齐存疑' }
      if (!state) return { tone: 'is-muted', text: 'PTS 对齐未报告' }
      return { tone: 'is-warn', text: 'PTS ' + state }
    }

    /** warnings → 纯文本数组（字符串或 {message/msg/text/code} 对象都认） */
    function warningTexts(warnings) {
      return asArray(warnings).map(function (w) {
        if (typeof w === 'string') return w
        var o = asObj(w)
        return String(o.message || o.msg || o.text || o.error || o.code || '')
      }).filter(Boolean)
    }

    /**
     * 音频轨降级归类：ok / timeout（ERR_EAR_TIMEOUT 合流超时）/ offline（侧耳离线）/ missing（真无音轨）/ other。
     * 只有 timeout / offline / missing 才建议补合（attach=true）。
     */
    function audioStateOf(meta) {
      var m = asObj(meta)
      var at = String(m.audio_track || '').toLowerCase()
      if (at === 'ok') return { state: 'ok', reason: '', attach: false }
      var warns = warningTexts(m.warnings)
      var blob = warns.join(' ')
      var errCode = String(m.audio_error || m.audio_track_error || m.error_code || '')
      var timeout = /ERR_EAR_TIMEOUT|合流超时|EAR_TIMEOUT|timeout/i.test(blob + ' ' + errCode)
      var offline = /ERR_EAR_OFFLINE|ERR_SENSE_OFFLINE|侧耳离线|ECONNREFUSED|ear.*offline/i.test(blob + ' ' + errCode) || m.ear_online === false
      if (timeout) return { state: 'timeout', reason: warns.length ? warns.join('；') : '侧耳合流超时', attach: true }
      if (offline) return { state: 'offline', reason: warns.length ? warns.join('；') : '侧耳离线', attach: true }
      if (at === 'missing' || at === 'none') return { state: 'missing', reason: '无音轨', attach: true }
      if (at) return { state: 'other', reason: at, attach: false }
      return { state: 'unknown', reason: '', attach: false }
    }
    function needsAttachAudio(meta) {
      var s = audioStateOf(meta)
      return s.attach === true
    }

    /** meta: {alignment_check, audio_track, objects_status, warnings[]} → 徽章数组 */
    function buildDegradeChips(meta) {
      var m = asObj(meta)
      var out = []
      out.push(alignmentChip(m.alignment_check))
      var q = m.quality
      var qv = typeof q === 'string' ? q : String(asObj(q).visual || '')
      if (qv === 'dark' || qv === '偏暗') out.push({ tone: 'is-warn', text: '画质: 偏暗', title: '画面整体偏暗' })
      var au = audioStateOf(m)
      if (au.state === 'ok') out.push({ tone: 'is-ok', text: '音频: ok' })
      else if (au.state === 'timeout') out.push({ tone: 'is-warn', text: '音频: 合流超时', attach: true, title: au.reason })
      else if (au.state === 'offline') out.push({ tone: 'is-warn', text: '音频: 侧耳离线', attach: true, title: au.reason })
      else if (au.state === 'missing') out.push({ tone: 'is-warn', text: '音频: 无音轨', attach: true, title: au.reason })
      else if (au.state === 'other') out.push({ tone: 'is-muted', text: '音频: ' + au.reason })
      var oc = num(m.objects_count)
      if (oc !== null) out.push({ tone: oc > 0 ? 'is-visual' : 'is-muted', text: '物体: ' + oc + ' 条' })
      var os = String(m.objects_status || '')
      if (oc === null) {
        if (os === 'skipped_vfr') out.push({ tone: 'is-muted', text: '物体: VFR 暂跳过', title: 'VFR 结构暂跳过物体轨' })
        else if (os === 'ok') out.push({ tone: 'is-ok', text: '物体: ok' })
        else if (os) out.push({ tone: 'is-warn', text: '物体: ' + os })
      }
      var warns = warningTexts(m.warnings)
      if (warns.length) out.push({ tone: 'is-warn', text: '⚠ ' + warns.length + ' 警告', title: warns.join('；') })
      return out
    }

    // ---------------- 因果图：边型 / 泳道 ----------------

    /** relation → CSS 类（未知关系按 precedes 灰线 + 标记） */
    function edgeClass(relation) {
      var r = String(relation || '').toLowerCase()
      if (r === 'co-occurs' || r === 'cooccurs') return 'sense-edge-cooccurs'
      if (r === 'likely_contributes' || r === 'likely-contributes') return 'sense-edge-likely'
      if (r === 'contradicts') return 'sense-edge-contra'
      if (r === 'responds') return 'sense-edge-responds'
      if (r === 'supports') return 'sense-edge-supports'
      if (r === 'precedes' || r === '') return 'sense-edge-precedes'
      return 'sense-edge-precedes sense-edge-unknown'
    }
    function edgeIsDouble(relation) {
      var r = String(relation || '').toLowerCase()
      return r === 'co-occurs' || r === 'cooccurs' || r === 'supports'
    }
    function eventLane(ev) {
      var e = asObj(ev)
      var l = String(e.lane || '').toLowerCase()
      if (l === 'audio' || l === 'visual' || l === 'text') return l
      var blob = String(e.kind || '') + ' ' + asArray(e.evidence).map(function (x) { return String((x && x.track) || '') }).join(' ')
      blob = blob.toLowerCase()
      if (/ocr|text|caption|subtitle/.test(blob)) return 'text'
      if (/action|scene|shot|visual|motion|object|keyframe/.test(blob)) return 'visual'
      return 'audio'
    }

    // ---------------- 置信档 / 判断卡印章 ----------------

    function confValue(c) {
      var s = String(c || '').toLowerCase()
      if (s === 'high') return 1
      if (s === 'medium') return 0.66
      if (s === 'low') return 0.33
      if (s === 'unsure') return 0.12
      return 0
    }
    function confLabel(c) {
      var s = String(c || '').toLowerCase()
      if (s === 'high') return 'high · 高'
      if (s === 'medium') return 'medium · 中'
      if (s === 'low') return 'low · 低'
      if (s === 'unsure') return 'unsure · 拿不准'
      return s || '未报告'
    }
    /** 判断卡印章：只有 reviewed_by_agent === true 才显示「已复核」，其余一律离线粗判 */
    function verdictStamp(reviewed) {
      if (reviewed === true) return { cls: 'sense-stamp is-review', text: '✦ 宿主 Agent 已复核' }
      return { cls: 'sense-stamp is-offline', text: '◇ 离线粗判 · 未经复核' }
    }

    // ---------------- 证据卡（window）读取与复制 ----------------

    function trackList(w, track, key) {
      var ws = asObj(w)
      var t = asObj(asObj(ws.tracks)[track])
      var x = asArray(t[key])
      if (x.length) return x
      var flat = asArray(ws[key])
      if (flat.length) return flat
      return asArray(asObj(ws[track])[key])
    }

    function itemText(it) {
      if (it === null || it === undefined) return ''
      if (typeof it !== 'object') return String(it)
      return String(it.text || it.content || it.label || it.cls || it.speaker || it.track_id || it.kind || '')
    }

    /** 证据条目 → 一行紧凑中文（未知字段跳过，不编造） */
    function describeItem(it) {
      if (it === null || it === undefined) return ''
      if (typeof it !== 'object') return String(it)
      var sp = itemSpan(it)
      var head = sp ? fmtClock(sp.t0) + '–' + fmtClock(sp.t1) + '  ' : ''
      var text = it.text || it.sentence || it.transcript || it.content || ''
      var bits = []
      if (it.speaker) bits.push('speaker ' + it.speaker)
      if (it.rms_db !== undefined) bits.push(fmtNum(it.rms_db, 1) + ' dB')
      else if (it.db !== undefined) bits.push(fmtNum(it.db, 1) + ' dB')
      if (it.peak_db !== undefined) bits.push('peak ' + fmtNum(it.peak_db, 1) + ' dB')
      if (it.speech_rate !== undefined) bits.push('语速 ' + fmtNum(it.speech_rate, 2) + ' 字/s')
      else if (it.rate !== undefined) bits.push('rate ' + fmtNum(it.rate, 2))
      if (it.label && it.label !== text) bits.push(String(it.label))
      if (it.kind && it.kind !== text) bits.push(String(it.kind))
      if (it.cls) bits.push(String(it.cls))
      if (it.track_id) bits.push(String(it.track_id))
      if (it.conf !== undefined) bits.push('conf ' + fmtNum(it.conf, 2))
      if (text) return head + String(text) + (bits.length ? '（' + bits.join(' · ') + '）' : '')
      if (bits.length) return head + bits.join(' · ')
      return head + (it.t0 !== undefined || it.t !== undefined ? '（已检出）' : itemText(it))
    }

    function windowCounts(w) {
      var ws = asObj(w)
      var c = asObj(ws.counts)
      var keys = ['speech', 'vad', 'acoustics', 'events', 'speakers', 'ocr', 'objects', 'shots', 'keyframes']
      var out = { speech: 0, vad: 0, acoustics: 0, events: 0, speakers: 0, ocr: 0, objects: 0, shots: 0, keyframes: 0 }
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i]
        var isAudio = k === 'speech' || k === 'vad' || k === 'acoustics' || k === 'events' || k === 'speakers'
        out[k] = trackList(ws, isAudio ? 'audio' : 'visual', k).length
      }
      return { counts: out, total: c.total !== undefined ? c.total : undefined }
    }

    /** 一句话概要 */
    function windowSummary(w) {
      var cs = windowCounts(w).counts
      var parts = []
      if (cs.speech) parts.push('语音 ' + cs.speech + ' 段')
      if (cs.vad) parts.push('VAD ' + cs.vad + ' 段')
      if (cs.acoustics) parts.push('声学 ' + cs.acoustics + ' 条')
      if (cs.events) parts.push('事件 ' + cs.events + ' 个')
      if (cs.speakers) parts.push('说话人 ' + cs.speakers + ' 条')
      if (cs.ocr) parts.push('OCR ' + cs.ocr + ' 块')
      if (cs.objects) parts.push('物体 ' + cs.objects + ' 条')
      if (!parts.length) return '该窗口内暂无命中证据（物理实测与检测器均空）。'
      return '该窗口命中：' + parts.join(' · ') + '。证据只是检测器/实测输出，不是结论。'
    }

    /** 当前窗口卡片 → 纯文本（复制给宿主/会话用） */
    function buildWindowCard(id, title, win, range) {
      var w = asObj(win)
      var hl = asObj(range)
      var r0 = num(hl.t0)
      var r1 = num(hl.t1)
      var winRange = asObj(w.window)
      if (r0 === null) r0 = num(winRange.t0)
      if (r1 === null) r1 = num(winRange.t1)
      var lines = []
      lines.push('观听·见微 · 当前窗口卡片（公开版）')
      lines.push('媒体：' + (title || '—') + '（id：' + (id || '—') + '）')
      lines.push('窗口：[' + fmtClock(r0) + '–' + fmtClock(r1) + ']（秒）')
      lines.push('')
      function section(name, items) {
        lines.push('【' + name + '】' + (items.length ? '' : '（无）'))
        for (var i = 0; i < items.length; i++) lines.push('  ' + describeItem(items[i]))
      }
      section('物理实测 · 语音', trackList(w, 'audio', 'speech'))
      section('物理实测 · VAD', trackList(w, 'audio', 'vad'))
      section('物理实测 · 声学', trackList(w, 'audio', 'acoustics'))
      section('检测器 · 声音事件', trackList(w, 'audio', 'events'))
      section('检测器 · 说话人', trackList(w, 'audio', 'speakers'))
      section('画面文字 OCR', trackList(w, 'visual', 'ocr'))
      section('通用物体 objects', trackList(w, 'visual', 'objects'))
      lines.push('')
      lines.push('模型推断 / 深看：未包含在本卡片（请点「深看此窗」单独取，model_inference 低置信）')
      lines.push('声明：检测器输出与实测值不是因果结论；相关 ≠ 因果。')
      return lines.join('\n')
    }

    // ---------------- 遥测提取（/status → CPU/GPU/内存/硬盘；缺就 —） ----------------

    function readTelemetry(status) {
      var s = asObj(status)
      var sys = asObj(s.system || s.sys || s.resources || s.machine)
      var out = {
        cpuPct: null, gpuPct: null, gpuName: '', memPct: null, memText: '—',
        diskPct: null, diskText: '—',
      }
      function sNum(obj, keys) {
        for (var i = 0; i < keys.length; i++) {
          if (obj && Object.prototype.hasOwnProperty.call(obj, keys[i])) {
            var v = num(obj[keys[i]])
            if (v !== null) return v
          }
        }
        return null
      }
      function sObj(obj, keys) {
        for (var i = 0; i < keys.length; i++) {
          var v = obj && obj[keys[i]]
          if (v && typeof v === 'object' && !Array.isArray(v)) return v
        }
        return null
      }
      var cpu = sObj(sys, ['cpu']) || sObj(s, ['cpu'])
      var gpu = sObj(sys, ['gpu']) || sObj(s, ['gpu'])
      var mem = sObj(sys, ['memory', 'mem', 'ram']) || sObj(s, ['memory', 'mem', 'ram'])
      var disk = sObj(sys, ['disk', 'storage', 'volume', 'disk_usage']) || sObj(s, ['disk', 'storage', 'volume'])
      var cpuPct = sNum(sys, ['cpu_percent', 'cpu_pct', 'cpu_usage_percent', 'cpu_usage'])
      if (cpuPct === null) cpuPct = sNum(s, ['cpu_percent', 'cpu_pct', 'cpu_usage_percent'])
      if (cpuPct === null && cpu) cpuPct = sNum(cpu, ['percent', 'pct', 'usage_percent', 'usage', 'load_percent'])
      out.cpuPct = cpuPct
      var gpuPct = sNum(sys, ['gpu_percent', 'gpu_pct', 'gpu_usage_percent'])
      if (gpuPct === null && gpu) gpuPct = sNum(gpu, ['percent', 'pct', 'usage_percent', 'usage', 'utilization'])
      out.gpuPct = gpuPct
      var gpuName = ''
      if (gpu) gpuName = String(gpu.name || gpu.model || gpu.adapter || '')
      if (!gpuName && sys.gpu_name) gpuName = String(sys.gpu_name)
      out.gpuName = gpuName
      var memPct = null
      if (mem) memPct = sNum(mem, ['percent', 'pct', 'usage_percent', 'used_percent'])
      if (memPct === null) memPct = sNum(sys, ['mem_percent', 'memory_percent', 'mem_pct', 'memory_pct'])
      if (memPct === null) memPct = sNum(s, ['mem_percent', 'memory_percent'])
      var usedGb = mem ? sNum(mem, ['used_gb', 'used_gib']) : null
      var totalGb = mem ? sNum(mem, ['total_gb', 'total_gib']) : null
      var usedMb = mem ? sNum(mem, ['used_mb', 'used_mib']) : null
      var totalMb = mem ? sNum(mem, ['total_mb', 'total_mib']) : null
      var usedBytes = mem ? sNum(mem, ['used_bytes']) : null
      var totalBytes = mem ? sNum(mem, ['total_bytes']) : null
      // 扁平形态兜底（/status 可能直接给 mem_used_mb / memory_total_gb 等）
      if (usedGb === null) usedGb = sNum(sys, ['mem_used_gb', 'memory_used_gb', 'mem_used_gib', 'memory_used_gib'])
      if (totalGb === null) totalGb = sNum(sys, ['mem_total_gb', 'memory_total_gb', 'mem_total_gib', 'memory_total_gib'])
      if (usedGb === null) usedGb = sNum(s, ['mem_used_gb', 'memory_used_gb'])
      if (totalGb === null) totalGb = sNum(s, ['mem_total_gb', 'memory_total_gb'])
      if (usedGb === null) {
        var umbFlat = sNum(sys, ['mem_used_mb', 'memory_used_mb', 'mem_used_mib', 'memory_used_mib'])
        if (umbFlat === null) umbFlat = sNum(s, ['mem_used_mb', 'memory_used_mb'])
        if (umbFlat !== null) usedGb = umbFlat / 1024
      }
      if (totalGb === null) {
        var tmbFlat = sNum(sys, ['mem_total_mb', 'memory_total_mb', 'mem_total_mib', 'memory_total_mib'])
        if (tmbFlat === null) tmbFlat = sNum(s, ['mem_total_mb', 'memory_total_mb'])
        if (tmbFlat !== null) totalGb = tmbFlat / 1024
      }
      if (usedGb === null && usedMb !== null) usedGb = usedMb / 1024
      if (totalGb === null && totalMb !== null) totalGb = totalMb / 1024
      if (usedGb === null && usedBytes !== null) usedGb = usedBytes / 1073741824
      if (totalGb === null && totalBytes !== null) totalGb = totalBytes / 1073741824
      out.memPct = memPct
      if (usedGb !== null && totalGb !== null && totalGb > 0) {
        out.memText = usedGb.toFixed(1) + ' / ' + totalGb.toFixed(1) + ' GB'
        if (out.memPct === null) out.memPct = (usedGb / totalGb) * 100
      } else if (memPct !== null) {
        out.memText = fmtPct(memPct)
      }
      if (usedGb !== null && totalGb === null) out.memText = '已用 ' + usedGb.toFixed(1) + ' GB'
      if (out.memText === '—') {
        var rssMb = sNum(s, ['rss_mb']) !== null ? sNum(s, ['rss_mb']) : sNum(sys, ['rss_mb'])
        if (rssMb !== null) out.memText = 'RSS ' + fmtBytes(rssMb * 1048576)
      }
      var diskPct = null
      if (disk) diskPct = sNum(disk, ['percent', 'pct', 'usage_percent', 'used_percent'])
      if (diskPct === null) diskPct = sNum(sys, ['disk_percent', 'disk_pct', 'disk_usage_percent'])
      out.diskPct = diskPct
      out.diskText = diskPct !== null ? fmtPct(diskPct) : '—'
      return out
    }

    function readHeavyLock(status, models) {
      var m = asObj(models)
      var s = asObj(status)
      var hl = m.heavy_lock
      if (!hl || typeof hl !== 'object') hl = s.heavy_lock
      if (!hl || typeof hl !== 'object') hl = asObj(s.heavy_model).lock
      return asObj(hl)
    }
    function isLockHeld(hl) {
      var h = asObj(hl)
      return h.held === true || h.held === 'true' || h.state === 'held'
    }
    function lockLine(hl) {
      var h = asObj(hl)
      if (isLockHeld(h)) {
        var holder = asObj(h.holder)
        var bits = []
        if (holder.owner) bits.push('owner=' + holder.owner)
        if (holder.pid !== undefined && holder.pid !== null) bits.push('pid=' + holder.pid)
        if (holder.model) bits.push('model=' + holder.model)
        return '被持有' + (bits.length ? '（' + bits.join(' · ') + '）' : '') + (h.remaining_s !== undefined ? ' · 剩余 ' + fmtNum(h.remaining_s, 1) + 's' : '')
      }
      if (h.state === 'stale' || h.exists === true) return '无活锁（' + (h.state || 'stale') + '，可回收）'
      return '空闲'
    }

    // ---------------- v0.11 纯函数：耗时 / 任务胶囊 / 遥测 / 阶段组 / 物体密度 ----------------

    /** 耗时（ms）→ 170.1s / 11m43s（<3 分钟给一位小数秒；更长给 m+s） */
    function fmtElapsedMs(ms) {
      var n = num(ms)
      if (n === null) return '—'
      if (n < 0) n = 0
      if (n < 1000) return Math.round(n) + 'ms'
      var s = n / 1000
      if (s < 180) return s.toFixed(1) + 's'
      var secs = Math.round(s)
      var m = Math.floor(secs / 60)
      var rem = secs - m * 60
      return m + 'm' + pad2(rem) + 's'
    }
    /** 路径取文件名（Windows / 正斜杠都认） */
    function baseNameOf(p) {
      var s = String(p === undefined || p === null ? '' : p)
      var i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
      return i >= 0 ? s.slice(i + 1) : s
    }
    function shortTaskId(id) {
      var s = String(id === undefined || id === null ? '' : id)
      if (!s) return '—'
      if (s.length <= 10) return s
      return s.slice(0, 2) + '…' + s.slice(-6)
    }
    function isActiveTaskState(state) {
      var s = String(state === undefined || state === null ? '' : state).toLowerCase()
      return s === 'running' || s === 'queued' || s === 'pending' || s === 'cancelling'
    }
    function taskTime(t) {
      var o = asObj(t)
      var keys = ['finished_at', 'updated_at', 'started_at', 'created_at']
      for (var i = 0; i < keys.length; i++) { var v = num(o[keys[i]]); if (v !== null) return v }
      return 0
    }
    /** 最新 running / queued 那个（都按时间取新；时间都没报告时保序取先出现的） */
    function pickActiveTask(tasks) {
      var list = asArray(tasks).map(asObj).filter(function (t) { return t.task_id !== undefined && t.task_id !== null })
      var best = null
      for (var i = 0; i < list.length; i++) {
        var st = String(list[i].state || '').toLowerCase()
        if (st !== 'running' && st !== 'queued' && st !== 'cancelling' && st !== 'pending') continue
        if (!best || taskTime(list[i]) > taskTime(best)) best = list[i]
      }
      return best
    }
    /** 活跃置顶 + 最近 5 条终态（最多 6 枚） */
    function pickTaskCapsules(tasks) {
      var list = asArray(tasks).map(asObj).filter(function (t) { return t.task_id !== undefined && t.task_id !== null })
      var active = [], term = []
      for (var i = 0; i < list.length; i++) {
        if (isActiveTaskState(list[i].state)) active.push(list[i]); else term.push(list[i])
      }
      function byNewest(a, b) { return taskTime(b) - taskTime(a) }
      active.sort(byNewest)
      term.sort(byNewest)
      return active.concat(term.slice(0, 5))
    }
    function taskElapsedMs(t) {
      var o = asObj(t)
      var e = num(o.elapsed_ms)
      if (e === null && num(o.elapsed_s) !== null) e = num(o.elapsed_s) * 1000
      if (e !== null) return e
      var st = num(o.started_at); var en = num(o.finished_at)
      if (st !== null && en !== null && en >= st) return en - st
      return null
    }
    function taskLabel(t) {
      var o = asObj(t)
      return String(o.title || o.name || baseNameOf(o.src || o.path || '') || o.media_id || '—')
    }

    // ---------------- 实时轻型视图（/api/sense/live → 纯展示模型；缺字段容错） ----------------

    /** 音频源值 → 中文标签；未知值原样显示 */
    function liveAudioLabel(audio) {
      var s = String(audio === undefined || audio === null ? '' : audio).trim().toLowerCase()
      if (s === 'mic') return '麦克风'
      if (s === 'loopback') return '系统声音'
      return s || '—'
    }

    /** 当前窗口 {t0,t1} → "t0 – t1 s"（各保留 1 位小数）；缺字段/非法 → ''（不编造） */
    function liveWindowText(win) {
      var w = asObj(win)
      var t0 = num(w.t0); var t1 = num(w.t1)
      if (t0 === null || t1 === null) return ''
      return t0.toFixed(1) + ' – ' + t1.toFixed(1) + ' s'
    }

    /** 实时开始请求体：src trim 后非空 → 本地视频源 {src, speed}；空 → 屏幕源 {audio}（原样） */
    function liveStartBody(src, audio, speed) {
      var s = String(src === undefined || src === null ? '' : src).trim()
      if (!s) return { audio: audio }
      var sp = Number(speed)
      if (!isFinite(sp) || sp <= 0) sp = 1
      return { src: s, speed: sp }
    }

    /** 实时源说明：文件源 → "视频源：<文件名> · <speed>x"；屏幕源/缺字段 → ''（不显示） */
    function liveSourceLine(source) {
      var o = asObj(source)
      var t = String(o.type === undefined || o.type === null ? '' : o.type).trim().toLowerCase()
      if (t !== 'file') return ''
      var path = String(o.path === undefined || o.path === null ? '' : o.path).trim()
      var name = baseNameOf(path) || path
      var sp = num(o.speed)
      var spTxt = (sp !== null && sp > 0) ? ' · ' + sp + 'x' : ''
      return '视频源：' + (name || '—') + spTxt
    }

    /** 线索 kind → 中文（画面变化 / 语音）；未知 kind 原样；缺失 → 线索 */
    function liveCueKind(kind) {
      var raw = String(kind === undefined || kind === null ? '' : kind).trim()
      var s = raw.toLowerCase()
      if (!s) return '线索'
      if (s === 'visual' || s === 'scene' || s === 'screen' || s === 'frame' || s === 'change' || s === '画面变化') return '画面变化'
      if (s === 'speech' || s === 'voice' || s === 'audio' || s === 'asr' || s === '语音') return '语音'
      return raw
    }

    /** 截断文本：超过 max 字符给 …（空 → ''） */
    function liveClipText(text, max) {
      var s = String(text === undefined || text === null ? '' : text).trim()
      var n = num(max)
      if (n === null || n <= 0) return s
      return s.length > n ? s.slice(0, n) + '…' : s
    }

    /** 最近 limit 条转写（默认 8，保序：旧的在前、新的在后）；空文本/非对象跳过，时间码 [t0-t1] 各 1 位小数 */
    function liveSegmentsView(segments, limit) {
      var lim = num(limit)
      if (lim === null || lim <= 0) lim = 8
      var arr = asArray(segments)
      var out = []
      for (var i = 0; i < arr.length; i++) {
        var o = asObj(arr[i])
        var text = String(o.text === undefined || o.text === null ? '' : o.text).trim()
        if (!text) continue
        var t0 = num(o.t0); var t1 = num(o.t1)
        out.push({
          t0: t0, t1: t1, text: text,
          timeText: '[' + (t0 === null ? '?' : t0.toFixed(1)) + '-' + (t1 === null ? '?' : t1.toFixed(1)) + ']',
        })
      }
      return out.length > lim ? out.slice(out.length - lim) : out
    }

    /** 线索流视图：每条 → {t, timeText, kind, note, ocrText(截断), ocrFull, objectsText(label×n)}；缺字段容错 */
    function liveCuesView(cues) {
      var arr = asArray(cues)
      var out = []
      for (var i = 0; i < arr.length; i++) {
        var o = asObj(arr[i])
        var t = num(o.t)
        var note = String(o.note === undefined || o.note === null ? '' : o.note).trim()
        var ocrParts = []
        var ocrArr = asArray(o.ocr)
        for (var j = 0; j < ocrArr.length; j++) {
          var oc = ocrArr[j]
          var ot = typeof oc === 'string' ? oc : String(asObj(oc).text === undefined || asObj(oc).text === null ? '' : asObj(oc).text)
          ot = ot.trim()
          if (ot) ocrParts.push(ot)
        }
        var ocrFull = ocrParts.join(' · ')
        var objLabels = []
        var objCount = {}
        var objArr = asArray(o.objects)
        for (var k = 0; k < objArr.length; k++) {
          var ob = objArr[k]
          var label = typeof ob === 'string' ? ob : String(asObj(ob).label === undefined || asObj(ob).label === null ? '' : asObj(ob).label)
          label = label.trim() || '?'
          if (!objCount[label]) { objCount[label] = 0; objLabels.push(label) }
          objCount[label] += 1
        }
        var objParts = []
        for (var m = 0; m < objLabels.length; m++) objParts.push(objLabels[m] + '×' + objCount[objLabels[m]])
        out.push({
          t: t, timeText: t === null ? '—' : t.toFixed(1) + 's',
          kind: liveCueKind(o.kind), note: note,
          ocrText: liveClipText(ocrFull, 48), ocrFull: ocrFull,
          objectsText: objParts.join(' · '),
        })
      }
      return out
    }

    // ---- 遥测：/api/sense/system 新契约 + /status 旧形状兜底 ----

    function fmtPctDec(n) {
      var v = num(n)
      if (v === null) return '—'
      return clamp(v, 0, 100).toFixed(1) + '%'
    }
    /** 动态阈值：<75 绿 / 75–89 琥珀 / ≥90 珊瑚红（CPU 100% 不再亮绿） */
    function telemetryLevel(pct) {
      var n = num(pct)
      if (n === null) return ''
      if (n >= 90) return 'lv-hot'
      if (n >= 75) return 'lv-warn'
      return 'lv-ok'
    }
    /** GPU 适配器名缩短："AMD Radeon 780M Graphics" → "780M" */
    function gpuShortName(name) {
      var s = String(name === undefined || name === null ? '' : name).trim()
      if (!s) return ''
      var nums = s.match(/\d{3,4}[A-Za-z]*/g)
      if (nums && nums.length) return nums[nums.length - 1].toUpperCase()
      var clean = s.replace(/\s*\(?(R|TM)\)?\s*Graphics\s*$/i, '').replace(/\s*Graphics\s*$/i, '').trim()
      var parts = clean.split(/\s+/)
      return parts[parts.length - 1] || ''
    }
    function pickDiskVolumes(disk) {
      var d = asObj(disk)
      var vols = asArray(d.volumes)
      var out = []
      for (var i = 0; i < vols.length; i++) {
        var o = asObj(vols[i])
        var drive = String(o.drive || o.mount || o.name || '').toUpperCase()
        if (drive && drive.slice(-1) !== ':') drive += ':'
        var pct = num(o.percent)
        if (pct === null) pct = num(o.used_percent)
        if (pct === null) pct = num(o.pct)
        out.push({ drive: drive, percent: pct })
      }
      return out
    }
    /**
     * 新 /api/sense/system（{ok,warming,cpu{percent,cores},memory{used_gb,total_gb,percent},
     * gpu{percent,adapter},disk{volumes[],io_percent}}）→ 统一模型；缺字段回退 readTelemetry(status)。
     */
    function readSystemTelemetry(sysData, status) {
      var d = asObj(sysData)
      var hasNew = Object.keys(d).length > 0
      var fb = readTelemetry(status)
      var cpuObj = asObj(d.cpu)
      var memObj = asObj(d.memory || d.mem)
      var gpuObj = asObj(d.gpu)
      var diskObj = asObj(d.disk)
      var cpuPct = hasNew ? num(cpuObj.percent) : null
      if (cpuPct === null) cpuPct = fb.cpuPct
      var used = hasNew ? num(memObj.used_gb !== undefined ? memObj.used_gb : memObj.used_gib) : null
      var total = hasNew ? num(memObj.total_gb !== undefined ? memObj.total_gb : memObj.total_gib) : null
      var memPct = hasNew ? num(memObj.percent) : null
      if (memPct === null && used !== null && total !== null && total > 0) memPct = used / total * 100
      if (hasNew && memPct === null && used === null && total === null) { memPct = fb.memPct }
      var memText = ''
      if (used !== null && total !== null && total > 0) memText = used.toFixed(1) + '/' + total.toFixed(1) + 'G'
      else if (memPct !== null) memText = fmtPct(memPct)
      else if (!hasNew) memText = fb.memText
      var gpuPct = hasNew ? num(gpuObj.percent) : null
      if (gpuPct === null) gpuPct = fb.gpuPct
      var gpuName = hasNew ? String(gpuObj.adapter || gpuObj.name || gpuObj.model || '') : ''
      if (!gpuName) gpuName = fb.gpuName || ''
      var disks = pickDiskVolumes(diskObj)
      var diskDrive = '', diskPct = null
      if (disks.length) {
        var pick = null, any = null
        for (var i = 0; i < disks.length; i++) {
          if (disks[i].percent === null) continue
          if (!any || disks[i].percent > any.percent) any = disks[i]
          if (disks[i].drive === 'D:' && !pick) pick = disks[i]
        }
        if (!pick) pick = any || disks[0]
        if (pick) { diskDrive = pick.drive; diskPct = pick.percent }
      } else if (!hasNew) {
        diskPct = fb.diskPct
        diskDrive = diskPct !== null ? '硬盘' : ''
      }
      var ioPct = hasNew ? num(diskObj.io_percent !== undefined ? diskObj.io_percent : diskObj.io) : null
      var volBits = disks.map(function (v) { return (v.drive || '卷') + ' ' + fmtPctDec(v.percent) }).join(' · ')
      if (ioPct !== null) volBits += (volBits ? ' · ' : '') + 'IO ' + fmtPctDec(ioPct)
      return {
        ok: hasNew ? d.ok !== false : true, hasNew: hasNew, warming: d.warming === true,
        cpuPct: cpuPct, cpuCores: hasNew ? num(cpuObj.cores) : null,
        memPct: memPct, memText: memText, memUsedGb: used, memTotalGb: total,
        gpuPct: gpuPct, gpuName: gpuName, gpuShort: gpuShortName(gpuName),
        diskPct: diskPct, diskDrive: diskDrive, volumes: disks, ioPct: ioPct,
        diskTitle: volBits || (diskPct !== null ? '存储 ' + fmtPctDec(diskPct) : '存储'),
      }
    }
    /** 顶栏 5 枚微胶囊视图模型（CPU/GPU/内存/硬盘/重模型锁） */
    function buildSystemPills(model, lock) {
      var m = asObj(model)
      var out = []
      var cpuPct = num(m.cpuPct)
      out.push({
        key: 'cpu', label: 'CPU', value: cpuPct !== null ? fmtPct(cpuPct) : '—',
        text: 'CPU ' + (cpuPct !== null ? fmtPct(cpuPct) : '—'), pct: cpuPct, level: telemetryLevel(cpuPct),
        title: 'CPU' + (m.cpuCores ? ' · ' + m.cpuCores + ' 核' : '') + (cpuPct !== null ? ' · ' + fmtPctDec(cpuPct) : ''),
      })
      var gpuPct = num(m.gpuPct)
      var gname = m.gpuShort || 'GPU'
      var gval = (m.warming === true && gpuPct === null) ? '预热中' : (gpuPct !== null ? fmtPctDec(gpuPct) : '—')
      out.push({
        key: 'gpu', label: gname, value: gval, text: gname + ' ' + gval, pct: gpuPct, level: telemetryLevel(gpuPct),
        title: 'GPU' + (m.gpuName ? ' · ' + m.gpuName : '') + (gpuPct !== null ? ' · ' + fmtPctDec(gpuPct) : '') + (m.warming ? ' · 预热中' : ''),
      })
      var memPct = num(m.memPct)
      var memVal = m.memText || (memPct !== null ? fmtPct(memPct) : '—')
      out.push({
        key: 'mem', label: '内存', value: memVal, text: '内存 ' + memVal, pct: memPct, level: telemetryLevel(memPct),
        title: '内存 ' + memVal + (memPct !== null ? ' · ' + fmtPct(memPct) : ''),
      })
      var diskPct = num(m.diskPct)
      var dname = m.diskDrive || '硬盘'
      var dval = diskPct !== null ? fmtPctDec(diskPct) : '—'
      out.push({
        key: 'disk', label: dname, value: dval, text: dname + ' ' + dval, pct: diskPct, level: telemetryLevel(diskPct),
        title: m.diskTitle || '存储',
      })
      var held = isLockHeld(lock)
      out.push({
        key: 'lock', label: '锁', value: held ? 'VLM' : '空闲', text: '锁:' + (held ? 'VLM' : '空闲'),
        pct: null, level: held ? 'lv-warn' : 'lv-ok', title: lockLine(lock),
      })
      return out
    }

    // ---- 阶段组（按真实 phase_order：A+C / B / E）与任务进度 ----

    function phaseGroupTitle(pid) {
      var s = String(pid || '').toUpperCase().replace(/\s+/g, '')
      if (s === 'A+C') return '解封装与视觉全轨'
      if (s === 'A') return '解封装与 PTS 标定'
      if (s === 'C') return '视觉全轨'
      if (s === 'B') return '侧耳音频合流 · 异步透传'
      if (s === 'E') return '合流、校验与分舱落盘'
      if (s === 'D') return '按需深看与显微探针'
      var ids = normPhaseIds(pid)
      if (ids.indexOf('A') >= 0 && ids.indexOf('C') >= 0) return '解封装与视觉全轨'
      if (!ids.length) return String(pid || '阶段')
      return ids.map(function (id) {
        var def = null
        for (var i = 0; i < PHASE_DEFS.length; i++) if (PHASE_DEFS[i].id === id) def = PHASE_DEFS[i]
        return def ? def.title : id
      }).join(' + ')
    }
    function mergePhaseStates(states) {
      var arr = asArray(states)
      if (!arr.length) return 'unknown'
      if (arr.indexOf('error') >= 0) return 'error'
      if (arr.indexOf('running') >= 0) return 'running'
      if (arr.indexOf('gate') >= 0) return 'gate'
      var allDone = true
      for (var i = 0; i < arr.length; i++) if (arr[i] !== 'done') allDone = false
      if (allDone) return 'done'
      if (arr.indexOf('pending') >= 0) return 'pending'
      if (arr.indexOf('skipped') >= 0) return 'skipped'
      return 'unknown'
    }
    /**
     * task → 分层画布视图：按 task.phase_order 合并成组（A+C / B / E）；
     * 没有 phase_order 时按 phases 顺序推，再没有给默认三段。D 不进任务阶段。
     */
    function phaseGroups(task) {
      var t = asObj(task)
      var mapped = mapPhases(t)
      var byId = {}
      for (var mi = 0; mi < mapped.length; mi++) byId[mapped[mi].id] = mapped[mi]
      var list = asArray(t.phases)
      var order = []
      var rawOrder = asArray(t.phase_order)
      for (var oi = 0; oi < rawOrder.length; oi++) {
        var s = String(rawOrder[oi] === undefined || rawOrder[oi] === null ? '' : rawOrder[oi]).trim()
        if (s && order.indexOf(s) < 0) order.push(s)
      }
      if (!order.length) {
        for (var pi = 0; pi < list.length; pi++) {
          var p = asObj(list[pi])
          var rawId = String(p.id || p.phase || p.name || p.key || '').trim()
          if (rawId && order.indexOf(rawId) < 0) order.push(rawId)
        }
      }
      if (!order.length) order = ['A+C', 'B', 'E']
      var out = []
      for (var i = 0; i < order.length; i++) {
        var pid = order[i]
        var ids = normPhaseIds(pid)
        var states = []
        var hitRaw = null
        for (var j = 0; j < ids.length; j++) { var e = byId[ids[j]]; if (e) states.push(e.state) }
        for (var k = 0; k < list.length; k++) {
          var r = asObj(list[k])
          var rids = phaseEntryIds(r)
          var match = false
          for (var q = 0; q < ids.length; q++) if (rids.indexOf(ids[q]) >= 0) { match = true; break }
          if (match && (!hitRaw || asArray(r.steps).length > asArray(hitRaw.steps).length)) hitRaw = r
        }
        var merged = mergePhaseStates(states)
        var state = hitRaw ? normalizePhaseState(hitRaw.state !== undefined ? hitRaw.state : hitRaw.status) : merged
        if (state === 'unknown' && merged !== 'unknown') state = merged
        var elapsed = hitRaw ? num(hitRaw.elapsed_ms) : null
        if (elapsed === null) {
          var sum = 0, any = false
          for (var a = 0; a < ids.length; a++) {
            var me = byId[ids[a]]
            if (me && me.elapsed_ms !== null) { sum += me.elapsed_ms; any = true }
          }
          if (any) elapsed = sum
        }
        var steps = hitRaw ? asArray(hitRaw.steps) : []
        out.push({
          id: pid, ids: ids, title: phaseGroupTitle(pid), state: state, raw: hitRaw,
          elapsed_ms: elapsed, steps: steps,
          mem_released: hitRaw ? hitRaw.mem_released : undefined,
          releasesMem: ids.indexOf('B') >= 0 || ids.indexOf('C') >= 0,
          error: hitRaw && hitRaw.error ? String(hitRaw.error) : '',
          warnings: asArray(hitRaw && hitRaw.warnings),
          stepsFallback: steps.length ? [] : ids.reduce(function (acc, id) {
            var def = null
            for (var d = 0; d < PHASE_DEFS.length; d++) if (PHASE_DEFS[d].id === id) def = PHASE_DEFS[d]
            return acc.concat(def ? asArray(def.nodes) : [])
          }, []),
        })
      }
      return out
    }
    function stepStateOf(s) {
      var o = asObj(s)
      return normalizePhaseState(o.state !== undefined ? o.state : (o.status !== undefined ? o.status : o.phase_state))
    }
    function stepProgressValue(s) {
      var p = num(asObj(s).progress)
      if (p === null) return null
      if (p > 1) p = p / 100
      return clamp(p, 0, 1)
    }

    // ---- 单遍解码 · 并行组（A+C 的 demux/shots/objects 收进一个共享框）----

    var PARALLEL_STEP_KEYS = ['demux', 'shots', 'objects']
    var PARALLEL_STEP_NAMES = { demux: '解封装 / PTS / 帧特征', shots: '镜头切分', objects: 'YOLOX-Nano 物体轨迹' }

    /** step 的并行组 key：后端 key=stage（demux/shots/objects），id 是中文 label；旧数据只有 id 也认 */
    function parallelStepKey(s) {
      var o = asObj(s)
      var raw = String(o.key || o.stage || '').trim().toLowerCase()
      if (PARALLEL_STEP_KEYS.indexOf(raw) >= 0) return raw
      var id = String(o.id || o.name || o.title || '').trim()
      var low = id.toLowerCase()
      if (PARALLEL_STEP_KEYS.indexOf(low) >= 0) return low
      for (var i = 0; i < PARALLEL_STEP_KEYS.length; i++) {
        if (PARALLEL_STEP_NAMES[PARALLEL_STEP_KEYS[i]] === id) return PARALLEL_STEP_KEYS[i]
      }
      return ''
    }
    function isParallelStepKey(k) {
      return PARALLEL_STEP_KEYS.indexOf(String(k === undefined || k === null ? '' : k).trim().toLowerCase()) >= 0
    }
    /** 该层是否「解封装与视觉」合并阶段（A+C）：ids 同时含 A 与 C */
    function isParallelPhaseGroup(g) {
      var ids = asArray(asObj(g).ids)
      return ids.indexOf('A') >= 0 && ids.indexOf('C') >= 0
    }
    /** 并行组总体状态：error > running > gate > done/pending/skipped/unknown（skipped 视作已定，不拉低 done） */
    function parallelGroupState(states) {
      var arr = asArray(states)
      if (!arr.length) return 'unknown'
      if (arr.indexOf('error') >= 0) return 'error'
      if (arr.indexOf('running') >= 0) return 'running'
      if (arr.indexOf('gate') >= 0) return 'gate'
      var allSettled = true
      for (var i = 0; i < arr.length; i++) if (arr[i] !== 'done' && arr[i] !== 'skipped') allSettled = false
      if (!allSettled) {
        if (arr.indexOf('pending') >= 0) return 'pending'
        return 'unknown'
      }
      var anyDone = false
      for (var j = 0; j < arr.length; j++) if (arr[j] === 'done') anyDone = true
      return anyDone ? 'done' : 'skipped'
    }
    /** 并行组总体状态 → 徽章文案 */
    function parallelGroupBadge(state) {
      if (state === 'running') return { cls: 'sense-chip is-audio', text: '运行中…' }
      if (state === 'done') return { cls: 'sense-chip is-ok', text: '完成 ✓' }
      if (state === 'error') return { cls: 'sense-chip is-bad', text: '出错' }
      if (state === 'gate') return { cls: 'sense-chip is-warn', text: '降级' }
      if (state === 'skipped') return { cls: 'sense-chip is-muted', text: '已跳过' }
      if (state === 'pending') return { cls: 'sense-chip is-muted', text: '待命' }
      return { cls: 'sense-chip is-muted', text: '未知' }
    }
    /** 单条细线视图：名称/状态/进度/耗时（全部来自现有 step 字段，不编造） */
    function parallelLineView(s, keyHint) {
      var o = asObj(s)
      var key = keyHint || parallelStepKey(o)
      var state = stepStateOf(o)
      var prog = stepProgressValue(o)
      var elapsed = num(o.elapsed_ms)
      var label = String(o.id || o.name || o.title || '')
      if (!label || isParallelStepKey(label)) label = PARALLEL_STEP_NAMES[key] || label || key || '—'
      var width = 0
      var pctText = ''
      if (state === 'done') { width = 100; pctText = '✓' }
      else if (state === 'skipped') { width = 0; pctText = '–' }
      else if (state === 'error') { width = prog !== null ? prog * 100 : 0; pctText = '✕' }
      else if (state === 'gate') { width = prog !== null ? prog * 100 : 0; pctText = '⚠' }
      else if (prog !== null) { width = prog * 100; pctText = Math.round(prog * 100) + '%' }
      else { width = 0; pctText = state === 'running' ? '…' : '—' }
      var summary = String(o.summary || o.note || o.message || '')
      var err = o.error ? String(o.error) : ''
      var ex = elapsed !== null ? fmtElapsedMs(elapsed) : ''
      var title = label + ' · ' + state + (elapsed !== null ? ' · 精确 ' + elapsed + ' ms' : '') + (summary ? ' · ' + summary : '') + (err ? ' · ' + err : '')
      return {
        key: key || 'step', label: label, state: state, progress: prog, width: clamp(width, 0, 100),
        pctText: pctText, elapsed_ms: elapsed, elapsedText: ex, summary: summary, error: err, title: title,
      }
    }
    /** A+C 层的并行组视图：按 demux→shots→objects 固定序，只画存在的线；组耗时取最慢一条（并行不累加） */
    function parallelGroupView(steps) {
      var arr = asArray(steps)
      var lines = []
      var seen = {}
      for (var i = 0; i < arr.length; i++) {
        var s = asObj(arr[i])
        var k = parallelStepKey(s)
        if (!k || seen[k]) continue
        seen[k] = true
        lines.push(parallelLineView(s, k))
      }
      lines.sort(function (a, b) { return PARALLEL_STEP_KEYS.indexOf(a.key) - PARALLEL_STEP_KEYS.indexOf(b.key) })
      var maxMs = null
      for (var j = 0; j < lines.length; j++) {
        var ms = lines[j].elapsed_ms
        if (ms !== null && (maxMs === null || ms > maxMs)) maxMs = ms
      }
      return {
        key: 'parallel', lines: lines, state: parallelGroupState(lines.map(function (l) { return l.state })),
        elapsed_ms: maxMs, partial: lines.length > 0 && lines.length < PARALLEL_STEP_KEYS.length,
      }
    }
    /**
     * 总进度（0–100 或 null=算不出）。优先 task.percent/progress；否则用子步骤：
     * 有权重（elapsed_ms）按权重加权，无权重等权；running 用 step.progress（没给按 0）。
     */
    function taskProgress(task) {
      var t = asObj(task)
      if (!Object.keys(t).length) return null
      var pnum = num(t.percent)
      if (pnum !== null) return clamp(pnum, 0, 100)
      var pr = num(t.progress)
      if (pr !== null) return clamp(pr <= 1 ? pr * 100 : pr, 0, 100)
      var groups = phaseGroups(t)
      var items = []
      for (var gi = 0; gi < groups.length; gi++) {
        var g = groups[gi]
        if (g.steps.length) {
          for (var si = 0; si < g.steps.length; si++) {
            var s = asObj(g.steps[si])
            items.push({ state: stepStateOf(s), progress: stepProgressValue(s), elapsed: num(s.elapsed_ms) })
          }
        } else {
          items.push({ state: g.state, progress: null, elapsed: g.elapsed_ms })
        }
      }
      if (!items.length) return null
      var totalW = 0, doneW = 0, hasWeight = false, anyEvidence = false
      for (var i = 0; i < items.length; i++) {
        var it = items[i]
        var w = it.elapsed !== null && it.elapsed > 0 ? it.elapsed : null
        if (w !== null) hasWeight = true
        if (it.progress !== null || it.state === 'done' || it.state === 'running' || it.state === 'error' || it.state === 'gate') anyEvidence = true
        if (w === null) w = 1
        totalW += w
        if (it.state === 'done') doneW += w
        else if (it.state === 'running') doneW += w * (it.progress !== null ? it.progress : 0)
      }
      if (!totalW || !(hasWeight || anyEvidence)) return null
      return clamp(doneW / totalW * 100, 0, 100)
    }
    /** 页签旁的小徽标文字：当前阶段 / 进度%（算不出百分比就只给阶段） */
    function tabTaskBadge(task) {
      var t = asObj(task)
      var cur = String(t.current_phase || '')
      if (!cur) {
        var groups = phaseGroups(t)
        for (var i = 0; i < groups.length; i++) if (groups[i].state === 'running') { cur = groups[i].id; break }
      }
      var p = taskProgress(t)
      var bits = []
      if (cur) bits.push(cur)
      if (p !== null) bits.push(p.toFixed(p >= 10 ? 0 : 1) + '%')
      return bits.join(' · ')
    }
    /** 脚条：公开页默认文案；扩页签传了 footerText 就用它的（tone 透传成 class 后缀） */
    function footerInfo(tabs, tabId) {
      var def = { text: '公开版不含人脸/情绪/摄像头 · 声明与能力一致 · 相关 ≠ 因果', tone: '' }
      var list = asArray(tabs)
      for (var i = 0; i < list.length; i++) {
        var t = asObj(list[i])
        if (String(t.id) !== String(tabId)) continue
        var ext = asObj(t.ext)
        var ft = ext.footerText
        if (typeof ft === 'string' && ft.trim()) {
          return { text: ft, tone: String(ext.tone || '').replace(/[^a-z0-9_-]/gi, '') }
        }
        break
      }
      return def
    }

    // ---- 物体轨迹密度热力带（可见 >20 条时；约 200 桶） ----

    function objectDensityBins(items, dur, nBins) {
      var arr = asArray(items)
      var n = Math.max(1, Math.min(400, Math.round(num(nBins) || 200)))
      var d = num(dur)
      if (d === null || d <= 0) {
        var mx = 0
        for (var i = 0; i < arr.length; i++) { var sp0 = itemSpan(arr[i]); if (sp0 && sp0.t1 > mx) mx = sp0.t1 }
        d = mx > 0 ? mx : 1
      }
      var bins = []
      for (var b = 0; b < n; b++) bins.push({ i: b, t0: d * b / n, t1: d * (b + 1) / n, count: 0, cats: {} })
      for (var j = 0; j < arr.length; j++) {
        var sp = itemSpan(arr[j])
        if (!sp) continue
        var mid = (sp.t0 + sp.t1) / 2
        var idx = Math.floor(mid / d * n)
        if (idx < 0) idx = 0
        if (idx >= n) idx = n - 1
        var bin = bins[idx]
        bin.count += 1
        var cls = String(asObj(arr[j]).cls || asObj(arr[j]).label || 'object')
        bin.cats[cls] = (bin.cats[cls] || 0) + 1
      }
      var maxCount = 0
      for (var k = 0; k < n; k++) if (bins[k].count > maxCount) maxCount = bins[k].count
      for (var q = 0; q < n; q++) {
        var bn = bins[q]
        var cats = bn.cats
        bn.top = Object.keys(cats).map(function (c) { return { cls: c, n: cats[c] } }).sort(function (x, y) { return y.n - x.n }).slice(0, 3)
        bn.alpha = bn.count > 0 ? 0.16 + 0.72 * (bn.count / (maxCount || 1)) : 0
        delete bn.cats
      }
      return bins
    }
    function densityBinTitle(bin) {
      var b = asObj(bin)
      var top = asArray(b.top).map(function (t) { return (t && t.cls ? t.cls : '') + ' ' + (t && t.n !== undefined ? t.n : '') }).join(' / ')
      return fmtShort(b.t0) + '–' + fmtShort(b.t1) + ' · ' + (num(b.count) || 0) + ' 条' + (top ? ' · Top ' + top : '')
    }

    // ---- 听觉轨密度：高密度（段数 > 20）时全片/1x/2x 进紧凑模式，5x/10x 展开文字 ----
    function audioLaneSegmentCount(rows) {
      var r = asObj(rows)
      var keys = ['speech', 'vad', 'acoustics', 'events', 'speakers']
      var n = 0
      for (var k = 0; k < keys.length; k++) {
        var arr = asArray(r[keys[k]])
        for (var i = 0; i < arr.length; i++) { if (itemSpan(arr[i])) n++ }
      }
      return n
    }
    function audioLaneCompact(zoom, segmentCount) {
      var z = String(zoom)
      var zNum = z === 'fit' ? 0 : (num(z) || 0)
      var n = num(segmentCount)
      return n !== null && n > 20 && zNum < 5
    }

    // ---- events 轨道虚拟化：只渲染可见窗口内的代表点 ----
    // 事件数 <= EV_DOTS_FULL_MAX 原样全量（不裁不聚合）；超过时按「横向滚动视口（左右留 overscan）」裁剪，
    // 且同一像素桶（EV_DOTS_BUCKET_PX）只留 1 个代表点——fit 全片可见时 2393 个点挤在 ~1200px 内本来
    // 就互相遮盖（点不到被压住的点），按像素聚合后每个可见像素列仍是可点击代表。
    var EV_DOTS_FULL_MAX = 400
    var EV_DOTS_BUCKET_PX = 6
    var EV_DOTS_OVERSCAN_PX = 24
    function visibleEventDots(events, opts) {
      var arr = asArray(events)
      var o = asObj(opts)
      var out = []
      var dur = num(o.dur) || 0
      var innerW = num(o.innerWidth) || 0
      var viewW = num(o.viewWidth) || 0
      var left = num(o.scrollLeft) || 0
      var overscan = num(o.overscanPx)
      if (overscan === null) overscan = EV_DOTS_OVERSCAN_PX
      var bucket = num(o.bucketPx)
      if (bucket === null || bucket <= 0) bucket = EV_DOTS_BUCKET_PX
      if (arr.length <= EV_DOTS_FULL_MAX || !(dur > 0) || !(innerW > 0)) {
        for (var i = 0; i < arr.length; i++) {
          var sp = itemSpan(arr[i])
          if (sp) out.push({ index: i, t0: sp.t0, t1: sp.t1, center: (sp.t0 + sp.t1) / 2 })
        }
        return out
      }
      var hasWindow = viewW > 0
      var loPx = hasWindow ? (left - overscan) : -Infinity
      var hiPx = hasWindow ? (left + viewW + overscan) : Infinity
      var seen = {}
      for (var j = 0; j < arr.length; j++) {
        var sp2 = itemSpan(arr[j])
        if (!sp2) continue
        var c = (sp2.t0 + sp2.t1) / 2
        var x = c / dur * innerW
        if (x < loPx || x > hiPx) continue
        var b = Math.floor(x / bucket)
        if (seen[b]) continue
        seen[b] = true
        out.push({ index: j, t0: sp2.t0, t1: sp2.t1, center: c })
      }
      return out
    }

    /** 首张亮度达标（或未报告亮度）的关键帧 → poster 文件名；没有返回 null */
    function pickPosterFrame(tl) {
      var t = asObj(tl)
      var vis = asObj(t.visual || asObj(asObj(t.tracks).visual))
      var kfs = asArray(vis.keyframes)
      for (var i = 0; i < kfs.length; i++) {
        var k = asObj(kfs[i])
        var name = frameBaseName(k.path || k.file || k.name || '')
        if (!name) continue
        var luma = num(k.mean_luma)
        if (luma === null) luma = num(k.luma)
        if (luma === null) luma = num(k.brightness)
        if (luma === null) luma = num(k.avg_luma)
        if (luma === null || luma >= 24) return { name: name, t: (itemSpan(k) || {}).t0 || 0, luma: luma }
      }
      return null
    }

    // ---- L1 检索/章节响应归一（后端未就绪时调用方隐藏） ----

    function outlineSections(d) {
      var o = asObj(d)
      var inner = asObj(o.outline)
      var arr = asArray(o.sections)
      if (!arr.length) arr = asArray(o.segments)
      if (!arr.length) arr = asArray(inner.sections)
      if (!arr.length) arr = asArray(inner.segments)
      var out = []
      for (var i = 0; i < arr.length; i++) {
        var s = asObj(arr[i])
        var sp = itemSpan(s)
        if (!sp) continue
        out.push({ t0: sp.t0, t1: sp.t1, text: String(s.summary || s.title || s.text || s.label || '').slice(0, 40) })
      }
      return out
    }
    function searchHits(d) {
      var o = asObj(d)
      var arr = asArray(o.hits)
      if (!arr.length) arr = asArray(o.results)
      if (!arr.length) arr = asArray(o.items)
      var out = []
      for (var i = 0; i < arr.length; i++) {
        var x = asObj(arr[i])
        var sp = itemSpan(x)
        var t0 = sp ? sp.t0 : num(x.t0)
        if (t0 === null) continue
        out.push({
          t0: t0, t1: sp ? sp.t1 : num(x.t1), track: String(x.track || ''),
          snippet: String(x.snippet || x.text || x.summary || x.content || ''),
        })
      }
      return out
    }

    // =======================================================================
    // 五项扩展纯函数（可离线单测）：全库检索 / 高光剪辑点 / VLM 复核 / 字幕 / 纪要
    // =======================================================================

    /** 秒 → mm:ss（整数秒；null → '--:--'） */
    function fmtClockShort(t) {
      var n = num(t)
      if (n === null) return '--:--'
      if (n < 0) n = 0
      var total = Math.floor(n)
      var m = Math.floor(total / 60)
      return pad2(m) + ':' + pad2(total - m * 60)
    }

    /** VLM 复核 verdict → 中文标签（未知原样；空 → 未给出） */
    function reviewVerdictLabel(v) {
      var s = String(v === undefined || v === null ? '' : v).trim().toLowerCase()
      if (s === 'supports') return '支持'
      if (s === 'contradicts') return '矛盾'
      if (s === 'insufficient') return '证据不足'
      if (s === 'unclear') return '看不清'
      return s || '未给出'
    }

    /** VLM 复核 verdict → 芯片色调 class */
    function reviewVerdictTone(v) {
      var s = String(v === undefined || v === null ? '' : v).trim().toLowerCase()
      if (s === 'supports') return 'is-ok'
      if (s === 'contradicts') return 'is-bad'
      if (s === 'insufficient' || s === 'unclear') return 'is-warn'
      return 'is-muted'
    }

    var REVIEW_ERR_TEXT = {
      ERR_MEMORY_LOW: '可用内存不足（内存门）',
      INSUFFICIENT_MEMORY: '可用内存不足（内存门）',
      ERR_HEAVY_LOCK_BUSY: '重模型正被占用（稍后再试）',
      ERR_EAR_BUSY: '侧耳正在处理（稍后再试）',
      ERR_VLM_UNAVAILABLE: '本地 VLM 不可用（模型未配置或缺失）',
      ERR_NO_FRAMES: '窗口内没有可用关键帧，无法复核',
      ERR_NO_KEYFRAMES: '窗口内没有可用关键帧，无法复核',
      ERR_TIMEOUT: 'VLM 复核超时（稍后再试）',
      ERR_PROXY_MISSING: 'Host 同源代理未就绪（需要 Host 半加载 /api/our-sense 路由）',
      ERR_NETWORK: '连接不到 Host 接口（插件可能还没生效）',
    }

    /** VLM 复核错误 → 可读文本（错误码映射 + 原文）；不伪造成功 */
    function reviewErrText(code, message) {
      var c = String(code === undefined || code === null ? '' : code).trim()
      var m = shortError(message === undefined || message === null ? '' : message)
      if (REVIEW_ERR_TEXT[c]) {
        var base = REVIEW_ERR_TEXT[c]
        if (!m) return base
        if (base === '可用内存不足（内存门）') {
          // 后端错误串已带「可用内存不足：…」或「可用内存不足（内存门）：…」时，去掉重复前缀只保留一次
          var stripped = m.replace(/^可用内存不足（内存门）[：:]\s*/, '').replace(/^可用内存不足[：:]\s*/, '')
          return stripped ? base + '：' + stripped : base
        }
        return base + '：' + m
      }
      return m || c || 'VLM 复核失败'
    }

    /**
     * get /models 的 vlm_runtime → VLM 复核状态条视图（实际字段：available_gib / min_available_gib /
     * memory_ok / can_run / blocked_by / inference_running）。字段缺失如实显示 —，不编数字。
     * 只有明确 memory_ok === false 才置灰按钮；其余未知/忙/不可用仍可点，由后端错误兜底。
     */
    function vlmMemoryStatus(models) {
      var vr = asObj(asObj(models).vlm_runtime)
      var avail = num(vr.available_gib)
      var need = num(vr.min_available_gib)
      if (need === null) need = 6.0
      var memOk = typeof vr.memory_ok === 'boolean' ? vr.memory_ok : (typeof vr.can_run === 'boolean' && avail !== null ? (avail >= need) : null)
      var blocked = asArray(vr.blocked_by).map(String)
      if (memOk === null && blocked.indexOf('ERR_MEMORY_LOW') >= 0) memOk = false
      var running = vr.inference_running === true
      var text = '本机可用 ' + (avail === null ? '—' : fmtNum(avail, 2)) + ' GiB / 需 ≥ ' + fmtNum(need, 1) + ' GiB'
      var hint = ''
      if (memOk === false || blocked.indexOf('ERR_MEMORY_LOW') >= 0) hint = '本机内存不足，稍后再试；释放内存后可复核'
      else if (blocked.indexOf('ERR_VLM_UNAVAILABLE') >= 0) hint = '本地 VLM 不可用（模型未配置或缺失）；仍可点击由后端确认'
      else if (blocked.indexOf('ERR_HEAVY_LOCK_BUSY') >= 0 || running) hint = '本地 VLM 正在复核（稍后再试）'
      return {
        availableGib: avail, needGib: need, memOk: memOk,
        canClick: memOk !== false,
        text: text, hint: hint,
        blockedBy: blocked, running: running,
      }
    }

    /** 组合 code + message 的可读报错（不重复前缀） */
    function apiErrText(code, message) {
      var c = String(code === undefined || code === null ? '' : code).trim()
      var m = shortError(message === undefined || message === null ? '' : message)
      if (!c) return m || '未知错误'
      if (!m) return c
      return m.indexOf(c) >= 0 ? m : m + '（' + c + '）'
    }

    /** 全库检索响应 → 展示模型（缺字段容错；t0 缺失保持 null，不伪造时间码） */
    function librarySearchView(d) {
      var data = asObj(d)
      var raw = asArray(data.hits)
      var hits = []
      for (var i = 0; i < raw.length; i++) {
        var o = asObj(raw[i])
        var id = String(o.id !== undefined && o.id !== null ? o.id : (o.media_id !== undefined && o.media_id !== null ? o.media_id : ''))
        var t0 = num(o.t0)
        hits.push({
          id: id, track: String(o.track || ''), t0: t0, t1: num(o.t1),
          timeText: t0 === null ? '—' : fmtClockShort(t0),
          title: String(o.media_title || o.title || ''),
          text: String(o.text !== undefined && o.text !== null ? o.text : (o.snippet || '')),
          score: num(o.score),
        })
      }
      var total = num(data.total)
      var returned = num(data.returned)
      var scanned = num(data.scanned_media)
      return {
        ok: data.ok !== false,
        query: String(data.query || ''),
        total: total !== null ? total : hits.length,
        returned: returned !== null ? returned : hits.length,
        scannedMedia: scanned,
        hits: hits,
        warnings: asArray(data.warnings).map(function (w) { return String(w) }),
      }
    }

    /** GET /api/sense/library → { mediaCount, media:[{id,duration_s,durationText}] }；media_count 缺失用 media 长度 */
    function libraryView(d) {
      var data = asObj(d)
      var media = asArray(data.media).map(function (m) {
        var o = asObj(m)
        var dur = num(o.duration_s)
        return {
          id: String(o.id || o.media_id || ''),
          duration_s: dur,
          durationText: dur === null ? '—' : fmtShort(dur),
        }
      }).filter(function (m) { return !!m.id })
      var cnt = num(data.media_count)
      return { mediaCount: cnt !== null ? cnt : media.length, media: media }
    }

    // 全库检索默认只查原始事实轨（不含派生 summary / scenes）；「含摘要」勾选后追加 summary
    var LIBRARY_FACT_TRACKS = ['speech', 'ocr', 'events', 'objects', 'shots', 'speakers']
    var LIBRARY_SUMMARY_TRACK = 'summary'
    function libraryTracksParam(includeSummary) {
      var arr = LIBRARY_FACT_TRACKS.slice()
      if (includeSummary === true) arr.push(LIBRARY_SUMMARY_TRACK)
      return arr.join(',')
    }

    /** 分组标题去重：标题与 media_id 相同时只显示一次（primary 只出一次，secondary 可为空） */
    function libraryGroupLabels(group) {
      var g = asObj(group)
      var id = String(g.id || '')
      var title = String(g.title || '').trim()
      if (!title || title === id) return { primary: id || title || '未知素材', secondary: '' }
      return { primary: title, secondary: id }
    }

    /** HTML 文本转义（只用于需要拼 HTML 字符串的场合；界面用 highlightKeywordParts 生成 <mark> 元素，不拼 HTML） */
    function escapeHtmlText(s) {
      return String(s === undefined || s === null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
    }

    /**
     * 关键词高亮分段（大小写不敏感，字面量匹配，不区分正则）→ [{text, hit}]。
     * 返回纯文本分段给 UI 用 <mark> 元素渲染：原文本里的 < > & 始终是文本节点，不会被解析成 HTML（无注入）。
     */
    function highlightKeywordParts(text, q) {
      var src = String(text === undefined || text === null ? '' : text)
      var needle = String(q === undefined || q === null ? '' : q).trim()
      if (!needle) return src ? [{ text: src, hit: false }] : []
      var lower = src.toLowerCase()
      var nl = needle.toLowerCase()
      var out = []
      var pos = 0
      while (true) {
        var idx = lower.indexOf(nl, pos)
        if (idx < 0) break
        if (idx > pos) out.push({ text: src.slice(pos, idx), hit: false })
        out.push({ text: src.slice(idx, idx + nl.length), hit: true })
        pos = idx + nl.length
      }
      if (pos < src.length) out.push({ text: src.slice(pos), hit: false })
      return out
    }

    var HIGHLIGHT_CUT_DISPLAY = 12

    /** 0–100 相对分 → 精简文本（整数/去尾零）：100 → '100'，88.5 → '88.5' */
    function fmtHighlightScore(v) {
      var n = num(v)
      if (n === null) return '—'
      return String(Math.round(n * 10) / 10)
    }

    /**
     * 前端兜底合并重叠候选：overlap / min(lenA, lenB) > 0.7 时合并成一条
     * （取较长覆盖 union；取较高 score；reasons 合并去重；空 clipId 用对方的；高分者的 preview/keyframe 优先）。
     * 输入为 highlightsView 内部的候选对象（t0/t1/score/reasons/previewText/keyframeT/clipId…）。
     */
    function mergeHighlightOverlaps(list) {
      var arr = []
      var raw = asArray(list)
      for (var a = 0; a < raw.length; a++) {
        var x = asObj(raw[a])
        var t0 = num(x.t0); if (t0 === null) continue
        var t1 = num(x.t1); if (t1 === null || t1 <= t0) t1 = t0 + 1
        arr.push({
          clipId: String(x.clipId || ''), t0: t0, t1: t1,
          score: num(x.score),
          reasons: asArray(x.reasons).map(String),
          previewText: String(x.previewText || ''),
          keyframeT: num(x.keyframeT),
          evidenceKind: String(x.evidenceKind || 'derived_score'),
          signals: asObj(x.signals),
        })
      }
      arr.sort(function (p, q) { return p.t0 - q.t0 || ((q.score === null ? -1 : q.score) - (p.score === null ? -1 : p.score)) })
      var out = []
      for (var i = 0; i < arr.length; i++) {
        var cur = arr[i]
        var merged = false
        for (var j = 0; j < out.length; j++) {
          var prev = out[j]
          var inter = Math.min(cur.t1, prev.t1) - Math.max(cur.t0, prev.t0)
          var minLen = Math.min(cur.t1 - cur.t0, prev.t1 - prev.t0)
          if (inter > 0 && minLen > 0 && inter / minLen > 0.7) {
            prev.t0 = Math.min(prev.t0, cur.t0)
            prev.t1 = Math.max(prev.t1, cur.t1)
            var curHigher = cur.score !== null && (prev.score === null || cur.score > prev.score)
            if (curHigher) {
              prev.score = cur.score
              if (cur.previewText) prev.previewText = cur.previewText
              if (cur.keyframeT !== null) prev.keyframeT = cur.keyframeT
              prev.evidenceKind = cur.evidenceKind
            }
            for (var k = 0; k < cur.reasons.length; k++) {
              if (prev.reasons.indexOf(cur.reasons[k]) < 0) prev.reasons.push(cur.reasons[k])
            }
            if (prev.reasons.length > 4) prev.reasons = prev.reasons.slice(0, 4)
            if (!prev.clipId && cur.clipId) prev.clipId = cur.clipId
            merged = true
            break
          }
        }
        if (!merged) out.push(cur)
      }
      return out
    }

    /**
     * POST highlights 响应 → 展示模型。
     * 新契约：clip_id/t0/t1/score(0–100)/evidence_kind:"derived_score"/reasons[]/preview_text/keyframe_t；
     * 兼容旧字段 reason / signals。展示前对重叠度 > 0.7 的候选做一次前端兜底合并。
     */
    function highlightsView(d) {
      var data = asObj(d)
      var rawHs = []
      var rawH = asArray(data.highlights)
      for (var i = 0; i < rawH.length; i++) {
        var o = asObj(rawH[i])
        var t0 = num(o.t0); var t1 = num(o.t1)
        if (t0 === null) continue
        if (t1 === null || t1 <= t0) t1 = t0 + 1
        var sc = num(o.score)
        var reasons = asArray(o.reasons).map(function (r) {
          return typeof r === 'string' ? r : String(asObj(r).text || asObj(r).reason || '')
        }).filter(function (x) { return !!x })
        if (!reasons.length && o.reason) reasons.push(String(o.reason))
        var kt = num(o.keyframe_t)
        rawHs.push({
          clipId: String(o.clip_id || ''),
          t0: t0, t1: t1,
          score: sc,
          reasons: reasons,
          previewText: String(o.preview_text || ''),
          keyframeT: kt,
          evidenceKind: String(o.evidence_kind || 'derived_score'),
          signals: asObj(o.signals),
        })
      }
      var mergedHs = mergeHighlightOverlaps(rawHs)
      var hs = mergedHs.map(function (m) {
        return {
          clipId: m.clipId,
          t0: m.t0, t1: m.t1,
          timeText: fmtShort(m.t0) + '–' + fmtShort(m.t1),
          score: m.score, scoreText: fmtHighlightScore(m.score),
          reasons: m.reasons,
          reason: m.reasons.join('；'),
          previewText: m.previewText,
          keyframeT: m.keyframeT, keyframeText: m.keyframeT === null ? '' : fmtShort(m.keyframeT),
          evidenceKind: m.evidenceKind,
          signals: m.signals,
        }
      })
      var cuts = []
      var rawC = asArray(data.cut_points)
      for (var j = 0; j < rawC.length; j++) {
        var c = asObj(rawC[j])
        var t = num(c.t)
        if (t === null) continue
        var cs = num(c.score)
        cuts.push({
          t: t, timeText: fmtShort(t),
          kind: String(c.kind || 'cut'),
          score: cs, scoreText: cs === null ? '—' : fmtNum(cs, 2),
          confidenceText: cs === null ? '—' : fmtNum(cs, 2),
          reason: String(c.reason || ''),
        })
      }
      return {
        highlights: hs,
        cutPoints: cuts,
        cutsShown: cuts.slice(0, HIGHLIGHT_CUT_DISPLAY),
        cutLimit: HIGHLIGHT_CUT_DISPLAY,
        stats: asObj(data.stats),
        notes: asArray(data.notes).map(function (x) { return typeof x === 'string' ? x : JSON.stringify(x) }),
      }
    }

    // ---- 轻量中英标签映射（AudioSet 事件 / COCO 物体）；未知标签保留原样 ----
    var AUDIOSET_ZH = {
      speech: '语音', patter: '脚步/轻拍', vehicle: '车辆', laughter: '笑声', laugh: '笑声',
      applause: '掌声', clapping: '掌声', clap: '掌声', music: '音乐', singing: '歌唱',
      cough: '咳嗽', sneeze: '喷嚏', silence: '静默', footsteps: '脚步声', footstep: '脚步声',
      water: '水声', bell: '铃声', alarm: '警报', siren: '警笛', door: '门声', knock: '敲击',
      typing: '打字声', telephone: '电话铃声', ringtone: '铃声', car: '汽车', traffic: '交通噪声',
      television: '电视声', radio: '广播声', bird: '鸟叫', dog: '狗叫', cat: '猫叫',
      baby: '婴儿声', child_speech: '儿童语音', chatter: '交谈', conversation: '对话',
      narration: '旁白', whisper: '耳语', crying: '哭声', sobbing: '抽泣', screaming: '尖叫',
      shouting: '喊叫', crowd: '人群', cheer: '欢呼', inside_small_room: '室内', outside: '室外',
      noise: '噪声', static: '静电噪声', thump: '闷响', bang: '巨响', glass: '玻璃声', crash: '碰撞声',
    }
    var OBJECT_ZH = {
      person: '人', cell_phone: '手机', cup: '杯子', bottle: '瓶子', chair: '椅子',
      laptop: '笔记本电脑', tv: '电视', book: '书', car: '汽车', dog: '狗', cat: '猫', bird: '鸟',
      bicycle: '自行车', bus: '公交车', train: '火车', truck: '卡车', handbag: '手提包',
      backpack: '背包', umbrella: '雨伞', knife: '刀', spoon: '勺子', bowl: '碗',
      banana: '香蕉', apple: '苹果', cake: '蛋糕', dining_table: '餐桌', couch: '沙发',
      bed: '床', toilet: '马桶', sink: '水槽', refrigerator: '冰箱', clock: '时钟',
      keyboard: '键盘', mouse: '鼠标', remote: '遥控器', microwave: '微波炉', oven: '烤箱',
      toaster: '烤面包机', vase: '花瓶', potted_plant: '盆栽', scissors: '剪刀',
      teddy_bear: '泰迪熊', toothbrush: '牙刷', fork: '叉子', wine_glass: '酒杯',
      traffic_light: '红绿灯', stop_sign: '停车标志', fire_hydrant: '消防栓', bench: '长椅',
    }
    function labelKey(raw) { return String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase().replace(/[\s\-]+/g, '_') }
    /** AudioSet 标签 → 中文（英文括注）；未知保留原样 */
    function audiosetLabelText(raw) {
      var s = String(raw === undefined || raw === null ? '' : raw).trim()
      if (!s) return ''
      var key = labelKey(s)
      var zh = AUDIOSET_ZH[key]
      if (!zh) {
        var head = key.split(/[_,;]/)[0]
        if (head && AUDIOSET_ZH[head]) zh = AUDIOSET_ZH[head]
      }
      if (!zh) return s
      return zh + '（' + s + '）'
    }
    /** 物体标签 → 中文（英文括注）；未知保留原样 */
    function objectLabelText(raw) {
      var s = String(raw === undefined || raw === null ? '' : raw).trim()
      if (!s) return ''
      var zh = OBJECT_ZH[labelKey(s)]
      if (!zh) return s
      return zh + '（' + s + '）'
    }

    /** POST /api/sense/notes 或 live.notes → 展示模型（抽取式纪要） */
    function notesView(d) {
      var data = asObj(d)
      var points = []
      var rawP = asArray(data.points)
      for (var i = 0; i < rawP.length; i++) {
        var o = asObj(rawP[i])
        var text = String(o.text === undefined || o.text === null ? '' : o.text).trim()
        if (!text) continue
        var t0 = num(o.t0); var t1 = num(o.t1)
        var tm = t0 === null ? '—' : fmtClockShort(t0) + ((t1 !== null && t1 > t0) ? '–' + fmtClockShort(t1) : '')
        points.push({ t0: t0, t1: t1, timeText: tm, text: text })
      }
      var keywords = []
      var rawK = asArray(data.keywords)
      for (var k = 0; k < rawK.length; k++) {
        var kw = rawK[k]
        var ks = typeof kw === 'string' ? kw : String(asObj(kw).word || asObj(kw).keyword || asObj(kw).text || '')
        ks = ks.trim()
        if (ks) keywords.push(ks)
      }
      var eventLabels = []
      var rawE = asArray(data.event_labels)
      for (var e = 0; e < rawE.length; e++) {
        var ev = rawE[e]
        var label = typeof ev === 'string' ? ev : String(asObj(ev).label || asObj(ev).name || '')
        label = label.trim()
        if (!label) continue
        var cnt = typeof ev === 'string' ? null : num(asObj(ev).count)
        eventLabels.push({ label: label, count: cnt, text: audiosetLabelText(label) + (cnt !== null ? ' ×' + cnt : '') })
      }
      var spk = num(data.speaker_count)
      var winRaw = asArray(data.window)
      var win = winRaw.length === 2 && num(winRaw[0]) !== null && num(winRaw[1]) !== null ? [num(winRaw[0]), num(winRaw[1])] : null
      return {
        extractive: data.extractive !== false,
        generated: data.generated === true,
        window: win,
        windowText: win ? fmtShort(win[0]) + '–' + fmtShort(win[1]) : '',
        points: points,
        keywords: keywords,
        eventLabels: eventLabels,
        speakerCount: spk,
        note: String(data.note || ''),
      }
    }

    /** 纪要是否值得渲染（有任一内容） */
    function notesHasContent(v) {
      var n = asObj(v)
      return asArray(n.points).length > 0 || asArray(n.keywords).length > 0 || asArray(n.eventLabels).length > 0 || !!n.note
    }

    /** speech 段 → 规范化字幕段 [{t0,t1,text,speaker}]（按 t0 升序；无文本/时间无效丢弃） */
    function normalizeSpeechSegments(speech) {
      var out = []
      var arr = asArray(speech)
      for (var i = 0; i < arr.length; i++) {
        var o = asObj(arr[i])
        var text = String(o.text !== undefined && o.text !== null ? o.text : (o.content !== undefined && o.content !== null ? o.content : '')).trim()
        if (!text) continue
        var t0 = num(o.t0); if (t0 === null) t0 = num(o.start); if (t0 === null) t0 = num(o.t)
        var t1 = num(o.t1); if (t1 === null) t1 = num(o.end)
        if (t0 === null || t1 === null || t1 < t0) continue
        var speaker = o.speaker !== undefined && o.speaker !== null ? String(o.speaker).trim() : ''
        out.push({ t0: t0, t1: t1, text: text, speaker: speaker })
      }
      out.sort(function (a, b) { return a.t0 - b.t0 })
      return out
    }

    /** 按 currentTime 选当前字幕段：t ∈ [t0,t1] 的第一个命中；无命中 → null */
    function pickSubtitleAt(speech, t) {
      var n = num(t)
      if (n === null) return null
      var segs = normalizeSpeechSegments(speech)
      for (var i = 0; i < segs.length; i++) {
        if (n >= segs[i].t0 && n <= segs[i].t1) {
          var s = segs[i]
          return {
            t0: s.t0, t1: s.t1, text: s.text, speaker: s.speaker,
            timeText: fmtClockShort(s.t0),
            rangeText: fmtClockShort(s.t0) + '–' + fmtClockShort(s.t1),
          }
        }
      }
      return null
    }

    // 无障碍字幕字号：24 / 32 / 40 / 48 四档，localStorage 记忆（默认 24）
    var SUBTITLE_SIZES = [
      { id: '24', label: '标准 24px', px: 24 },
      { id: '32', label: '大 32px', px: 32 },
      { id: '40', label: '超大 40px', px: 40 },
      { id: '48', label: '特大 48px', px: 48 },
    ]
    var SUBTITLE_SIZE_KEY = 'our-sense.subtitle.px'
    function normalizeSubtitlePx(v) {
      var n = num(v)
      return (n === 24 || n === 32 || n === 40 || n === 48) ? n : 24
    }
    function subtitleSizePx(id) { return normalizeSubtitlePx(id) }
    function readStoredSubtitlePx(storage) {
      try {
        var st = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
        if (!st) return 24
        return normalizeSubtitlePx(st.getItem(SUBTITLE_SIZE_KEY))
      } catch (e) { return 24 }
    }
    // 同一页面内共享字号：离线无障碍字幕与实时双栏字幕流订阅同一值（localStorage 负责跨会话记忆）
    var SUBTITLE_PX_SUBS = []
    function subscribeSubtitlePx(fn) {
      if (typeof fn !== 'function') return function () {}
      SUBTITLE_PX_SUBS.push(fn)
      return function () {
        var i = SUBTITLE_PX_SUBS.indexOf(fn)
        if (i >= 0) SUBTITLE_PX_SUBS.splice(i, 1)
      }
    }
    function notifySubtitlePx(px) {
      var n = normalizeSubtitlePx(px)
      for (var i = 0; i < SUBTITLE_PX_SUBS.length; i++) {
        try { SUBTITLE_PX_SUBS[i](n) } catch (e) { /* ignore */ }
      }
    }
    function writeStoredSubtitlePx(px, storage) {
      var n = normalizeSubtitlePx(px)
      try {
        var st = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
        if (st) st.setItem(SUBTITLE_SIZE_KEY, String(n))
      } catch (e) { /* ignore */ }
      notifySubtitlePx(n)
      return n
    }

    /** 当前时刻之后的下一句 speech 段（真实数据；无则 null） */
    function nextSubtitleAfter(speech, t) {
      var n = num(t)
      if (n === null) n = 0
      var segs = normalizeSpeechSegments(speech)
      for (var i = 0; i < segs.length; i++) {
        if (segs[i].t0 > n) return segs[i]
      }
      return null
    }

    /** 无语音时段字幕空态提示：下一句时间（真实数据）或「当前没有语音字幕段」；空素材如实说明无转写 */
    function subtitleGapText(speech, t) {
      var segs = normalizeSpeechSegments(speech)
      if (!segs.length) return '该素材没有 speech 转写 · 当前没有语音字幕段'
      var nx = nextSubtitleAfter(segs, t)
      if (nx) return '当前时刻没有语音字幕段 · 下一句 ' + fmtClockShort(nx.t0)
      return '当前没有语音字幕段'
    }

    /** live.subtitles → 展示模型（容错缺失；recent 只留最近 limit 条，默认 3） */
    function liveSubtitlesView(subtitles, limit) {
      var present = !!(subtitles && typeof subtitles === 'object' && !Array.isArray(subtitles))
      var s = asObj(subtitles)
      var lim = num(limit); if (lim === null || lim <= 0) lim = 3
      var recent = []
      var raw = asArray(s.recent)
      for (var i = 0; i < raw.length; i++) {
        var o = asObj(raw[i])
        var text = String(o.text === undefined || o.text === null ? '' : o.text).trim()
        if (!text) continue
        var t0 = num(o.t0); var t1 = num(o.t1)
        var badges = []
        var rawEv = asArray(o.events)
        if (!rawEv.length) rawEv = asArray(o.event)
        if (!rawEv.length) rawEv = asArray(o.sound_events)
        for (var e = 0; e < rawEv.length; e++) {
          var ev = rawEv[e]
          var evRaw = typeof ev === 'string' ? ev : String(asObj(ev).label || asObj(ev).kind || asObj(ev).name || asObj(ev).type || '')
          var badge = eventBadgeText(evRaw)
          if (badge) badges.push(badge)
        }
        var rawBg = asArray(o.badges)
        for (var bi = 0; bi < rawBg.length; bi++) {
          var bg = eventBadgeText(typeof rawBg[bi] === 'string' ? rawBg[bi] : String(asObj(rawBg[bi]).label || asObj(rawBg[bi]).text || ''))
          if (bg) badges.push(bg)
        }
        recent.push({
          t0: t0, t1: t1, text: text,
          speaker: o.speaker !== undefined && o.speaker !== null ? String(o.speaker).trim() : '',
          timeText: t0 === null ? '' : fmtClockShort(t0),
          badges: badges,
        })
      }
      if (recent.length > lim) recent = recent.slice(recent.length - lim)
      var partial = String(s.partial === undefined || s.partial === null ? '' : s.partial).trim()
      return {
        present: present,
        ok: s.ok !== false,
        running: s.running === true,
        source: String(s.source || ''),
        partial: partial,
        recent: recent,
        hasData: present && (!!partial || recent.length > 0),
      }
    }

    /** 判定 id 提取：judge 响应顶层 judgment_id（不用 id —— 那是 media id） */
    function judgmentIdOf(resp) {
      var r = asObj(resp)
      var jid = r.judgment_id
      if (jid === undefined || jid === null || jid === '') {
        var card = asObj(r.card)
        jid = card.judgment_id
      }
      return jid === undefined || jid === null ? '' : String(jid)
    }

    // ---- 全库检索：命中按素材分组 ----
    /** 全库检索 hits 按素材分组（保持首次出现顺序；title 来自 media_title/title，缺省用 id） */
    function librarySearchGroups(view) {
      var v = asObj(view)
      var hits = asArray(v.hits)
      var groups = []
      var idx = {}
      for (var i = 0; i < hits.length; i++) {
        var h = asObj(hits[i])
        var id = String(h.id || '')
        var key = id || '(unknown)'
        if (idx[key] === undefined) {
          idx[key] = groups.length
          groups.push({ id: id, title: String(h.title || id || '未知素材'), hits: [] })
        }
        groups[idx[key]].hits.push(h)
      }
      return groups
    }

    // ---- VLM 复核（新契约 vlm_review.claim_checks；兼容旧 review） ----
    var CLAIM_VERDICT_LABELS = {
      visual_consistent: '视觉一致',
      visual_conflict: '视觉冲突',
      visual_insufficient: '证据不足',
    }
    function claimVerdictLabel(v) {
      var s = String(v === undefined || v === null ? '' : v).trim().toLowerCase()
      return CLAIM_VERDICT_LABELS[s] || s || '未给出'
    }
    function claimVerdictTone(v) {
      var s = String(v === undefined || v === null ? '' : v).trim().toLowerCase()
      if (s === 'visual_consistent') return 'is-ok'
      if (s === 'visual_conflict') return 'is-bad'
      if (s === 'visual_insufficient') return 'is-warn'
      return 'is-muted'
    }

    /** VLM 复核响应 → 展示模型（vlm_review.claim_checks 优先；兼容旧 review 字段） */
    function reviewView(d) {
      var data = asObj(d)
      var vlm = asObj(data.vlm_review)
      var old = asObj(data.review)
      var isNew = Object.keys(vlm).length > 0
      var src = isNew ? vlm : old
      var checks = []
      var rawC = asArray(src.claim_checks)
      for (var i = 0; i < rawC.length; i++) {
        var c = asObj(rawC[i])
        var ft = num(c.frame_t)
        var verdict = String(c.verdict || '').trim().toLowerCase()
        checks.push({
          claimIndex: num(c.claim_index),
          verdict: verdict,
          verdictLabel: claimVerdictLabel(verdict),
          tone: claimVerdictTone(verdict),
          visibleBasis: String(c.visible_basis || ''),
          frameT: ft,
          frameText: ft === null ? '' : fmtShort(ft),
        })
      }
      var frames = asArray(src.frames)
      return {
        id: data.id !== undefined && data.id !== null ? String(data.id) : '',
        shape: isNew ? 'vlm_review' : (Object.keys(old).length ? 'review' : 'none'),
        model: String(src.model || ''),
        memoryTier: String(src.memory_tier || ''),
        framesUsed: num(src.frames_used),
        reviewedAt: String(src.reviewed_at || ''),
        verdict: String(src.verdict || '').trim().toLowerCase(),
        verdictLabel: reviewVerdictLabel(src.verdict),
        answer: String(src.answer || ''),
        evidenceKind: String(src.evidence_kind || 'model_inference'),
        confidence: String(src.confidence || 'low'),
        reviewedBy: String(src.reviewed_by || (isNew ? 'vlm_local' : '')),
        claimChecks: checks,
        caveat: String(src.caveat || ''),
        frames: frames,
        t0: num(src.t0), t1: num(src.t1),
      }
    }

    // ---- 高光导出 URL ----
    var HIGHLIGHT_EXPORT_FORMATS = ['edl', 'srt', 'md']
    function highlightExportUrl(id, format) {
      var f = String(format === undefined || format === null ? 'edl' : format).toLowerCase()
      if (HIGHLIGHT_EXPORT_FORMATS.indexOf(f) < 0) f = 'edl'
      return BASE + '/api/sense/media/' + encodeURIComponent(String(id === undefined || id === null ? '' : id)) + '/highlights/export?format=' + f
    }

    // ---- 说话人（匿名色标 + 文字前缀） ----
    function speakerCore(sp) {
      var s = String(sp === undefined || sp === null ? '' : sp).trim()
      if (!s) return ''
      var m = s.match(/^(?:说话人|speaker|spk)[\s_\-#]*([A-Za-z0-9]+)$/i)
      if (m) return m[1].toUpperCase()
      return s.toUpperCase()
    }
    /** 实时字幕流的说话人编号：[A] / [B] */
    function liveSpeakerTag(sp) {
      var c = speakerCore(sp)
      return c ? '[' + c + ']' : ''
    }
    /** 离线字幕的无障碍前缀：[说话人 A] */
    function offlineSpeakerLabel(sp) {
      var s = String(sp === undefined || sp === null ? '' : sp).trim()
      if (!s) return ''
      return '[说话人 ' + speakerCore(s) + ']'
    }
    /** 说话人匿名色标索引 0..5（稳定哈希；不泄露身份） */
    function speakerColorIdx(sp) {
      var c = speakerCore(sp)
      if (!c) return 0
      var h = 0
      for (var i = 0; i < c.length; i++) h = (h * 31 + c.charCodeAt(i)) % 997
      return Math.abs(h) % 6
    }

    // ---- 非语音事件角标（tracks.audio.events / 实时 subtitles 行内 events） ----
    var SOUND_EVENT_LABELS = {
      applause: '掌声', clap: '掌声', clapping: '掌声', cheers: '欢呼', cheer: '欢呼',
      laugh: '笑声', laughter: '笑声', giggle: '笑声',
      music: '音乐', cough: '咳嗽', sneeze: '喷嚏', cry: '哭声', crying: '哭声',
      bark: '狗叫', dog_bark: '狗叫', alarm: '警报', bell: '铃声', ring: '铃声',
      phone: '电话', door: '门声', knock: '敲门', gunshot: '枪声', explosion: '爆炸',
      silence: '静音', noise: '噪声', speech: '', voice: '', transcript: '',
    }
    /** 事件 kind/label → 中文角标文本（如 [掌声]）；语音类返回 ''；未知原样加方括号 */
    function eventBadgeText(raw) {
      var s = String(raw === undefined || raw === null ? '' : raw).trim()
      if (!s) return ''
      var low = s.toLowerCase().replace(/[\s\-]+/g, '_')
      if (Object.prototype.hasOwnProperty.call(SOUND_EVENT_LABELS, low)) {
        var m = SOUND_EVENT_LABELS[low]
        return m ? '[' + m + ']' : ''
      }
      if (/^\[.*\]$/.test(s)) return s
      return '[' + s + ']'
    }
    /** tracks.audio.events → [{t0,t1,raw,text}]（按 t0 升序；丢弃无可识别文本或时间） */
    function normalizeAudioEvents(events) {
      var out = []
      var arr = asArray(events)
      for (var i = 0; i < arr.length; i++) {
        var o = asObj(arr[i])
        var t0 = num(o.t0); if (t0 === null) t0 = num(o.start); if (t0 === null) t0 = num(o.t)
        var t1 = num(o.t1); if (t1 === null) t1 = num(o.end)
        if (t0 === null) continue
        if (t1 === null || t1 <= t0) t1 = t0 + 0.4
        var raw = String(o.label || o.kind || o.name || o.type || o.text || '').trim()
        var text = eventBadgeText(raw)
        if (!text) continue
        out.push({ t0: t0, t1: t1, raw: raw, text: text })
      }
      out.sort(function (a, b) { return a.t0 - b.t0 })
      return out
    }
    /** 当前时刻命中的非语音事件角标（t ∈ [t0,t1]；最多 max 个，默认 4） */
    function pickEventsAt(events, t, max) {
      var n = num(t)
      if (n === null) return []
      var lim = num(max); if (lim === null || lim <= 0) lim = 4
      var evs = normalizeAudioEvents(events)
      var out = []
      for (var i = 0; i < evs.length && out.length < lim; i++) {
        if (n >= evs[i].t0 && n <= evs[i].t1) out.push(evs[i].text)
      }
      return out
    }

    // ---- 实时大字滚动字幕流 ----
    /** 实时字幕流 → 行模型（final 实色行 + 尾部 partial 斜体浅色行；带 [A] 说话人编号、事件徽章与匿名色标） */
    function liveFlowView(subtitles, limit) {
      var lim = num(limit); if (lim === null || lim <= 0) lim = 30
      var sv = liveSubtitlesView(subtitles, lim)
      var lines = []
      for (var i = 0; i < sv.recent.length; i++) {
        var r = sv.recent[i]
        lines.push({
          partial: false,
          timeText: r.timeText,
          speaker: r.speaker,
          speakerTag: liveSpeakerTag(r.speaker),
          speakerColor: speakerColorIdx(r.speaker),
          badges: r.badges || [],
          text: r.text,
        })
      }
      if (sv.partial) {
        lines.push({ partial: true, timeText: '', speaker: '', speakerTag: '', speakerColor: 0, badges: [], text: sv.partial })
      }
      return { present: sv.present, ok: sv.ok, running: sv.running, lines: lines, hasData: lines.length > 0 }
    }

    // ---- 实时分节纪要 ----
    /** 实时分节纪要 → 展示模型（minutes.sections 优先；否则用 notes 的 points 按 30s 分桶兜底） */
    function minutesView(minutes, notes) {
      var data = asObj(minutes)
      var sections = []
      var rawS = asArray(data.sections)
      for (var i = 0; i < rawS.length; i++) {
        var o = asObj(rawS[i])
        var t0 = num(o.t0); if (t0 === null) t0 = num(o.t)
        var t1 = num(o.t1)
        var title = String(o.title || o.heading || o.label || '')
        var rawP = asArray(o.points)
        if (!rawP.length) {
          if (o.text !== undefined && o.text !== null && o.text !== '') rawP = [{ t0: t0, t1: t1, text: o.text }]
          else if (o.summary !== undefined && o.summary !== null && o.summary !== '') rawP = [{ t0: t0, t1: t1, text: o.summary }]
        }
        if (!rawP.length) {
          var rawB = asArray(o.bullets)
          rawP = rawB.map(function (b) { return typeof b === 'string' ? { t0: t0, t1: t1, text: b } : b })
        }
        var pts = []
        for (var j = 0; j < rawP.length; j++) {
          var p = asObj(rawP[j])
          var ptext = typeof rawP[j] === 'string' ? rawP[j] : String(p.text || p.summary || p.content || '')
          ptext = ptext.trim()
          if (!ptext) continue
          var pt0 = num(p.t0); if (pt0 === null) pt0 = t0
          var pt1 = num(p.t1); if (pt1 === null) pt1 = t1
          pts.push({ t0: pt0, t1: pt1, timeText: pt0 === null ? '' : fmtClockShort(pt0), text: ptext })
        }
        var st0 = t0
        if (st0 === null && pts.length && pts[0].t0 !== null) st0 = pts[0].t0
        if (!title && st0 !== null) title = fmtClockShort(st0) + ' 起'
        if (!title && !pts.length) continue
        sections.push({
          t0: st0, t1: t1,
          timeText: st0 === null ? '' : fmtClockShort(st0) + (t1 !== null && t1 > st0 ? '–' + fmtClockShort(t1) : ''),
          title: title || '小节',
          points: pts,
        })
      }
      if (!sections.length) {
        var nv = notesView(notes)
        var ptsN = nv.points
        if (ptsN.length) {
          var buckets = []
          var bmap = {}
          for (var k = 0; k < ptsN.length; k++) {
            var pp = ptsN[k]
            var key = pp.t0 === null ? 'na' : String(Math.floor(pp.t0 / 30))
            if (bmap[key] === undefined) {
              bmap[key] = buckets.length
              buckets.push({ t0: pp.t0, t1: pp.t1, points: [] })
            }
            buckets[bmap[key]].points.push(pp)
            if (pp.t1 !== null) buckets[bmap[key]].t1 = pp.t1
          }
          for (var bi = 0; bi < buckets.length; bi++) {
            var b = buckets[bi]
            sections.push({
              t0: b.t0, t1: b.t1,
              timeText: b.t0 === null ? '' : fmtClockShort(b.t0),
              title: b.t0 === null ? '小节' : fmtClockShort(b.t0) + ' 起',
              points: b.points,
            })
          }
        }
      }
      var md = String(data.markdown || data.md || '')
      return { sections: sections, markdown: md, hasContent: sections.length > 0 || !!md }
    }

    /** 分节纪要 → Markdown（复制到剪贴板用；本地生成，不联网） */
    function minutesMarkdown(v) {
      var mv = asObj(v)
      if (mv.markdown) return String(mv.markdown)
      var lines = ['# 实时分节纪要（抽取式 · 非生成式总结）']
      var secs = asArray(mv.sections)
      for (var i = 0; i < secs.length; i++) {
        var o = asObj(secs[i])
        lines.push('')
        lines.push('## ' + (o.timeText ? String(o.timeText) + ' · ' : '') + String(o.title || '小节'))
        var pts = asArray(o.points)
        for (var j = 0; j < pts.length; j++) {
          var p = asObj(pts[j])
          lines.push('- ' + (p.timeText ? String(p.timeText) + ' ' : '') + String(p.text || ''))
        }
      }
      return lines.join('\n')
    }

    // ---- 画面变化简述稿（shots + ocr + objects + 可选 deep_look；标注来源） ----
    /** 简述稿素材 → 按时间排序的条目 [{t0,t1,kind,kindLabel,text,source}] */
    function changeSummaryEntries(tl, opts) {
      var t = asObj(tl)
      var visual = asObj(t.visual)
      var audio = asObj(t.audio)
      var o = asObj(opts)
      var entries = []
      var shots = asArray(visual.shots)
      for (var i = 0; i < shots.length; i++) {
        var s = asObj(shots[i])
        var sp = itemSpan(s)
        if (!sp) continue
        var idx = num(s.index)
        entries.push({
          t0: sp.t0, t1: sp.t1, kind: 'shot', kindLabel: '镜头',
          text: '镜头切换',
          source: 'tracks.visual.shots',
        })
      }
      var ocrs = asArray(visual.ocr)
      for (var j = 0; j < ocrs.length; j++) {
        var oc = asObj(ocrs[j])
        var osp = itemSpan(oc)
        var otext = String(oc.text || oc.content || '').trim()
        if (!osp || !otext) continue
        entries.push({ t0: osp.t0, t1: osp.t1, kind: 'ocr', kindLabel: 'OCR', text: '画面文字：' + otext, source: 'tracks.visual.ocr' })
      }
      // 物体轨多为逐帧点：按 1s 桶聚合并计数（label×n），避免简述稿碎成几百行
      var objs = asArray(visual.objects)
      var buckets = {}
      for (var k = 0; k < objs.length; k++) {
        var ob = asObj(objs[k])
        var bsp = itemSpan(ob)
        var label = String(ob.label || ob.cls || ob.name || '').trim()
        if (!bsp || !label) continue
        var bkey = String(Math.floor(bsp.t0))
        if (!buckets[bkey]) buckets[bkey] = { t0: bsp.t0, t1: bsp.t1, labels: {}, counts: {} }
        buckets[bkey].t1 = Math.max(buckets[bkey].t1, bsp.t1)
        buckets[bkey].labels[label] = true
        buckets[bkey].counts[label] = (buckets[bkey].counts[label] || 0) + 1
      }
      Object.keys(buckets).map(Number).sort(function (a, b) { return a - b }).forEach(function (key) {
        var b = buckets[key]
        var labels = Object.keys(b.labels).sort()
        var text = labels.map(function (l) {
          var lab = objectLabelText(l)
          return b.counts[l] > 1 ? lab + '×' + b.counts[l] : lab
        }).join('、')
        entries.push({ t0: b.t0, t1: b.t1, kind: 'objects', kindLabel: '物体', text: '画面出现：' + text, source: 'tracks.visual.objects' })
      })
      var events = normalizeAudioEvents(audio.events)
      for (var e = 0; e < events.length; e++) {
        entries.push({ t0: events[e].t0, t1: events[e].t1, kind: 'event', kindLabel: '声音', text: events[e].text, source: 'tracks.audio.events' })
      }
      var deep = asObj(o.deep)
      if (o.includeDeep && deep.text) {
        var dt0 = num(deep.t0); var dt1 = num(deep.t1)
        if (dt0 === null) dt0 = 0
        if (dt1 === null || dt1 <= dt0) dt1 = dt0 + 1
        entries.push({
          t0: dt0, t1: dt1, kind: 'deep_look', kindLabel: '深看',
          text: String(deep.text), source: 'deep_look（model_inference · low 置信）',
        })
      }
      entries.sort(function (a, b) { return a.t0 - b.t0 || a.t1 - b.t1 })
      return entries
    }

    /** 条目少（≤2 条）且没有 OCR 时的一句温和提示（不是错误）；其余情况返回 '' */
    function briefGentleHint(entries) {
      var arr = asArray(entries)
      if (!arr.length || arr.length > 2) return ''
      for (var i = 0; i < arr.length; i++) {
        if (String(asObj(arr[i]).kind || '') === 'ocr') return ''
      }
      return '这一段没有检测到 OCR 文字，简述以物体/镜头为主'
    }

    /** 秒 → WebVTT 时间 HH:MM:SS.mmm */
    function fmtVttTime(t) {
      var n = num(t)
      if (n === null) n = 0
      if (n < 0) n = 0
      var totalMs = Math.round(n * 1000)
      var ms = totalMs % 1000
      var totalS = Math.floor(totalMs / 1000)
      var s = totalS % 60
      var m = Math.floor(totalS / 60) % 60
      var h = Math.floor(totalS / 3600)
      return pad2(h) + ':' + pad2(m) + ':' + pad2(s) + '.' + ('00' + ms).slice(-3)
    }

    /** 画面变化简述稿 → 纯文本（带来源标注；不冒充模型结论） */
    function changeSummaryText(entries, opts) {
      var o = asObj(opts)
      var lines = []
      lines.push('画面变化简述稿（本机抽取 · 非生成式总结）')
      if (o.mediaId) lines.push('素材：' + String(o.mediaId))
      lines.push('来源：镜头=tracks.visual.shots；文字=tracks.visual.ocr；物体=tracks.visual.objects；声音角标=tracks.audio.events；deep_look 若启用会单独标注（model_inference · low）。')
      lines.push('边界：本地辅助工具，不替代专业人工速记、医疗级听觉/视觉辅具或紧急安全预警设备。')
      lines.push('')
      var arr = asArray(entries)
      for (var i = 0; i < arr.length; i++) {
        var e = asObj(arr[i])
        lines.push('[' + fmtClockShort(e.t0) + '–' + fmtClockShort(e.t1) + '] [' + String(e.kindLabel || e.kind || '') + '] ' + String(e.text || '') + '  <' + String(e.source || e.kind || '') + '>')
      }
      if (!arr.length) lines.push('（没有可抽取的画面变化素材）')
      return lines.join('\n')
    }

    /** 画面变化简述稿 → WebVTT（含声音事件描述；声音条目本身作为 cue 文本） */
    function changeSummaryVtt(entries) {
      var arr = asArray(entries)
      var out = ['WEBVTT', '']
      var idx = 0
      for (var i = 0; i < arr.length; i++) {
        var e = asObj(arr[i])
        var t0 = num(e.t0); var t1 = num(e.t1)
        if (t0 === null) continue
        if (t1 === null || t1 <= t0) t1 = t0 + 1
        idx += 1
        out.push(String(idx))
        out.push(fmtVttTime(t0) + ' --> ' + fmtVttTime(t1))
        var prefix = e.kind === 'event' ? '' : '[' + String(e.kindLabel || e.kind || '') + '] '
        out.push(prefix + String(e.text || ''))
        out.push('')
      }
      return out.join('\n')
    }

    /** 本机 Web Speech API 是否可用（绝不请求云端 TTS；不可用 → UI 隐藏朗读入口） */
    function ttsAvailable(win) {
      var w = win || (typeof window !== 'undefined' ? window : null)
      if (!w) return false
      return !!(w.speechSynthesis && typeof w.SpeechSynthesisUtterance !== 'undefined')
    }

    // ---- 推理台 claims 折叠（默认前 4 条 + 展开全部） ----
    var CLAIMS_COLLAPSED_COUNT = 4
    function claimsSlice(claims, expanded) {
      var arr = asArray(claims)
      return expanded === true ? arr.slice(0) : arr.slice(0, CLAIMS_COLLAPSED_COUNT)
    }

    // ---- 分析台「分析工具区」四切页（唯一抽屉；默认收起） ----
    var ANALYSIS_TOOL_TABS = [
      { id: 'highlights', label: '候选高光' },
      { id: 'notes', label: '抽取式纪要' },
      { id: 'brief', label: '画面简述稿' },
      { id: 'micro', label: '显微探针' },
    ]
    function analysisToolLabel(id) {
      for (var i = 0; i < ANALYSIS_TOOL_TABS.length; i++) if (ANALYSIS_TOOL_TABS[i].id === String(id)) return ANALYSIS_TOOL_TABS[i].label
      return ANALYSIS_TOOL_TABS[0].label
    }

    // ---- 实时轮询 since_seq 增量 + 合并 + 回退 ----
    function livePollPath(lastSeq) {
      if (lastSeq === undefined || lastSeq === null || lastSeq === '') return '/api/sense/live'
      return '/api/sense/live?since_seq=' + encodeURIComponent(String(lastSeq))
    }
    function liveSegKey(seg) {
      var o = asObj(seg)
      return String(num(o.t0)) + '|' + String(num(o.t1)) + '|' + String(o.text !== undefined && o.text !== null ? o.text : (o.content || ''))
    }
    /** 合并已见 segments + 增量 segments（按键去重，保持出现顺序，按 t0 稳定排序） */
    function mergeLiveSegments(seen, delta) {
      var out = []
      var keys = {}
      var lists = [asArray(seen), asArray(delta)]
      for (var li = 0; li < lists.length; li++) {
        var arr = lists[li]
        for (var i = 0; i < arr.length; i++) {
          var o = asObj(arr[i])
          if (!Object.keys(o).length) continue
          var k = liveSegKey(o)
          if (keys[k]) continue
          keys[k] = true
          out.push(o)
        }
      }
      out.sort(function (a, b) {
        var at = num(asObj(a).t0); var bt = num(asObj(b).t0)
        return (at === null ? 0 : at) - (bt === null ? 0 : bt)
      })
      return out
    }
    /** 增量响应合并到上一帧快照：segments 用累计列表；其它字段取新响应，缺失沿用上一帧 */
    function mergeLiveIncremental(prev, next) {
      var p = asObj(prev); var n = asObj(next)
      var out = {}
      var keys = ['active', 'task_id', 'media_id', 'state', 'window', 'cues', 'task', 'elapsed_ms', 'source', 'subtitles', 'notes', 'minutes', 'events', 'seq', 'cursor', 'incremental']
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i]
        if (n[k] !== undefined) out[k] = n[k]
        else if (p[k] !== undefined) out[k] = p[k]
      }
      out.ok = n.ok !== false
      out.segments = mergeLiveSegments(p.segments, n.segments)
      return out
    }
    /**
     * 根据本次响应决定下一轮轮询状态 {supported, lastSeq}：
     * - 全量（usedSince=false）：响应带 seq/cursor 且非 incremental:false → 下次尝试 since_seq；否则保持全量
     * - 增量（usedSince=true）：带新 seq 或 incremental:true → 继续增量；无 seq 且非 incremental（旧后端忽略 since_seq 返回全量）→ supported=false 回退全量
     * - ok:false → 回退全量
     */
    function livePollNext(prev, resp, usedSince) {
      var p = asObj(prev); var r = asObj(resp)
      var gotSeq = r.seq !== undefined && r.seq !== null ? r.seq : (r.cursor !== undefined && r.cursor !== null ? r.cursor : null)
      if (r.ok === false) return { supported: false, lastSeq: null }
      if (usedSince !== true) {
        return { supported: gotSeq !== null && r.incremental !== false, lastSeq: gotSeq === null ? null : gotSeq }
      }
      if (gotSeq === null && r.incremental !== true) return { supported: false, lastSeq: null }
      return { supported: true, lastSeq: gotSeq === null ? (p.lastSeq === undefined ? null : p.lastSeq) : gotSeq }
    }

    // =======================================================================
    // 网络（同源代理）
    // =======================================================================

    function api(path, opts) {
      var o = opts || {}
      var init = { method: o.method || 'GET', headers: { accept: 'application/json' } }
      if (o.body !== undefined) {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(o.body)
      }
      return fetch(BASE + path, init).then(function (r) {
        return r.text().then(function (txt) {
          var data = null
          try { data = txt ? JSON.parse(txt) : null } catch (e) { data = null }
          if (!data || typeof data !== 'object' || Array.isArray(data)) {
            if (r.status === 404) {
              throw mkErr('Host 代理未就绪（' + BASE + path + ' → HTTP 404）：需要 Host 半加载同源代理路由', 'ERR_PROXY_MISSING')
            }
            throw mkErr('接口返回了非 JSON（HTTP ' + r.status + '）', 'ERR_BAD_RESPONSE')
          }
          if (!r.ok || data.ok === false) {
            var code = String(data.code || ('HTTP_' + r.status))
            var msg = data.error || ('HTTP ' + r.status)
            if (code === 'UNAUTHORIZED' || r.status === 401 || /X-Sense-Token/.test(String(msg))) {
              msg = '观听 sidecar 鉴权失败（UNAUTHORIZED）：确认 Host 与 sidecar 读同一份 <data>/.auth-token'
            }
            throw mkErr(shortError(msg), code)
          }
          return data
        })
      }, function () {
        throw mkErr('连接不到 Host 接口（插件可能还没生效，或 Host 路由未加载）', 'ERR_NETWORK')
      })
    }

    function mediaFileUrl(id) { return BASE + '/api/sense/media/' + encodeURIComponent(String(id)) + '/file' }
    function frameBaseName(p) {
      var s = String(p === undefined || p === null ? '' : p)
      var i = s.lastIndexOf('/')
      return i >= 0 ? s.slice(i + 1) : s
    }
    function mediaFrameUrl(id, name) {
      return BASE + '/api/sense/media/' + encodeURIComponent(String(id)) + '/frame/' + encodeURIComponent(String(name))
    }

    // ---- 显微探针（v0.6）纯函数：同源 URL 与响应归一化（字段缺失容错，不伪造数字） ----
    function microProbeUrl() { return BASE + '/api/sense/micro_probe' }
    function microArtifactUrl(id, probeId, name) {
      return BASE + '/api/sense/media/' + encodeURIComponent(String(id)) + '/micro_probe/' + encodeURIComponent(String(probeId)) + '/' + encodeURIComponent(String(name))
    }
    function microPickCount(obj, names) {
      var o = asObj(obj)
      for (var i = 0; i < names.length; i++) {
        var v = o[names[i]]
        if (Array.isArray(v)) return v.length
        if (typeof v === 'number' && isFinite(v)) return v
      }
      return null
    }
    function microSecText(v) { var n = num(v); return n === null ? '—' : fmtNum(n, 2) + ' s' }
    function microProbeView(d) {
      var data = asObj(d)
      var result = asObj(data.result)
      var probeId = data.probe_id !== undefined && data.probe_id !== null && data.probe_id !== '' ? String(data.probe_id) : (result.probe_id !== undefined && result.probe_id !== null && result.probe_id !== '' ? String(result.probe_id) : '')
      var id = data.id || result.media_id || ''
      var t0 = num(data.t0); if (t0 === null) t0 = num(result.t0)
      var t1 = num(data.t1); if (t1 === null) t1 = num(result.t1)
      var fps = num(data.fps); if (fps === null) fps = num(result.fps_requested); if (fps === null) fps = num(result.fps)
      // tracks 摘要：兼容 result.tracks（契约）与 result.track（v0.6 聚合入口）
      var tr = asObj(result.tracks)
      if (!Object.keys(tr).length) tr = asObj(result.track)
      var seeds = asArray(tr.seeds)
      var trackCount = seeds.length ? seeds.length : microPickCount(tr, ['track_count', 'n_tracks', 'tracks_len', 'count'])
      var validPoints = null
      var vpNames = ['valid_points', 'valid_frames', 'valid_points_total', 'valid_frames_total']
      for (var vi = 0; vi < vpNames.length; vi++) {
        if (num(tr[vpNames[vi]]) !== null) { validPoints = num(tr[vpNames[vi]]); break }
      }
      if (validPoints === null && seeds.length) {
        var sum = 0
        var any = false
        for (var si = 0; si < seeds.length; si++) {
          var sd = asObj(seeds[si])
          if (num(sd.valid_frames) !== null) { sum += num(sd.valid_frames); any = true; continue }
          if (Array.isArray(sd.samples)) {
            for (var pi = 0; pi < sd.samples.length; pi++) { if (asObj(sd.samples[pi]).valid === true) sum += 1 }
            any = true
            continue
          }
          if (num(sd.samples_len) !== null) {
            sum += Math.round(num(sd.samples_len) * (num(sd.valid_ratio) || 0))
            any = true
          }
        }
        if (any) validPoints = sum
      }
      var au = asObj(result.audio)
      var onsets = microPickCount(au, ['onset_count', 'onset_times', 'onset_times_len', 'onsets', 'n_onsets'])
      var active = microPickCount(au, ['active_count', 'active_intervals', 'active_intervals_len', 'active', 'n_active_intervals'])
      var al = result.align && typeof result.align === 'object' && !Array.isArray(result.align) ? result.align : null
      var align = null
      var alignText = '未对齐（无对齐数据）'
      if (al) {
        var lag = num(al.lag_ms)
        var corr = num(al.peak_corr); if (corr === null) corr = num(al.corr); if (corr === null) corr = num(al.max_corr)
        var rel = al.reliable === true
        align = { lag_ms: lag, corr: corr, reliable: rel, reason: String(al.reason || '') }
        alignText = lag === null
          ? ('未对齐（' + (String(al.reason || '') || '无可靠峰值') + '）')
          : ('lag ' + fmtNum(lag, 2) + ' ms / corr ' + fmtNum(corr, 3) + ' / reliable ' + (rel ? 'true' : 'false'))
      }
      var arts = []
      var rawArts = asArray(data.artifacts)
      for (var ai = 0; ai < rawArts.length; ai++) {
        var a = asObj(rawArts[ai])
        var nm = String(a.name || '')
        var url = String(a.url || '')
        if (!nm && !url) continue
        // 同源化：后端给 /api/sense/... → 前拼 BASE；已是 /api/our-sense/... 或绝对 URL 则原样
        if (url && url.indexOf('http://') !== 0 && url.indexOf('https://') !== 0 && url.indexOf(BASE + '/') !== 0) {
          url = BASE + (url.charAt(0) === '/' ? url : '/' + url)
        }
        if (!url && nm && id && probeId) url = microArtifactUrl(id, probeId, nm)
        arts.push({ name: nm || 'artifact', kind: String(a.kind || ''), url: url })
      }
      var warnings = asArray(data.warnings)
      if (!warnings.length) warnings = asArray(result.warnings)
      var proj = asObj(result.projection)
      var lpRaw = result.lip && typeof result.lip === 'object' && !Array.isArray(result.lip) ? result.lip : null
      var lipView = null
      if (lpRaw) {
        lipView = {
          ok: lpRaw.ok !== false,
          alignment: String(lpRaw.alignment || ''),
          error: String(lpRaw.error || ''),
          mouth_s: microSecText(lpRaw.mouth_active_s),
          audio_s: microSecText(lpRaw.audio_active_s),
          overlap_s: microSecText(lpRaw.overlap_s),
          mouth_without_s: microSecText(lpRaw.mouth_without_audio_s),
          audio_without_s: microSecText(lpRaw.audio_without_mouth_s),
          confidence: String(lpRaw.confidence || ''),
          notSpeech: lpRaw.not_speech_recognition === true,
        }
      }
      return {
        id: String(id || ''), probe_id: probeId, t0: t0, t1: t1, fps: fps,
        trackCount: trackCount, validPoints: validPoints, seedMode: String(tr.seed_mode || ''),
        onsets: onsets, active: active,
        align: align, alignText: alignText,
        lip: lipView,
        artifacts: arts,
        warnings: warnings.map(function (w) { return String(w) }),
        evidenceKind: String(result.evidence_kind || data.evidence_kind || 'measured'),
        projectionKind: String(proj.evidence_kind || 'derived_geometry'),
      }
    }

    function normalizeTimeline(d) {
      var resp = asObj(d)
      var t = asObj(resp.timeline)
      var tracks = asObj(t.tracks || resp.tracks)
      var audio = asObj(tracks.audio)
      var visual = asObj(tracks.visual)
      var peaksRaw = asArray(resp.waveform_peaks).length ? resp.waveform_peaks : asArray(t.waveform_peaks)
      var peaks = []
      for (var i = 0; i < peaksRaw.length; i++) {
        var p = peaksRaw[i]
        var v = typeof p === 'number' ? p : num(asObj(p).peak !== undefined ? asObj(p).peak : (asObj(p).v !== undefined ? asObj(p).v : asObj(p).value))
        if (v !== null) peaks.push(v)
      }
      return {
        id: resp.id || t.media_id || resp.media_id || '',
        // 实时会话（media_kind==="live"）没有回放视频文件；分析台据此不挂 <video>
        media_kind: String(t.media_kind || resp.media_kind || ''),
        duration_s: num(t.duration_s) !== null ? num(t.duration_s) : num(resp.duration_s),
        audio: audio, visual: visual,
        waveform_peaks: peaks,
        waveform_available: resp.waveform_available !== undefined ? resp.waveform_available === true : peaks.length > 0,
        quality: asObj(t.quality || resp.quality),
        alignment_check: t.alignment_check || resp.alignment_check,
      }
    }

    function copyText(text) {
      if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text).catch(function () { legacyCopy(text) })
      }
      return Promise.resolve().then(function () { legacyCopy(text) })
    }
    function legacyCopy(text) {
      try {
        var ta = document.createElement('textarea')
        ta.value = text
        ta.setAttribute('readonly', 'readonly')
        ta.style.position = 'fixed'
        ta.style.left = '-9999px'
        document.body.appendChild(ta)
        ta.select()
        try { document.execCommand('copy') } catch (e) { /* ignore */ }
        document.body.removeChild(ta)
      } catch (e) { /* ignore */ }
    }

    // =======================================================================
    // 扩展点（P8）：window.__OUR_SENSE_EXT__ 通用页签注册表
    //   window.__OUR_SENSE_EXT__ = { version: 1, tabs: [], registerTab(tab) }
    //   tab = { id, label, order?, render: function (h, pageProps) { return element } }
    // 事件：our-sense:ext-ready（factory 加载时广播一次）/ our-sense:ext-changed（每次注册成功）
    // =======================================================================

    /** 沿用或创建全局扩展注册表；registerTab 用闭包持有 win，函数脱离对象调用也稳定。 */
    function ensureExtRegistry(win) {
      if (!win) return null
      var ext = win.__OUR_SENSE_EXT__
      if (!ext || typeof ext !== 'object') {
        ext = { version: 1, tabs: [] }
        win.__OUR_SENSE_EXT__ = ext
      }
      if (typeof ext.version !== 'number') ext.version = 1
      if (!Array.isArray(ext.tabs)) ext.tabs = []
      if (typeof ext.registerTab !== 'function') {
        ext.registerTab = function (tab) {
          if (!tab || !tab.id || typeof tab.render !== 'function') return false
          if (ext.tabs.some(function (x) { return x.id === tab.id })) return false
          ext.tabs.push(tab)
          if (typeof win.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            try { win.dispatchEvent(new CustomEvent('our-sense:ext-changed')) } catch (e) { /* ignore */ }
          }
          return true
        }
      }
      if (typeof win.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        try { win.dispatchEvent(new CustomEvent('our-sense:ext-ready')) } catch (e2) { /* ignore */ }
      }
      return ext
    }

    /** 合法扩展页签：按 order 升序（无 order 的按注册顺序垫后；同 order 保持注册顺序）。非法项丢弃。 */
    function sortExtTabs(list) {
      var arr = asArray(list)
      var ordered = [], unordered = []
      arr.forEach(function (it, i) {
        if (!it || typeof it !== 'object' || !it.id || typeof it.render !== 'function') return
        var o = num(it.order)
        if (o === null) unordered.push({ it: it, i: i })
        else ordered.push({ it: it, o: o, i: i })
      })
      ordered.sort(function (a, b) { return (a.o - b.o) || (a.i - b.i) })
      unordered.sort(function (a, b) { return a.i - b.i })
      return ordered.concat(unordered).map(function (x) { return x.it })
    }

    function senseExtTabs(win) {
      var w = win || (typeof window !== 'undefined' ? window : null)
      if (!w) return []
      return sortExtTabs(w.__OUR_SENSE_EXT__ && w.__OUR_SENSE_EXT__.tabs)
    }

    var SENSE_BUILTIN_TABS = [
      { id: 'evidence', label: '观听分析台' },
      { id: 'reason', label: '见微推理台' },
      { id: 'ear', label: '侧耳' },
      { id: 'console', label: '流水线与设置' },
    ]

    /** 内置页签 + 扩展页签（扩展页签追加在后；内部 key 以 ext: 前缀防撞名）。 */
    function buildSenseTabs(extList) {
      return SENSE_BUILTIN_TABS.map(function (x) { return { id: x.id, label: x.label } }).concat(sortExtTabs(extList).map(function (it) {
        var lbl = (it.label !== undefined && it.label !== null && it.label !== '') ? String(it.label) : String(it.id)
        return { id: 'ext:' + String(it.id), label: lbl, ext: it }
      }))
    }

    // =======================================================================
    // CSS
    // =======================================================================

    var CSS = [
      ':root{--bg-canvas:#0F1217;--bg-card:#161B22;--bg-inset:#11161D;--border-subtle:#262E3B;--border-strong:#374151;--text-primary:#E5E7EB;--text-secondary:#9CA3AF;--text-muted:#6B7280;--accent:#10B981;--accent-soft:#34D399;--ok:#22C55E;--warn:#F59E0B;--danger:#EF4444;--private:#A78BFA}',
      '.sense-root{--s-bg:var(--bg-canvas,#0F1217);--s-card:var(--bg-card,#161B22);--s-elev:#1D232D;--s-border:var(--border-subtle,#262E3B);--s-text:var(--text-primary,#E5E7EB);--s-muted:var(--text-secondary,#9CA3AF);--s-audio:#38bdf8;--s-visual:#f59e0b;--s-ok:#34d399;--s-warn:#fb7185;display:flex;flex-direction:column;gap:10px;font-variant-numeric:tabular-nums;color:var(--s-text);font-size:13px;line-height:1.5;min-width:0;height:100%;overflow-y:auto;overflow-x:hidden;padding:6px 12px 56px;scrollbar-gutter:stable}',
      '.sense-root *{box-sizing:border-box}',
      '.sense-root.is-off .sense-work-zone{opacity:0.42;filter:grayscale(0.45);pointer-events:none;transition:opacity .22s,filter .22s}',
      '.sense-cmdbar{display:flex;align-items:center;gap:10px;min-height:44px;padding:4px 12px;background:var(--s-card);border:1px solid var(--s-border);border-radius:10px;flex-wrap:nowrap;min-width:0}',
      '.sense-tm-row{display:flex;align-items:center;gap:6px;flex:1;min-width:0;overflow-x:auto;scrollbar-width:none}',
      '.sense-tm-row::-webkit-scrollbar{display:none}',
      '.sense-tm-pill{position:relative;display:inline-flex;align-items:center;height:26px;padding:0 9px;border-radius:999px;border:1px solid var(--s-border);background:var(--s-card);font-size:11.5px;white-space:nowrap;overflow:hidden;flex:none;color:var(--s-text)}',
      '.sense-tm-pill .bar{position:absolute;left:0;bottom:0;height:2px;width:0;background:transparent;transition:width .35s ease}',
      '.sense-tm-pill.lv-ok .bar{background:var(--s-ok)}',
      '.sense-tm-pill.lv-warn .bar{background:var(--s-visual)}',
      '.sense-tm-pill.lv-hot .bar{background:var(--s-warn)}',
      '.sense-tm-pill.lv-warn{border-color:rgba(245,158,11,0.45)}',
      '.sense-tm-pill.lv-hot{border-color:rgba(251,113,133,0.5);color:var(--s-warn)}',
      '.sense-ui-pill{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px;border-radius:999px;border:1px solid rgba(52,211,153,0.45);background:rgba(52,211,153,0.08);color:var(--s-ok);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}',
      '.sense-ui-pill:hover{border-color:rgba(52,211,153,0.8)}',
      '.sense-ui-pill .dot{width:7px;height:7px;border-radius:50%;background:currentColor;display:inline-block}',
      '.sense-ui-pill.is-off{border-color:var(--s-border);background:transparent;color:var(--s-muted)}',
      '.sense-ui-pill:disabled{opacity:.55;cursor:default}',
      '.sense-brand{font-weight:700;font-size:14px;letter-spacing:.02em;white-space:nowrap}',
      '.sense-brand-badge{font-size:11px;color:var(--s-muted);border:1px solid var(--s-border);border-radius:999px;padding:1px 8px;white-space:nowrap}',
      '.sense-top-right{margin-left:auto;display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.sense-dot{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--s-muted);padding:2px 8px;border:1px solid var(--s-border);border-radius:999px;white-space:nowrap}',
      '.sense-dot i{width:7px;height:7px;border-radius:50%;background:var(--s-muted);display:inline-block}',
      '.sense-dot.is-ok i{background:var(--s-ok)}.sense-dot.is-ok{color:var(--s-ok)}',
      '.sense-dot.is-bad i{background:var(--s-warn)}.sense-dot.is-bad{color:var(--s-warn)}',
      '.sense-dot.is-wait i{background:var(--s-visual)}',
      '.sense-btn{display:inline-flex;align-items:center;justify-content:center;font:inherit;font-size:12.5px;line-height:1;height:34px;padding:0 12px;border-radius:8px;border:1px solid var(--border-strong,#374151);background:rgba(255,255,255,0.04);color:var(--text-primary,#E5E7EB);cursor:pointer;white-space:nowrap;transition:border-color .18s,background-color .18s}',
      '.sense-btn:hover:not(:disabled){border-color:var(--text-secondary,#9CA3AF)}',
      '.sense-btn:disabled{opacity:0.5;cursor:default}',
      '.sense-btn:focus-visible{outline:2px solid var(--accent-soft,#34D399);outline-offset:2px}',
      '.sense-btn-white{background:#F3F4F6;color:#111827;border-color:#F3F4F6;font-weight:600;padding:0 16px}',
      '.sense-btn-white:hover:not(:disabled){border-color:#FFFFFF;background:#FFFFFF}',
      '.sense-btn-danger{color:#FCA5A5;border-color:rgba(239,68,68,0.45);background:rgba(239,68,68,0.10)}',
      '.sense-btn-danger:hover:not(:disabled){border-color:rgba(239,68,68,0.7);background:rgba(239,68,68,0.16)}',
      '.sense-btn-ghost{background:transparent}',
      '.sense-btn.is-on{border-color:var(--accent,#10B981);color:var(--accent-soft,#34D399);background:rgba(16,185,129,0.10)}',
      '.sense-link{color:var(--accent-soft,#34D399);text-decoration:none;cursor:pointer;border:0;background:none;font:inherit;padding:0}',
      '.sense-panic-btn.is-live{color:var(--s-warn);border-color:rgba(251,113,133,0.6);animation:sensePulse 1.8s ease-out infinite}',
      '@keyframes sensePulse{0%{box-shadow:0 0 0 0 rgba(251,113,133,0.45)}100%{box-shadow:0 0 0 7px rgba(251,113,133,0)}}',
      '.sense-power{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--s-muted)}',
      '.sense-tabbar{display:flex;gap:4px;align-items:center;border-bottom:1px solid var(--s-border);flex-wrap:wrap;padding:0 2px}',
      '.sense-tab{background:transparent;border:0;border-bottom:2px solid transparent;padding:7px 12px;font:inherit;font-size:13px;color:var(--s-muted);cursor:pointer;white-space:nowrap}',
      '.sense-tab[data-on="true"]{color:var(--s-text);border-bottom-color:var(--s-ok);font-weight:600}',
      '.sense-tab-dot{display:inline-block;width:6px;height:6px;border-radius:50%;margin-left:6px;background:var(--s-audio);animation:earPulse 1.6s ease-out infinite;vertical-align:middle}',
      '.sense-tab-meta{font-size:11px;color:var(--s-audio);margin-left:4px}',
      '.sense-main{min-width:0}',
      '.sense-page{min-width:0}',
      '.sense-footer{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:32px;padding:0 10px;font-size:11px;color:var(--s-muted);background:var(--s-card);border:1px solid var(--s-border);border-radius:8px;flex-wrap:wrap}',
      '.sense-footer.is-ext{border-color:rgba(56,189,248,0.3)}',
      '.sense-card{background:var(--s-card);border:1px solid var(--s-border);border-radius:10px;padding:16px;min-width:0}',
      '.sense-card + .sense-card{margin-top:14px}',
      '.sense-h2{font-size:14px;font-weight:600;margin:0 0 8px}',
      '.sense-h3{font-size:12px;font-weight:600;color:var(--s-muted);margin:8px 0 4px}',
      '.sense-muted{color:var(--s-muted)}',
      '.sense-small{font-size:12px}',
      '.sense-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
      '.sense-row-sp{justify-content:space-between}',
      '.sense-stack{display:flex;flex-direction:column;gap:14px;min-width:0}',
      '.sense-chip{display:inline-flex;align-items:center;gap:4px;height:22px;font-size:12px;padding:0 8px;border-radius:999px;border:1px solid var(--s-border);color:var(--s-muted);background:rgba(255,255,255,0.03);white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}',
      '.sense-chip.is-ok{color:var(--ok,#22C55E);border-color:rgba(34,197,94,0.38);background:rgba(34,197,94,0.12)}',
      '.sense-chip.is-warn{color:var(--warn,#F59E0B);border-color:rgba(245,158,11,0.42);background:rgba(245,158,11,0.12)}',
      '.sense-chip.is-bad{color:var(--danger,#EF4444);border-color:rgba(239,68,68,0.45);background:rgba(239,68,68,0.12)}',
      '.sense-chip.is-muted{color:var(--text-secondary,#9CA3AF);border-style:solid;border-color:var(--s-border);background:rgba(255,255,255,0.03)}',
      '.sense-chip.is-audio{color:var(--s-audio);border-color:rgba(56,189,248,0.45);background:rgba(56,189,248,0.08)}',
      '.sense-chip.is-visual{color:var(--s-visual);border-color:rgba(245,158,11,0.45);background:rgba(245,158,11,0.08)}',
      '.sense-degrade-chip{display:inline-flex;align-items:center;font-size:12px;height:22px;padding:0 8px;border-radius:999px;border:1px dashed rgba(245,158,11,0.5);color:var(--warn,#F59E0B);background:rgba(245,158,11,0.08);white-space:nowrap}',
      '.sense-mem-badge{display:inline-flex;align-items:center;font-size:12px;height:22px;padding:0 8px;border-radius:999px;border:1px solid rgba(52,211,153,0.38);color:var(--s-ok);background:rgba(52,211,153,0.08);white-space:nowrap}',
      '.sense-mem-badge.is-busy{border-color:rgba(16,185,129,0.5);color:var(--accent-soft,#34D399);background:rgba(16,185,129,0.10)}',
      '.sense-input,.sense-select{font:inherit;font-size:12.5px;height:34px;padding:0 10px;border-radius:8px;border:1px solid var(--border-subtle,#262E3B);background:var(--bg-inset,#11161D);color:var(--s-text);outline:none;min-width:0}',
      '.sense-input:focus,.sense-select:focus{border-color:var(--accent,#10B981);box-shadow:0 0 0 2px rgba(16,185,129,0.14)}',
      '.sense-input-grow{flex:1;min-width:200px}',
      '.sense-input-num{width:84px}',
      '.sense-empty{border:1px dashed var(--s-border);border-radius:12px;padding:26px 16px;text-align:center;color:var(--s-muted);background:var(--s-card);display:flex;flex-direction:column;align-items:center;gap:10px}',
      '.sense-errbox{border:1px solid rgba(251,113,133,0.45);background:rgba(251,113,133,0.08);color:var(--s-warn);border-radius:8px;padding:7px 10px;font-size:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
      '.sense-banner{border-radius:8px;padding:7px 10px;font-size:12px;border:1px solid var(--s-border);background:var(--s-card);color:var(--s-muted)}',
      '.sense-banner.is-warn{border-color:rgba(245,158,11,0.45);color:var(--s-visual);background:rgba(245,158,11,0.06)}',
      '.sense-banner.is-ok{border-color:rgba(52,211,153,0.4);color:var(--s-ok);background:rgba(52,211,153,0.06)}',
      '.sense-banner.is-bad{border-color:rgba(251,113,133,0.45);color:var(--s-warn);background:rgba(251,113,133,0.06)}',
      '.sense-phases{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px;align-items:stretch}',
      '.sense-phase{position:relative;overflow:hidden;background:var(--s-bg);border:1px solid var(--s-border);border-radius:9px;padding:8px;display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.sense-phase.is-dormant{border-style:dashed;opacity:0.78}',
      '.sense-phase.is-error{border-color:rgba(251,113,133,0.5)}',
      '.sense-phase.is-gate{border-color:rgba(245,158,11,0.5)}',
      '.sense-phase.is-running{border-color:var(--accent,#10B981)}',
      '.sense-pulse-dot{position:absolute;top:7px;right:7px;width:6px;height:6px;border-radius:50%;background:var(--accent,#10B981);animation:senseDotPulse 1.6s ease-in-out infinite}',
      '@keyframes senseDotPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.32;transform:scale(1.7)}}',
      '.sense-shimmer{position:absolute;left:0;bottom:0;height:2px;width:42%;background:linear-gradient(90deg,transparent,var(--accent-soft,#34D399),transparent);animation:senseSlide 1.3s linear infinite}',
      '@keyframes senseSlide{from{transform:translateX(-100%)}to{transform:translateX(260%)}}',
      '.sense-node.is-running i{animation:senseDotPulse 1.2s ease-in-out infinite}',
      '.sense-phase-head{display:flex;flex-wrap:wrap;gap:4px;align-items:center;justify-content:space-between}',
      '.sense-phase-title{font-size:12px;font-weight:600;line-height:1.35}',
      '.sense-phase-meta{font-size:11px;color:var(--s-muted)}',
      '.sense-nodes{display:flex;flex-direction:column;gap:3px}',
      '.sense-node{display:flex;align-items:center;gap:5px;font-size:11px;color:var(--s-muted);border:1px solid transparent;border-radius:6px;padding:1px 4px}',
      '.sense-node i{width:6px;height:6px;border-radius:50%;background:rgba(255,255,255,0.18);flex:none;display:inline-block}',
      '.sense-node.is-running{color:var(--accent-soft,#34D399)}.sense-node.is-running i{background:var(--accent-soft,#34D399)}',
      '.sense-node.is-done{color:var(--s-ok)}.sense-node.is-done i{background:var(--s-ok)}',
      '.sense-node.is-error{color:var(--s-warn)}.sense-node.is-error i{background:var(--s-warn)}',
      '.sense-node.is-gate{color:var(--s-visual)}.sense-node.is-gate i{background:var(--s-visual)}',
      '.sense-two-col{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;align-items:stretch}',
      '.sense-two-col > .sense-stack{height:100%;gap:14px}',
      '.sense-two-col > .sense-stack > .sense-card:last-child{flex:1 1 auto;display:flex;flex-direction:column}',
      '.sense-kv{display:grid;grid-template-columns:92px minmax(0,1fr);gap:3px 8px;font-size:12px}',
      '.sense-kv dt{color:var(--s-muted);margin:0}',
      '.sense-kv dd{margin:0;word-break:break-word}',
      '.sense-ev-grid{display:grid;grid-template-columns:minmax(0,1.55fr) minmax(320px,1fr);gap:12px;align-items:stretch;height:clamp(380px,44vh,480px);min-width:0}',
      '.sense-ev-card{display:flex;flex-direction:column;height:100%;min-height:0;overflow:hidden}',
      '.sense-ev-scroll{flex:1;min-height:0;overflow-y:auto;padding-right:4px;display:flex;flex-direction:column;gap:6px}',
      '.sense-ev-actions{flex-shrink:0;padding-top:8px;margin-top:6px;border-top:1px solid var(--s-border);display:flex;gap:8px;flex-wrap:wrap;align-items:center}',
      '.sense-ev-miss{font-size:11px;color:var(--s-muted);line-height:1.5;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex-shrink:0}',
      '.sense-video-wrap{background:#000;border:1px solid var(--s-border);border-radius:10px;padding:6px;min-width:0;height:100%;min-height:0;display:flex;flex-direction:column;overflow:hidden}',
      '.sense-video{display:block;width:100%;height:100%;min-height:0;flex:1;object-fit:contain;border-radius:6px;background:#000}',
      '.sense-card-zone{border:1px solid var(--s-border);border-radius:8px;padding:8px 10px;background:var(--s-bg);display:flex;flex-direction:column;gap:4px}',
      '.sense-zonehead{font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--s-muted)}',
      '.sense-kvline{font-size:12px;line-height:1.6;word-break:break-word}',
      '.sense-para{font-size:12.5px;line-height:1.7;white-space:pre-wrap;word-break:break-word}',
      '.sense-ev-row{display:flex;gap:8px;align-items:baseline;font-size:12px;line-height:1.6}',
      '.sense-ev-t{color:var(--s-muted);font-size:11px;flex:none}',
      '.sense-ev-txt{word-break:break-word;min-width:0}',
      '.sense-tl-toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:4px 0 6px}',
      '.sense-tl-scroll{overflow-x:auto;overflow-y:hidden;border:1px solid var(--s-border);border-radius:10px;background:var(--s-bg)}',
      '.sense-tl-inner{min-width:100%}',
      '.sense-tl-row{display:flex;align-items:stretch;border-bottom:1px solid var(--s-border)}',
      '.sense-tl-row:last-child{border-bottom:0}',
      '.sense-tl-label{flex:none;width:92px;padding:6px 8px;font-size:11px;color:var(--s-muted);border-right:1px solid var(--s-border);background:var(--s-card);display:flex;align-items:center;position:sticky;left:0;z-index:2}',
      '.sense-tl-lane{position:relative;flex:1;min-width:0;height:28px;cursor:crosshair;overflow:hidden;display:flex;align-items:center}',
      '.sense-tl-lane > *{position:absolute}',
      '.sense-tl-kf{height:44px}',
      '.sense-kf{top:5px;transform:translateX(-50%);display:block;border:1px solid var(--s-border);border-radius:5px;overflow:hidden;background:var(--s-elev);padding:0;cursor:pointer;width:72px;height:42px}',
      '.sense-thumb{width:72px;height:42px;object-fit:cover;display:block}',
      '.sense-thumb-fallback{display:flex;align-items:center;justify-content:center;width:72px;height:42px;font-size:10px;color:var(--s-muted);background:repeating-linear-gradient(45deg,rgba(255,255,255,0.04),rgba(255,255,255,0.04) 5px,transparent 5px,transparent 10px)}',
      '.sense-tl-ocr{height:28px}',
      '.sense-tl-obj{height:28px}',
      '.sense-tl-objcol{inset:0;height:28px;position:relative}',
      '.sense-objrow{position:relative;height:22px;margin-top:3px}',
      '.sense-seg{position:absolute;top:5px;height:24px;line-height:22px;padding:0 6px;border-radius:5px;font:inherit;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;border:1px solid;text-align:left;max-width:280px}',
      '.sense-seg-ocr{background:rgba(245,158,11,0.14);border-color:rgba(245,158,11,0.5);color:var(--s-visual);top:4px;height:22px;line-height:20px}',
      '.sense-seg-obj{background:rgba(52,211,153,0.12);border-color:rgba(52,211,153,0.45);color:var(--s-ok);top:4px;height:20px;line-height:18px;font-size:10.5px;max-width:220px}',
      '.sense-obj-density{position:absolute;inset:3px 0;display:flex;border-radius:4px;overflow:hidden;cursor:pointer}',
      '.sense-obj-bin{flex:1;height:100%;min-width:0;border:0;padding:0;cursor:pointer;background:transparent}',
      '.sense-obj-heat{position:absolute;left:0;top:4px;height:20px;width:100%;display:block;pointer-events:none}',
      '.sense-tl-audio{height:auto;min-height:56px;padding:0;overflow:hidden;display:block}',
      '.sense-tl-audio > .sense-wavebox{position:relative;display:block;height:56px;width:100%;overflow:hidden}',
      '.sense-tl-audio > .sense-tl-sub{position:relative;height:20px;margin:0 0 2px}',
      '.sense-tl-sub{position:relative;height:20px;margin:0 0 2px}',
      '.sense-tl-sub > *{position:absolute}',
      '.sense-tl-sub .sense-seg{top:1px;height:17px;line-height:15px;font-size:10.5px;max-width:180px}',
      '.sense-seg-speech{background:rgba(56,189,248,0.14);border-color:rgba(56,189,248,0.5);color:var(--s-audio)}',
      '.sense-seg-vad{background:rgba(52,211,153,0.10);border-color:rgba(52,211,153,0.35);color:var(--s-ok);top:5px!important;height:10px!important;padding:0}',
      '.sense-seg-acoustics{background:rgba(56,189,248,0.08);border-color:rgba(56,189,248,0.3);color:var(--s-audio);top:2px!important;height:15px!important;line-height:13px!important;font-size:10px!important}',
      '.sense-seg-speaker{background:rgba(52,211,153,0.12);border-color:rgba(52,211,153,0.4);color:var(--s-ok)}',
      '.sense-tl-audio.is-compact > .sense-tl-sub{height:12px;margin-bottom:1px}',
      '.sense-tl-audio.is-compact > .sense-tl-sub .sense-seg{top:2px!important;height:6px!important;line-height:0!important;padding:0!important;font-size:0!important;border-radius:2px!important}',
      '.sense-tl-audio.is-compact .sense-tl-events{opacity:.3}',
      '.sense-tl-audio.is-compact .sense-dot-ev{width:4px;height:4px;border-width:0;background:var(--s-warn);top:2px}',
      '.sense-wave{position:absolute;left:0;top:0;width:100%;height:56px;display:block}',
      '.sense-wave-empty{position:absolute;left:8px;top:18px;font-size:11px;color:var(--s-muted);height:18px;display:flex;align-items:center;gap:4px;white-space:nowrap}',
      '.sense-wave-attach{border:0;background:none;color:var(--s-audio);font:inherit;font-size:11px;cursor:pointer;padding:0;text-decoration:underline}',
      '.sense-dot-ev{width:9px;height:9px;border-radius:50%;border:1px solid var(--s-warn);background:rgba(251,113,133,0.35);padding:0;top:5px;cursor:pointer;transform:translateX(-50%)}',
      '.sense-dot-ev:hover{background:var(--s-warn)}',
      '.sense-tl-ruler{height:24px}',
      '.sense-tick{top:0;height:24px;transform:translateX(-1px);border-left:1px solid rgba(255,255,255,0.16);padding-left:3px;font-size:10px;line-height:24px;color:var(--s-muted);white-space:nowrap;pointer-events:none}',
      '.sense-tl-hl{top:0;bottom:0;background:rgba(52,211,153,0.10);border-left:1px solid rgba(52,211,153,0.55);border-right:1px solid rgba(52,211,153,0.55);pointer-events:none;z-index:1}',
      '.sense-playhead{top:0;bottom:0;width:2px;background:#f8fafc;box-shadow:0 0 0 1px rgba(0,0,0,0.4);pointer-events:none;z-index:3;transform:translateX(-1px)}',
      '.sense-reason-grid{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(320px,1fr);gap:10px;align-items:start}',
      '.sense-graph-wrap{border:1px solid var(--s-border);border-radius:8px;background:var(--s-bg);overflow:hidden}',
      '.sense-graph{display:block;width:100%;height:auto;min-height:220px}',
      '.sense-node-rect{fill:rgba(56,189,248,0.12);stroke:rgba(56,189,248,0.55);stroke-width:1.2}',
      '.sense-node-visual{fill:rgba(245,158,11,0.12);stroke:rgba(245,158,11,0.6);stroke-width:1.2}',
      '.sense-node-text{fill:rgba(52,211,153,0.10);stroke:rgba(52,211,153,0.55);stroke-width:1.2}',
      '.sense-gnode.is-selected .sense-node-rect,.sense-gnode.is-selected .sense-node-visual,.sense-gnode.is-selected .sense-node-text{stroke:#fff;stroke-width:2}',
      '.sense-gtext{fill:#eef2f7;font-size:11px;font-family:inherit;pointer-events:none}',
      '.sense-lane-label{font-size:11px;fill:#8f9aa8;font-family:inherit}',
      '.sense-lane-line{stroke:rgba(255,255,255,0.07);stroke-width:1}',
      '.sense-edge-precedes{stroke:rgba(255,255,255,0.34);stroke-width:1.5;fill:none}',
      '.sense-edge-cooccurs{stroke:#34d399;stroke-width:2;fill:none}',
      '.sense-edge-responds{stroke:#38bdf8;stroke-width:1.2;fill:none}',
      '.sense-edge-supports{stroke:#34d399;stroke-width:1.8;fill:none}',
      '.sense-edge-likely{stroke:#f59e0b;stroke-width:1.8;stroke-dasharray:5 4;fill:none}',
      '.sense-edge-contra{stroke:#fb7185;stroke-width:2;fill:none}',
      '.sense-edge-unknown{stroke-dasharray:2 4}',
      '.sense-edge-precedes.is-selected,.sense-edge-cooccurs.is-selected,.sense-edge-responds.is-selected,.sense-edge-supports.is-selected,.sense-edge-likely.is-selected,.sense-edge-contra.is-selected{stroke:#fff;stroke-width:3}',
      '.sense-stamp{display:inline-flex;align-items:center;gap:4px;font-size:12px;font-weight:700;padding:3px 10px;border-radius:999px;border:1px solid;white-space:nowrap}',
      '.sense-stamp.is-offline{color:var(--s-warn);border-color:rgba(251,113,133,0.5);background:rgba(251,113,133,0.08)}',
      '.sense-stamp.is-review{color:var(--s-ok);border-color:rgba(52,211,153,0.5);background:rgba(52,211,153,0.08)}',
      '.sense-answer{font-size:13.5px;font-weight:600;line-height:1.7;white-space:pre-wrap;word-break:break-word}',
      '.sense-unsure{border-left:3px solid var(--s-warn);background:rgba(251,113,133,0.07);border-radius:0 6px 6px 0;padding:6px 9px;font-size:12px}',
      '.sense-claim{border:1px solid var(--s-border);border-radius:8px;padding:8px 9px;background:var(--s-bg);display:flex;flex-direction:column;gap:4px}',
      '.sense-claim-head{display:flex;gap:6px;flex-wrap:wrap;align-items:center}',
      '.sense-confbar{display:inline-flex;gap:2px;width:44px;height:6px;flex:none}',
      '.sense-confbar i{display:block;flex:1;height:100%;border-radius:1px;background:rgba(255,255,255,0.12)}',
      '.sense-confbar i.is-on{background:var(--s-ok)}',
      '.sense-confbar.is-low i.is-on{background:var(--s-visual)}',
      '.sense-confbar.is-unsure i.is-on{background:var(--s-warn)}',
      '.sense-evbtn{font:inherit;font-size:11px;padding:1px 6px;border-radius:5px;border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.04);color:var(--s-text);cursor:pointer;white-space:nowrap}',
      '.sense-evbtn:hover{border-color:var(--s-ok);color:var(--s-ok)}',
      '.sense-detail{border:1px solid var(--s-border);border-radius:8px;background:var(--s-card);padding:9px 10px;margin-top:8px;display:flex;flex-direction:column;gap:5px;font-size:12px}',
      '.sense-tpl{font:inherit;font-size:12px;padding:4px 9px;border-radius:999px;border:1px solid var(--s-border);background:transparent;color:var(--s-muted);cursor:pointer;white-space:nowrap}',
      '.sense-tpl[data-on="true"]{border-color:var(--s-ok);color:var(--s-ok);background:rgba(52,211,153,0.08);font-weight:600}',
      '.sense-checkrow{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:13px;padding:9px 0;border-top:1px solid var(--border-subtle,#262E3B);cursor:pointer}',
      '.sense-checkrow > span{min-width:0;color:var(--text-primary,#E5E7EB);order:1}',
      '.sense-toggle{order:2;flex:none;appearance:none;-webkit-appearance:none;width:38px;height:22px;border-radius:999px;background:var(--border-strong,#374151);border:0;margin:0;padding:0;position:relative;cursor:pointer;transition:background-color .18s;outline:none}',
      '.sense-toggle::after{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--text-primary,#E5E7EB);transition:transform .18s,background-color .18s}',
      '.sense-toggle:checked{background:var(--accent,#10B981)}',
      '.sense-toggle:checked::after{transform:translateX(16px);background:#FFFFFF}',
      '.sense-toggle:disabled{opacity:.45;cursor:default}',
      '.sense-toggle:focus-visible{box-shadow:0 0 0 2px rgba(16,185,129,0.35)}',
      '.sense-notice{border-radius:8px;padding:6px 10px;font-size:12px}',
      '.sense-notice.is-ok{border:1px solid rgba(52,211,153,0.4);color:var(--s-ok);background:rgba(52,211,153,0.07)}',
      '.sense-notice.is-bad{border:1px solid rgba(251,113,133,0.45);color:var(--s-warn);background:rgba(251,113,133,0.07)}',
      '.sense-micro-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:6px 0 2px}',
      '.sense-micro-field{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--s-muted);white-space:nowrap}',
      '.sense-micro-res{display:flex;flex-direction:column;gap:6px;margin-top:8px;min-width:0}',
      '.sense-micro-art{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.sense-micro-img{max-width:100%;max-height:520px;object-fit:contain;border:1px solid var(--s-border);border-radius:8px;background:#fff;cursor:zoom-in;display:block}',
      '.sense-micro-zoom{position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.82);display:flex;align-items:center;justify-content:center;padding:24px;cursor:zoom-out}',
      '.sense-micro-zoom img{max-width:96vw;max-height:94vh;object-fit:contain;background:#fff;border-radius:8px;display:block}',
      '.sense-pipe{display:flex;flex-direction:column;gap:0;min-width:0}',
      '.sense-pl-layer{position:relative;overflow:hidden;border:1px solid var(--s-border);border-radius:10px;background:var(--s-bg);padding:8px 10px;display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.sense-pl-layer.is-running{border-color:var(--accent,#10B981);box-shadow:0 0 0 1px rgba(16,185,129,0.18)}',
      '.sense-pl-layer.is-done{border-color:rgba(52,211,153,0.35)}',
      '.sense-pl-layer.is-error{border-color:rgba(251,113,133,0.55)}',
      '.sense-pl-layer.is-gate{border-color:rgba(245,158,11,0.55)}',
      '.sense-pl-layer.is-pending,.sense-pl-layer.is-skipped,.sense-pl-layer.is-unknown{border-style:dashed;opacity:0.88}',
      '.sense-pl-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}',
      '.sense-pl-id{font-size:12px;font-weight:700;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--text-muted,#6B7280);border:1px solid var(--border-subtle,#262E3B);border-radius:6px;padding:1px 6px;white-space:nowrap}',
      '.sense-pl-title{font-size:12.5px;font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.sense-pl-headright{margin-left:auto;display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.sense-pl-layer > .sense-pulse-dot{top:10px;right:10px}',
      '.sense-pl-steps{display:flex;flex-wrap:wrap;gap:6px;min-width:0}',
      '.sense-step{position:relative;overflow:hidden;border:1px solid var(--s-border);border-radius:7px;background:var(--s-card);padding:4px 8px 5px;min-width:92px;max-width:230px;display:flex;flex-direction:column;gap:2px}',
      '.sense-step.is-running{border-color:var(--accent,#10B981);color:var(--accent-soft,#34D399);background:rgba(16,185,129,0.06)}',
      '.sense-step.is-done{border-color:rgba(52,211,153,0.35);color:var(--s-ok)}',
      '.sense-step.is-error{border-color:rgba(251,113,133,0.5);color:var(--s-warn)}',
      '.sense-step.is-gate{border-color:rgba(245,158,11,0.5);color:var(--s-visual)}',
      '.sense-step.is-skipped,.sense-step.is-pending,.sense-step.is-unknown{color:var(--s-muted);border-style:dashed}',
      '.sense-step-line{display:flex;align-items:baseline;gap:5px;font-size:11px;min-width:0;white-space:nowrap}',
      '.sense-step-name{overflow:hidden;text-overflow:ellipsis;max-width:150px}',
      '.sense-step-ms{font-size:10.5px;color:var(--s-muted);font-variant-numeric:tabular-nums;margin-left:auto}',
      '.sense-step-sum{font-size:10px;line-height:1.35;color:var(--s-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:200px}',
      '.sense-step-prog{height:3px;border-radius:2px;background:rgba(255,255,255,0.08);overflow:hidden;margin-top:1px}',
      '.sense-step-prog i{display:block;height:100%;background:var(--accent,#10B981);transition:width .3s ease}',
      '.sense-step-rel{height:3px;border-radius:2px;background:rgba(255,255,255,0.06);overflow:hidden;margin-top:1px}',
      '.sense-step-rel i{display:block;height:100%;background:rgba(52,211,153,0.55)}',
      '.sense-par-box{position:relative;overflow:hidden;border:1px solid var(--s-border);border-radius:9px;background:var(--s-bg);padding:7px 9px 8px;display:flex;flex-direction:column;gap:6px;min-width:0;flex:1 1 100%}',
      '.sense-par-box.is-running{border-color:var(--accent,#10B981);box-shadow:0 0 0 1px rgba(16,185,129,0.18)}',
      '.sense-par-box.is-done{border-color:rgba(52,211,153,0.35)}',
      '.sense-par-box.is-error{border-color:rgba(251,113,133,0.55)}',
      '.sense-par-box.is-gate{border-color:rgba(245,158,11,0.55)}',
      '.sense-par-box.is-pending,.sense-par-box.is-skipped,.sense-par-box.is-unknown{border-style:dashed;opacity:0.9}',
      '.sense-par-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}',
      '.sense-par-title{font-size:12px;font-weight:600;color:var(--s-text);white-space:nowrap}',
      '.sense-par-headright{margin-left:auto;display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.sense-par-lines{display:flex;flex-direction:column;gap:5px;min-width:0}',
      '.sense-par-line{display:flex;flex-direction:column;gap:3px;min-width:0}',
      '.sense-par-linehead{display:flex;align-items:baseline;gap:6px;font-size:11.5px;min-width:0;white-space:nowrap}',
      '.sense-par-sym{font-size:10px;flex:none;width:10px;text-align:center}',
      '.sense-par-name{overflow:hidden;text-overflow:ellipsis;max-width:230px;min-width:0}',
      '.sense-par-pct{font-size:10.5px;color:var(--s-muted);font-variant-numeric:tabular-nums;margin-left:auto}',
      '.sense-par-ms{font-size:10.5px;color:var(--s-muted);font-variant-numeric:tabular-nums;min-width:44px;text-align:right}',
      '.sense-par-track{position:relative;height:3px;border-radius:2px;background:rgba(255,255,255,0.08);overflow:hidden}',
      '.sense-par-track i{display:block;height:100%;border-radius:2px;background:var(--s-muted);transition:width .3s ease}',
      '.sense-par-line.is-running .sense-par-name{color:var(--accent-soft,#34D399)}',
      '.sense-par-line.is-running .sense-par-track i{background:var(--s-audio)}',
      '.sense-par-line.is-done .sense-par-name{color:var(--s-ok)}',
      '.sense-par-line.is-done .sense-par-track i{background:var(--s-ok)}',
      '.sense-par-line.is-error .sense-par-name{color:var(--s-warn)}',
      '.sense-par-line.is-error .sense-par-track i{background:var(--s-warn)}',
      '.sense-par-line.is-gate .sense-par-name{color:var(--s-visual)}',
      '.sense-par-line.is-gate .sense-par-track i{background:var(--s-visual)}',
      '.sense-par-line.is-skipped .sense-par-name,.sense-par-line.is-pending .sense-par-name,.sense-par-line.is-unknown .sense-par-name{color:var(--s-muted)}',
      '.sense-pl-conn{display:flex;justify-content:center;height:20px;pointer-events:none}',
      '.sense-pipe-wrap{display:block;width:100%;height:20px;flex:none}',
      '.sense-pipe-line{fill:none;stroke:var(--s-border);stroke-width:1.5;vector-effect:non-scaling-stroke}',
      '.sense-pipe-line.is-done{stroke:var(--s-ok)}',
      '.sense-pipe-line.is-active{stroke:var(--accent,#10B981);stroke-dasharray:6 6;animation:senseFlow .9s linear infinite}',
      '@keyframes senseFlow{to{stroke-dashoffset:-24}}',
      '.sense-pl-total{display:flex;flex-direction:column;gap:4px;margin:4px 0 8px}',
      '.sense-pl-totalhead{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:11.5px;color:var(--s-muted)}',
      '.sense-pl-totalbar{height:6px;border-radius:999px;background:rgba(255,255,255,0.08);overflow:hidden}',
      '.sense-pl-totalbar i{display:block;height:100%;background:linear-gradient(90deg,var(--accent,#10B981),var(--accent-soft,#34D399));border-radius:999px;transition:width .35s ease}',
      '.sense-ondemand{border:1px dashed var(--s-border);border-radius:8px;padding:6px 10px;font-size:12px;color:var(--s-muted);background:transparent;margin-top:8px}',
      '.sense-live-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.2fr) minmax(0,1.2fr);gap:8px;align-items:start;min-width:0;margin-top:8px}',
      '.sense-live-col{border:1px solid var(--s-border);border-radius:9px;background:var(--s-bg);padding:8px 10px;display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.sense-live-colhead{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}',
      '.sense-live-h{font-size:12px;font-weight:600;margin:0}',
      '.sense-live-window{font-size:15px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--s-text)}',
      '.sense-live-list{display:flex;flex-direction:column;gap:4px;max-height:220px;overflow-y:auto;min-width:0}',
      '.sense-live-seg{font-size:12px;line-height:1.55;word-break:break-word}',
      '.sense-live-t{font-size:10.5px;color:var(--s-muted);font-variant-numeric:tabular-nums;margin-right:6px;white-space:nowrap}',
      '.sense-live-cue{border:1px solid var(--s-border);border-radius:8px;padding:6px 8px;background:var(--s-card);display:flex;flex-direction:column;gap:3px;min-width:0}',
      '.sense-live-note{font-size:12px;line-height:1.5;word-break:break-word;color:var(--s-text);min-width:0}',
      '.sense-live-meta{font-size:11px;color:var(--s-muted);word-break:break-word}',
      '@media (max-width:1099px){.sense-live-grid{grid-template-columns:minmax(0,1fr)}}',
      '.sense-tasks{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:8px}',
      '.sense-task-pill{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 9px;border-radius:999px;border:1px solid var(--s-border);background:var(--s-bg);color:var(--s-muted);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}',
      '.sense-task-pill.is-on{border-color:var(--accent,#10B981);color:var(--s-text);background:rgba(16,185,129,0.08)}',
      '.sense-task-pill.is-live{color:var(--accent-soft,#34D399);border-color:rgba(16,185,129,0.5)}',
      '.sense-details{margin-top:8px;font-size:11.5px;color:var(--s-muted)}',
      '.sense-details summary{cursor:pointer;color:var(--s-muted);font-size:12px}',
      '.sense-details pre{max-height:220px;overflow:auto;background:var(--s-bg);border:1px solid var(--s-border);border-radius:8px;padding:8px;font-size:11px;line-height:1.45;white-space:pre-wrap;word-break:break-word;margin:6px 0 0}',
      '.sense-empty-lane{padding:26px 14px;display:flex;flex-direction:column;align-items:center;gap:10px;color:var(--s-muted);font-size:12px}',
      '.sense-pager{display:flex;align-items:center;gap:6px;margin-top:6px;flex-wrap:wrap}',
      '.sense-l1-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:6px}',
      '.sense-l1-hits{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}',
      '.sense-segctl{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:9px;border:1px solid var(--border-subtle,#262E3B);background:var(--bg-inset,#11161D);flex:none}',
      '.sense-segbtn{font:inherit;font-size:12.5px;line-height:1;height:28px;padding:0 12px;border-radius:6px;border:0;background:transparent;color:var(--text-secondary,#9CA3AF);cursor:pointer;white-space:nowrap}',
      '.sense-segbtn:hover:not([aria-pressed="true"]){color:var(--text-primary,#E5E7EB)}',
      '.sense-segbtn[aria-pressed="true"]{background:rgba(16,185,129,0.16);color:var(--accent-soft,#34D399);font-weight:600;box-shadow:inset 0 0 0 1px rgba(16,185,129,0.40)}',
      '.sense-segbtn:focus-visible{outline:2px solid var(--accent-soft,#34D399);outline-offset:1px}',
      '.sense-rt-extra{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:8px}',
      '.sense-gate{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:8px;padding:9px 12px;border-radius:8px;border:1px solid var(--border-subtle,#262E3B);border-left:3px solid var(--text-muted,#6B7280);background:var(--bg-inset,#11161D);color:var(--text-secondary,#9CA3AF);font-size:12.5px;line-height:1.5}',
      '.sense-gate.is-ok{border-color:rgba(34,197,94,0.35);border-left-color:var(--ok,#22C55E);background:rgba(34,197,94,0.10);color:var(--text-primary,#E5E7EB)}',
      '.sense-gate.is-warn{border-color:rgba(245,158,11,0.35);border-left-color:var(--warn,#F59E0B);background:rgba(245,158,11,0.12);color:var(--text-primary,#E5E7EB)}',
      '.sense-gate.is-bad{border-color:rgba(239,68,68,0.40);border-left-color:var(--danger,#EF4444);background:rgba(239,68,68,0.12);color:var(--text-primary,#E5E7EB)}',
      '.sense-gate-k{font-weight:600;flex:none}',
      '.sense-gate-v{font-weight:600;flex:none}',
      '.sense-gate.is-ok .sense-gate-v{color:var(--ok,#22C55E)}',
      '.sense-gate.is-warn .sense-gate-v{color:var(--warn,#F59E0B)}',
      '.sense-gate.is-bad .sense-gate-v{color:#FCA5A5}',
      '.sense-gate-detail{color:var(--text-secondary,#9CA3AF)}',
      '.sense-gate-code{font-size:12px;color:var(--text-muted,#6B7280);font-family:ui-monospace,SFMono-Regular,Consolas,monospace}',
      '.sense-model{display:flex;flex-direction:column;gap:5px;padding:9px 0;border-top:1px solid var(--border-subtle,#262E3B)}',
      '.sense-model:first-child{border-top:0;padding-top:0}',
      '.sense-model-top{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}',
      '.sense-model-name{font-size:13px;font-weight:600;color:var(--text-primary,#E5E7EB);overflow-wrap:anywhere}',
      '.sense-model-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}',
      '.sense-tag{display:inline-flex;align-items:center;height:22px;font-size:12px;padding:0 8px;border-radius:6px;border:1px solid transparent;background:var(--bg-inset,#11161D);color:var(--text-secondary,#9CA3AF);white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.sense-tag.is-on{color:#FCA5A5;border-color:rgba(239,68,68,0.35);background:rgba(239,68,68,0.08)}',
      '.sense-model-err{font-size:12px;color:var(--text-muted,#6B7280)}',
      '.sense-pipe-overview{display:flex;align-items:center;gap:10px;width:100%;margin-top:8px;padding:9px 12px;border-radius:8px;border:1px solid var(--border-subtle,#262E3B);background:var(--bg-inset,#11161D);color:var(--text-secondary,#9CA3AF);font:inherit;font-size:12px;line-height:1.5;cursor:pointer;text-align:left}',
      '.sense-pipe-overview:hover{border-color:var(--border-strong,#374151);color:var(--text-primary,#E5E7EB)}',
      '.sense-pipe-ov-state{flex:none;color:var(--text-muted,#6B7280);font-weight:600}',
      '.sense-pipe-ov-stages{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.sense-pipe-ov-hint{flex:none;color:var(--accent-soft,#34D399);font-size:12px}',
      '.sense-pipe-ov-sep{color:var(--text-muted,#6B7280);margin:0 6px}',
      '.sense-pipe-collapse{display:inline-flex;align-items:center;gap:4px;margin-top:8px;padding:0;border:0;background:none;color:var(--text-secondary,#9CA3AF);font:inherit;font-size:12px;cursor:pointer}',
      '.sense-pipe-collapse:hover{color:var(--accent-soft,#34D399)}',
      '@media (max-width:1099px){',
      '.sense-cmdbar{flex-wrap:wrap;padding:6px 10px}',
      '.sense-tm-row{order:3;flex:1 1 100%;width:100%}',
      '.sense-ev-grid,.sense-reason-grid,.sense-two-col{grid-template-columns:minmax(0,1fr)}',
      '.sense-two-col > .sense-stack{height:auto}',
      '.sense-ev-grid{height:auto}',
      '.sense-ev-card{max-height:360px}',
      '.sense-video-wrap{height:auto}',
      '.sense-video{height:auto;max-height:460px}',
      '.sense-phases{grid-template-columns:repeat(2,minmax(0,1fr))}',
      '}',
      '@media (max-width:679px){',
      '.sense-phases{grid-template-columns:minmax(0,1fr)}',
      '.sense-top-right{margin-left:0;width:100%}',
      '.sense-tl-label{width:72px}',
      '}',
      // ---- 五项扩展：全库检索 / 高光剪辑点 / VLM 复核 / 字幕 / 纪要 ----
      '.sense-lib-card{flex:none}',
      '.sense-lib-list{display:flex;flex-direction:column;gap:6px;margin-top:8px;max-height:280px;overflow-y:auto}',
      '.sense-lib-hit{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px;padding:7px 9px;border:1px solid var(--s-border);border-radius:8px;background:rgba(255,255,255,0.02);font:inherit;color:var(--s-text);text-align:left;cursor:pointer;width:100%;min-width:0}',
      '.sense-lib-hit:hover{border-color:rgba(52,211,153,0.6);background:rgba(16,185,129,0.08)}',
      '.sense-lib-hit:focus-visible{outline:2px solid var(--accent-soft,#34D399);outline-offset:2px}',
      '.sense-lib-t{color:var(--accent-soft,#34D399);font-variant-numeric:tabular-nums;font-weight:600;font-size:12px;white-space:nowrap}',
      '.sense-lib-track{font-size:11px;color:var(--s-muted);border:1px solid var(--s-border);border-radius:999px;padding:0 7px;white-space:nowrap}',
      '.sense-lib-id{font-size:11px;color:var(--s-muted);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px}',
      '.sense-lib-text{flex-basis:100%;font-size:12.5px;line-height:1.5;word-break:break-word;color:var(--s-text)}',
      '.sense-hl-row{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px;padding:6px 0;border-bottom:1px dashed rgba(38,46,59,0.8)}',
      '.sense-hl-row:last-child{border-bottom:0}',
      '.sense-hl-reason{color:var(--s-muted);font-size:12px;line-height:1.5;word-break:break-word;flex:1 1 200px;min-width:0}',
      '.sense-hl-subhead{font-size:12px;font-weight:600;color:var(--s-muted);margin:10px 0 4px;letter-spacing:.02em}',
      '.sense-vlm{border-top:1px solid var(--s-border);margin-top:8px;padding-top:8px}',
      '.sense-vlm-res{margin-top:6px;padding:8px 10px;border:1px solid rgba(52,211,153,0.35);border-radius:8px;background:rgba(16,185,129,0.06)}',
      '.sense-vlm-answer{margin-top:6px;line-height:1.55;white-space:pre-wrap;word-break:break-word}',
      '.sense-subctl{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px}',
      '.sense-subtitle{background:#000;color:#fff;border:1px solid var(--s-border);border-top:2px solid var(--accent,#10B981);border-radius:8px;margin-top:6px;padding:10px 14px;min-height:56px;max-height:48%;overflow-y:auto;text-align:center;line-height:1.45;flex-shrink:0}',
      '.sense-subtitle-text{display:block;font-weight:600;letter-spacing:.01em;white-space:pre-wrap;word-break:break-word}',
      '.sense-subtitle-meta{display:block;margin-top:4px;font-size:11px;color:#9CA3AF;letter-spacing:.02em}',
      '.sense-subtitle-spk{color:var(--accent-soft,#34D399);font-weight:700}',
      '.sense-subtitle-empty{color:#9CA3AF;font-size:13px}',
      '.sense-livesub{background:#000;border:2px solid var(--accent,#10B981);border-radius:10px;padding:10px 14px;margin-top:8px;color:#fff;flex:none}',
      '.sense-livesub-now{font-size:22px;font-weight:700;line-height:1.4;white-space:pre-wrap;word-break:break-word}',
      '.sense-livesub-label{display:inline-block;font-size:11px;color:var(--accent-soft,#34D399);font-weight:600;letter-spacing:.04em;margin-right:8px;vertical-align:middle;border:1px solid rgba(52,211,153,0.5);border-radius:999px;padding:0 6px}',
      '.sense-livesub-recent{margin-top:8px;border-top:1px solid rgba(255,255,255,0.18);padding-top:6px}',
      '.sense-livesub-line{font-size:15px;line-height:1.5;color:rgba(255,255,255,0.88);white-space:pre-wrap;word-break:break-word}',
      '.sense-livesub-empty{font-size:13px;color:#9CA3AF}',
      '.sense-notes-card{flex:none}',
      '.sense-notes-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:4px}',
      '.sense-notes-tag{display:inline-block;font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid var(--s-border);color:var(--s-muted);margin:0}',
      '.sense-notes-point{display:flex;gap:8px;align-items:baseline;padding:3px 0;min-width:0}',
      '.sense-notes-t{flex:none;color:var(--accent-soft,#34D399);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.sense-notes-x{line-height:1.55;word-break:break-word;min-width:0}',
      // 候选高光抽屉
      '.sense-hl-card{display:block;width:100%;text-align:left;font:inherit;color:var(--s-text);background:rgba(245,158,11,0.05);border:1px solid rgba(245,158,11,0.32);border-radius:10px;padding:8px 10px;cursor:pointer}',
      '.sense-hl-card:hover{border-color:rgba(245,158,11,0.65);background:rgba(245,158,11,0.10)}',
      '.sense-hl-card:focus-visible{outline:2px solid var(--accent-soft,#34D399);outline-offset:2px}',
      '.sense-hl-t{color:var(--accent-soft,#34D399);font-weight:700;font-size:13px;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.sense-hl-preview{margin-top:4px;font-size:12.5px;line-height:1.5;color:var(--s-text);word-break:break-word}',
      // 候选高光：顶部 6px 专属细轨；只有悬停/选中某张卡片时才在该区间显示 0.08 淡填充 + 左右细虚线（绝不整片覆盖轨道）
      '.sense-tl-railrow{display:flex;align-items:center;gap:6px;min-height:16px;padding:2px 0}',
      '.sense-tl-railrow .sense-tl-label{flex:none}',
      '.sense-tl-rail{position:relative;flex:1 1 auto;height:6px;min-height:6px;background:rgba(255,255,255,0.05);border-radius:3px;overflow:hidden;cursor:pointer}',
      '.sense-hl-railseg{position:absolute;top:0;bottom:0;background:rgba(245,158,11,0.82);border-radius:3px;min-width:2px}',
      '.sense-hl-railseg.is-on{background:#F59E0B;box-shadow:0 0 0 1px rgba(245,158,11,0.55)}',
      '.sense-tl-hlactive{position:absolute;top:0;bottom:0;background:rgba(245,158,11,0.08);border-left:1px dashed rgba(245,158,11,0.75);border-right:1px dashed rgba(245,158,11,0.75);pointer-events:none;z-index:2}',
      '.sense-hl-card.is-selected{border-color:rgba(245,158,11,0.85);box-shadow:inset 0 0 0 1px rgba(245,158,11,0.35)}',
      '.sense-hl-card.is-hover{border-color:rgba(245,158,11,0.7)}',
      '.sense-hl-mark{background:rgba(52,211,153,0.22);color:#D1FAE5;border-radius:3px;padding:0 1px}',
      // 全库检索结果分组
      '.sense-lib-results{margin-top:6px;display:flex;flex-direction:column;gap:8px}',
      '.sense-lib-group{border:1px solid var(--s-border);border-radius:8px;padding:6px 8px;background:rgba(255,255,255,0.015)}',
      '.sense-lib-grouphead{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:4px}',
      '.sense-lib-title{font-weight:600;font-size:12.5px;color:var(--s-text);word-break:break-word}',
      '.sense-lib-hit+.sense-lib-hit{margin-top:6px}',
      // 实时双栏：大字滚动字幕流 / 实时分节纪要
      '.sense-live-dual{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,1fr);gap:10px;margin-top:8px;min-width:0}',
      '.sense-live-flow{background:#000;border:2px solid var(--accent,#10B981);border-radius:10px;padding:10px 12px;color:#fff;min-width:0}',
      '.sense-live-flowscroll{max-height:300px;overflow-y:auto;margin-top:6px;display:flex;flex-direction:column;gap:4px}',
      '.sense-live-flowline{font-size:24px;line-height:1.4;word-break:break-word;white-space:pre-wrap;color:#fff}',
      '.sense-live-flowline.is-final{font-style:normal;font-weight:600}',
      '.sense-live-flowline.is-partial{font-style:italic;font-weight:500;color:#D1D5DB}',
      '.sense-live-flowtext{display:inline}',
      '.sense-live-flowtime{display:inline-block;margin-left:8px;font-size:11px;color:#9CA3AF;font-variant-numeric:tabular-nums;vertical-align:middle}',
      '.sense-live-spk{display:inline-block;margin-right:8px;font-weight:700;font-size:0.8em;padding:0 6px;border-radius:6px;border:1px solid currentColor;vertical-align:middle}',
      '.sense-live-badge{display:inline-block;margin-left:6px;font-size:0.6em;font-weight:600;padding:0 6px;border-radius:999px;border:1px solid rgba(245,158,11,0.6);color:#FCD34D;background:rgba(245,158,11,0.14);vertical-align:middle}',
      '.sense-live-flowempty{margin-top:6px;font-size:13px;color:#9CA3AF}',
      '.sense-live-minutes{background:var(--s-card);border:1px solid var(--s-border);border-radius:10px;padding:10px 12px;min-width:0}',
      '.sense-live-minsecs{max-height:300px;overflow-y:auto;margin-top:6px}',
      '.sense-live-minsec{padding:6px 0;border-bottom:1px dashed rgba(38,46,59,0.9)}',
      '.sense-live-minsec:last-child{border-bottom:0}',
      '.sense-live-minhead{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:2px}',
      '.sense-live-mintime{font-size:11px;color:var(--accent-soft,#34D399);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.sense-live-min-title{font-weight:600;font-size:12.5px}',
      // 字幕字号
      '.sense-subtitle-text{display:block;font-weight:600;letter-spacing:.01em;white-space:pre-wrap;word-break:break-word;line-height:1.45}',
      // 匿名说话人色标（文字前缀用）：6 色循环，不泄露身份
      '.sense-spk-0{color:#34D399}', '.sense-spk-1{color:#38BDF8}', '.sense-spk-2{color:#F59E0B}',
      '.sense-spk-3{color:#A78BFA}', '.sense-spk-4{color:#FB7185}', '.sense-spk-5{color:#FCD34D}',
      // 分析工具区（唯一抽屉；4 切页）
      '.sense-tools{border:1px solid var(--s-border);border-radius:10px;background:var(--s-card);padding:8px 10px;flex:none;min-width:0}',
      '.sense-tools-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}',
      '.sense-tools-title{font-size:13px;margin-right:4px;white-space:nowrap}',
      '.sense-tool-tab{font:inherit;font-size:12px;line-height:1;height:28px;padding:0 10px;border-radius:999px;border:1px solid var(--s-border);background:transparent;color:var(--s-muted);cursor:pointer;white-space:nowrap}',
      '.sense-tool-tab:hover{border-color:var(--border-strong,#374151);color:var(--s-text)}',
      '.sense-tool-tab.is-on{border-color:var(--accent,#10B981);color:var(--accent-soft,#34D399);background:rgba(16,185,129,0.10)}',
      '.sense-tool-tab:focus-visible{outline:2px solid var(--accent-soft,#34D399);outline-offset:2px}',
      '.sense-tools-body{margin-top:8px;min-width:0}',
      '.sense-tools-body > .sense-card{border:0;background:transparent;padding:0}',
      // 见微推理台：左右等高限高 + claims 内部独立滚动
      '.sense-reason-grid{height:600px;max-height:600px;align-items:stretch}',
      '.sense-reason-grid > .sense-card{height:100%;max-height:100%;min-height:0;overflow-y:auto;display:flex;flex-direction:column}',
      '.sense-reason-grid > .sense-card > .sense-stack{min-height:0;flex:0 0 auto}',
      '.sense-reason-grid .sense-graph-wrap{flex:1 1 auto;min-height:160px}',
      '.sense-claims-scroll{max-height:320px;overflow-y:auto;padding-right:4px;min-height:0;flex:0 0 auto}',
      '.sense-claims-more{display:flex;align-items:center;gap:8px;margin-top:4px}',
      '.sense-memline{font-size:11.5px;color:var(--s-muted);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.sense-memline.is-low{color:var(--warn,#F59E0B)}',
      '@media (prefers-reduced-motion:reduce){.sense-panic-btn.is-live{animation:none}.sense-root.is-off .sense-work-zone{transition:none}.sense-pulse-dot,.sense-shimmer,.sense-node.is-running i,.sense-pipe-line.is-active,.sense-tab-dot,.sense-step-prog i{animation:none}.sense-par-track i{transition:none}}',
      '@media (max-width:1099px){.sense-live-dual{grid-template-columns:minmax(0,1fr)}.sense-reason-grid{height:auto;max-height:none}.sense-reason-grid > .sense-card{height:auto;max-height:none}}',
    ].join('\n')

    // =======================================================================
    // 小部件
    // =======================================================================

    function Chip(props) {
      return h('span', {
        className: 'sense-chip ' + (props.tone || ''),
        title: props.title || undefined,
      }, props.children !== undefined ? props.children : props.text)
    }
    function DegradeChips(props) {
      var chips = buildDegradeChips(props.meta)
      var arr = chips.map(function (c, i) {
        return h('span', { key: 'dc' + i, className: 'sense-chip ' + c.tone, title: c.title || undefined }, c.text)
      })
      if (needsAttachAudio(props.meta) && props.onAttach) {
        arr.push(h(Btn, {
          key: 'attach', ghost: true, onClick: props.onAttach, disabled: !!props.attachBusy,
          title: '把侧耳已跑完的音频时间轴合进当前素材（POST /api/sense/media/<id>/attach_audio）',
        }, props.attachBusy ? '补合中…' : '补合音频轨'))
      }
      return h('div', { className: 'sense-row' }, arr)
    }
    function Btn(props) {
      var cls = 'sense-btn' + (props.white ? ' sense-btn-white' : '') + (props.danger ? ' sense-btn-danger' : '') + (props.ghost ? ' sense-btn-ghost' : '') + (props.on ? ' is-on' : '') + (props.className ? ' ' + props.className : '')
      return h('button', {
        type: 'button', className: cls, disabled: !!props.disabled,
        onClick: props.onClick, title: props.title || undefined,
        'aria-label': props['aria-label'] || undefined,
        'aria-pressed': props['aria-pressed'] === undefined ? undefined : props['aria-pressed'],
      }, props.children !== undefined ? props.children : props.text)
    }
    function EmptyBox(props) {
      return h('div', { className: 'sense-empty' }, props.children)
    }
    function ErrBox(props) {
      return h('div', { className: 'sense-errbox', role: 'alert', 'aria-live': 'assertive' }, [
        h('span', { key: 'm' }, props.msg || '出错了'),
        props.onRetry ? h(Btn, { key: 'r', ghost: true, onClick: props.onRetry, disabled: props.retryBusy }, props.retryLabel || '重试') : null,
      ])
    }
    function Banner(props) {
      return h('div', { className: 'sense-banner' + (props.tone ? ' is-' + props.tone : '') }, props.children)
    }
    function LoadingLine(props) {
      return h('div', { className: 'sense-muted sense-small' }, props.text || '取数中…')
    }

    /** 触发文本文件下载（Blob URL，本地生成；导出内容全部来自本机接口/时间轴） */
    function triggerDownloadText(filename, content, mime) {
      try {
        if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') return false
        var blob = new Blob([String(content === undefined || content === null ? '' : content)], { type: mime || 'text/plain;charset=utf-8' })
        var url = URL.createObjectURL(blob)
        var a = document.createElement('a')
        a.href = url
        a.download = String(filename || 'export.txt')
        a.style.display = 'none'
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        setTimeout(function () { try { URL.revokeObjectURL(url) } catch (e) { /* ignore */ } }, 1500)
        return true
      } catch (e) { return false }
    }

    /** 触发同源 GET 下载（高光导出 EDL/SRT/MD 等；走 Host 代理） */
    function triggerDownload(url, filename) {
      try {
        if (typeof document === 'undefined') return false
        var a = document.createElement('a')
        a.href = String(url || '')
        if (filename) a.download = String(filename)
        a.style.display = 'none'
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        return true
      } catch (e) { return false }
    }

    /** 抽取式纪要卡片（Console 实时 / Evidence 分析台共用）；标注「抽取式纪要 · 非生成式总结」 */
    function NotesCard(props) {
      var v = asObj(props.view)
      var pts = asArray(v.points)
      var kws = asArray(v.keywords)
      var evs = asArray(v.eventLabels)
      var meta = []
      if (v.windowText) meta.push(h('span', { key: 'w', className: 'sense-small sense-muted' }, '窗口 ' + v.windowText))
      if (v.speakerCount !== null && v.speakerCount !== undefined) meta.push(h('span', { key: 's', className: 'sense-small sense-muted' }, '说话人 ' + v.speakerCount + ' 位'))
      if (pts.length) meta.push(h('span', { key: 'p', className: 'sense-chip is-muted' }, '要点 ' + pts.length))
      return h('div', { className: 'sense-card sense-notes-card', id: props.id || undefined, 'data-notes-card': props.kind || 'notes' }, [
        h('div', { key: 'h', className: 'sense-row sense-row-sp' }, [
          h('h3', { key: 't', className: 'sense-h2', style: { margin: 0 } }, props.title || '实时纪要（抽取式）'),
          h('span', { key: 'a', className: 'sense-chip is-muted' }, '抽取式纪要 · 非生成式总结'),
          props.action || null,
        ]),
        meta.length ? h('div', { key: 'meta', className: 'sense-notes-meta' }, meta) : null,
        props.hint ? h('div', { key: 'hint', className: 'sense-small sense-muted', style: { marginTop: '6px' } }, props.hint) : null,
        props.errorEl || null,
        props.busy ? h('div', { key: 'busy', className: 'sense-small sense-muted', style: { marginTop: '6px' } }, '正在抽取要点 / 关键词 / 事件标签…') : null,
        (pts.length && !props.busy)
          ? h('div', { key: 'pts', className: 'sense-stack', style: { gap: '0', marginTop: '6px' } }, pts.map(function (p, i) {
              return h('div', { key: 'pt' + i, className: 'sense-notes-point' }, [
                h('span', { key: 't', className: 'sense-notes-t' }, p.timeText),
                h('span', { key: 'x', className: 'sense-notes-x' }, p.text),
              ])
            }))
          : ((!props.busy && !props.errorEl) ? h('div', { key: 'nopts', className: 'sense-small sense-muted', style: { marginTop: '6px' } }, props.emptyHint || '没有抽取到要点（该段可能没有可用的口播或画面文字）。') : null),
        (kws.length || evs.length) ? h('div', { key: 'tags', className: 'sense-notes-meta' }, [].concat(
          kws.map(function (k, i) { return h('span', { key: 'k' + i, className: 'sense-notes-tag' }, '#' + k) }),
          evs.map(function (e, i) { return h('span', { key: 'e' + i, className: 'sense-notes-tag' }, e.text) }),
        )) : null,
        v.note ? h('div', { key: 'note', className: 'sense-small sense-muted', style: { marginTop: '6px' } }, v.note) : null,
      ])
    }
    function ConfidenceBar(props) {
      var s = String(props.confidence || '').toLowerCase()
      var cls = 'sense-confbar' + (s === 'low' ? ' is-low' : (s === 'unsure' ? ' is-unsure' : ''))
      var filled = s === 'high' ? 4 : (s === 'medium' ? 3 : (s === 'low' ? 2 : (s === 'unsure' ? 1 : 0)))
      var cells = []
      for (var i = 0; i < 4; i++) cells.push(h('i', { key: 'c' + i, className: i < filled ? 'is-on' : '' }))
      return h('span', { className: 'sense-row', style: { gap: '4px' } }, [
        h('span', { key: 'b', className: cls, title: '置信四格：' + confLabel(props.confidence) }, cells),
        h('span', { key: 't', className: 'sense-small sense-muted' }, confLabel(props.confidence)),
      ])
    }

    /** 关键帧缩略图（加载失败退化为斜纹占位） */
    function Thumb(props) {
      var st = useState(false)
      var err = st[0]
      var setErr = st[1]
      if (!props.src || err) {
        return h('span', { className: 'sense-thumb-fallback', title: props.title || '关键帧不可用' }, '帧')
      }
      return h('img', {
        className: 'sense-thumb', src: props.src, alt: '关键帧', loading: 'lazy',
        title: props.title || '关键帧', onError: function () { setErr(true) },
      })
    }

    // =======================================================================
    // 页 1：流水线与设置
    // =======================================================================

    function ConsolePage(props) {
      var s = useState(''); var src = s[0]; var setSrc = s[1]
      var s1 = useState(false); var busy = s1[0]; var setBusy = s1[1]
      var s2 = useState(null); var task = s2[0]; var setTask = s2[1]
      var s3 = useState(null); var phaseNote = s3[0]; var setPhaseNote = s3[1]
      var s4 = useState(null); var analyzeErr = s4[0]; var setAnalyzeErr = s4[1]
      var s5 = useState(null); var analyzeResult = s5[0]; var setAnalyzeResult = s5[1]
      var s6 = useState('offline'); var mode = s6[0]; var setMode = s6[1]
      var s7 = useState(null); var config = s7[0]; var setConfig = s7[1]
      var s8 = useState(null); var configErr = s8[0]; var setConfigErr = s8[1]
      var s9 = useState(false); var configBusy = s9[0]; var setConfigBusy = s9[1]
      var s10 = useState(false); var releaseBusy = s10[0]; var setReleaseBusy = s10[1]
      var s11 = useState(null); var releaseNote = s11[0]; var setReleaseNote = s11[1]
      var s12 = useState(false); var clearBusy = s12[0]; var setClearBusy = s12[1]
      var s13 = useState(null); var clearNote = s13[0]; var setClearNote = s13[1]
      var s14 = useState(''); var taskPick = s14[0]; var setTaskPick = s14[1]
      var s15 = useState(false); var paused = s15[0]; var setPaused = s15[1]
      var s16 = useState(false); var cancelBusy = s16[0]; var setCancelBusy = s16[1]
      var s17 = useState(''); var cancelNote = s17[0]; var setCancelNote = s17[1]
      var s18 = useState(false); var attachBusy = s18[0]; var setAttachBusy = s18[1]
      var s19 = useState(''); var attachNote = s19[0]; var setAttachNote = s19[1]
      // 实时轻型（/api/sense/live）：音频源 + 最近一份会话快照 + 起停忙碌/错误/结果提示
      var s20 = useState('loopback'); var liveSource = s20[0]; var setLiveSource = s20[1]
      var s21 = useState(null); var liveData = s21[0]; var setLiveData = s21[1]
      var s22 = useState(false); var liveBusy = s22[0]; var setLiveBusy = s22[1]
      var s23 = useState(null); var liveErr = s23[0]; var setLiveErr = s23[1]
      var s24 = useState(null); var liveNote = s24[0]; var setLiveNote = s24[1]
      var s25 = useState(''); var liveSrc = s25[0]; var setLiveSrc = s25[1]
      var s26 = useState('1'); var liveSpeed = s26[0]; var setLiveSpeed = s26[1]
      // P2：空态流水线默认收拢为单行三阶段总览，点击展开；开始分析/实时自动展开
      var s27 = useState(false); var pipeExpanded = s27[0]; var setPipeExpanded = s27[1]

      // 实时纪要（停止后 / 自然结束 POST /api/sense/notes）与实时字幕（live.subtitles 可选字段，容错缺失）
      var s28 = useState({ busy: false, err: '', code: '', data: null }); var postNotes = s28[0]; var setPostNotes = s28[1]
      var s29 = useState(''); var notesFor = s29[0]; var setNotesFor = s29[1]
      // 实时双栏字幕流字号：与离线无障碍字幕共用四档记忆（our-sense.subtitle.px，24/32/40/48）
      var s30 = useState(readStoredSubtitlePx()); var liveFontPx = s30[0]; var setLiveFontPx = s30[1]

      var pollRef = useRef(null)
      var pollSeq = useRef(0)
      var livePollRef = useRef(null)
      var liveSeq = useRef(0)
      var aliveRef = useRef(true)
      var notesSeq = useRef(0)
      var liveNoteTimer = useRef(null)
      // since_seq 增量轮询状态：supported 表示后端接受 since_seq；lastSeq 为上次快照 seq；prev 为上一帧（合并增量用）
      var liveIncRef = useRef({ supported: false, lastSeq: null, prev: null })

      useEffect(function () {
        aliveRef.current = true
        api('/api/sense/config').then(function (d) {
          if (!aliveRef.current) return
          var c = asObj(d.config || d.settings || d)
          setConfig({
            objects_enabled: c.objects_enabled !== false,
            run_ocr: c.run_ocr !== false,
            _raw: c,
          })
          setConfigErr(null)
        }).catch(function (e) {
          if (!aliveRef.current) return
          setConfig(null)
          setConfigErr(e.message || String(e))
        })
        return function () {
          aliveRef.current = false
          pollSeq.current += 1
          if (pollRef.current) { clearTimeout(pollRef.current); pollRef.current = null }
          if (liveNoteTimer.current) { clearTimeout(liveNoteTimer.current); liveNoteTimer.current = null }
        }
      }, [])

      // 字号共享：离线无障碍字幕或实时双栏任一侧改动字号，另一侧即时同步（localStorage 负责记忆）
      useEffect(function () {
        return subscribeSubtitlePx(function (px) { setLiveFontPx(px) })
      }, [])

      // 挂载恢复：后端内存注册表里若有活动任务（外部脚本提交 / 页面重载 / 换页前提交），
      // 自动接上轮询并显示阶段与运行态动效；全局 tasks 轮询也在顶层跑（props.tasks / props.activeTask）。
      useEffect(function () {
        var alive = true
        api('/api/sense/tasks').then(function (d) {
          if (!alive || !aliveRef.current || pollRef.current) return
          var pick = pickActiveTask(asArray(asObj(d).tasks))
          if (!pick) return
          var seq = ++pollSeq.current
          setTask(pick)
          setBusy(true)
          pollTask(pick.task_id, seq)
        }).catch(function () { /* 旧后端无此接口：保持原行为 */ })
        return function () { alive = false }
      }, [])

      function stopPolling() {
        pollSeq.current += 1
        if (pollRef.current) { clearTimeout(pollRef.current); pollRef.current = null }
      }

      function finishSync(d, seq) {
        if (seq !== pollSeq.current) return
        setBusy(false)
        setAnalyzeResult(asObj(d))
        setPhaseNote('同步分析完成（本次没有逐步进度）。')
        if (props.onAnalyzed) props.onAnalyzed()
        if (props.refreshSystems) props.refreshSystems()
        var mid = asObj(d).media_id || asObj(d).id
        if (mid && props.onSelectMedia) props.onSelectMedia(String(mid))
      }

      function finishTask(d, seq) {
        if (seq !== pollSeq.current) return
        setBusy(false)
        setAnalyzeResult(asObj(asObj(d).result) && Object.keys(asObj(asObj(d).result)).length ? asObj(d).result : null)
        if (props.onAnalyzed) props.onAnalyzed()
        if (props.refreshSystems) props.refreshSystems()
        var mid = asObj(d).media_id
        if (mid && props.onSelectMedia) props.onSelectMedia(String(mid))
      }

      function pollTask(taskId, seq) {
        api('/api/sense/task/' + encodeURIComponent(taskId)).then(function (d) {
          if (seq !== pollSeq.current) return
          setTask(d)
          var st = String(asObj(d).state || '').toLowerCase()
          if (st === 'done') { finishTask(d, seq); return }
          if (st === 'error') {
            setBusy(false)
            setAnalyzeErr('分析失败：' + shortError(asObj(d).error || '任务出错'))
            if (props.onAnalyzed) props.onAnalyzed()
            return
          }
          pollRef.current = setTimeout(function () { pollTask(taskId, seq) }, 600)
        }).catch(function (e) {
          if (seq !== pollSeq.current) return
          setBusy(false)
          setAnalyzeErr('轮询任务进度失败：' + shortError(e.message || e) + '（分析可能仍在后台继续；稍后点「刷新素材」看结果）')
        })
      }

      function isAsyncUnsupported(e) {
        var code = String((e && e.code) || '')
        var msg = String((e && e.message) || '')
        if (code === 'ERR_SENSE_OFFLINE' || code === 'ERR_NETWORK' || code === 'ERR_PROXY_MISSING' || code === 'ERR_BAD_RESPONSE') return false
        if (/UNAUTHORIZED|鉴权/.test(code + msg)) return false
        if (/async|unknown|unexpected|额外|不允许|未知字段|不支持/i.test(msg)) return true
        if (/^HTTP_4\d\d$/.test(code) || /ERR_BAD_REQUEST/.test(code)) return true
        if (/ERR_NOT_FOUND|404/.test(code + msg)) return true
        return false
      }

      function startAnalyze() {
        if (busy) return
        var path = String(src || '').trim()
        if (!path) { setAnalyzeErr('先填一个本地视频的绝对路径，例如 D:\\videos\\demo.mp4。'); return }
        stopPolling()
        var seq = ++pollSeq.current
        setAnalyzeErr(null); setAnalyzeResult(null); setTask(null); setPhaseNote(null); setBusy(true); setTaskPick(''); setPaused(false); setPipeExpanded(true)
        api('/api/sense/analyze', { method: 'POST', body: { src: path, async: true } }).then(function (d) {
          if (seq !== pollSeq.current) return
          if (asObj(d).task_id) {
            setTask({ task_id: asObj(d).task_id, media_id: asObj(d).media_id || '', state: 'queued', phases: [] })
            pollTask(asObj(d).task_id, seq)
            return
          }
          finishSync(d, seq)
        }).catch(function (e) {
          if (seq !== pollSeq.current) return
          if (isAsyncUnsupported(e)) {
            setPhaseNote('当前服务按同步方式分析，请稍候。')
            api('/api/sense/analyze', { method: 'POST', body: { src: path } }).then(function (d2) {
              finishSync(d2, seq)
            }).catch(function (e2) {
              if (seq !== pollSeq.current) return
              setBusy(false)
              setAnalyzeErr('分析失败：' + shortError((e2 && e2.message) || e2))
            })
            return
          }
          setBusy(false)
          setAnalyzeErr('提交分析失败：' + shortError((e && e.message) || e))
        })
      }

      function saveConfig(patch) {
        if (!config || configBusy) return
        var next = Object.assign({}, asObj(config._raw), patch)
        setConfigBusy(true)
        api('/api/sense/config', { method: 'POST', body: next || {} }).then(function (d) {
          var c = asObj(asObj(d).config || asObj(d).settings || d)
          var merged = Object.assign({}, next, c)
          setConfig(Object.assign({}, config, {
            objects_enabled: merged.objects_enabled !== false,
            run_ocr: merged.run_ocr !== false,
            _raw: merged,
          }))
          setConfigErr(null)
        }).catch(function (e) {
          setConfigErr('保存配置失败：' + shortError((e && e.message) || e))
        }).then(function () { setConfigBusy(false) })
      }

      function doRelease() {
        if (releaseBusy) return
        setReleaseBusy(true); setReleaseNote(null)
        api('/release', { method: 'POST', body: {} }).then(function (d) {
          var rel = asArray(asObj(d).released)
          var cl = asArray(asObj(d).cleaned_stale)
          setReleaseNote({ tone: 'ok', text: '已释放本进程持锁 ' + rel.length + ' 个，清理过期/僵尸锁 ' + cl.length + ' 个。' + (asObj(d).note ? ' ' + asObj(d).note : '') })
          if (props.refreshSystems) props.refreshSystems()
        }).catch(function (e) {
          setReleaseNote({ tone: 'bad', text: '释放失败：' + shortError((e && e.message) || e) })
        }).then(function () { setReleaseBusy(false) })
      }

      function doClear() {
        if (clearBusy) return
        var okGo = true
        try { if (typeof window !== 'undefined' && typeof window.confirm === 'function') okGo = window.confirm('清空观听公开缓存（分析产物 / 临时缓存）。不会删除侧耳(dsh-our-ear)的媒体数据。继续？') } catch (e) { okGo = true }
        if (!okGo) return
        setClearBusy(true); setClearNote(null)
        api('/api/sense/storage/clear', { method: 'POST', body: { scope: 'public_cache' } }).then(function (d) {
          var freed = asObj(d).freed_bytes !== undefined ? asObj(d).freed_bytes : (asObj(d).freed !== undefined ? asObj(d).freed : asObj(d).bytes)
          var txt = '公开缓存已清理' + (freed !== undefined ? '，释放 ' + fmtBytes(freed) : '') + (asObj(d).note ? '。' + asObj(d).note : '。')
          setClearNote({ tone: 'ok', text: txt })
          if (props.onAnalyzed) props.onAnalyzed()
        }).catch(function (e) {
          setClearNote({ tone: 'bad', text: '清理失败：' + shortError((e && e.message) || e) })
        }).then(function () { setClearBusy(false) })
      }

      // ---- 派生数据 ----
      var resultData = asObj(analyzeResult || (task && task.result))
      var summary = asObj(resultData.summary)
      var selectedMedia = null
      var list = asArray(props.mediaList)
      for (var mi = 0; mi < list.length; mi++) {
        var mIt = asObj(list[mi])
        if (String(mIt.id || mIt.media_id) === String(props.selectedId || '')) { selectedMedia = mIt; break }
      }
      var mediaName = ''
      if (selectedMedia) mediaName = String(selectedMedia.title || selectedMedia.id || '')
      else if (resultData.media_id) mediaName = String(resultData.title || resultData.media_id)
      var ocCount = num(resultData.objects_count)
      if (ocCount === null && selectedMedia) ocCount = num(selectedMedia.objects_count)
      var metaSrc = {
        alignment_check: resultData.alignment_check !== undefined ? resultData.alignment_check : (selectedMedia ? selectedMedia.alignment_check : undefined),
        audio_track: resultData.audio_track || summary.audio_track || (selectedMedia && selectedMedia.audio_track),
        objects_status: resultData.objects_status || summary.objects_status || (selectedMedia && selectedMedia.objects_status),
        quality: resultData.quality || summary.quality || (selectedMedia && selectedMedia.quality),
        objects_count: ocCount === null ? undefined : ocCount,
        warnings: asArray(resultData.warnings).length ? resultData.warnings : (asArray(summary.warnings).length ? summary.warnings : asArray(selectedMedia && selectedMedia.warnings)),
      }
      var taskWarnings = asArray(asObj(task).warnings)
      var groups = phaseGroups(null)
      var hl = readHeavyLock(props.status, props.models)
      var models = asArray(asObj(props.models).models)
      var vlmRuntime = asObj(asObj(props.models).vlm_runtime)
      var ear = asObj(asObj(props.status).ear || asObj(props.models).ear)
      var earTitle = ear.ok === true ? ('在线 · ' + (ear.version || '版本 ?')) : (ear.error || ear.code || '离线 / 未知')

      // ---- 多任务：顶层 props.tasks 提供全局任务（含外部脚本提交的） ----
      var globalTasks = asArray(props.tasks)
      var activePick = props.activeTask && props.activeTask.task_id !== undefined && props.activeTask.task_id !== null ? String(props.activeTask.task_id) : ''
      var firstTaskId = globalTasks.length ? String(asObj(globalTasks[0]).task_id || '') : ''
      var effectivePick = taskPick || activePick || firstTaskId
      var localMatch = !!(task && task.task_id !== undefined && String(task.task_id) === effectivePick)
      var pickedGlobal = null
      if (!localMatch && effectivePick) {
        for (var ti = 0; ti < globalTasks.length; ti++) {
          if (String(asObj(globalTasks[ti]).task_id) === effectivePick) { pickedGlobal = asObj(globalTasks[ti]); break }
        }
      }
      var shownTask = localMatch ? task : (pickedGlobal || (task && !taskPick ? task : null))
      var shownSt = asObj(shownTask)

      // ---- 实时轻型：/api/sense/live 的 task 直接喂给同一套 phaseGroups → renderLayer（不另起渲染） ----
      var liveObj = asObj(liveData)
      var liveActive = liveObj.active === true
      var liveTaskRaw = asObj(liveObj.task)
      var liveHasTask = liveTaskRaw.task_id !== undefined && liveTaskRaw.task_id !== null
      var liveTask = (mode === 'realtime' && liveHasTask) ? liveTaskRaw : null
      var pipeSt = mode === 'realtime' ? (liveTask || {}) : shownSt
      groups = phaseGroups(mode === 'realtime' ? liveTask : shownTask)
      taskWarnings = asArray(pipeSt.warnings)
      var totalPct = mode === 'realtime' ? null : taskProgress(shownTask)
      var activeShown = mode === 'realtime' ? false : isActiveTaskState(shownSt.state)
      var liveElapsedMs = num(liveObj.elapsed_ms)
      var pipeElapsed = mode === 'realtime' ? (liveElapsedMs !== null ? liveElapsedMs : taskElapsedMs(pipeSt)) : taskElapsedMs(shownSt)

      function cancelTask() {
        if (cancelBusy) return
        var id = shownSt.task_id !== undefined && shownSt.task_id !== null ? String(shownSt.task_id) : ''
        if (!id) return
        setCancelBusy(true); setCancelNote('正在请求取消…')
        api('/api/sense/task/' + encodeURIComponent(id) + '/cancel', { method: 'POST', body: {} }).then(function (d) {
          var note = asObj(d).note || asObj(d).message || '已置位取消，将在当前步骤边界安全停止'
          setCancelNote('取消请求已接受：' + String(note))
          if (props.refreshSystems) props.refreshSystems()
        }).catch(function (e) {
          var code = String((e && e.code) || '')
          var msg = String((e && e.message) || e)
          var unsupported = /404|ERR_PROXY_MISSING|ERR_NOT_FOUND|不支持|not found/i.test(code + ' ' + msg)
          setCancelNote(unsupported ? '当前服务不支持取消任务' : '取消失败：' + shortError(msg))
        }).then(function () { setCancelBusy(false) })
      }

      function togglePause() {
        if (paused) {
          setPaused(false)
          if (mode === 'realtime') {
            setPhaseNote('已恢复刷新')
            return
          }
          var id = shownSt.task_id !== undefined && shownSt.task_id !== null ? String(shownSt.task_id) : ''
          if (id) { var seq = ++pollSeq.current; setBusy(true); setPhaseNote('已恢复刷新'); pollTask(id, seq) }
          else setPhaseNote('已恢复刷新')
        } else {
          setPaused(true)
          stopPolling()
          stopLivePolling()
          setPhaseNote('已暂停刷新（只停本页轮询，后台任务继续运行）')
        }
      }

      // ---- 实时轻型：POST /api/sense/live/start|stop + 每 1s GET /api/sense/live；task 喂给同一套 layersEl ----
      function stopLivePolling() {
        liveSeq.current += 1
        if (livePollRef.current) { clearTimeout(livePollRef.current); livePollRef.current = null }
      }

      // 停止后 / 自然结束后：对产物素材做一次抽取式纪要（POST /api/sense/notes）
      function fetchPostNotes(id) {
        var mid = String(id === undefined || id === null ? '' : id)
        if (!mid || !aliveRef.current) return
        var seq = ++notesSeq.current
        setNotesFor(mid)
        setPostNotes({ busy: true, err: '', code: '', data: null })
        api('/api/sense/notes', { method: 'POST', body: { id: mid } }).then(function (d) {
          if (seq !== notesSeq.current || !aliveRef.current) return
          setPostNotes({ busy: false, err: '', code: '', data: notesView(d) })
        }).catch(function (e) {
          if (seq !== notesSeq.current || !aliveRef.current) return
          setPostNotes({ busy: false, err: shortError((e && e.message) || e), code: String((e && e.code) || ''), data: null })
        })
      }

      // 实时分节纪要：一键复制 Markdown（本地拼装，不联网）
      function copyLiveMinutes() {
        var cur = asObj(liveData)
        var mv = minutesView(cur.minutes, cur.notes)
        copyText(minutesMarkdown(mv)).then(function () {
          setLiveNote('已复制 Markdown 分节纪要')
          if (liveNoteTimer.current) clearTimeout(liveNoteTimer.current)
          liveNoteTimer.current = setTimeout(function () { if (aliveRef.current) setLiveNote(null) }, 2500)
        }, function () { setLiveNote('复制失败：请手动选中文本') })
      }

      // 实时分节纪要导出：POST /api/sense/live/export {format:"srt"|"vtt"|"md", id?} → {ok, filename, content}
      function exportLiveMinutes(fmt) {
        var f = String(fmt || 'md').toLowerCase()
        var body = { format: f }
        var cur = asObj(liveData)
        if (cur.media_id) body.id = String(cur.media_id)
        api('/api/sense/live/export', { method: 'POST', body: body }).then(function (d) {
          var r = asObj(d)
          if (r.ok === false) { setLiveErr('导出实时纪要失败：' + shortError(r.error || '未知错误')); return }
          var mime = f === 'md' ? 'text/markdown;charset=utf-8' : ('text/' + f + ';charset=utf-8')
          triggerDownloadText(String(r.filename || ('live-minutes.' + f)), String(r.content || ''), mime)
        }).catch(function (e) {
          setLiveErr('导出实时纪要失败：' + apiErrText((e && e.code) || '', (e && e.message) || e))
        })
      }

      function pollLive(seq) {
        var inc = liveIncRef.current
        var usedSince = inc.supported === true && inc.lastSeq !== null && inc.lastSeq !== undefined
        api(livePollPath(usedSince ? inc.lastSeq : null)).then(function (d) {
          if (seq !== liveSeq.current || !aliveRef.current) return
          var raw = asObj(d)
          var next = livePollNext(inc, raw, usedSince)
          var o
          if (usedSince && next.supported) {
            // 增量：segments 合并到已见列表；其它字段（subtitles/notes/minutes/state…）取新响应，缺失沿用上一帧
            var prevSnap = inc.prev ? asObj(inc.prev) : asObj(liveData)
            o = mergeLiveIncremental(prevSnap, raw)
          } else {
            // 全量首轮，或旧后端忽略 since_seq 返回了全量快照 → 直接采用全量
            o = raw
          }
          inc.supported = next.supported
          inc.lastSeq = next.lastSeq
          inc.prev = o
          setLiveData(o)
          setLiveErr(null)
          if (o.active === true) {
            livePollRef.current = setTimeout(function () { pollLive(seq) }, 1000)
            return
          }
          // 会话不在运行了（自然结束 / 外部停止）：刷新素材并选中产物；无会话的空闲响应不做任何事
          var st = String(o.state || '').toLowerCase()
          if (st === 'done' || st === 'error') {
            var mid = o.media_id
            if (mid) setLiveNote('实时已结束（' + st + '）· 产物 media_id=' + String(mid))
            if (props.loadMedia) props.loadMedia()
            if (mid && props.onSelectMedia) props.onSelectMedia(String(mid))
            if (mid) fetchPostNotes(mid)
          }
        }).catch(function (e) {
          if (seq !== liveSeq.current || !aliveRef.current) return
          if (usedSince) {
            // since_seq 异常（旧后端不认 / 返回非预期）→ 自动回退全量 1s 轮询，不打扰用户
            inc.supported = false
            inc.lastSeq = null
            setLiveErr(null)
            livePollRef.current = setTimeout(function () { pollLive(seq) }, 1000)
            return
          }
          setLiveErr('读取实时状态失败：' + shortError((e && e.message) || e))
        })
      }

      function startLive() {
        if (liveBusy) return
        setLiveBusy(true); setLiveErr(null); setLiveNote(null); setPipeExpanded(true)
        notesSeq.current += 1
        setPostNotes({ busy: false, err: '', code: '', data: null })
        liveIncRef.current = { supported: false, lastSeq: null, prev: null }
        var srcKind = liveSource === 'mic' ? 'mic' : 'loopback'
        var body = liveStartBody(liveSrc, srcKind, liveSpeed)
        var seq = ++liveSeq.current
        api('/api/sense/live/start', { method: 'POST', body: body }).then(function (d) {
          if (seq !== liveSeq.current || !aliveRef.current) return
          var o = asObj(d)
          if (o.ok === false) { setLiveErr('开始实时失败：' + shortError(o.error || '未知错误')); return }
          setLiveData({ active: true, task_id: o.task_id, media_id: o.media_id, state: o.state || 'running', window: null, segments: [], cues: [], task: null, elapsed_ms: null, source: o.source || (body.src ? { type: 'file', path: body.src, speed: body.speed } : { type: 'screen' }) })
          if (paused) setPaused(false)
          pollLive(seq)
        }).catch(function (e) {
          if (seq !== liveSeq.current || !aliveRef.current) return
          setLiveErr('开始实时失败：' + shortError((e && e.message) || e))
        }).then(function () { if (aliveRef.current) setLiveBusy(false) })
      }

      function stopLive() {
        if (liveBusy) return
        setLiveBusy(true); setLiveNote(null); setLiveErr(null)
        var cur = asObj(liveData)
        var body = cur.task_id !== undefined && cur.task_id !== null ? { task_id: cur.task_id } : {}
        stopLivePolling()
        var seq = ++liveSeq.current
        api('/api/sense/live/stop', { method: 'POST', body: body }).then(function (d) {
          if (seq !== liveSeq.current || !aliveRef.current) return
          var o = asObj(d)
          var mid = o.media_id || cur.media_id || ''
          setLiveNote('实时已停止 · 产物 media_id=' + String(mid || '—'))
          // 停止后不再展示最后一帧「运行中」快照（避免阶段仍显示 running 的错觉）；产物已在素材库
          setLiveData(null)
          if (props.loadMedia) props.loadMedia()
          if (props.refreshSystems) props.refreshSystems()
          if (mid && props.onSelectMedia) props.onSelectMedia(String(mid))
          if (mid) fetchPostNotes(String(mid))
        }).catch(function (e) {
          if (seq !== liveSeq.current || !aliveRef.current) return
          setLiveErr('停止实时失败：' + shortError((e && e.message) || e))
        }).then(function () { if (aliveRef.current) setLiveBusy(false) })
      }

      // 进入实时模式：读一次现状（页面重载 / 从离线切回时恢复活动会话），活动则每 1s 轮询；
      // 切回离线只停本页实时轮询，不动后台会话（离线视图照旧）。
      useEffect(function () {
        if (mode !== 'realtime' || paused) { stopLivePolling(); return undefined }
        setLiveErr(null)
        var seq = ++liveSeq.current
        pollLive(seq)
        return function () { stopLivePolling() }
      }, [mode, paused])

      function doAttachAudio() {
        if (attachBusy) return
        var id = String(shownSt.media_id || (selectedMedia && (selectedMedia.id || selectedMedia.media_id)) || props.selectedId || '')
        if (!id) { if (props.showNotice) props.showNotice('bad', '找不到要补合的素材'); return }
        setAttachBusy(true); setAttachNote('')
        api('/api/sense/media/' + encodeURIComponent(id) + '/attach_audio', { method: 'POST', body: {} }).then(function (d) {
          var note = asObj(d).note || asObj(d).message || '已提交补合音频轨，完成后时间轴自动刷新'
          setAttachNote(String(note))
          if (props.showNotice) props.showNotice('ok', '补合音频轨：' + String(note))
          if (props.refreshSystems) props.refreshSystems()
          if (props.loadMedia) props.loadMedia()
        }).catch(function (e) {
          var code = String((e && e.code) || '')
          var msg = String((e && e.message) || e)
          var unsupported = /404|ERR_PROXY_MISSING|ERR_NOT_FOUND|不支持|not found/i.test(code + ' ' + msg)
          setAttachNote(unsupported ? '当前服务不支持补合音频轨' : '补合失败：' + shortError(msg))
        }).then(function () { setAttachBusy(false) })
      }

      function stateSymbol(st) {
        if (st === 'done') return '✓'
        if (st === 'running') return '●'
        if (st === 'error') return '✕'
        if (st === 'gate') return '⚠'
        if (st === 'skipped') return '–'
        return '·'
      }
      function stepLabel(st, i) {
        return String(st.id || st.key || st.name || st.title || st.model || ('step ' + (i + 1)))
      }
      function renderStep(stRaw, i, maxMs) {
        var st = asObj(stRaw)
        var state = stepStateOf(st)
        var elapsed = num(st.elapsed_ms)
        var prog = stepProgressValue(st)
        var label = stepLabel(st, i)
        var summary = String(st.summary || st.note || st.message || '')
        var err = st.error ? String(st.error) : ''
        var title = label + (elapsed !== null ? ' · ' + elapsed + ' ms' : '') + (summary ? ' · ' + summary : '') + (err ? ' · ' + err : '')
        var ex = elapsed !== null ? fmtElapsedMs(elapsed) : ''
        var rel = (state === 'done' && elapsed !== null && maxMs > 0) ? Math.max(3, Math.round(elapsed / maxMs * 100)) : 0
        return h('div', { key: 'step' + i, className: 'sense-step is-' + state, title: title, 'data-step-state': state }, [
          h('div', { key: 'l', className: 'sense-step-line' }, [
            h('span', { key: 's', 'aria-hidden': 'true' }, stateSymbol(state)),
            h('span', { key: 'n', className: 'sense-step-name' }, label),
            ex ? h('span', { key: 'ms', className: 'sense-step-ms' }, ex) : null,
          ]),
          summary || err ? h('div', { key: 'sum', className: 'sense-step-sum', title: summary || err }, err ? '错误：' + shortError(err) : summary) : null,
          prog !== null ? h('div', { key: 'prog', className: 'sense-step-prog', title: '子步骤进度 ' + Math.round(prog * 100) + '%' }, h('i', { style: { width: (prog * 100).toFixed(0) + '%' } })) : null,
          rel ? h('div', { key: 'rel', className: 'sense-step-rel', title: '相对耗时 ' + rel + '%' }, h('i', { style: { width: rel + '%' } })) : null,
          state === 'running' ? h('span', { key: 'sh', className: 'sense-shimmer', 'aria-hidden': 'true' }) : null,
        ])
      }

      function renderParallelBox(pv) {
        var st = pv.state
        var badge = parallelGroupBadge(st)
        var head = h('div', { key: 'head', className: 'sense-par-head' }, [
          h('span', { key: 't', className: 'sense-par-title' }, '单遍解码 · 并行处理'),
          h('div', { key: 'r', className: 'sense-par-headright' }, [
            pv.elapsed_ms !== null ? h('span', { key: 'el', className: 'sense-small sense-muted', title: '并行处理取最慢一条（不累加） · 精确 ' + pv.elapsed_ms + ' ms' }, '最长 ' + fmtElapsedMs(pv.elapsed_ms)) : null,
            h('span', { key: 'b', className: badge.cls }, badge.text),
          ]),
        ])
        var lineEls = pv.lines.map(function (l, li) {
          return h('div', { key: 'pl-' + l.key + '-' + li, className: 'sense-par-line is-' + l.state, title: l.title, 'data-par-state': l.state }, [
            h('div', { key: 'h', className: 'sense-par-linehead' }, [
              h('span', { key: 's', className: 'sense-par-sym', 'aria-hidden': 'true' }, stateSymbol(l.state)),
              h('span', { key: 'n', className: 'sense-par-name' }, l.label),
              h('span', { key: 'p', className: 'sense-par-pct' }, l.pctText),
              l.elapsedText ? h('span', { key: 'ms', className: 'sense-par-ms' }, l.elapsedText) : null,
            ]),
            h('div', { key: 'tr', className: 'sense-par-track' }, [
              h('i', { key: 'fill', style: { width: l.width.toFixed(0) + '%' } }),
              l.state === 'running' ? h('span', { key: 'sh', className: 'sense-shimmer', 'aria-hidden': 'true' }) : null,
            ]),
          ])
        })
        return h('div', { key: 'par-parallel', className: 'sense-par-box is-' + st, 'data-parallel-group': 'true', 'data-state': String(st) }, [
          head,
          h('div', { key: 'lines', className: 'sense-par-lines' }, lineEls),
        ])
      }

      function renderLayer(g, idx) {
        var stateCls = 'sense-pl-layer is-' + (g.state || 'unknown')
        var isRunning = g.state === 'running'
        var steps = asArray(g.steps)
        var maxMs = 0
        for (var si = 0; si < steps.length; si++) { var e = num(asObj(steps[si]).elapsed_ms); if (e !== null && e > maxMs) maxMs = e }
        var badge = badgeForPhase(g.state, { releasesMem: g.releasesMem }, { mem_released: g.mem_released })
        var stepEls = []
        var parSteps = []
        var cardSteps = []
        if (isParallelPhaseGroup(g)) {
          for (var pi = 0; pi < steps.length; pi++) {
            if (parallelStepKey(steps[pi])) parSteps.push(steps[pi]); else cardSteps.push(steps[pi])
          }
        } else {
          cardSteps = steps
        }
        if (parSteps.length) stepEls.push(renderParallelBox(parallelGroupView(parSteps)))
        for (var i = 0; i < cardSteps.length; i++) stepEls.push(renderStep(cardSteps[i], i, maxMs))
        if (!stepEls.length) {
          var fb = asArray(g.stepsFallback)
          for (var j = 0; j < fb.length; j++) {
            var fstate = g.state === 'done' ? 'done' : (g.state === 'running' ? 'pending' : g.state)
            stepEls.push(h('div', { key: 'fb' + j, className: 'sense-step is-' + fstate, 'data-step-state': fstate }, [
              h('div', { key: 'l', className: 'sense-step-line' }, [
                h('span', { key: 's', 'aria-hidden': 'true' }, stateSymbol(fstate)),
                h('span', { key: 'n', className: 'sense-step-name' }, String(fb[j])),
              ]),
            ]))
          }
        }
        if (!stepEls.length) stepEls.push(h('span', { key: 'none', className: 'sense-small sense-muted' }, g.state === 'unknown' ? '未开始 / 未知' : '无子步骤'))
        var headEls = [
          h('span', { key: 'id', className: 'sense-pl-id' }, String(g.id)),
          h('span', { key: 'title', className: 'sense-pl-title' }, String(g.title)),
          h('div', { key: 'right', className: 'sense-pl-headright' }, [
            g.elapsed_ms !== null ? h('span', { key: 'el', className: 'sense-small sense-muted', title: '精确 ' + g.elapsed_ms + ' ms' }, '耗时 ' + fmtElapsedMs(g.elapsed_ms)) : null,
            h('span', { key: 'b', className: badge.cls }, badge.text),
          ]),
        ]
        return h('div', { key: 'layer-' + g.id + '-' + idx, className: stateCls, 'data-phase': String(g.id), 'data-state': String(g.state || 'unknown') }, [
          isRunning ? h('span', { key: 'pulse', className: 'sense-pulse-dot', 'aria-hidden': 'true' }) : null,
          h('div', { key: 'head', className: 'sense-pl-head' }, headEls),
          h('div', { key: 'steps', className: 'sense-pl-steps' }, stepEls),
          g.error ? h('div', { key: 'err', className: 'sense-small', style: { color: 'var(--s-warn)' } }, '错误：' + shortError(g.error)) : null,
          asArray(g.warnings).length ? h('div', { key: 'w', className: 'sense-row' }, asArray(g.warnings).map(function (w, wi) {
            return h('span', { key: 'w' + wi, className: 'sense-chip is-warn' }, '⚠ ' + shortError(w))
          })) : null,
          isRunning ? h('span', { key: 'shimmer', className: 'sense-shimmer', 'aria-hidden': 'true' }) : null,
        ])
      }

      function connector(prevState, curState, key) {
        var cls = 'sense-pipe-line'
        if (prevState === 'done' && curState !== 'running') cls += ' is-done'
        else if (prevState === 'done' || prevState === 'running' || curState === 'running') cls += ' is-active'
        return h('div', { key: key, className: 'sense-pl-conn', 'aria-hidden': 'true' }, h('svg', { className: 'sense-pipe-wrap', viewBox: '0 0 100 22', preserveAspectRatio: 'none' }, h('path', {
          d: 'M50 0V6M22 6H78M22 6V22M50 6V22M78 6V22', className: cls,
        })))
      }

      // ---- 多任务胶囊条（活跃置顶 + 最近 5 条终态；更多进下拉）----
      var allTasksNow = globalTasks.length ? globalTasks : (task && task.task_id !== undefined ? [task] : [])
      var caps = pickTaskCapsules(allTasksNow)
      var capIds = {}
      for (var ci = 0; ci < caps.length; ci++) capIds[String(caps[ci].task_id)] = true
      var extraTasks = []
      for (var gi2 = 0; gi2 < allTasksNow.length; gi2++) {
        var gt = asObj(allTasksNow[gi2])
        if (!capIds[String(gt.task_id)]) extraTasks.push(gt)
      }
      var capsulesEl = allTasksNow.length ? h('div', { key: 'tasks', className: 'sense-tasks', 'data-task-capsules': 'true' }, [
        h('span', { key: 'lbl', className: 'sense-small sense-muted' }, '任务'),
      ].concat(caps.map(function (t) {
        var id = String(t.task_id)
        var st = String(t.state || '')
        var on = id === String(effectivePick)
        return h('button', {
          key: 'cap-' + id, type: 'button', className: 'sense-task-pill' + (on ? ' is-on' : '') + (isActiveTaskState(st) ? ' is-live' : ''),
          title: 'task ' + id + ' · ' + taskLabel(t) + ' · ' + st,
          onClick: function () { setTaskPick(id); setCancelNote('') },
        }, [
          isActiveTaskState(st) ? h('span', { key: 'dot', className: 'sense-tab-dot', style: { marginLeft: 0 }, 'aria-hidden': 'true' }) : null,
          h('span', { key: 't' }, shortTaskId(id) + ' · ' + taskLabel(t) + ' · ' + (st || '—') + ' · ' + fmtElapsedMs(taskElapsedMs(t))),
        ])
      }), extraTasks.length ? h('select', {
        key: 'more', className: 'sense-select', value: capIds[String(effectivePick)] ? '' : String(effectivePick || ''),
        'aria-label': '更多任务',
        onChange: function (e) { if (e.target.value) { setTaskPick(e.target.value); setCancelNote('') } },
      }, [h('option', { key: 'ph', value: '' }, '更多任务（' + extraTasks.length + '）')].concat(extraTasks.map(function (t) {
        var id = String(t.task_id)
        return h('option', { key: id, value: id }, shortTaskId(id) + ' · ' + taskLabel(t) + ' · ' + String(t.state || '—'))
      }))) : null)) : null

      // ---- 顶部控制条：输入 → [离线精析 | 实时轻型] → 主操作（Primary 白底）----
      var liveHasFile = String(liveSrc === undefined || liveSrc === null ? '' : liveSrc).trim() !== ''
      var modeSeg = h('div', { key: 'modes', className: 'sense-segctl', role: 'group', 'aria-label': '分析模式' }, [
        h('button', { key: 'm1', type: 'button', className: 'sense-segbtn', 'aria-pressed': mode === 'offline' ? 'true' : 'false', onClick: function () { setMode('offline') } }, '离线精析'),
        h('button', { key: 'm2', type: 'button', className: 'sense-segbtn', 'aria-pressed': mode === 'realtime' ? 'true' : 'false', onClick: function () { setMode('realtime') } }, '实时轻型'),
      ])
      var headRowKids = []
      var rtExtraRow = null
      if (mode === 'offline') {
        headRowKids.push(h('input', {
          key: 'src', className: 'sense-input sense-input-grow', type: 'text',
          placeholder: '本地视频绝对路径，例如 D:\\videos\\demo.mp4',
          value: src, onChange: function (e) { setSrc(e.target.value) },
          onKeyDown: function (e) { if (e.key === 'Enter') startAnalyze() },
          disabled: busy,
        }))
        headRowKids.push(modeSeg)
        headRowKids.push(h(Btn, { key: 'go', white: true, onClick: startAnalyze, disabled: busy }, busy ? '分析中…' : '开始分析'))
      } else {
        headRowKids.push(h('input', {
          key: 'lfsrc', className: 'sense-input sense-input-grow', type: 'text',
          placeholder: '本地视频绝对路径（留空 = 抓屏幕）',
          'aria-label': '实时视频源（本地视频绝对路径，留空 = 抓屏幕）',
          value: liveSrc, onChange: function (e) { setLiveSrc(e.target.value) },
          onKeyDown: function (e) { if (e.key === 'Enter') startLive() },
          disabled: liveBusy || liveActive,
        }))
        headRowKids.push(modeSeg)
        headRowKids.push(liveActive
          ? h(Btn, { key: 'lstop', danger: true, onClick: stopLive, disabled: liveBusy }, liveBusy ? '停止中…' : '停止实时')
          : h(Btn, { key: 'lstart', white: true, onClick: startLive, disabled: liveBusy }, liveBusy ? '开始中…' : '开始实时'))
        rtExtraRow = h('div', { key: 'rt-extra', className: 'sense-rt-extra' }, [
          h('span', { key: 'ls', className: 'sense-small sense-muted' }, '音频源'),
          h('select', {
            key: 'lsrc', className: 'sense-select', value: liveSource, 'aria-label': '实时音频源',
            disabled: liveBusy || liveActive || liveHasFile,
            onChange: function (e) { setLiveSource(e.target.value === 'mic' ? 'mic' : 'loopback') },
          }, [
            h('option', { key: 'loopback', value: 'loopback' }, '系统声音（loopback）'),
            h('option', { key: 'mic', value: 'mic' }, '麦克风（mic）'),
          ]),
          h('span', { key: 'lsp', className: 'sense-small sense-muted' }, '倍速'),
          h('select', {
            key: 'lspeed', className: 'sense-select', value: liveSpeed, 'aria-label': '本地视频倍速',
            disabled: liveBusy || liveActive || !liveHasFile,
            onChange: function (e) { setLiveSpeed(e.target.value) },
          }, [
            h('option', { key: '1', value: '1' }, '1x'),
            h('option', { key: '2', value: '2' }, '2x'),
            h('option', { key: '4', value: '4' }, '4x'),
            h('option', { key: '8', value: '8' }, '8x'),
          ]),
          liveHasFile ? h('span', { key: 'lfnote', className: 'sense-small sense-muted' }, '本地视频：用文件音轨') : null,
          h('span', { key: 'lst', className: 'sense-chip ' + (liveActive ? 'is-ok' : 'is-muted') }, liveActive ? '实时会话运行中' : '实时会话未开始'),
        ])
      }
      var head = h('div', { className: 'sense-card', key: 'head' }, [
        h('div', { key: 'row', className: 'sense-row' }, headRowKids),
        rtExtraRow,
        phaseNote ? h('div', { key: 'note', className: 'sense-banner', style: { marginTop: '6px' } }, phaseNote) : null,
        liveNote ? h('div', { key: 'lnote', className: 'sense-banner', style: { marginTop: '6px' } }, liveNote) : null,
        analyzeErr ? h('div', { key: 'err', style: { marginTop: '6px' } }, h(ErrBox, { msg: analyzeErr })) : null,
        liveErr ? h('div', { key: 'lerr', style: { marginTop: '6px' } }, h(ErrBox, { msg: liveErr })) : null,
      ])

      // ---- 实时专属新区块：当前窗口 / 实时转写 / 线索流（仅实时模式且会话在跑时显示） ----
      var liveBlockEl = null
      var liveDualEl = null
      var liveNotesEl = null
      if (mode === 'realtime' && liveActive) {
        // 实时双栏：左「大字滚动字幕流」（partial 斜体浅色 / final 实色 + [A] 说话人 + 声音事件徽章）
        //           右「实时分节纪要」（时间码锚点 · 复制 Markdown · 导出 .srt/.vtt/.md）
        var flowView = liveFlowView(liveObj.subtitles, 30)
        var liveMinutesView = minutesView(liveObj.minutes, liveObj.notes)
        liveDualEl = h('div', { key: 'live-dual', className: 'sense-live-dual', 'data-live-dual': 'true' }, [
          h('div', { key: 'flow', className: 'sense-live-flow', 'data-live-subtitles': 'true', 'aria-live': 'polite', 'aria-label': '大字滚动字幕流' }, [
            h('div', { key: 'h', className: 'sense-row sense-row-sp' }, [
              h('h3', { key: 't', className: 'sense-live-h', style: { fontSize: '14px' } }, '大字滚动字幕流'),
              h('label', { key: 'fs', className: 'sense-small sense-muted' }, [
                '字号 ',
                h('select', {
                  key: 's', className: 'sense-select', value: String(liveFontPx),
                  'aria-label': '字幕流字号（与无障碍字幕共用四档记忆）',
                  onChange: function (e) { setLiveFontPx(writeStoredSubtitlePx(e.target.value)) },
                }, SUBTITLE_SIZES.map(function (s) { return h('option', { key: s.id, value: s.id }, s.label) })),
              ]),
              flowView.present ? h('span', { key: 's', className: 'sense-chip ' + (flowView.running ? 'is-ok' : 'is-muted') }, flowView.running ? '字幕运行中' : '字幕已停 / 未知') : null,
            ]),
            !flowView.present
              ? h('div', { key: 'none', className: 'sense-live-flowempty' }, '实时字幕字段未返回（后端未启用 subtitles 时保持旧视图）')
              : (flowView.lines.length
                ? h('div', { key: 'list', className: 'sense-live-flowscroll' }, flowView.lines.map(function (ln, i) {
                    return h('div', { key: 'ln' + i, className: 'sense-live-flowline ' + (ln.partial ? 'is-partial' : 'is-final'), 'data-partial': ln.partial ? 'true' : 'false', style: { fontSize: subtitleSizePx(liveFontPx) + 'px' } }, [
                      ln.speakerTag ? h('span', { key: 'spk', className: 'sense-live-spk sense-spk-' + ln.speakerColor }, ln.speakerTag) : null,
                      h('span', { key: 'x', className: 'sense-live-flowtext' }, ln.text),
                      ln.badges.map(function (b, bi) { return h('span', { key: 'b' + bi, className: 'sense-live-badge' }, b) }),
                      ln.timeText ? h('span', { key: 'ft', className: 'sense-live-flowtime' }, ln.timeText) : null,
                    ])
                  }))
                : h('div', { key: 'empty', className: 'sense-live-flowempty' }, '等待第一句字幕（在途文本以斜体浅色出现在尾部）'))
          ]),
          h('div', { key: 'mins', className: 'sense-live-minutes', 'data-live-minutes': 'true' }, [
            h('div', { key: 'h', className: 'sense-row sense-row-sp', style: { flexWrap: 'wrap' } }, [
              h('h3', { key: 't', className: 'sense-live-h', style: { fontSize: '14px' } }, '实时分节纪要'),
              h('span', { key: 'a', className: 'sense-chip is-muted' }, '抽取式纪要 · 非生成式总结'),
              h('span', { key: 'sp', style: { marginLeft: 'auto' } }),
              h(Btn, { key: 'copy', ghost: true, onClick: copyLiveMinutes, 'aria-label': '复制实时分节纪要 Markdown' }, '复制 Markdown'),
              ['srt', 'vtt', 'md'].map(function (f) {
                return h(Btn, { key: 'x' + f, ghost: true, onClick: function () { exportLiveMinutes(f) }, 'aria-label': '导出实时纪要 ' + f.toUpperCase() }, '导出 .' + f)
              }),
            ]),
            liveMinutesView.hasContent
              ? h('div', { key: 'secs', className: 'sense-live-minsecs' }, liveMinutesView.sections.map(function (s, si) {
                  return h('div', { key: 's' + si, className: 'sense-live-minsec' }, [
                    h('div', { key: 'sh', className: 'sense-live-minhead' }, [
                      s.timeText ? h('span', { key: 't', className: 'sense-live-mintime' }, s.timeText) : null,
                      h('span', { key: 'ti', className: 'sense-live-min-title' }, s.title),
                    ]),
                  ].concat(s.points.map(function (p, pi) {
                    return h('div', { key: 'p' + pi, className: 'sense-notes-point' }, [
                      h('span', { key: 't', className: 'sense-notes-t' }, p.timeText || '—'),
                      h('span', { key: 'x', className: 'sense-notes-x' }, p.text),
                    ])
                  })))
                }))
              : h('div', { key: 'none', className: 'sense-live-flowempty' }, '还没有分节纪要（等待 minutes / notes）'),
          ]),
        ])
        // 实时纪要（抽取式）：来自 live 返回的 notes（points / keywords / event_labels）；字段缺失时不渲染
        var liveNotesView = notesView(liveObj.notes)
        if (notesHasContent(liveNotesView)) {
          liveNotesEl = h(NotesCard, { key: 'live-notes', view: liveNotesView, title: '实时纪要（抽取式）', kind: 'live' })
        }
        var segView = liveSegmentsView(liveObj.segments, 8)
        var cueView = liveCuesView(liveObj.cues)
        var winTxt = liveWindowText(liveObj.window)
        var liveSrcLine = liveSourceLine(liveObj.source)
        liveBlockEl = h('div', { key: 'live-block', className: 'sense-live-grid', 'data-live-panel': 'true' }, [
          h('div', { key: 'win', className: 'sense-live-col' }, [
            h('div', { key: 'h', className: 'sense-live-colhead' }, [
              h('h3', { key: 't', className: 'sense-live-h' }, '当前窗口'),
              h('span', { key: 's', className: 'sense-chip is-audio' }, '实时运行中'),
            ]),
            h('div', { key: 'w', className: 'sense-live-window' }, winTxt || '窗口待报告'),
            liveElapsedMs !== null ? h('div', { key: 'e', className: 'sense-small sense-muted' }, '已耗时 ' + fmtElapsedMs(liveElapsedMs)) : null,
            liveObj.media_id ? h('div', { key: 'm', className: 'sense-small sense-muted', title: '产物 media_id ' + String(liveObj.media_id) }, '产物 ' + shortTaskId(liveObj.media_id)) : null,
            liveSrcLine ? h('div', { key: 'src', className: 'sense-small sense-muted', title: '视频源 ' + String(asObj(liveObj.source).path || '') }, liveSrcLine) : null,
          ]),
          h('div', { key: 'seg', className: 'sense-live-col' }, [
            h('div', { key: 'h', className: 'sense-live-colhead' }, [
              h('h3', { key: 't', className: 'sense-live-h' }, '实时转写'),
              segView.length ? h('span', { key: 'c', className: 'sense-small sense-muted' }, '最近 ' + segView.length + ' 段') : null,
            ]),
            segView.length
              ? h('div', { key: 'list', className: 'sense-live-list' }, segView.map(function (sg, si) {
                  return h('div', { key: 'sg' + si, className: 'sense-live-seg' }, [
                    h('span', { key: 't', className: 'sense-live-t' }, sg.timeText),
                    h('span', { key: 'x' }, sg.text),
                  ])
                }))
              : h('div', { key: 'none', className: 'sense-small sense-muted' }, '还没有转写（等语音出现）'),
          ]),
          h('div', { key: 'cue', className: 'sense-live-col' }, [
            h('div', { key: 'h', className: 'sense-live-colhead' }, [
              h('h3', { key: 't', className: 'sense-live-h' }, '线索流'),
              cueView.length ? h('span', { key: 'c', className: 'sense-small sense-muted' }, cueView.length + ' 条') : null,
            ]),
            cueView.length
              ? h('div', { key: 'list', className: 'sense-live-list' }, cueView.map(function (c, ci) {
                  var tone = c.kind === '画面变化' ? 'is-visual' : (c.kind === '语音' ? 'is-audio' : 'is-muted')
                  return h('div', { key: 'cue' + ci, className: 'sense-live-cue' }, [
                    h('div', { key: 'head', className: 'sense-live-colhead' }, [
                      h('span', { key: 't', className: 'sense-live-t' }, c.timeText),
                      h('span', { key: 'k', className: 'sense-chip ' + tone }, c.kind),
                      c.note ? h('span', { key: 'n', className: 'sense-live-note' }, c.note) : null,
                    ]),
                    c.ocrText ? h('div', { key: 'o', className: 'sense-live-meta', title: c.ocrFull }, 'OCR ' + c.ocrText) : null,
                    c.objectsText ? h('div', { key: 'b', className: 'sense-live-meta' }, '物体 ' + c.objectsText) : null,
                  ])
                }))
              : h('div', { key: 'none', className: 'sense-small sense-muted' }, '还没有触发线索'),
          ]),
        ])
      }
      // 停止后 / 自然结束：POST /api/sense/notes 的抽取式纪要（加载 / 失败 / 内容）
      var postNotesEl = null
      if (mode === 'realtime' && postNotes.busy) {
        postNotesEl = h('div', { key: 'pn-busy', className: 'sense-banner', style: { marginTop: '8px' } },
          '实时纪要（抽取式）：正在抽取要点 / 关键词 / 事件标签' + (notesFor ? '（素材 ' + shortTaskId(notesFor) + '）' : '') + '…')
      } else if (mode === 'realtime' && postNotes.err) {
        postNotesEl = h('div', { key: 'pn-err', style: { marginTop: '8px' } }, h(ErrBox, {
          msg: '实时纪要抽取失败：' + apiErrText(postNotes.code, postNotes.err),
          onRetry: function () { fetchPostNotes(notesFor) },
        }))
      } else if (mode === 'realtime' && postNotes.data && notesHasContent(postNotes.data)) {
        postNotesEl = h(NotesCard, {
          key: 'pn', view: postNotes.data, kind: 'live-post',
          title: '实时纪要（抽取式）' + (notesFor ? ' · 素材 ' + shortTaskId(notesFor) : ''),
        })
      }

      var layersEl = h('div', { key: 'layers', className: 'sense-pipe', style: { marginTop: '8px' }, 'data-layers': String(groups.length) }, (function () {
        var els = []
        for (var i = 0; i < groups.length; i++) {
          if (i > 0) els.push(connector(groups[i - 1].state, groups[i].state, 'conn' + i))
          els.push(renderLayer(groups[i], i))
        }
        return els
      })())

      // 实时模式复用同一份 layersEl：只喂真实 task；会话未起 / task 未到时给提示，不画默认阶段占位
      var layersShown = layersEl
      if (mode === 'realtime' && !liveTask) {
        layersShown = h('div', { key: 'rt-wait', className: 'sense-banner', style: { marginTop: '8px' } },
          liveActive ? '实时会话已启动，等待任务进度…' : '还没有实时会话。选一个音频源，或填本地视频路径，点「开始实时」。')
      }
      // P2：空态流水线默认收拢为单行三阶段总览（点击展开）；有任务或点「开始分析 / 开始实时」自动展开
      var pipeIdle = mode === 'offline' && !busy && !(pipeSt && (pipeSt.task_id !== undefined || pipeSt.state)) && !activeShown
      var pipeShowFull = !pipeIdle || pipeExpanded
      var pipeOverview = null
      if (pipeIdle) {
        var ovParts = []
        for (var ovi = 0; ovi < groups.length; ovi++) {
          var og = asObj(groups[ovi])
          ovParts.push(h('span', { key: 'ov-' + String(og.id || ovi) }, [
            h('span', { key: 'id', style: { fontWeight: 600 } }, String(og.id || '')),
            ' ' + String(og.title || ''),
          ]))
          if (ovi < groups.length - 1) ovParts.push(h('span', { key: 'sep-' + ovi, className: 'sense-pipe-ov-sep' }, '·'))
        }
        pipeOverview = h('button', {
          key: 'pipe-overview', type: 'button', className: 'sense-pipe-overview',
          'aria-expanded': pipeShowFull ? 'true' : 'false',
          onClick: function () { setPipeExpanded(!pipeExpanded) },
        }, [
          h('span', { key: 'st', className: 'sense-pipe-ov-state' }, '待命'),
          h('span', { key: 'stages', className: 'sense-pipe-ov-stages' }, ovParts),
          h('span', { key: 'hint', className: 'sense-pipe-ov-hint' }, pipeShowFull ? '收起详情 ▴' : '展开详情 ▾'),
        ])
      }
      var pipeBody = h('div', { key: 'pipe-body' }, [pipeOverview, pipeShowFull ? layersShown : null])

      var twTexts = warningTexts(taskWarnings)
      var twNeedAttach = /ERR_EAR_TIMEOUT|合流超时|ERR_EAR_OFFLINE|侧耳离线|audio_track|missing/i.test(twTexts.join(' '))
      var taskWarnEl = taskWarnings.length ? h('div', { key: 'tw', className: 'sense-row', style: { marginTop: '8px' } }, taskWarnings.map(function (w, i) {
        return h('span', { key: 'tw' + i, className: 'sense-chip is-warn', title: String(w) }, '⚠ ' + shortError(w))
      }).concat(twNeedAttach ? [h(Btn, { key: 'att', ghost: true, onClick: doAttachAudio, disabled: attachBusy }, attachBusy ? '补合中…' : '补合音频轨')] : [])) : null

      var pipeline = h('div', { className: 'sense-card', key: 'pipe' }, [
        h('div', { key: 'head', className: 'sense-row sense-row-sp' }, [
          h('div', { key: 'l', className: 'sense-row' }, [
            h('h3', { key: 't', className: 'sense-h2', style: { margin: 0 } }, '处理流水线'),
            pipeSt.task_id !== undefined ? h('span', { key: 'tid', className: 'sense-chip is-muted' }, shortTaskId(pipeSt.task_id)) : null,
            pipeSt.task_id !== undefined ? h('span', { key: 'name', className: 'sense-small sense-muted' }, taskLabel(pipeSt)) : null,
            pipeElapsed !== null ? h('span', { key: 'el', className: 'sense-small sense-muted' }, '已耗时 ' + fmtElapsedMs(pipeElapsed)) : null,
          ]),
          h('div', { key: 'r', className: 'sense-row' }, [
            activeShown && mode === 'offline' ? h(Btn, { key: 'cancel', danger: true, onClick: cancelTask, disabled: cancelBusy }, cancelBusy ? '取消中…' : '取消任务') : null,
            h(Btn, { key: 'pause', ghost: true, onClick: togglePause, title: '只暂停或恢复本页轮询，不影响后台任务' }, paused ? '恢复刷新' : '暂停刷新'),
          ]),
        ]),
        capsulesEl,
        cancelNote ? h('div', { key: 'cn', className: 'sense-small', style: { color: 'var(--s-visual)', marginTop: '6px' } }, cancelNote) : null,
        attachNote ? h('div', { key: 'an', className: 'sense-small sense-muted', style: { marginTop: '6px' } }, attachNote) : null,
        totalPct !== null ? h('div', { key: 'tot', className: 'sense-pl-total' }, [
          h('div', { key: 'h', className: 'sense-pl-totalhead' }, [h('span', { key: 'l' }, '总进度（阶段与子步骤加权）'), h('span', { key: 'v' }, totalPct.toFixed(1) + '%')]),
          h('div', { key: 'b', className: 'sense-pl-totalbar' }, h('i', { style: { width: clamp(totalPct, 0, 100).toFixed(1) + '%' } })),
        ]) : null,
        liveDualEl,
        liveBlockEl,
        liveNotesEl,
        postNotesEl,
        pipeBody,
        h('div', { key: 'ondemand', className: 'sense-ondemand' }, '按需待命 · 0 MB 常驻：Qwen3-VL-2B 深看（需可用 ≥6 GiB，6–7 GiB 单帧降载） · micro_probe 显微探针'),
        taskWarnEl,
        h('div', { key: 'deg', className: 'sense-row', style: { marginTop: '8px' } }, (selectedMedia || Object.keys(resultData).length) ? [
          h('span', { key: 'l', className: 'sense-small sense-muted' }, '当前素材：'),
          mediaName ? h('span', { key: 'mn', className: 'sense-chip is-muted', title: mediaName, style: { maxWidth: '220px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, mediaName) : null,
          h(DegradeChips, { key: 'c', meta: metaSrc, onAttach: doAttachAudio, attachBusy: attachBusy }),
        ] : [
          h('span', { key: 'c', className: 'sense-chip is-muted' }, '当前素材：未加载'),
        ]),
        h('div', { key: 'degrade-note', className: 'sense-row', style: { marginTop: '6px' } }, [
          h('span', { key: 'l', className: 'sense-small sense-muted' }, '服务状态'),
          earTitle ? h('span', { key: 'e', className: 'sense-chip ' + (ear.ok === true ? 'is-ok' : 'is-muted') }, '侧耳 ' + earTitle) : null,
        ]),
        h('details', { key: 'json', className: 'sense-details' }, [
          h('summary', { key: 's' }, '原始任务详情与 JSON（排障时再展开）'),
          h('pre', { key: 'pre' }, JSON.stringify({
            task: pipeSt.task_id !== undefined ? {
              task_id: pipeSt.task_id, state: pipeSt.state, current_phase: pipeSt.current_phase,
              elapsed_ms: pipeElapsed,
              phases: asArray(pipeSt.phases).map(function (p) {
                var o = asObj(p)
                return {
                  id: o.id, state: o.state, elapsed_ms: o.elapsed_ms,
                  steps: asArray(o.steps).map(function (s) {
                    var so = asObj(s)
                    return { id: so.id || so.name || so.key, state: so.state, elapsed_ms: so.elapsed_ms, progress: so.progress, summary: so.summary, error: so.error }
                  }),
                }
              }),
            } : null,
            result: analyzeResult ? {
              media_id: resultData.media_id || resultData.id || null,
              duration_s: summary.duration_s !== undefined ? summary.duration_s : null,
              shots: summary.shots, keyframes: summary.keyframes, ocr: summary.ocr, objects: summary.objects,
              audio_track: summary.audio_track || resultData.audio_track || null,
              objects_status: summary.objects_status || resultData.objects_status || null,
            } : null,
          }, null, 2)),
          h('div', { key: 'note', className: 'sense-small sense-muted', style: { marginTop: '6px' } }, '阶段与子步骤状态来自后端任务；没报告的显示「待命」，不按前序完成推断。'),
        ]),
      ])

      // ---- 左下：重模型锁与内存门（硬件遥测只在顶栏） ----
      var gateCan = vlmRuntime.can_run
      var gateCls = gateCan === true ? 'is-ok' : (gateCan === false ? 'is-bad' : '')
      var gateText = gateCan === true ? '可运行' : (gateCan === false ? '不可运行' : '未报告')
      var gateCodes = asArray(vlmRuntime.blocked_by).join('、')
      var gateDetail = (vlmRuntime.available_gib !== undefined ? '可用 ' + fmtNum(vlmRuntime.available_gib, 2) + ' GiB' : '') +
        (vlmRuntime.min_available_gib !== undefined ? (vlmRuntime.available_gib !== undefined ? ' / ' : '') + '需 ≥ ' + fmtNum(vlmRuntime.min_available_gib, 1) + ' GiB' : '')
      var gateEl = h('div', {
        key: 'gate', className: 'sense-gate' + (gateCls ? ' ' + gateCls : ''),
        'data-vlm-gate': gateCan === true ? 'ok' : (gateCan === false ? 'blocked' : 'unknown'),
        title: ((gateCodes ? '拦截原因：' + gateCodes : '') + (gateDetail ? (gateCodes ? ' · ' : '') + gateDetail : '')) || 'VLM 内存门状态',
      }, [
        h('span', { key: 'k', className: 'sense-gate-k' }, 'VLM 内存门'),
        h('span', { key: 'v', className: 'sense-gate-v' }, gateText),
        gateDetail ? h('span', { key: 'd', className: 'sense-gate-detail' }, gateDetail) : null,
        gateCodes ? h('span', { key: 'c', className: 'sense-gate-code', title: '拦截原因：' + gateCodes }, '(' + gateCodes + ')') : null,
      ])
      var resourceCard = h('div', { className: 'sense-card', key: 'res-card' }, [
        h('div', { key: 'h', className: 'sense-row sense-row-sp' }, [
          h('h3', { key: 't', className: 'sense-h2', style: { margin: 0 } }, '重模型锁与内存门'),
          h('div', { key: 'b', className: 'sense-row' }, [
            h(Btn, { key: 'r', ghost: true, onClick: function () { if (props.refreshSystems) props.refreshSystems() } }, '刷新'),
            h(Btn, { key: 'rel', danger: true, onClick: doRelease, disabled: releaseBusy }, releaseBusy ? '释放中…' : '强制释放重模型'),
          ]),
        ]),
        h('div', { key: 'kv', className: 'sense-kv', style: { marginTop: '6px' } }, [
          h('dt', { key: 'k5' }, '重模型锁'), h('dd', { key: 'v5' }, lockLine(hl)),
          h('dt', { key: 'k6' }, '任务'), h('dd', { key: 'v6' }, (function () {
            var stt = asObj(props.status)
            var actN = num(stt.active_tasks)
            if (actN !== null) return '活跃 async 任务 ' + actN + ' · 注册表 ' + (num(stt.task_count) !== null ? num(stt.task_count) : '—')
            return allTasksNow.length ? '任务列表 ' + allTasksNow.length + ' 条' : (props.status ? '无活跃任务记录' : '状态未取到')
          })()),
        ]),
        releaseNote ? h('div', { key: 'rn', className: 'sense-banner' + (releaseNote.tone === 'bad' ? ' is-bad' : ' is-ok'), style: { marginTop: '6px' } }, releaseNote.text) : null,
        props.statusErr ? h('div', { key: 'se', className: 'sense-small', style: { color: 'var(--s-warn)', marginTop: '6px' } }, '状态读取失败：' + shortError(props.statusErr)) : null,
        props.modelsErr ? h('div', { key: 'me', className: 'sense-small', style: { color: 'var(--s-warn)', marginTop: '4px' } }, '模型状态读取失败：' + shortError(props.modelsErr)) : null,
        gateEl,
        h('div', { key: 'models', className: 'sense-h3' }, '模型状态清单'),
        models.length ? h('div', { key: 'mlist', className: 'sense-stack', style: { gap: '0' } }, models.map(function (m, i) {
          var mm = asObj(m)
          var avail = mm.available === true ? { cls: 'is-ok', text: '可用' } : (mm.available === false ? { cls: 'is-bad', text: '不可用' } : { cls: 'is-muted', text: '状态未报告' })
          var metas = []
          if (mm.model_size_bytes !== undefined) metas.push(h('span', { key: 'sz', className: 'sense-tag' }, '模型 ' + fmtBytes(mm.model_size_bytes)))
          if (mm.mmproj_size_bytes !== undefined) metas.push(h('span', { key: 'mp', className: 'sense-tag' }, 'mmproj ' + fmtBytes(mm.mmproj_size_bytes)))
          if (asArray(mm.missing).length) metas.push(h('span', { key: 'ms', className: 'sense-tag is-on' }, '缺 ' + asArray(mm.missing).join('/')))
          if (mm.evidence_kind) metas.push(h('span', { key: 'ek', className: 'sense-tag' }, String(mm.evidence_kind) + (mm.confidence ? ' / ' + mm.confidence : '')))
          return h('div', { key: 'm' + i, className: 'sense-model', 'data-model': String(mm.name || mm.id || '') }, [
            h('div', { key: 'top', className: 'sense-model-top' }, [
              h('span', { key: 'n', className: 'sense-model-name' }, String(mm.name || mm.id || '模型 ' + (i + 1))),
              h('span', { key: 'av', className: 'sense-chip ' + avail.cls }, avail.text),
              mm.on_demand === true ? h('span', { key: 'od', className: 'sense-tag' }, '按需短命 · 不常驻') : null,
            ]),
            metas.length ? h('div', { key: 'meta', className: 'sense-model-meta' }, metas) : null,
          ])
        })) : h('div', { key: 'mnone', className: 'sense-small sense-muted' }, props.models ? '后端未返回模型清单。' : '模型状态暂不可用（/models 未取到）。'),
      ])

      var storageCard = h('div', { className: 'sense-card', key: 'storage' }, [
        h('h3', { key: 'h', className: 'sense-h2' }, '存储治理'),
        h('div', { key: 'txt', className: 'sense-kvline sense-muted' }, '公开缓存（分析产物 / 临时缓存）由后端按配额 LRU 治理；卸载 dsh-our-sense 不删除 dsh-our-ear 的媒体数据。'),
        h('div', { key: 'row', className: 'sense-row', style: { marginTop: '8px' } }, [
          h(Btn, { key: 'clr', danger: true, onClick: doClear, disabled: clearBusy }, clearBusy ? '清理中…' : '清空公开缓存'),
          clearNote ? h('span', { key: 'note', className: 'sense-chip ' + (clearNote.tone === 'bad' ? 'is-bad' : 'is-ok') }, clearNote.text) : null,
        ]),
      ])

      var configCard = h('div', { className: 'sense-card', key: 'config' }, [
        h('h3', { key: 'h', className: 'sense-h2' }, '功能开关'),
        configErr && !config ? h('div', { key: 'e', className: 'sense-small sense-muted' }, '当前运行服务暂不支持写入开关，重启后生效。') : null,
        h('label', { key: 'o', className: 'sense-checkrow' }, [
          h('span', { key: 't' }, '通用物体轨迹（YOLOX-Nano，2–5 fps）；VFR 片段暂跳过'),
          h('input', { key: 'c', type: 'checkbox', className: 'sense-toggle', role: 'switch', 'aria-label': '通用物体轨迹', disabled: !config || configBusy, checked: !!(config && config.objects_enabled), onChange: function (e) { saveConfig({ objects_enabled: !!e.target.checked }) } }),
        ]),
        h('label', { key: 'r', className: 'sense-checkrow' }, [
          h('span', { key: 't' }, 'RapidOCR 画面文字识别'),
          h('input', { key: 'c', type: 'checkbox', className: 'sense-toggle', role: 'switch', 'aria-label': 'RapidOCR 画面文字识别', disabled: !config || configBusy, checked: !!(config && config.run_ocr), onChange: function (e) { saveConfig({ run_ocr: !!e.target.checked }) } }),
        ]),
        configErr && config ? h('div', { key: 'e2', className: 'sense-small', style: { color: 'var(--s-warn)' } }, '保存失败：' + shortError(configErr)) : null,
        h('div', { key: 'n', className: 'sense-small sense-muted', style: { marginTop: '4px' } }, '开关变更即时保存；服务不支持写入时保持只读。'),
      ])

      return h('div', { className: 'sense-stack' }, [
        head,
        pipeline,
        h('div', { className: 'sense-two-col', key: 'cols' }, [resourceCard, h('div', { className: 'sense-stack' }, [storageCard, configCard])]),
      ])
    }
    // =======================================================================
    // 页 2：观听分析台（证据台）
    // =======================================================================

    function EvidencePage(props) {
      var st1 = useState(null); var tl = st1[0]; var setTl = st1[1]
      var st2 = useState(false); var tlLoading = st2[0]; var setTlLoading = st2[1]
      var st3 = useState(null); var tlErr = st3[0]; var setTlErr = st3[1]
      var st4 = useState(0); var tlReload = st4[0]; var setTlReload = st4[1]
      var st5 = useState(null); var win = st5[0]; var setWin = st5[1]
      var st6 = useState(null); var winErr = st6[0]; var setWinErr = st6[1]
      var st7 = useState(false); var winLoading = st7[0]; var setWinLoading = st7[1]
      var st8 = useState(0); var nowT = st8[0]; var setNowT = st8[1]
      var st9 = useState(null); var highlight = st9[0]; var setHighlight = st9[1]
      var st10 = useState('fit'); var zoom = st10[0]; var setZoom = st10[1]
      var st11 = useState(null); var videoErr = st11[0]; var setVideoErr = st11[1]
      var st12 = useState(0); var videoRetry = st12[0]; var setVideoRetry = st12[1]
      var st13 = useState(null); var pendingSeek = st13[0]; var setPendingSeek = st13[1]
      var st14 = useState({ busy: false, text: '', err: '', meta: null }); var deep = st14[0]; var setDeep = st14[1]
      var st15 = useState(''); var copyNote = st15[0]; var setCopyNote = st15[1]
      var st16 = useState(0); var vidDur = st16[0]; var setVidDur = st16[1]
      var st17 = useState('0'); var microT0 = st17[0]; var setMicroT0 = st17[1]
      var st18 = useState('5'); var microT1 = st18[0]; var setMicroT1 = st18[1]
      var st19 = useState('30'); var microFps = st19[0]; var setMicroFps = st19[1]
      var st20 = useState({ busy: false, err: '', code: '', data: null }); var micro = st20[0]; var setMicro = st20[1]
      var st21 = useState(''); var microZoom = st21[0]; var setMicroZoom = st21[1]
      var st22 = useState(false); var toolsOpen = st22[0]; var setToolsOpen = st22[1]
      var st23 = useState(false); var attachBusy = st23[0]; var setAttachBusy = st23[1]
      var st24 = useState(''); var attachNote = st24[0]; var setAttachNote = st24[1]
      var st25 = useState(null); var outline = st25[0]; var setOutline = st25[1]
      var st26 = useState(''); var searchQ = st26[0]; var setSearchQ = st26[1]
      var st27 = useState(null); var sHits = st27[0]; var setSHits = st27[1]
      var st28 = useState(false); var searchBusy = st28[0]; var setSearchBusy = st28[1]
      var st29 = useState(false); var microLip = st29[0]; var setMicroLip = st29[1]
      var st30 = useState(''); var microLipRoi = st30[0]; var setMicroLipRoi = st30[1]
      // 多轨时间轴横向视口（events 轨虚拟化用）：{left: scrollLeft, view: clientWidth}
      var st31 = useState({ left: 0, view: 0 }); var tlView = st31[0]; var setTlView = st31[1]
      // ---- 0.3.0 五项扩展：检索 / 高光 / 字幕 / 纪要 / 简述稿 ----
      // 检索范围：'current'（当前素材 L1 检索）| 'library'（全部素材库，跨素材分组）
      var st32 = useState('current'); var searchScope = st32[0]; var setSearchScope = st32[1]
      var st33 = useState(''); var libQ = st33[0]; var setLibQ = st33[1]
      var st34 = useState(null); var libRes = st34[0]; var setLibRes = st34[1]
      var st35 = useState(false); var libBusy = st35[0]; var setLibBusy = st35[1]
      var st36 = useState(''); var libErr = st36[0]; var setLibErr = st36[1]
      var st37 = useState(null); var libMeta = st37[0]; var setLibMeta = st37[1]
      // 候选高光抽屉：preset general/speech/action；busy/err/code/data
      var st38 = useState({ busy: false, err: '', code: '', data: null }); var hlData = st38[0]; var setHlData = st38[1]
      var st39 = useState(null); var hlHover = st39[0]; var setHlHover = st39[1]
      var st40 = useState('general'); var hlPreset = st40[0]; var setHlPreset = st40[1]
      // 无障碍字幕模式（默认关；Alt+A 切换；字号 24/32/40/48 记忆在 localStorage）
      var st41 = useState(false); var subOn = st41[0]; var setSubOn = st41[1]
      var st42 = useState(readStoredSubtitlePx()); var subPx = st42[0]; var setSubPx = st42[1]
      var st43 = useState(false); var subSpeaking = st43[0]; var setSubSpeaking = st43[1]
      // 抽取式纪要（POST /api/sense/notes）
      var st44 = useState({ busy: false, err: '', code: '', data: null }); var notesData = st44[0]; var setNotesData = st44[1]
      // 画面变化简述稿（shots + OCR + objects + 可选 deep_look）
      var st45 = useState(false); var libIncludeSummary = st45[0]; var setLibIncludeSummary = st45[1]
      var st46 = useState(false); var includeDeepBrief = st46[0]; var setIncludeDeepBrief = st46[1]
      var st47 = useState(''); var briefNote = st47[0]; var setBriefNote = st47[1]
      // 悬停/选中某条高光卡片（只有这时才在时间轴对应区间显示 0.08 淡填充+细虚线）；分析工具区当前页签
      var st48 = useState(null); var hlSelected = st48[0]; var setHlSelected = st48[1]
      var st49 = useState('highlights'); var toolsTab = st49[0]; var setToolsTab = st49[1]

      var selectedId = props.selectedId || ''
      var mediaList = asArray(props.mediaList)

      var videoRef = useRef(null)
      var tlSeq = useRef(0)
      var winSeq = useRef(0)
      var outlineSeq = useRef(0)
      var searchSeq = useRef(0)
      var lastFetch = useRef(0)
      var durRef = useRef(0)
      var copyTimer = useRef(null)
      var suppressUntil = useRef(0)
      var microSeq = useRef(0)
      var tlScrollRef = useRef(null)
      var tlViewStateRef = useRef(null)
      var hlSeq = useRef(0)
      var libSeq = useRef(0)
      var notesSeq = useRef(0)
      var briefTimer = useRef(null)

      function syncTlView() {
        var el = tlScrollRef.current
        if (!el) return
        var left = el.scrollLeft || 0
        var view = el.clientWidth || 0
        var prev = tlViewStateRef.current
        if (prev && prev.left === left && prev.view === view) return
        tlViewStateRef.current = { left: left, view: view }
        setTlView({ left: left, view: view })
      }
      useEffect(function () {
        syncTlView()
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('resize', syncTlView)
          return function () { window.removeEventListener('resize', syncTlView) }
        }
      }, [])
      useEffect(function () { syncTlView() }, [zoom, tl])

      function requestWindow(t0, t1) {
        if (!selectedId) return
        var a = num(t0); var b = num(t1)
        if (a === null) return
        if (b === null || b <= a) b = a + 5
        var seq = ++winSeq.current
        lastFetch.current = Date.now()
        setWinLoading(true)
        api('/api/sense/window', { method: 'POST', body: { id: selectedId, t0: a, t1: b } }).then(function (d) {
          if (seq !== winSeq.current) return
          setWin(d); setWinErr(null); setWinLoading(false)
        }).catch(function (e) {
          if (seq !== winSeq.current) return
          setWin(null); setWinErr(e.message || String(e)); setWinLoading(false)
        })
      }

      // 选素材 → 载时间轴
      useEffect(function () {
        if (!selectedId) { setTl(null); setTlErr(null); setTlLoading(false); return }
        var seq = ++tlSeq.current
        setTlLoading(true); setTlErr(null)
        api('/api/sense/timeline/' + encodeURIComponent(selectedId)).then(function (d) {
          if (seq !== tlSeq.current) return
          setTl(normalizeTimeline(d)); setTlLoading(false)
        }).catch(function (e) {
          if (seq !== tlSeq.current) return
          setTl(null); setTlErr(e.message || String(e)); setTlLoading(false)
        })
      }, [selectedId, tlReload])

      // 选素材 → L1 章节（后端未就绪/404 就隐藏）
      useEffect(function () {
        setSHits(null); setSearchQ(''); setAttachNote('')
        if (!selectedId) { setOutline(null); return }
        var seq = ++outlineSeq.current
        setOutline(null)
        api('/api/sense/outline/' + encodeURIComponent(selectedId)).then(function (d) {
          if (seq !== outlineSeq.current) return
          var secs = outlineSections(d)
          setOutline(secs.length ? secs : null)
        }).catch(function () {
          if (seq === outlineSeq.current) setOutline(null)
        })
      }, [selectedId])

      // 选素材 → 首窗 [0,5] + 重开播放器
      useEffect(function () {
        if (!selectedId) return
        lastFetch.current = 0
        setHighlight({ t0: 0, t1: 5 })
        setPendingSeek(0)
        setNowT(0)
        setWin(null); setWinErr(null)
        setVideoErr(null)
        setDeep({ busy: false, text: '', err: '', meta: null })
        setHlHover(null)
        setHlSelected(null)
        hlSeq.current += 1
        setHlData({ busy: false, err: '', code: '', data: null })
        notesSeq.current += 1
        setNotesData({ busy: false, err: '', code: '', data: null })
        setBriefNote('')
        requestWindow(0, 5)
      }, [selectedId])

      // 切换素材 / 重新分析 → 清空旧探针状态与结果（防止张冠李戴）
      useEffect(function () {
        microSeq.current += 1
        setMicro({ busy: false, err: '', code: '', data: null })
        setMicroZoom('')
        setMicroT0('0')
        setMicroFps('30')
      }, [selectedId, props.analysisSeq])

      // 时长已知后把默认 t1 收到 min(5, duration)
      useEffect(function () {
        var d = durRef.current || 0
        if (!selectedId || !(d > 0) || d >= 5) return
        if (microT1 === '5' || microT1 === '') setMicroT1(String(Math.round(d * 1000) / 1000))
      }, [selectedId, vidDur])

      // 跨页联动 focus（从推理台跳进来）
      useEffect(function () {
        var f = props.focus
        if (!f) return
        if (f.mediaId && String(f.mediaId) !== selectedId) {
          props.setSelectedId(String(f.mediaId))
          return
        }
        var t0 = num(f.t0); var t1 = num(f.t1); var t = num(f.t)
        if (t === null) t = t0 !== null ? t0 : 0
        if (t0 === null) t0 = t
        if (t1 === null || t1 <= t0) t1 = t0 + 5
        setHighlight({ t0: t0, t1: t1 })
        setPendingSeek(t)
        setNowT(t)
        suppressUntil.current = Date.now() + 700
        requestWindow(t0, t1)
        if (props.onFocusConsumed) props.onFocusConsumed(f.seq)
      }, [props.focus, selectedId])

      // 播放器加载好后应用 pendingSeek
      useEffect(function () {
        var v = videoRef.current
        if (!v || pendingSeek === null) return
        try { v.currentTime = pendingSeek } catch (e) { /* ignore */ }
        if (v.readyState >= 1) setPendingSeek(null)
      }, [pendingSeek, selectedId, videoRetry])

      useEffect(function () {
        return function () { if (copyTimer.current) clearTimeout(copyTimer.current) }
      }, [])

      // 素材库条目数（素材库 N 条）：GET /api/sense/library；后端未上线时回退到素材列表长度
      useEffect(function () {
        var alive = true
        api('/api/sense/library').then(function (d) {
          if (!alive) return
          var v = libraryView(d)
          setLibMeta({ count: v.mediaCount, err: '' })
        }).catch(function (e) {
          if (!alive) return
          setLibMeta({ count: null, err: shortError((e && e.message) || e) })
        })
        return function () { alive = false }
      }, [mediaList.length])

      // 键盘辅助：Alt+A 切换无障碍字幕模式；Escape 关抽屉（候选高光 / 简述稿 / 显微探针 / 显微放大）
      useEffect(function () {
        function onKey(ev) {
          if (!ev) return
          if (ev.altKey && !ev.ctrlKey && !ev.metaKey && (ev.code === 'KeyA' || String(ev.key || '').toLowerCase() === 'a')) {
            if (ev.repeat) return
            if (typeof ev.preventDefault === 'function') ev.preventDefault()
            setSubOn(function (x) { return !x })
            try { if (typeof window !== 'undefined' && window.speechSynthesis) window.speechSynthesis.cancel() } catch (e) { /* ignore */ }
            if (props.onGotoEvidence) props.onGotoEvidence()
            return
          }
          if (ev.key === 'Escape' || ev.key === 'Esc') {
            setToolsOpen(false)
            setMicroZoom('')
          }
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('keydown', onKey)
          return function () {
            window.removeEventListener('keydown', onKey)
            if (briefTimer.current) clearTimeout(briefTimer.current)
          }
        }
      }, [])

      // 字号共享：实时双栏或无障碍字幕任一侧改字号（24/32/40/48，localStorage 记忆）即时同步到本页
      useEffect(function () {
        return subscribeSubtitlePx(function (px) { setSubPx(px) })
      }, [])

      var selectedMedia = null
      for (var mi = 0; mi < mediaList.length; mi++) {
        var mIt = asObj(mediaList[mi])
        if (String(mIt.id || mIt.media_id) === String(selectedId)) { selectedMedia = mIt; break }
      }
      var mediaTitle = selectedMedia ? String(selectedMedia.title || selectedMedia.id || selectedId) : (selectedId || '')
      var tracks = asObj(asObj(tl).tracks)
      var audio = asObj(tl && tl.audio ? tl.audio : asObj(tracks.audio))
      var visual = asObj(tl && tl.visual ? tl.visual : asObj(tracks.visual))
      var dur = num(tl && tl.duration_s)
      if (dur === null || dur <= 0) dur = num(selectedMedia && selectedMedia.duration_s)
      if (dur === null || dur <= 0) dur = num(vidDur)
      if (dur === null || dur <= 0) dur = 0
      durRef.current = dur

      function pct(t) {
        if (!dur || dur <= 0) return 0
        return clamp((num(t) || 0) / dur * 100, 0, 100)
      }

      function selectRange(t0, t1) {
        var a = num(t0)
        if (a === null) return
        var b = num(t1)
        if (b === null || b <= a) b = dur > 0 ? Math.min(dur, a + 5) : a + 5
        suppressUntil.current = Date.now() + 500
        var v = videoRef.current
        if (v) { try { v.currentTime = a } catch (e) { /* ignore */ } }
        setNowT(a)
        setHighlight({ t0: a, t1: b })
        requestWindow(a, b)
      }

      function onVideoTime() {
        var v = videoRef.current
        if (!v) return
        var t = num(v.currentTime) || 0
        setNowT(t)
        if (!props.active) return
        if (Date.now() < suppressUntil.current) return
        if (Date.now() - lastFetch.current < 180) return
        var d = durRef.current || 0
        var t0 = Math.max(0, t)
        var t1 = d > 0 ? Math.min(d, t0 + 5) : t0 + 5
        if (d > 0 && t1 - t0 < 0.05) { t0 = Math.max(0, d - 5); t1 = d }
        setHighlight({ t0: t0, t1: t1 })
        requestWindow(t0, t1)
      }

      function onLoadedMeta() {
        var v = videoRef.current
        if (!v) return
        var vd = num(v.duration)
        if (vd !== null && vd > 0 && isFinite(vd)) setVidDur(vd)
        if (pendingSeek !== null) {
          try { v.currentTime = pendingSeek } catch (e) { /* ignore */ }
          setPendingSeek(null)
        }
      }

      function onVideoErr() {
        setVideoErr('视频取数失败：/api/sense/media/' + selectedId + '/file 不可用（文件不存在或服务离线）。')
      }

      function doDeepLook() {
        if (!selectedId || !highlight || deep.busy) return
        setDeep({ busy: true, text: '', err: '', meta: null })
        api('/api/sense/deep_look', { method: 'POST', body: { id: selectedId, t0: highlight.t0, t1: highlight.t1 } }).then(function (d) {
          var dd = asObj(d)
          setDeep({
            busy: false, text: String(dd.answer || '（无回答）'), err: '',
            meta: { model: dd.model || '', evidence_kind: dd.evidence_kind || 'model_inference', confidence: dd.confidence || 'low', elapsed_ms: dd.elapsed_ms },
          })
        }).catch(function (e) {
          setDeep({ busy: false, text: '', err: shortError((e && e.message) || e), meta: null })
        })
      }

      function doMicroProbe() {
        if (!selectedId || micro.busy) return
        var a = num(microT0)
        var b = num(microT1)
        var f = num(microFps)
        if (a === null || b === null) {
          setMicro({ busy: false, err: 't0 / t1 需要是数字（秒）', code: 'ERR_BAD_ARGS', data: null })
          return
        }
        if (b < a) {
          setMicro({ busy: false, err: '窗口不对：t1 必须 ≥ t0', code: 'ERR_BAD_ARGS', data: null })
          return
        }
        if (b === a) {
          setMicro({ busy: false, err: '窗口为空：t1 必须 > t0', code: 'ERR_BAD_ARGS', data: null })
          return
        }
        if (a < 0) {
          setMicro({ busy: false, err: 't0 不能为负', code: 'ERR_BAD_ARGS', data: null })
          return
        }
        if (b - a > 15) {
          setMicro({ busy: false, err: '窗口 ≤15 秒（当前 ' + fmtNum(b - a, 2) + ' 秒）', code: 'ERR_WINDOW_TOO_LONG', data: null })
          return
        }
        if (f !== 15 && f !== 30 && f !== 60) {
          setMicro({ busy: false, err: 'fps 只能是 15 / 30 / 60', code: 'ERR_BAD_ARGS', data: null })
          return
        }
        var seq = ++microSeq.current
        var reqId = selectedId
        var body = { id: reqId, t0: a, t1: b, fps: f }
        if (microLip) {
          body.lip = true
          var lipRaw = String(microLipRoi || '').trim()
          if (lipRaw) {
            var lipParts = lipRaw.split(',').map(function (x) { return num(String(x).trim()) })
            if (lipParts.length !== 4 || lipParts.some(function (x) { return x === null || x < 0 || x !== Math.floor(x) }) || lipParts[2] <= 0 || lipParts[3] <= 0) {
              setMicro({ busy: false, err: 'lip_roi 需要 4 个整数像素 [x,y,w,h]（w/h > 0），逗号分隔；留空自动找脸', code: 'ERR_BAD_LIP_ROI', data: null })
              return
            }
            body.lip_roi = lipParts
          }
        }
        setMicro({ busy: true, err: '', code: '', data: null })
        setMicroZoom('')
        api('/api/sense/micro_probe', { method: 'POST', body: body }).then(function (d) {
          if (seq !== microSeq.current) return
          setMicro({ busy: false, err: '', code: '', data: asObj(d) })
        }).catch(function (e) {
          if (seq !== microSeq.current) return
          setMicro({ busy: false, err: shortError((e && e.message) || e), code: String((e && e.code) || ''), data: null })
        })
      }

      function doAttachAudio() {
        if (attachBusy || !selectedId) return
        setAttachBusy(true); setAttachNote('')
        api('/api/sense/media/' + encodeURIComponent(selectedId) + '/attach_audio', { method: 'POST', body: {} }).then(function (d) {
          var note = asObj(d).note || asObj(d).message || '已提交补合音频轨，完成后自动刷新'
          setAttachNote(String(note))
          if (props.showNotice) props.showNotice('ok', '补合音频轨：' + String(note))
          if (props.loadMedia) props.loadMedia()
          setTlReload(function (x) { return x + 1 })
        }).catch(function (e) {
          var code = String((e && e.code) || '')
          var msg = String((e && e.message) || e)
          var unsupported = /404|ERR_PROXY_MISSING|ERR_NOT_FOUND|不支持|not found/i.test(code + ' ' + msg)
          setAttachNote(unsupported ? '当前服务不支持补合音频轨' : '补合失败：' + shortError(msg))
        }).then(function () { setAttachBusy(false) })
      }

      function doSearch() {
        if (!selectedId || searchBusy) return
        var q = String(searchQ || '').trim()
        if (!q) return
        var seq = ++searchSeq.current
        setSearchBusy(true)
        api('/api/sense/search/' + encodeURIComponent(selectedId) + '?q=' + encodeURIComponent(q)).then(function (d) {
          if (seq !== searchSeq.current) return
          setSHits(searchHits(d))
        }).catch(function () {
          if (seq !== searchSeq.current) return
          setSHits(null)
          if (props.showNotice) props.showNotice('bad', 'L1 检索暂不可用（服务未就绪）')
        }).then(function () { if (seq === searchSeq.current) setSearchBusy(false) })
      }

      function doCopy() {
        var text = buildWindowCard(selectedId, mediaTitle, win, highlight)
        copyText(text).then(function () {
          setCopyNote('已复制当前窗口卡片')
          if (copyTimer.current) clearTimeout(copyTimer.current)
          copyTimer.current = setTimeout(function () { setCopyNote('') }, 2500)
        }, function () { setCopyNote('复制失败：请手动选中文本') })
      }

      function seekTo(t) {
        var a = num(t)
        if (a === null) return
        selectRange(a, dur > 0 ? Math.min(dur, a + 5) : a + 5)
      }

      function onLaneClick(ev) {
        var el = ev.currentTarget
        var rect = el.getBoundingClientRect()
        if (!rect.width) return
        var ratio = clamp((ev.clientX - rect.left) / rect.width, 0, 1)
        seekTo(dur * ratio)
      }

      // ---- 无障碍字幕：按 currentTime 找 speech 段（真实 timeline 数据，不造字幕）+ 声音事件角标 ----
      var subSegs = normalizeSpeechSegments(asArray(audio.speech))
      var curSub = subOn ? pickSubtitleAt(subSegs, nowT) : null
      var curSubEvents = subOn ? pickEventsAt(asArray(audio.events), nowT) : []

      // ---- 候选高光：POST /api/sense/highlights {id, preset}；导出走 GET .../highlights/export?format=edl|srt|md ----
      function findHighlights() {
        if (!selectedId) return
        var mine = ++hlSeq.current
        setToolsTab('highlights')
        setToolsOpen(true)
        setHlHover(null); setHlSelected(null)
        setHlData({ busy: true, err: '', code: '', data: null })
        api('/api/sense/highlights', { method: 'POST', body: { id: selectedId, preset: hlPreset } }).then(function (d) {
          if (mine !== hlSeq.current) return
          setHlData({ busy: false, err: '', code: '', data: highlightsView(d) })
        }).catch(function (e) {
          if (mine !== hlSeq.current) return
          setHlData({ busy: false, err: shortError((e && e.message) || e), code: String((e && e.code) || ''), data: null })
        })
      }
      function exportHighlights(fmt) {
        if (!selectedId) return
        triggerDownload(highlightExportUrl(selectedId, fmt), 'highlights-' + String(selectedId) + '.' + String(fmt || 'edl'))
      }

      // ---- 分析工具区（唯一抽屉；4 切页）：点时间轴入口展开并切页；再点同一入口 / 收起按钮 → 收起 ----
      function openToolTab(id) {
        if (toolsOpen && toolsTab === id) { setToolsOpen(false); return }
        setToolsTab(id)
        setToolsOpen(true)
      }
      function onToolTabsKeyDown(ev) {
        if (!ev) return
        var ids = ANALYSIS_TOOL_TABS.map(function (t) { return t.id })
        var idx = ids.indexOf(toolsTab)
        if (idx < 0) idx = 0
        var ni = idx
        if (ev.key === 'ArrowRight') ni = (idx + 1) % ids.length
        else if (ev.key === 'ArrowLeft') ni = (idx - 1 + ids.length) % ids.length
        else if (ev.key === 'Home') ni = 0
        else if (ev.key === 'End') ni = ids.length - 1
        else return
        if (typeof ev.preventDefault === 'function') ev.preventDefault()
        setToolsTab(ids[ni]); setToolsOpen(true)
      }

      // ---- 抽取式纪要：POST /api/sense/notes {id}（不生成、不调用大模型） ----
      function fetchNotes() {
        if (!selectedId) return
        var mine = ++notesSeq.current
        setNotesData({ busy: true, err: '', code: '', data: null })
        api('/api/sense/notes', { method: 'POST', body: { id: selectedId } }).then(function (d) {
          if (mine !== notesSeq.current) return
          setNotesData({ busy: false, err: '', code: '', data: notesView(d) })
        }).catch(function (e) {
          if (mine !== notesSeq.current) return
          setNotesData({ busy: false, err: shortError((e && e.message) || e), code: String((e && e.code) || ''), data: null })
        })
      }

      // ---- 全库检索：GET /api/sense/library/search?q=&limit=20（命中按素材分组，点一条切素材并跳到 t0） ----
      function doLibSearch(withSummary) {
        var q = String(libQ || '').trim()
        if (!q) { setLibErr('输入关键词再搜全库'); return }
        var inc = typeof withSummary === 'boolean' ? withSummary : libIncludeSummary
        var mine = ++libSeq.current
        setLibBusy(true); setLibErr('')
        var path = '/api/sense/library/search?q=' + encodeURIComponent(q) + '&limit=20&tracks=' + encodeURIComponent(libraryTracksParam(inc))
        api(path).then(function (d) {
          if (mine !== libSeq.current) return
          setLibRes(librarySearchView(d))
        }).catch(function (e) {
          if (mine !== libSeq.current) return
          setLibRes(null)
          setLibErr('全库检索失败：' + apiErrText((e && e.code) || '', (e && e.message) || e))
        }).then(function () { if (mine === libSeq.current) setLibBusy(false) })
      }
      function openLibHit(hit) {
        var h0 = asObj(hit)
        var id = String(h0.id || '')
        if (!id) return
        var t = num(h0.t0); if (t === null) t = 0
        var b = num(h0.t1); if (b === null || b <= t) b = t + 5
        if (props.loadMedia) props.loadMedia()
        if (props.onJump) props.onJump({ mediaId: id, t0: t, t1: b, t: t, seq: Date.now() + Math.random() })
        else if (props.setSelectedId) props.setSelectedId(id)
      }

      // ---- 无障碍字幕模式开关 / 字号（localStorage 记忆） / 本机 Web Speech 朗读（无则隐藏） ----
      function toggleSubtitle() {
        var nx = !subOn
        setSubOn(nx)
        if (!nx) stopSpeaking()
      }
      function changeSubPx(ev) {
        var px = writeStoredSubtitlePx(ev && ev.target ? ev.target.value : subPx)
        setSubPx(px)
      }
      function speakCurrent() {
        if (!curSub) return
        try {
          var w = window
          if (!ttsAvailable(w)) return
          w.speechSynthesis.cancel()
          var u = new w.SpeechSynthesisUtterance((curSub.speaker ? offlineSpeakerLabel(curSub.speaker) + ' ' : '') + curSub.text)
          u.lang = 'zh-CN'
          u.onend = function () { setSubSpeaking(false) }
          u.onerror = function () { setSubSpeaking(false) }
          w.speechSynthesis.speak(u)
          setSubSpeaking(true)
        } catch (e) { setSubSpeaking(false) }
      }
      function stopSpeaking() {
        try { if (typeof window !== 'undefined' && window.speechSynthesis) window.speechSynthesis.cancel() } catch (e) { /* ignore */ }
        setSubSpeaking(false)
      }

      // ---- 顶部：素材 + 状态微胶囊 + L1 检索/章节 ----
      var badgeMeta = metaOfMedia(selectedMedia)
      if (!badgeMeta.quality || !asObj(badgeMeta.quality).visual) {
        if (tl && tl.quality && Object.keys(asObj(tl.quality)).length) badgeMeta.quality = tl.quality
      }
      // 检索范围切换：当前素材（L1 检索，原语义保留）| 全部素材库（跨素材检索，按素材分组）
      var scopeToggle = h('div', { key: 'scope', className: 'sense-segctl', role: 'group', 'aria-label': '检索范围' }, [
        h('button', { key: 'cur', type: 'button', className: 'sense-segbtn', 'aria-pressed': searchScope === 'current' ? 'true' : 'false', onClick: function () { setSearchScope('current') } }, '当前素材'),
        h('button', { key: 'lib', type: 'button', className: 'sense-segbtn', 'aria-pressed': searchScope === 'library' ? 'true' : 'false', onClick: function () { setSearchScope('library') } }, '全部素材库'),
      ])
      var libCountText = libMeta && libMeta.count !== null ? ('素材库 ' + libMeta.count + ' 条') : ('素材库 ' + mediaList.length + ' 条' + (libMeta && libMeta.err ? '（统计读取失败）' : ''))
      // 无障碍字幕开关：收进检索行右侧（默认只显示开关；开启后才展开字号 / 朗读 / 段数，边界声明单独一行）
      var subToggleBtn = h(Btn, { key: 'subtoggle', ghost: true, on: subOn, onClick: toggleSubtitle, 'aria-pressed': subOn ? 'true' : 'false', title: '无障碍字幕模式：按 video currentTime 找 speech 段（Alt+A 切换）', 'aria-label': '切换无障碍字幕模式（Alt+A）' }, subOn ? '字幕模式：开（Alt+A）' : '字幕模式：关（Alt+A）')
      var subExtraEls = subOn ? [
        h('label', { key: 'sz', className: 'sense-small sense-muted' }, [
          '字号 ',
          h('select', { key: 's', className: 'sense-select', value: String(subPx), 'aria-label': '字幕字号', onChange: changeSubPx },
            SUBTITLE_SIZES.map(function (s) { return h('option', { key: s.id, value: s.id }, s.label) })),
        ]),
        subSegs.length ? h('span', { key: 'cnt', className: 'sense-small sense-muted' }, 'speech 段 ' + subSegs.length + ' 条') : null,
        ttsAvailable() ? (subSpeaking
          ? h(Btn, { key: 'tts', ghost: true, onClick: stopSpeaking, 'aria-label': '停止朗读当前字幕' }, '停止朗读')
          : h(Btn, { key: 'tts', ghost: true, onClick: speakCurrent, disabled: !curSub, title: '本机 Web Speech API 朗读当前字幕；不请求云端 TTS', 'aria-label': '朗读当前字幕（本机 Web Speech）' }, '朗读当前字幕')) : null,
      ] : []
      var subBoundaryEl = subOn
        ? h('div', { key: 'subbound', className: 'sense-small sense-muted', style: { marginTop: '4px' } }, '本地辅助工具，不替代专业人工速记、医疗级听觉/视觉辅具或紧急安全预警设备')
        : null
      var l1Row = null
      if (searchScope === 'library') {
        l1Row = h('div', { key: 'l1', className: 'sense-l1-row' }, [
          scopeToggle,
          h('span', { key: 'l', className: 'sense-chip is-audio' }, '全库检索'),
          h('input', {
            key: 'lq', className: 'sense-input sense-input-grow', type: 'text', placeholder: '全库检索关键词（跨素材 / 跨 track）…',
            'aria-label': '全库检索关键词', value: libQ,
            onChange: function (e) { setLibQ(e.target.value) },
            onKeyDown: function (e) { if (e.key === 'Enter') doLibSearch() },
          }),
          h(Btn, { key: 'lgo', ghost: true, onClick: doLibSearch, disabled: libBusy || !String(libQ).trim(), 'aria-label': '搜索全部素材库' }, libBusy ? '检索中…' : '搜全库'),
          h('label', { key: 'sum', className: 'sense-small sense-muted', title: '默认只查原始事实轨 speech/ocr/events/objects/shots/speakers（不含派生 summary）；勾选后追加 summary' }, [
            h('input', {
              key: 'c', type: 'checkbox', checked: libIncludeSummary, 'aria-label': '含摘要（summary）',
              onChange: function (e) { var v = !!e.target.checked; setLibIncludeSummary(v); if (String(libQ || '').trim()) doLibSearch(v) },
            }),
            ' 含摘要',
          ]),
          h('span', { key: 'cnt', className: 'sense-chip is-muted', title: libMeta && libMeta.err ? libMeta.err : undefined }, libCountText),
          h('span', { key: 'sp2', style: { marginLeft: 'auto' } }),
          subToggleBtn,
        ].concat(subExtraEls))
      } else if (outline && outline.length) {
        l1Row = h('div', { key: 'l1', className: 'sense-l1-row' }, [
          scopeToggle,
          h('span', { key: 'l', className: 'sense-chip is-audio' }, 'L1 章节'),
          h('select', {
            key: 'sel', className: 'sense-select', value: '', 'aria-label': 'L1 章节跳转',
            onChange: function (e) {
              var idx = Number(e.target.value)
              if (e.target.value !== '' && isFinite(idx) && outline[idx]) selectRange(outline[idx].t0, outline[idx].t1)
            },
          }, [h('option', { key: 'ph', value: '' }, '跳到章节…')].concat(outline.map(function (s, i) {
            return h('option', { key: 'o' + i, value: String(i) }, fmtShort(s.t0) + '–' + fmtShort(s.t1) + (s.text ? ' · ' + s.text : ''))
          }))),
          h('input', {
            key: 'q', className: 'sense-input', type: 'text', placeholder: 'L1 检索关键词…',
            'aria-label': '当前素材 L1 检索关键词',
            value: searchQ, onChange: function (e) { setSearchQ(e.target.value) },
            onKeyDown: function (e) { if (e.key === 'Enter') doSearch() },
          }),
          h(Btn, { key: 'go', ghost: true, onClick: doSearch, disabled: searchBusy || !String(searchQ).trim(), 'aria-label': '检索当前素材' }, searchBusy ? '检索中…' : '检索'),
          h('span', { key: 'sp2', style: { marginLeft: 'auto' } }),
          subToggleBtn,
        ].concat(subExtraEls))
      } else {
        l1Row = h('div', { key: 'l1', className: 'sense-l1-row' }, [
          scopeToggle,
          h('span', { key: 'hint', className: 'sense-small sense-muted' }, '当前素材暂无 L1 章节；切到「全部素材库」可跨素材检索'),
          h('span', { key: 'sp2', style: { marginLeft: 'auto' } }),
          subToggleBtn,
        ].concat(subExtraEls))
      }
      var hitsRow = null
      if (sHits && sHits.length) {
        hitsRow = h('div', { key: 'hits', className: 'sense-l1-hits' }, sHits.map(function (hit, i) {
          return h('button', {
            key: 'h' + i, type: 'button', className: 'sense-tpl', title: hit.snippet,
            onClick: function () { seekTo(hit.t0) },
          }, '▶ ' + fmtShort(hit.t0) + (hit.track ? ' ' + hit.track : '') + (hit.snippet ? ' · ' + hit.snippet.slice(0, 24) : ''))
        }))
      } else if (sHits && !sHits.length) {
        hitsRow = h('div', { key: 'nohit', className: 'sense-small sense-muted', style: { marginTop: '4px' } }, 'L1 检索暂无命中')
      }
      // 全库检索结果：按素材分组（标题 + 时间码 + 片段），点任一条切素材并定位到 t0
      var libResults = null
      if (searchScope === 'library') {
        var libKids = []
        if (libErr) libKids.push(h('div', { key: 'err' }, h(ErrBox, { msg: libErr })))
        if (libRes) {
          var libGroups = librarySearchGroups(libRes)
          libKids.push(h('div', { key: 'meta', className: 'sense-row sense-row-sp' }, [
            h('span', { key: 'm', className: 'sense-small sense-muted' }, '共命中 ' + libRes.total + ' 条（显示 ' + libRes.hits.length + ' 条' + (libRes.scannedMedia !== null ? ' · 扫描素材 ' + libRes.scannedMedia + ' 条' : '') + '）'),
            libRes.warnings.length ? h('span', { key: 'w', className: 'sense-small', style: { color: 'var(--s-warn)' } }, 'warnings：' + libRes.warnings.join('；')) : null,
          ]))
          if (!libGroups.length) libKids.push(h('div', { key: 'empty', className: 'sense-small sense-muted' }, '全库没有命中：换个关键词，或先在流水线里分析更多素材。'))
          libGroups.forEach(function (g, gi) {
            var gl = libraryGroupLabels(g)
            libKids.push(h('div', { key: 'g' + gi, className: 'sense-lib-group', 'data-lib-media': g.id }, [
              h('div', { key: 'gh', className: 'sense-lib-grouphead' }, [
                h('span', { key: 't', className: 'sense-lib-title', title: g.id }, gl.primary),
                gl.secondary ? h('span', { key: 'id', className: 'sense-lib-id', title: g.id }, gl.secondary) : null,
                h('span', { key: 'n', className: 'sense-small sense-muted' }, g.hits.length + ' 条'),
              ]),
            ].concat(g.hits.map(function (h0, hi) {
              var qhl = libRes.query || libQ
              return h('button', {
                key: 'h' + hi, type: 'button', className: 'sense-lib-hit', title: '切到该素材并跳到 ' + h0.timeText,
                'aria-label': '跳转到素材 ' + g.id + ' 的 ' + h0.timeText,
                onClick: function () { openLibHit(h0) },
              }, [
                h('span', { key: 't', className: 'sense-lib-t' }, '▶ ' + h0.timeText),
                h('span', { key: 'tr', className: 'sense-lib-track' }, h0.track || 'text'),
                h('span', { key: 'x', className: 'sense-lib-text' }, highlightKeywordParts(h0.text || '（空片段）', qhl).map(function (seg, si) {
                  return seg.hit ? h('mark', { key: 'm' + si, className: 'sense-hl-mark' }, seg.text) : seg.text
                })),
              ])
            }))))
          })
        } else if (!libBusy && !libErr) {
          libKids.push(h('div', { key: 'hint', className: 'sense-small sense-muted', style: { marginTop: '4px' } }, '输入关键词搜整个素材库；命中按素材分组，点任一条切到该素材并跳到时间点。'))
        }
        libResults = libKids.length ? h('div', { key: 'libres', className: 'sense-lib-results', 'aria-live': 'polite' }, libKids) : null
      }
      var headRow = h('div', { className: 'sense-card', key: 'head' }, [
        h('div', { className: 'sense-row sense-row-sp' }, [
          h('div', { className: 'sense-row' }, [
            h('span', { key: 'lbl', className: 'sense-small sense-muted' }, '素材'),
            h('select', {
              key: 'sel', className: 'sense-select', value: selectedId,
              onChange: function (e) { props.setSelectedId(e.target.value) },
              disabled: !mediaList.length,
            }, mediaList.length
              ? mediaList.map(function (m, i) {
                var mm = asObj(m)
                var id = String(mm.id || mm.media_id || ('m' + i))
                var label = String(mm.title || id) + ' · ' + fmtShort(mm.duration_s)
                return h('option', { key: id, value: id }, label)
              })
              : [h('option', { key: 'none', value: '' }, '还没有已分析素材')]),
            h(Btn, { key: 'r', ghost: true, onClick: function () { if (props.loadMedia) props.loadMedia() } }, props.mediaLoading ? '读取中…' : '刷新素材'),
          ]),
          h('div', { className: 'sense-row', key: 'badges' }, [
            h(DegradeChips, { key: 'c', meta: badgeMeta, onAttach: doAttachAudio, attachBusy: attachBusy }),
          ]),
        ]),
        attachNote ? h('div', { key: 'an', className: 'sense-small sense-muted', style: { marginTop: '4px' } }, attachNote) : null,
        l1Row,
        libResults,
        searchScope === 'current' ? hitsRow : null,
        subBoundaryEl,
        props.mediaErr ? h('div', { key: 'me', style: { marginTop: '6px' } }, h(ErrBox, { msg: '素材列表读取失败：' + shortError(props.mediaErr), onRetry: function () { if (props.loadMedia) props.loadMedia() }, retryBusy: props.mediaLoading })) : null,
      ])

      // ---- 空态 ----
      if (!mediaList.length) {
        return h('div', { className: 'sense-stack' }, [
          headRow,
          h('div', { className: 'sense-card', key: 'empty' }, props.mediaLoading
            ? h(LoadingLine, { text: '素材列表读取中…' })
            : h(EmptyBox, null, [
              h('div', { key: 't', style: { fontSize: '14px', fontWeight: 600 } }, '还没有分析过视频'),
              h('div', { key: 'd', className: 'sense-small' }, '先在「流水线与设置」填本地视频路径跑一次离线精析；完成后回来这里看证据时间轴。'),
              h(Btn, { key: 'go', white: true, onClick: function () { if (props.onGotoConsole) props.onGotoConsole() } }, '去流水线跑一次离线精析'),
            ])),
        ])
      }

      // ---- 上区：左手播放器（等高填满） ----
      var posterPick = pickPosterFrame(tl)
      var posterUrl = posterPick && selectedId ? mediaFrameUrl(selectedId, posterPick.name) : ''
      var liveTl = tl && tl.media_kind === 'live'
      var videoEl = h('div', { className: 'sense-video-wrap', key: 'vw' }, [
        selectedId ? (liveTl
          ? h('div', { key: 'live-novideo', className: 'sense-small sense-muted', style: { padding: '24px', textAlign: 'center' } }, '实时会话没有回放视频文件：这里保存的是实时采样形成的时间轴（OCR / 物体 / 转写 / 线索），可在下方时间轴与证据卡里查看。')
          : h('video', {
            key: selectedId + ':' + videoRetry,
            ref: videoRef,
            className: 'sense-video',
            controls: true, preload: 'metadata',
            src: mediaFileUrl(selectedId),
            poster: posterUrl || undefined,
            onTimeUpdate: onVideoTime, onSeeked: onVideoTime,
            onLoadedMetadata: onLoadedMeta, onError: onVideoErr,
          })) : h('div', { className: 'sense-small sense-muted', style: { padding: '24px', textAlign: 'center' } }, '先选择一个素材'),
        videoErr && !liveTl ? h('div', { key: 've', style: { marginTop: '6px', flexShrink: 0 } }, h(ErrBox, {
          msg: videoErr, onRetry: function () { setVideoErr(null); setVideoRetry(function (x) { return x + 1 }) }, retryLabel: '重试取数',
        })) : null,
        // 无障碍字幕模式（默认关；Alt+A 切换；纯黑底白字高对比；真实 speech 段 + 同步声音角标；不造字幕）
        (subOn && !liveTl && selectedId) ? h('div', {
          key: 'subbar', className: 'sense-subtitle', 'data-subtitle-bar': 'true', 'aria-live': 'polite', 'aria-label': '无障碍大字字幕',
        }, [
          curSub
            ? h('span', { key: 't', className: 'sense-subtitle-text', style: { fontSize: subtitleSizePx(subPx) + 'px' } }, [
                curSub.speaker ? h('span', { key: 'spk', className: 'sense-subtitle-spk sense-spk-' + speakerColorIdx(curSub.speaker) }, offlineSpeakerLabel(curSub.speaker) + ' ') : null,
                h('span', { key: 'tx' }, curSub.text),
              ])
            : (curSubEvents.length
                ? h('span', { key: 'ev', className: 'sense-subtitle-text', style: { fontSize: subtitleSizePx(subPx) + 'px' } }, curSubEvents.join(' '))
                : h('span', { key: 'empty', className: 'sense-subtitle-empty' }, tlLoading ? '字幕数据读取中…' : subtitleGapText(subSegs, nowT))),
          (curSub || curSubEvents.length)
            ? h('span', { key: 'meta', className: 'sense-subtitle-meta' }, curSub
                ? (curSub.rangeText + (curSubEvents.length ? ' · ' + curSubEvents.join(' ') : ''))
                : subtitleGapText(subSegs, nowT))
            : null,
        ]) : null,
      ])

      // ---- 上区：右手证据卡（头固定 / 中内滚 / 底吸底） ----
      var hl = highlight || { t0: 0, t1: 5 }
      var speech = trackList(win, 'audio', 'speech')
      var acoustics = trackList(win, 'audio', 'acoustics')
      var events = trackList(win, 'audio', 'events')
      var speakers = trackList(win, 'audio', 'speakers')
      var ocrs = trackList(win, 'visual', 'ocr')
      var objectsW = trackList(win, 'visual', 'objects')

      function itemRows(items, max) {
        var arr = []
        var lim = Math.min(items.length, max)
        for (var i = 0; i < lim; i++) {
          var it = items[i]
          var sp = itemSpan(it)
          arr.push(h('div', { key: 'r' + i, className: 'sense-ev-row' }, [
            sp ? h('span', { key: 't', className: 'sense-ev-t' }, fmtShort(sp.t0) + '–' + fmtShort(sp.t1)) : null,
            h('span', { key: 'x', className: 'sense-ev-txt' }, describeItem(it)),
          ]))
        }
        if (items.length > lim) arr.push(h('div', { key: 'more', className: 'sense-small sense-muted' }, '… 还有 ' + (items.length - lim) + ' 条'))
        return h('div', { className: 'sense-stack', style: { gap: '2px' } }, arr)
      }

      function zone(title, items, max) {
        return h('div', { className: 'sense-card-zone', key: 'z-' + title }, [
          h('div', { key: 'h', className: 'sense-zonehead' }, title + '（' + items.length + '）'),
          itemRows(items, max || 6),
        ])
      }

      var zoneDefs = [
        { u: '语音', title: '语音 speech', items: speech, max: 5 },
        { u: '声学', title: '声学 acoustics', items: acoustics, max: 5 },
        { u: '事件', title: '检测器 · 事件 events', items: events, max: 5 },
        { u: '说话人', title: '检测器 · 说话人 speakers', items: speakers, max: 4 },
        { u: 'OCR', title: '画面文字 OCR', items: ocrs, max: 4 },
        { u: '物体', title: '通用物体 objects', items: objectsW, max: 4 },
      ]
      var missUnits = []
      var zoneEls = []
      zoneDefs.forEach(function (zdef) {
        if (!zdef.items.length) { missUnits.push(zdef.u); return }
        zoneEls.push(zone(zdef.title, zdef.items, zdef.max))
      })

      var deepZone = h('div', { key: 'ai', className: 'sense-card-zone' }, [
        h('div', { key: 'h', className: 'sense-zonehead' }, '深看此窗（模型推断 · 低置信）'),
        deep.busy ? h('div', { key: 'db', className: 'sense-small sense-muted' }, '本地模型正在看这一段（约 8–20 秒）…') : null,
        deep.err ? h('div', { key: 'de', className: 'sense-small', style: { color: 'var(--s-warn)' } }, '深看失败：' + shortError(deep.err)) : null,
        deep.text ? h('div', { key: 'dt', className: 'sense-para' }, deep.text) : null,
        deep.meta ? h('div', { key: 'dm', className: 'sense-small sense-muted' }, (deep.meta.model || 'model') + ' · ' + deep.meta.evidence_kind + ' · ' + deep.meta.confidence + (deep.meta.elapsed_ms !== undefined ? ' · ' + fmtMs(deep.meta.elapsed_ms) : '')) : null,
        !deep.busy && !deep.text && !deep.err ? h('div', { key: 'dh', className: 'sense-small sense-muted' }, '只描述可见场景 / 动作 / 物体，可能看错漏看；不是事实结论。') : null,
      ])

      var evidenceCard = h('div', { className: 'sense-card sense-ev-card', key: 'evcard' }, [
        h('div', { key: 'h', className: 'sense-row sense-row-sp', style: { flexShrink: 0 } }, [
          h('h3', { key: 't', className: 'sense-h2', style: { margin: 0 } }, '当前秒证据卡'),
          h('span', { key: 'r', className: 'sense-chip is-ok' }, fmtClock(hl.t0) + '–' + fmtClock(hl.t1) + (winLoading ? ' · 取数中…' : '')),
        ]),
        winErr ? h('div', { key: 'we', style: { marginTop: '6px', flexShrink: 0 } }, h(ErrBox, { msg: '窗口证据读取失败：' + shortError(winErr), onRetry: function () { requestWindow(hl.t0, hl.t1) } })) : null,
        h('div', { key: 'scroll', className: 'sense-ev-scroll', style: { marginTop: '6px' } }, [
          h('div', { key: 'sum', className: 'sense-kvline sense-muted' }, windowSummary(win)),
          missUnits.length ? h('div', { key: 'miss', className: 'sense-ev-miss', title: '该窗口没有命中的轨道：' + missUnits.join('、') }, '未命中：' + missUnits.join(' · ')) : null,
          zoneEls.length ? h('div', { key: 'zones', className: 'sense-stack' }, zoneEls) : null,
          deepZone,
        ]),
        h('div', { key: 'actions', className: 'sense-ev-actions' }, [
          h(Btn, { key: 'deep', onClick: doDeepLook, disabled: deep.busy || !selectedId, title: '让本地模型看当前窗口（低置信）' }, deep.busy ? '深看中…' : '深看此窗'),
          h(Btn, { key: 'copy', white: true, onClick: doCopy, disabled: !win && !winErr }, '复制当前窗口卡片'),
          copyNote ? h('span', { key: 'n', className: 'sense-small sense-muted' }, copyNote) : null,
        ]),
      ])

      // ---- 下区：全宽多轨时间轴（固定轨高 + 硬裁切） ----
      var kfs = asArray(visual.keyframes)
      var ocrTl = asArray(visual.ocr)
      var objTl = asArray(visual.objects)
      var speechTl = asArray(audio.speech)
      var vadTl = asArray(audio.vad)
      var acoustTl = asArray(audio.acoustics)
      var eventsTl = asArray(audio.events)
      var speakersTl = asArray(audio.speakers)
      var peaks = asArray(tl && tl.waveform_peaks)
      var waveAvailable = !!(tl && tl.waveform_available !== false && peaks.length > 0)
      var audioSegCount = audioLaneSegmentCount({ speech: speechTl, vad: vadTl, acoustics: acoustTl, events: eventsTl, speakers: speakersTl })
      var audioCompact = audioLaneCompact(zoom, audioSegCount)

      var laneMinWidth = zoom === 'fit' ? '100%' : Math.max(640, Math.round((dur || 30) * 12 * Number(zoom))) + 'px'

      function overlay() {
        var out = []
        if (dur > 0) {
          // 只有悬停 / 选中某条高光卡片时，才在该候选区间叠加极淡 0.08 填充 + 左右细虚线（不再整片常驻覆盖）
          var hlListNow = hlData && hlData.data ? asArray(hlData.data.highlights) : []
          var activeHl = hlHover !== null && hlHover !== undefined ? hlHover : hlSelected
          if (activeHl !== null && activeHl !== undefined && hlListNow[activeHl]) {
            var hmA = hlListNow[activeHl]
            var a0 = clamp(num(hmA.t0) || 0, 0, dur)
            var b0 = clamp(num(hmA.t1) === null ? a0 + 1 : num(hmA.t1), 0, dur)
            if (b0 <= a0) b0 = Math.min(dur, a0 + 0.2)
            out.push(h('div', {
              key: 'hlactive', className: 'sense-tl-hlactive',
              title: '候选高光 ' + (hmA.timeText || '') + ' · 综合 ' + (hmA.scoreText || '—') + ' · derived_score',
              style: { left: pct(a0) + '%', width: Math.max(0.3, pct(b0) - pct(a0)) + '%' },
            }))
          }
          out.push(h('div', { key: 'hl', className: 'sense-tl-hl', style: { left: pct(hl.t0) + '%', width: Math.max(0.3, pct(hl.t1) - pct(hl.t0)) + '%' } }))
          out.push(h('div', { key: 'ph', className: 'sense-playhead', style: { left: pct(nowT) + '%' } }))
        }
        return out
      }

      function laneRow(label, key, children, extraCls) {
        return h('div', { key: key, className: 'sense-tl-row' }, [
          h('div', { key: 'l', className: 'sense-tl-label' }, label),
          h('div', { key: 'c', className: 'sense-tl-lane' + (extraCls ? ' ' + extraCls : ''), onClick: onLaneClick }, children.concat(overlay())),
        ])
      }

      function spanStyle(a, b) {
        var l = pct(a)
        var w = Math.max(0.6, pct(b) - l)
        return { left: l + '%', width: w + '%' }
      }
      function segBtn(key, cls, sp, label, title) {
        return h('button', {
          key: key, type: 'button', className: 'sense-seg ' + cls,
          style: spanStyle(sp.t0, sp.t1), title: title || label,
          onClick: function (e) { e.stopPropagation(); selectRange(sp.t0, sp.t1) },
        }, label)
      }

      // 刻度
      var tickStep = 1
      var candTicks = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200]
      for (var ci = 0; ci < candTicks.length; ci++) { if (dur > 0 && dur / candTicks[ci] <= 12) { tickStep = candTicks[ci]; break } }
      var tickEls = []
      if (dur > 0) {
        for (var tt = 0; tt <= dur + 1e-9 && tickEls.length < 200; tt += tickStep) {
          var tv = Math.round(tt * 1000) / 1000
          tickEls.push(h('span', { key: 'tick' + tv, className: 'sense-tick', style: { left: pct(tv) + '%', pointerEvents: 'none' } }, fmtShort(tv)))
        }
      }

      // 胶片带
      var kfEls = []
      kfs.forEach(function (kfItem, ki) {
        var k = asObj(kfItem)
        var ksp = itemSpan(k)
        if (!ksp) return
        var kname = frameBaseName(k.path || k.file || k.name || '')
        kfEls.push(h('button', {
          key: 'kf' + ki, type: 'button', className: 'sense-kf', title: '关键帧 ' + fmtShort(ksp.t0) + (k.why ? ' · ' + k.why : ''),
          style: { left: pct(ksp.t0) + '%' },
          onClick: function (e) { e.stopPropagation(); selectRange(ksp.t0, Math.min(dur || ksp.t0 + 5, ksp.t0 + 5)) },
        }, h(Thumb, { src: kname ? mediaFrameUrl(selectedId, kname) : '', title: '关键帧 ' + fmtClock(ksp.t0) })))
      })
      if (tl && !kfEls.length) kfEls.push(h('span', { key: 'kfnone', className: 'sense-small sense-muted', style: { left: '6px', top: '14px' } }, '无关键帧数据'))

      // OCR
      var ocrEls = []
      for (var oi = 0; oi < ocrTl.length; oi++) {
        var o = asObj(ocrTl[oi]); var osp = itemSpan(o)
        if (!osp) continue
        ocrEls.push(segBtn('ocr' + oi, 'sense-seg-ocr', osp, String(o.text || o.content || '（无文字）').slice(0, 16), String(o.text || '') + ' · ' + fmtShort(osp.t0) + '–' + fmtShort(osp.t1)))
      }

      // 物体：>20 条切密度热力带，≤20 条画分段条（单行硬裁切，绝不竖着撑穿）
      var objLaneChildren = []
      if (objTl.length > 20) {
        var bins = objectDensityBins(objTl, dur, 200)
        var binEls = bins.map(function (bn, bi) {
          return h('button', {
            key: 'bin' + bi, type: 'button', className: 'sense-obj-bin', title: densityBinTitle(bn),
            style: { background: bn.count > 0 ? 'rgba(245,158,11,' + bn.alpha.toFixed(2) + ')' : 'transparent' },
            onClick: function (e) { e.stopPropagation(); selectRange(bn.t0, bn.t1) },
          })
        })
        objLaneChildren = [h('div', { key: 'density', className: 'sense-obj-density', 'data-obj-density': 'true', 'data-bins': String(bins.length) }, binEls)]
      } else if (objTl.length) {
        var objSegs = []
        for (var pi = 0; pi < objTl.length; pi++) {
          var ob = asObj(objTl[pi]); var osp2 = itemSpan(ob)
          if (!osp2) continue
          var olabel = String(ob.cls || ob.label || 'object') + ' · ' + String(ob.track_id || ob.id || ('obj' + (pi + 1)))
          objSegs.push(segBtn('ob' + pi, 'sense-seg-obj', osp2, olabel, olabel + ' · ' + fmtShort(osp2.t0) + '–' + fmtShort(osp2.t1)))
        }
        objLaneChildren = objSegs.length ? objSegs : [h('span', { key: 'none', className: 'sense-small sense-muted', style: { left: '6px' } }, '无物体轨迹数据')]
      } else {
        objLaneChildren = [h('span', { key: 'none', className: 'sense-small sense-muted', style: { left: '6px' } }, '无物体轨迹数据')]
      }

      // 听觉波形（缺失时低调提示，不重叠）
      var waveChildren = []
      if (waveAvailable) {
        var pts = []
        var maxPeak = 0
        for (var pj = 0; pj < peaks.length; pj++) { var pv = Math.abs(num(peaks[pj]) || 0); if (pv > maxPeak) maxPeak = pv }
        if (maxPeak <= 0) maxPeak = 1
        for (var pk = 0; pk < peaks.length; pk++) {
          var x = peaks.length > 1 ? (pk / (peaks.length - 1)) * 1000 : 500
          var vv = Math.min(1, Math.abs(num(peaks[pk]) || 0) / maxPeak)
          var y = 32 - vv * 28
          pts.push(x.toFixed(1) + ',' + y.toFixed(1))
        }
        waveChildren.push(h('svg', { key: 'wave', className: 'sense-wave', viewBox: '0 0 1000 64', preserveAspectRatio: 'none', 'aria-hidden': 'true' }, [
          h('polyline', { key: 'pl', points: pts.join(' '), fill: 'none', stroke: '#38bdf8', strokeWidth: 1.6, vectorEffect: 'non-scaling-stroke' }),
        ]))
      } else {
        var auNow = audioStateOf(badgeMeta)
        var waveText = auNow.state === 'timeout' ? '暂无音频轨（侧耳合流超时）' : (auNow.state === 'offline' ? '暂无音频轨（侧耳离线）' : '暂无音频轨')
        waveChildren.push(h('div', { key: 'wempty', className: 'sense-wave-empty' }, [
          h('span', { key: 't' }, waveText),
          auNow.attach ? h('button', { key: 'a', type: 'button', className: 'sense-wave-attach', onClick: function (e) { e.stopPropagation(); doAttachAudio() }, disabled: attachBusy }, attachBusy ? '补合中…' : '点击补合') : null,
        ]))
      }
      var waveBox = h('div', { key: 'wavebox', className: 'sense-wavebox' }, waveChildren)

      function subRow(key, items, cls, labelFn, max) {
        var els = []
        var lim = Math.min(items.length, max || 60)
        for (var i = 0; i < lim; i++) {
          var it = asObj(items[i]); var sp = itemSpan(it)
          if (!sp) continue
          els.push(segBtn(key + i, cls, sp, labelFn(it, i), labelFn(it, i) + ' · ' + fmtShort(sp.t0) + '–' + fmtShort(sp.t1)))
        }
        if (!els.length) return null
        return h('div', { key: key, className: 'sense-tl-sub' }, els)
      }

      var audioChildren = [waveBox]
      var speechRow = subRow('sp', speechTl, 'sense-seg-speech', function (it) { return (it.speaker ? it.speaker + '：' : '') + String(it.text || it.sentence || it.transcript || '语音').slice(0, 18) }, 60)
      if (speechRow) audioChildren.push(speechRow)
      var vadRow = subRow('vd', vadTl, 'sense-seg-vad', function () { return '' }, 120)
      if (vadRow) audioChildren.push(vadRow)
      var acRow = subRow('ac', acoustTl, 'sense-seg-acoustics', function (it) {
        if (it.rms_db !== undefined) return fmtNum(it.rms_db, 1) + ' dB'
        if (it.db !== undefined) return fmtNum(it.db, 1) + ' dB'
        if (it.speech_rate !== undefined) return fmtNum(it.speech_rate, 2) + ' 字/s'
        return String(it.label || it.kind || '声学')
      }, 80)
      if (acRow) audioChildren.push(acRow)
      var spkRow = subRow('sk', speakersTl, 'sense-seg-speaker', function (it) { return String(it.speaker || it.label || it.id || '说话人') }, 80)
      if (spkRow) audioChildren.push(spkRow)

      var evEls = []
      var evInnerWidth = zoom === 'fit'
        ? (tlView.view || 1200)
        : Math.max(640, Math.round((dur || 30) * 12 * Number(zoom)))
      var evDots = visibleEventDots(eventsTl, {
        dur: dur, innerWidth: evInnerWidth,
        viewWidth: tlView.view, scrollLeft: tlView.left,
      })
      evDots.forEach(function (dot) {
        var evt = asObj(eventsTl[dot.index]); var esp = itemSpan(evt)
        if (!esp) return
        var evLabel = String(evt.label || evt.type || evt.name || evt.kind || '事件')
        evEls.push(h('button', {
          key: 'ev' + dot.index, type: 'button', className: 'sense-dot-ev',
          style: { left: pct((esp.t0 + esp.t1) / 2) + '%' },
          title: evLabel + ' · ' + fmtShort(esp.t0) + '–' + fmtShort(esp.t1),
          'data-ev-index': dot.index,
          onClick: function (e) { e.stopPropagation(); selectRange(esp.t0, esp.t1) },
        }))
      })
      if (evEls.length) {
        audioChildren.push(h('div', { key: 'events', className: 'sense-tl-sub sense-tl-events' }, evEls))
      } else {
        audioChildren.push(h('div', { key: 'noevb', className: 'sense-tl-sub' }, [h('span', { key: 'noev', className: 'sense-small sense-muted', style: { left: '6px', top: '2px' } }, '无声音事件')]))
      }

      // 候选高光顶部 6px 专属细轨（只画合并后的候选区间，绝不通栏覆盖下方波形/轨道）
      var hlRailList = hlData && hlData.data ? asArray(hlData.data.highlights) : []
      var hlRailEl = hlRailList.length ? h('div', { key: 'hlrail', className: 'sense-tl-railrow', 'data-hl-rail': 'true' }, [
        h('div', { key: 'l', className: 'sense-tl-label' }, '高光轨'),
        h('div', { key: 'c', className: 'sense-tl-rail', onClick: onLaneClick, title: '候选高光区间（6px 细轨；悬停/选中卡片查看对应区间）' }, hlRailList.map(function (hmR, hi) {
          var denom = dur > 0 ? dur : Math.max(1, num(hmR.t1) || 1)
          var ra = Math.max(0, Math.min(num(hmR.t0) || 0, denom))
          var rb = Math.max(ra + 0.1, Math.min(num(hmR.t1) === null ? ra + 1 : num(hmR.t1), denom))
          var onR = hlHover === hi || hlSelected === hi
          return h('div', {
            key: 'seg' + hi, className: 'sense-hl-railseg' + (onR ? ' is-on' : ''),
            title: '候选高光 ' + (hmR.timeText || '') + ' · 综合 ' + (hmR.scoreText || '—'),
            style: { left: (ra / denom * 100) + '%', width: Math.max(0.5, (rb - ra) / denom * 100) + '%' },
          })
        })),
      ]) : null

      var timelineEl = h('div', { className: 'sense-card', key: 'tl' }, [
        h('div', { key: 'bar', className: 'sense-tl-toolbar' }, [
          h('h3', { key: 't', className: 'sense-h2', style: { margin: 0 } }, '多轨时间轴'),
          h('span', { key: 'z', className: 'sense-small sense-muted' }, '缩放'),
          ['fit', '1', '2', '5', '10'].map(function (z) {
            var on = String(zoom) === (z === 'fit' ? 'fit' : z)
            return h(Btn, { key: 'z' + z, ghost: true, on: on, onClick: function () { setZoom(z) } }, z === 'fit' ? '适应全片' : z + 'x')
          }),
          h('span', { key: 'm', className: 'sense-small sense-muted' }, '时长 ' + fmtClock(dur)),
          tlLoading ? h('span', { key: 'ld', className: 'sense-chip is-audio' }, '时间轴读取中…') : null,
          h('span', { key: 'spacer', style: { marginLeft: 'auto' } }),
          h(Btn, { key: 'hlt', ghost: true, on: toolsOpen && toolsTab === 'highlights', onClick: function () { openToolTab('highlights') }, title: '候选高光：preset 三档 · 生成候选高光 · 导出 EDL/SRT/MD', 'aria-label': '切换候选高光抽屉' }, '✨ 候选高光'),
          h(Btn, { key: 'notes-t', ghost: true, on: toolsOpen && toolsTab === 'notes', onClick: function () { openToolTab('notes') }, title: '抽取式纪要：POST /api/sense/notes（抽取式 · 非生成式总结）', 'aria-label': '切换抽取式纪要抽屉' }, '📋 抽取式纪要'),
          h(Btn, { key: 'brief', ghost: true, on: toolsOpen && toolsTab === 'brief', onClick: function () { openToolTab('brief') }, title: '画面变化简述稿：shots + OCR + objects + 声音事件（+ 可选 deep_look）', 'aria-label': '切换画面变化简述稿抽屉' }, '📝 简述稿'),
          h(Btn, { key: 'micro', ghost: true, on: toolsOpen && toolsTab === 'micro', onClick: function () { openToolTab('micro') }, title: '局部 ≤15 秒 · 高帧率 ROI 解帧 · 10ms 声学 · 光流投影（按需展开）', 'aria-label': '切换显微探针抽屉' }, '🔬 显微探针'),
        ]),
        tlErr ? h(ErrBox, { msg: '时间轴读取失败：' + shortError(tlErr) + '（播放器与窗口证据仍可用）', onRetry: function () { setTlReload(function (x) { return x + 1 }) } }) : null,
        h('div', { key: 'scroll', className: 'sense-tl-scroll', ref: tlScrollRef, onScroll: function () { syncTlView() } }, [
          h('div', { key: 'inner', className: 'sense-tl-inner', style: { width: laneMinWidth } }, [
            hlRailEl,
            laneRow('时间码', 'ruler', tickEls, 'sense-tl-ruler'),
            laneRow('视觉胶片', 'kf', kfEls, 'sense-tl-kf'),
            laneRow('OCR 文字', 'ocr', ocrEls, 'sense-tl-ocr'),
            laneRow('物体轨迹', 'obj', objLaneChildren, 'sense-tl-obj'),
            laneRow('听觉波形', 'audio', audioChildren, 'sense-tl-audio' + (audioCompact ? ' is-compact' : '')),
          ]),
        ]),
        h('div', { key: 'legend', className: 'sense-row sense-small sense-muted', style: { marginTop: '6px' } },
          '点关键帧 / OCR 块 / 物体条 / 事件点 / 刻度 → 跳帧并高亮窗口；白线是播放头，绿色区间是当前窗口。'),
        h('div', { key: 'help', className: 'sense-small sense-muted', style: { marginTop: '2px' } },
          '波形：' + (waveAvailable ? peaks.length + ' 点' : '无波形数据') + ' · 抖动 / 对齐：' + alignmentChip(tl && tl.alignment_check).text),
      ])

      // ---- 显微探针（默认收起，按需抽屉；DOM/逻辑保持原样） ----
      var microView = micro.data ? microProbeView(micro.data) : null
      var micA = num(microT0)
      var micB = num(microT1)
      var microOver = micA !== null && micB !== null && (micB - micA > 15)
      var microBadRange = (micA !== null && micB !== null && micB <= micA) || (micA !== null && micA < 0)
      var microCanRun = !!selectedId && mediaList.length > 0
      var microHint = !microCanRun
        ? '先选择素材'
        : (micro.busy ? '探针运行中…' : (microOver ? '窗口 ≤15 秒' : (microBadRange ? (micA !== null && micA < 0 ? 't0 不能为负' : 't1 必须 > t0') : '窗口 ≤15 秒；只给轨迹 / 声学量，不输出识字结论')))
      var microCard = h('div', { className: 'sense-card', key: 'micro', id: 'sense-micro' }, [
        h('div', { key: 'mh', className: 'sense-row sense-row-sp' }, [
          h('h3', { key: 't', className: 'sense-h2', style: { margin: 0 } }, '显微探针'),
          h('span', { key: 'e', className: 'sense-chip is-muted' }, '局部高帧率 ROI 解帧 · 10ms 高频声学 · 亚像素光流 · 刚体投影 · 0 新模型权重'),
        ]),
        h('div', { key: 'ctl', className: 'sense-micro-row' }, [
          h('label', { key: 't0', className: 'sense-micro-field' }, [
            h('span', { key: 'l' }, 't0 (s)'),
            h('input', {
              key: 'i', type: 'number', min: '0', step: '0.01', className: 'sense-input sense-input-num',
              value: microT0, disabled: micro.busy, 'aria-label': '显微探针窗口起点 t0',
              onChange: function (e) { setMicroT0(e.target.value) },
            }),
          ]),
          h('label', { key: 't1', className: 'sense-micro-field' }, [
            h('span', { key: 'l' }, 't1 (s)'),
            h('input', {
              key: 'i', type: 'number', min: '0', step: '0.01', className: 'sense-input sense-input-num',
              value: microT1, disabled: micro.busy, 'aria-label': '显微探针窗口终点 t1',
              onChange: function (e) { setMicroT1(e.target.value) },
            }),
          ]),
          h('label', { key: 'fps', className: 'sense-micro-field' }, [
            h('span', { key: 'l' }, 'fps'),
            h('select', {
              key: 's', className: 'sense-select', value: microFps, disabled: micro.busy,
              'aria-label': '显微探针帧率 fps', onChange: function (e) { setMicroFps(e.target.value) },
            }, ['15', '30', '60'].map(function (f) { return h('option', { key: f, value: f }, f) })),
          ]),
          h(Btn, { key: 'run', white: true, onClick: doMicroProbe, disabled: micro.busy || !microCanRun || microOver || microBadRange }, micro.busy ? '探针运行中…' : '运行显微探针'),
          h('span', { key: 'hint', className: 'sense-small' + (microOver || microBadRange ? '' : ' sense-muted'), style: microOver || microBadRange ? { color: 'var(--s-warn)' } : undefined }, microHint),
        ]),
        h('div', { key: 'liprow', className: 'sense-micro-row' }, [
          h('label', { key: 'lip', className: 'sense-micro-field sense-small' }, [
            h('input', {
              key: 'c', type: 'checkbox', checked: microLip, disabled: micro.busy,
              'aria-label': '唇动量测（可选，不识字）',
              onChange: function (e) { setMicroLip(!!e.target.checked) },
            }),
            h('span', { key: 'l' }, '唇动量测（可选，不识字）'),
          ]),
          h('input', {
            key: 'liproi', type: 'text', className: 'sense-input sense-input-num',
            value: microLipRoi, disabled: micro.busy,
            placeholder: 'lip_roi（可选）x,y,w,h（全帧坐标；留空自动找脸）',
            'aria-label': 'lip_roi',
            onChange: function (e) { setMicroLipRoi(e.target.value) },
          }),
        ]),
        micro.err ? h(ErrBox, { key: 'err', msg: '显微探针失败：' + (micro.code && micro.err.indexOf(micro.code) !== 0 ? micro.code + '：' : '') + micro.err }) : null,
        microView ? h('div', { key: 'res', className: 'sense-micro-res' }, [
          h('div', { key: 'sum', className: 'sense-kvline' },
            'probe_id：' + (microView.probe_id || '—') + ' · 窗口 [' + fmtNum(microView.t0, 3) + 's, ' + fmtNum(microView.t1, 3) + 's] · fps ' + (microView.fps !== null ? microView.fps : '—')
            + ' · 轨迹 ' + (microView.trackCount !== null ? microView.trackCount : '—') + ' 条 · 有效点 ' + (microView.validPoints !== null ? microView.validPoints : '—')
            + ' · onset ' + (microView.onsets !== null ? microView.onsets : '—') + ' / active ' + (microView.active !== null ? microView.active : '—')),
          h('div', { key: 'al', className: 'sense-small sense-muted' }, '对齐：' + microView.alignText),
          microView.lip ? h('div', { key: 'lip', className: 'sense-small sense-muted', 'data-sense-probe-lip': 'true' },
            microView.lip.ok
              ? ('唇动量测：' + (microView.lip.alignment || 'uncertain') + ' · 嘴动 ' + microView.lip.mouth_s +
                ' · 有声 ' + microView.lip.audio_s + ' · 同拍 ' + microView.lip.overlap_s +
                ' · 嘴动无声 ' + microView.lip.mouth_without_s + ' · 有声嘴静 ' + microView.lip.audio_without_s +
                ' · 置信 ' + (microView.lip.confidence || '—') + '（量测线索，不识字、不做转写）')
              : ('唇动量测：未完成' + (microView.lip.error ? '（' + microView.lip.error + '）' : '') + ' — 量测线索，不识字、不做转写')) : null,
          h('div', { key: 'ev', className: 'sense-small sense-muted' }, '证据：' + microView.evidenceKind + '（投影 ' + microView.projectionKind + '）'),
          microView.warnings.length ? h('div', { key: 'w', className: 'sense-small', style: { color: 'var(--s-warn)' } }, 'warnings（' + microView.warnings.length + '）：' + microView.warnings.join('；')) : null,
          microView.artifacts.map(function (a, i) {
            if (!a.url) return h('div', { key: 'a' + i, className: 'sense-small sense-muted' }, a.name + '：无可用 URL')
            return h('div', { key: 'a' + i, className: 'sense-micro-art' }, [
              h('div', { key: 'cap', className: 'sense-small sense-muted' }, a.name + (a.kind ? '（' + a.kind + '）' : '') + ' · 白底黑轨迹 · 几何投影 · evidence_kind=measured/derived_geometry'),
              h('img', {
                key: 'img', className: 'sense-micro-img', src: a.url, alt: a.name || 'micro probe artifact', title: '点击放大',
                onClick: function () { setMicroZoom(a.url) },
              }),
            ])
          }),
        ]) : null,
      ])

      var microZoomEl = microZoom
        ? h('div', { key: 'zoom', className: 'sense-micro-zoom', title: '点击关闭', onClick: function () { setMicroZoom('') } }, [
          h('img', { key: 'zimg', src: microZoom, alt: '显微探针投影放大' }),
        ])
        : null

      // ---- 候选高光（分析工具区 · 候选高光页签；preset 三档 / 卡片列表 / 导出 EDL·SRT·MD） ----
      var hlView = hlData.data
      var hlHasResults = !!(hlView && hlView.highlights.length)
      var hlExportBtns = ['edl', 'srt', 'md'].map(function (f) {
        return h(Btn, { key: 'x' + f, ghost: true, onClick: function () { exportHighlights(f) }, disabled: !selectedId || !hlHasResults, title: hlHasResults ? ('导出高光 .' + f + '（GET .../highlights/export?format=' + f + '）') : '没有高光结果可导出', 'aria-label': '导出高光 ' + f.toUpperCase() }, f.toUpperCase())
      })
      var hlCard = h('div', { className: 'sense-card', key: 'hl', id: 'sense-highlights', role: 'region', 'aria-label': '候选高光' }, [
        h('div', { key: 'h', className: 'sense-row sense-row-sp' }, [
          h('h3', { key: 't', className: 'sense-h2', style: { margin: 0 } }, '候选高光'),
          h('span', { key: 's', className: 'sense-small sense-muted' }, 'derived_score · 0–100 相对分，不是事实结论'),
        ]),
        h('div', { key: 'ctl', className: 'sense-row', style: { marginTop: '8px', flexWrap: 'wrap' } }, [
          h('span', { key: 'l', className: 'sense-small sense-muted' }, '预设'),
          h('div', { key: 'seg', className: 'sense-segctl', role: 'group', 'aria-label': '高光预设' }, [
            { id: 'general', label: '综合' }, { id: 'speech', label: '语音' }, { id: 'action', label: '动作' },
          ].map(function (p) {
            return h('button', { key: p.id, type: 'button', className: 'sense-segbtn', 'aria-pressed': hlPreset === p.id ? 'true' : 'false', onClick: function () { setHlPreset(p.id) } }, p.label)
          })),
          h(Btn, { key: 'go', white: true, onClick: findHighlights, disabled: hlData.busy || !selectedId, 'aria-label': '生成候选高光' }, hlData.busy ? '寻找中…' : '生成候选高光'),
          h('span', { key: 'ex', className: 'sense-small sense-muted' }, '导出'),
        ].concat(hlExportBtns)),
        hlData.err ? h('div', { key: 'e', style: { marginTop: '6px' } }, h(ErrBox, { msg: '找高光失败：' + apiErrText(hlData.code, hlData.err), onRetry: findHighlights })) : null,
        hlView
          ? (hlView.highlights.length
            ? h('div', { key: 'list', className: 'sense-stack', style: { gap: '6px', marginTop: '8px' } }, hlView.highlights.map(function (c, i) {
                var selNow = hlSelected === i
                var hovNow = hlHover === i
                return h('button', {
                  key: 'c' + i, type: 'button',
                  className: 'sense-hl-card' + (selNow ? ' is-selected' : '') + (hovNow ? ' is-hover' : ''),
                  'data-clip-id': c.clipId || undefined, 'data-hl-active': (selNow || hovNow) ? 'true' : 'false',
                  'aria-pressed': selNow ? 'true' : 'false',
                  title: '跳到 ' + c.timeText + ' 播放；悬停/选中在时间轴对应区间显示极淡高亮',
                  'aria-label': '跳到候选高光 ' + c.timeText,
                  onClick: function () { setHlSelected(i); selectRange(c.t0, c.t1) },
                  onMouseEnter: function () { setHlHover(i) },
                  onMouseLeave: function () { setHlHover(function (x) { return x === i ? null : x }) },
                  onFocus: function () { setHlHover(i) },
                  onBlur: function () { setHlHover(function (x) { return x === i ? null : x }) },
                }, [
                  h('div', { key: 'top', className: 'sense-row', style: { flexWrap: 'wrap' } }, [
                    h('span', { key: 't', className: 'sense-hl-t' }, '▶ ' + c.timeText),
                    h('span', { key: 'sc', className: 'sense-chip is-warn' }, '综合 ' + c.scoreText),
                    c.clipId ? h('span', { key: 'id', className: 'sense-lib-id' }, c.clipId) : null,
                    c.keyframeT !== null ? h('span', { key: 'kf', className: 'sense-small sense-muted' }, '关键帧 ' + c.keyframeText) : null,
                  ]),
                  c.previewText ? h('div', { key: 'pv', className: 'sense-hl-preview' }, '「' + c.previewText + '」') : null,
                  c.reasons.length ? h('div', { key: 'rs', className: 'sense-hl-reason' }, c.reasons.join(' · ')) : null,
                  h('div', { key: 'ek', className: 'sense-small sense-muted' }, c.evidenceKind),
                ])
              }))
            : h('div', { key: 'empty', className: 'sense-small sense-muted', style: { marginTop: '8px' } }, '没有找到明显的高光候选（可以换一个预设或素材再试）'))
          : (hlData.busy
            ? h('div', { key: 'ld', className: 'sense-small sense-muted', style: { marginTop: '8px' } }, '本地规则打分中（不调用重模型）…')
            : h('div', { key: 'hint', className: 'sense-small sense-muted', style: { marginTop: '8px' } }, '选一个预设（综合 / 语音 / 动作），点「生成候选高光」。候选只是 derived_score 的剪辑建议，不是事实结论。')),
        hlView && hlView.cutPoints.length ? h('div', { key: 'cuthead', className: 'sense-hl-subhead' }, '剪辑点（前 ' + Math.min(hlView.cutPoints.length, hlView.cutLimit) + ' / ' + hlView.cutPoints.length + ' · 带 kind）') : null,
        hlView && hlView.cutPoints.length ? h('div', { key: 'cutlist' }, hlView.cutsShown.map(function (c, i) {
          return h('div', { key: 'cut' + i, className: 'sense-hl-row' }, [
            h('button', { key: 'b', type: 'button', className: 'sense-evbtn', onClick: function () { seekTo(c.t) }, 'aria-label': '跳到剪辑点 ' + c.timeText }, '▶ ' + c.timeText),
            h('span', { key: 'k', className: 'sense-chip is-muted' }, c.kind),
            h('span', { key: 'sc', className: 'sense-small sense-muted' }, '置信 ' + c.confidenceText),
            c.reason ? h('span', { key: 'r', className: 'sense-hl-reason' }, c.reason) : null,
          ])
        })) : (hlView ? h('div', { key: 'nocut', className: 'sense-small sense-muted', style: { marginTop: '6px' } }, '没有找到明显的剪辑点') : null),
        hlView && hlView.notes.length ? h('div', { key: 'nt', className: 'sense-small sense-muted', style: { marginTop: '6px' } }, hlView.notes.join('；')) : null,
        h('details', { key: 'algo', className: 'sense-details', style: { marginTop: '8px' } }, [
          h('summary', { key: 's' }, '算法与边界 ▾'),
          h('div', { key: 't', className: 'sense-small sense-muted', style: { marginTop: '4px', lineHeight: 1.6 } }, '高光分数为 0–100 相对分（derived_score）：由画面运动、声音能量、语音密度与镜头/声音起点等规则派生，不是事实结论；预设只是权重差异（综合均衡 / 语音偏口播密度 / 动作偏画面与声音变化）。重叠度 > 70% 的候选由后端与前端各做一次合并（取并集区间 union，分数较高者的分数与预览优先，理由合并），仍建议人工回看。导出 EDL / SRT / MD 只是剪辑辅助，不替代人工审看。'),
        ]),
      ])

      // ---- 抽取式纪要（POST /api/sense/notes；非生成式总结）：唯一标题（不再套内层重复标题） ----
      var notesViewData = notesData.data
      var notesCard = h(NotesCard, {
        key: 'notes', id: 'sense-notes', kind: 'evidence',
        view: notesHasContent(notesViewData) ? notesViewData : notesView({}),
        title: '抽取式纪要',
        action: h(Btn, { key: 'go', ghost: true, onClick: fetchNotes, disabled: notesData.busy || !selectedId, 'aria-label': '生成抽取式纪要' }, notesData.busy ? '抽取中…' : '生成抽取式纪要'),
        hint: '抽取式纪要 · 非生成式总结（points 时间码 + 原文要点 / keywords / event_labels）；只在本机抽取，不调用生成模型。',
        busy: notesData.busy,
        errorEl: notesData.err ? h('div', { key: 'e', style: { marginTop: '6px' } }, h(ErrBox, { msg: '纪要抽取失败：' + apiErrText(notesData.code, notesData.err), onRetry: fetchNotes })) : null,
        emptyHint: notesData.busy ? '' : (notesViewData ? '没有抽取到要点（该素材可能没有可用的口播 / 画面文字）。' : '还没有纪要：点「生成抽取式纪要」在本机抽取要点 / 关键词 / 事件标签。'),
      })

      // ---- 画面变化简述稿（shots + OCR + objects + 声音事件 + 可选 deep_look，标注来源） ----
      var briefEntries = changeSummaryEntries({ visual: visual, audio: audio }, { includeDeep: includeDeepBrief, deep: { t0: hl.t0, t1: hl.t1, text: deep.text } })
      var briefTextVal = changeSummaryText(briefEntries, { mediaId: selectedId })
      var briefVttVal = changeSummaryVtt(briefEntries)
      var briefCard = h('div', { className: 'sense-card', key: 'brief', id: 'sense-change-brief', role: 'region', 'aria-label': '画面变化简述稿抽屉' }, [
        h('div', { key: 'h', className: 'sense-row sense-row-sp' }, [
          h('h3', { key: 't', className: 'sense-h2', style: { margin: 0 } }, '画面变化简述稿'),
          h('span', { key: 's', className: 'sense-small sense-muted' }, '本机抽取 · 非生成式总结 · 来源：shots / OCR / objects / audio.events'),
        ]),
        h('div', { key: 'row', className: 'sense-row', style: { marginTop: '6px', flexWrap: 'wrap' } }, [
          h('label', { key: 'deep', className: 'sense-small sense-muted' }, [
            h('input', { key: 'c', type: 'checkbox', checked: includeDeepBrief, onChange: function (e) { setIncludeDeepBrief(!!e.target.checked) }, 'aria-label': '并入当前窗深看（模型推断，标注来源）' }),
            ' 并入当前窗深看（模型推断 · low，标注来源）',
          ]),
          h(Btn, { key: 'copy', ghost: true, onClick: function () { copyText(briefTextVal).then(function () { setBriefNote('已复制画面变化简述稿'); if (briefTimer.current) clearTimeout(briefTimer.current); briefTimer.current = setTimeout(function () { setBriefNote('') }, 2500) }, function () { setBriefNote('复制失败：请手动选中文本') }) }, disabled: !briefEntries.length, 'aria-label': '复制画面变化简述稿' }, '复制简述稿'),
          h(Btn, { key: 'txt', ghost: true, onClick: function () { triggerDownloadText('change-brief-' + String(selectedId) + '.txt', briefTextVal, 'text/plain;charset=utf-8') }, disabled: !briefEntries.length, 'aria-label': '导出画面变化简述稿 TXT' }, '导出 .txt'),
          h(Btn, { key: 'vtt', ghost: true, onClick: function () { triggerDownloadText('change-brief-' + String(selectedId) + '.vtt', briefVttVal, 'text/vtt;charset=utf-8') }, disabled: !briefEntries.length, 'aria-label': '导出画面变化简述稿 VTT（带声音事件描述）' }, '导出 .vtt（带声音事件）'),
          briefNote ? h('span', { key: 'n', className: 'sense-small sense-muted' }, briefNote) : null,
        ]),
        h('div', { key: 'list', className: 'sense-stack', style: { gap: '0', marginTop: '6px' } }, briefEntries.length ? briefEntries.map(function (e, i) {
          return h('div', { key: 'b' + i, className: 'sense-hl-row', title: e.source || '' }, [
            h('button', { key: 't', type: 'button', className: 'sense-evbtn', onClick: function () { selectRange(e.t0, e.t1) }, 'aria-label': '跳到 ' + fmtClockShort(e.t0) }, '▶ ' + fmtClockShort(e.t0) + '–' + fmtClockShort(e.t1)),
            h('span', { key: 'x', className: 'sense-hl-reason', style: { color: 'var(--s-text)' } }, e.text),
          ])
        }) : h('div', { key: 'empty', className: 'sense-small sense-muted' }, '该素材时间轴没有 shots / OCR / objects / 声音事件可拼（或时间轴未载入）。')),
        briefGentleHint(briefEntries) ? h('div', { key: 'gentle', className: 'sense-small sense-muted', style: { marginTop: '4px' } }, briefGentleHint(briefEntries)) : null,
        h('div', { key: 'bound', className: 'sense-small sense-muted', style: { marginTop: '6px' } }, '边界：本地辅助工具，不替代专业人工速记、医疗级听觉/视觉辅具或紧急安全预警设备。deep_look 若并入，标注 model_inference · low 置信，不是事实结论。'),
      ])

      // ---- 唯一「分析工具区」抽屉：4 切页（候选高光 | 抽取式纪要 | 画面简述稿 | 显微探针），默认收起 ----
      var toolBodyEl = toolsTab === 'notes' ? notesCard : (toolsTab === 'brief' ? briefCard : (toolsTab === 'micro' ? microCard : hlCard))
      var toolsEl = toolsOpen ? h('section', { key: 'tools', className: 'sense-tools', 'data-tools-area': 'true', 'aria-label': '分析工具区' }, [
        h('div', { key: 'bar', className: 'sense-tools-bar', role: 'tablist', 'aria-label': '分析工具区页签', onKeyDown: onToolTabsKeyDown }, [
          h('span', { key: 't', className: 'sense-h2 sense-tools-title' }, '分析工具区'),
        ].concat(ANALYSIS_TOOL_TABS.map(function (t) {
          var onT = toolsTab === t.id
          return h('button', {
            key: 'tab-' + t.id, type: 'button', role: 'tab', className: 'sense-tool-tab' + (onT ? ' is-on' : ''),
            'data-tool-tab': t.id, 'aria-selected': onT ? 'true' : 'false', 'aria-label': '分析工具区：' + t.label,
            tabIndex: onT ? 0 : -1,
            onClick: function () { setToolsTab(t.id) },
          }, t.label)
        })).concat([
          h('span', { key: 'sp', style: { marginLeft: 'auto' } }),
          h(Btn, { key: 'close', ghost: true, onClick: function () { setToolsOpen(false) }, 'aria-label': '收起分析工具区' }, '收起 ▴'),
        ])),
        h('div', { key: 'body', className: 'sense-tools-body', role: 'tabpanel', 'aria-label': '分析工具区：' + analysisToolLabel(toolsTab) }, [toolBodyEl]),
      ]) : null

      var topGrid = h('div', { className: 'sense-ev-grid', key: 'grid' }, [videoEl, evidenceCard])
      return h('div', { className: 'sense-stack' }, [headRow, topGrid, timelineEl, toolsEl, microZoomEl])
    }

    function metaOfMedia(m) {
      var mm = asObj(m)
      return {
        alignment_check: mm.alignment_check,
        audio_track: mm.audio_track,
        objects_status: mm.objects_status,
        quality: mm.quality,
        objects_count: mm.objects_count,
        warnings: asArray(mm.warnings),
      }
    }

    // =======================================================================
    // 页 3：见微推理台
    // =======================================================================

    var TEMPLATES = [
      { id: 'T1', label: 'T1 摘要', q: '按时间线讲讲这段视频里发生了什么（只列可观测线索）。' },
      { id: 'T4', label: 'T4 冲突定位', q: '有没有争吵、打断或突然沉默？在哪几秒？' },
      { id: 'T5', label: 'T5 音画一致', q: '字幕和画面里说的/做的是否对得上？' },
      { id: 'T6', label: 'T6 因果假设', q: '这段里有哪些候选因果线索？请给出替代解释，不要下绝对结论。' },
      { id: 'T7', label: 'T7 自定义', q: '' },
    ]

    function ReasonPage(props) {
      var st1 = useState('T1'); var tpl = st1[0]; var setTpl = st1[1]
      var st2 = useState(TEMPLATES[0].q); var question = st2[0]; var setQuestion = st2[1]
      var st3 = useState('all'); var rangeMode = st3[0]; var setRangeMode = st3[1]
      var st4 = useState(''); var t0Text = st4[0]; var setT0Text = st4[1]
      var st5 = useState(''); var t1Text = st5[0]; var setT1Text = st5[1]
      var st6 = useState(false); var busy = st6[0]; var setBusy = st6[1]
      var st7 = useState(null); var judgeResp = st7[0]; var setJudgeResp = st7[1]
      var st8 = useState(null); var relResp = st8[0]; var setRelResp = st8[1]
      var st9 = useState(null); var judgeErr = st9[0]; var setJudgeErr = st9[1]
      var st10 = useState(null); var relErr = st10[0]; var setRelErr = st10[1]
      var st11 = useState(null); var selected = st11[0]; var setSelected = st11[1]
      var st12 = useState(1); var relPage = st12[0]; var setRelPage = st12[1]
      var st13 = useState(false); var relBusy = st13[0]; var setRelBusy = st13[1]
      var st14 = useState(null); var rSections = st14[0]; var setRSections = st14[1]
      var st15 = useState('0'); var l1Pick = st15[0]; var setL1Pick = st15[1]
      // VLM 复核（独立分区；model_inference · low 置信；不写入原判断卡的已复核印章）
      var st16 = useState({ busy: false, err: '', code: '', data: null }); var rvState = st16[0]; var setRvState = st16[1]
      // claims 折叠：默认只展示前 CLAIMS_COLLAPSED_COUNT 条（4），「展开全部（N 条）」展开
      var st17 = useState(false); var claimsExpanded = st17[0]; var setClaimsExpanded = st17[1]

      var seq = useRef(0)
      var rvSeq = useRef(0)
      var mediaList = asArray(props.mediaList)
      var selectedId = props.selectedId || ''

      // 按 L1 章节段选范围（后端 outline 未就绪 / 404 → 隐藏该入口）
      useEffect(function () {
        var alive = true
        setRSections(null)
        if (!selectedId) return function () { alive = false }
        api('/api/sense/outline/' + encodeURIComponent(selectedId)).then(function (d) {
          if (!alive) return
          var secs = outlineSections(d)
          setRSections(secs.length ? secs : null)
        }).catch(function () {
          if (alive) setRSections(null)
        })
        return function () { alive = false }
      }, [selectedId])

      // 切换素材 → 清空上一张卡的 VLM 复核结果（防止张冠李戴）
      useEffect(function () {
        rvSeq.current += 1
        setRvState({ busy: false, err: '', code: '', data: null })
        setClaimsExpanded(false)
      }, [selectedId])

      // VLM 复核：POST /api/sense/judge/review {id, judgment_id?, question?, template?, max_frames?}
      function doReview() {
        if (rvState.busy) return
        if (!selectedId) { setRvState({ busy: false, err: '先选择已分析素材', code: 'ERR_NO_MEDIA', data: null }); return }
        var body = { id: selectedId }
        var jid = judgmentIdOf(judgeResp)
        if (jid) body.judgment_id = jid
        var q = String(question || '').trim()
        if (q) body.question = q
        if (tpl) body.template = tpl
        var mine = ++rvSeq.current
        setRvState({ busy: true, err: '', code: '', data: null })
        api('/api/sense/judge/review', { method: 'POST', body: body }).then(function (d) {
          if (mine !== rvSeq.current) return
          setRvState({ busy: false, err: '', code: '', data: reviewView(d) })
        }).catch(function (e) {
          if (mine !== rvSeq.current) return
          setRvState({ busy: false, err: shortError((e && e.message) || e), code: String((e && e.code) || ''), data: null })
        })
      }

      function pickTemplate(t) {
        setTpl(t.id)
        if (t.id === 'T7') { setQuestion('') } else { setQuestion(t.q) }
      }

      function jumpTo(t, a0, a1) {
        var a = num(a0)
        if (a === null) a = num(t)
        if (a === null) return
        var b = num(a1)
        if (b === null || b <= a) b = a + 5
        var tt = num(t) !== null ? num(t) : a
        if (props.onJump) props.onJump({ mediaId: selectedId, t0: a, t1: b, t: tt, seq: Date.now() + Math.random() })
      }

      function rangeBounds() {
        if (rangeMode === 'custom') {
          var a = num(t0Text); var b = num(t1Text)
          if (a === null || b === null) return null
          return { t0: a, t1: b }
        }
        if (rangeMode === 'l1' && rSections && rSections.length) {
          var idx = Number(l1Pick)
          if (!isFinite(idx) || !rSections[idx]) idx = 0
          return { t0: rSections[idx].t0, t1: rSections[idx].t1 }
        }
        return null
      }

      function relationsBody() {
        var body = { id: selectedId }
        var rg = rangeBounds()
        if (rg && rg.t1 >= rg.t0) { body.t0 = rg.t0; body.t1 = rg.t1 }
        return body
      }

      function extractRelations() {
        if (relBusy) return
        if (!selectedId) { setRelErr('先选择已分析素材'); return }
        setRelBusy(true); setRelErr(null); setSelected(null); setRelPage(1)
        api('/api/sense/relations', { method: 'POST', body: relationsBody() }).then(function (d) {
          setRelResp(d)
        }).catch(function (e) {
          setRelResp(null)
          setRelErr('提取事件与候选关系失败：' + shortError((e && e.message) || e))
        }).then(function () { setRelBusy(false) })
      }

      function generate() {
        if (busy) return
        if (!selectedId) { setJudgeErr('先选择已分析素材（没有素材就去后台设置跑一次离线精析）。'); return }
        var q = String(question || '').trim()
        if (!q) { setJudgeErr('先输入问题（或在 T1–T6 里选一个模板）。'); return }
        var body = { id: selectedId, question: q, template: tpl }
        if (rangeMode === 'custom' || rangeMode === 'l1') {
          var rg = rangeBounds()
          if (!rg) { setJudgeErr(rangeMode === 'custom' ? '范围填数字（秒），或选「全片」。' : '先选一个 L1 章节段。'); return }
          if (rg.t1 < rg.t0) { setJudgeErr('范围不对：t1 必须 ≥ t0。'); return }
          body.t0 = rg.t0; body.t1 = rg.t1
        }
        var mine = ++seq.current
        setBusy(true); setJudgeErr(null); setRelErr(null); setSelected(null)
        rvSeq.current += 1
        setRvState({ busy: false, err: '', code: '', data: null })
        setClaimsExpanded(false)
        var relBody = relationsBody()
        var p1 = api('/api/sense/judge', { method: 'POST', body: body }).then(function (d) {
          if (mine === seq.current) { setJudgeResp(d) }
        }, function (e) {
          if (mine === seq.current) { setJudgeResp(null); setJudgeErr('生成判断卡失败：' + shortError((e && e.message) || e)) }
        })
        var p2 = api('/api/sense/relations', { method: 'POST', body: relBody }).then(function (d) {
          if (mine === seq.current) { setRelResp(d); setRelPage(1) }
        }, function (e) {
          if (mine === seq.current) { setRelResp(null); setRelErr('读取事件图失败：' + shortError((e && e.message) || e)) }
        })
        Promise.all([p1, p2]).then(function () { if (mine === seq.current) setBusy(false) })
      }

      var selectedMedia = null
      for (var mi = 0; mi < mediaList.length; mi++) {
        var mm = asObj(mediaList[mi])
        if (String(mm.id || mm.media_id) === String(selectedId)) { selectedMedia = mm; break }
      }

      // ---- 左侧：提问 + 因果图 ----
      var askCard = h('div', { className: 'sense-card', key: 'ask' }, [
        h('div', { key: 'tpl', className: 'sense-row' }, [h('span', { key: 'l', className: 'sense-small sense-muted' }, '提问模板')].concat(TEMPLATES.map(function (t) {
          return h('button', { key: t.id, type: 'button', className: 'sense-tpl', 'data-on': tpl === t.id ? 'true' : 'false', onClick: function () { pickTemplate(t) } }, t.label)
        }))),
        h('div', { key: 'q', className: 'sense-row', style: { marginTop: '8px' } }, [
          h('input', {
            key: 'in', className: 'sense-input sense-input-grow', type: 'text',
            placeholder: '输入问题（T7 自定义时可自由写）', value: question,
            onChange: function (e) { setQuestion(e.target.value) },
            onKeyDown: function (e) { if (e.key === 'Enter') generate() },
          }),
        ]),
        h('div', { key: 'row2', className: 'sense-row', style: { marginTop: '8px' } }, [
          h('span', { key: 'l', className: 'sense-small sense-muted' }, '素材'),
          h('select', { key: 'sel', className: 'sense-select', value: selectedId, onChange: function (e) { props.setSelectedId(e.target.value) }, disabled: !mediaList.length },
            mediaList.length ? mediaList.map(function (m, i) {
              var mmm = asObj(m); var id = String(mmm.id || mmm.media_id || ('m' + i))
              return h('option', { key: id, value: id }, String(mmm.title || id) + ' · ' + fmtShort(mmm.duration_s))
            }) : [h('option', { key: 'n', value: '' }, '还没有已分析素材')]),
          h('span', { key: 'l2', className: 'sense-small sense-muted' }, '范围'),
          h(Btn, { key: 'all', ghost: true, on: rangeMode === 'all', onClick: function () { setRangeMode('all') } }, '全片'),
          h(Btn, { key: 'cus', ghost: true, on: rangeMode === 'custom', onClick: function () { setRangeMode('custom') } }, '手输 t0/t1'),
          rSections ? h(Btn, { key: 'l1r', ghost: true, on: rangeMode === 'l1', onClick: function () { setRangeMode('l1') } }, '按 L1 章节段选') : null,
          rangeMode === 'l1' && rSections ? h('select', {
            key: 'l1sel', className: 'sense-select', value: String(l1Pick), 'aria-label': 'L1 章节段选',
            onChange: function (e) { setL1Pick(e.target.value) },
          }, rSections.map(function (s, i) {
            return h('option', { key: 's' + i, value: String(i) }, fmtShort(s.t0) + '–' + fmtShort(s.t1) + (s.text ? ' · ' + s.text : ''))
          })) : null,
          rangeMode === 'custom' ? h('input', { key: 'a', className: 'sense-input sense-input-num', type: 'number', step: '0.1', min: '0', placeholder: 't0 秒', value: t0Text, onChange: function (e) { setT0Text(e.target.value) } }) : null,
          rangeMode === 'custom' ? h('input', { key: 'b', className: 'sense-input sense-input-num', type: 'number', step: '0.1', min: '0', placeholder: 't1 秒', value: t1Text, onChange: function (e) { setT1Text(e.target.value) } }) : null,
          h(Btn, { key: 'go', white: true, onClick: generate, disabled: busy }, busy ? '生成中…' : '生成判断卡'),
        ]),
        judgeErr ? h('div', { key: 'je', style: { marginTop: '6px' } }, h(ErrBox, { msg: judgeErr })) : null,
      ])

      // ---- 因果图几何 ----
      var W = 960, H = 336, ML = 64, MR = 26
      var lanesY = { audio: 84, visual: 174, text: 264 }
      var events = asArray(asObj(relResp).events)
      var relObj = asObj(asObj(relResp).relations)
      var links = asArray(relObj.links)
      var REL_PAGE_SIZE = 20
      var relTotalPages = Math.max(1, Math.ceil(links.length / REL_PAGE_SIZE))
      var curRelPage = Math.min(Math.max(1, num(relPage) || 1), relTotalPages)
      var pageStart = (curRelPage - 1) * REL_PAGE_SIZE
      var pageLinks = links.slice(pageStart, pageStart + REL_PAGE_SIZE)
      var rwin = asObj(asObj(relResp).window)
      var tMin = num(rwin.t0); var tMax = num(rwin.t1)
      if (tMin === null || tMax === null || tMax <= tMin) {
        var cwin = asArray(asObj(asObj(judgeResp).card).window)
        if (cwin.length === 2) { tMin = num(cwin[0]); tMax = num(cwin[1]) }
      }
      if (tMin === null || tMax === null || tMax <= tMin) {
        var maxEnd = 0
        for (var ex = 0; ex < events.length; ex++) {
          var esp = itemSpan(events[ex]); if (esp && esp.t1 > maxEnd) maxEnd = esp.t1
        }
        tMin = 0; tMax = maxEnd > 0 ? maxEnd : (num(selectedMedia && selectedMedia.duration_s) || 10)
      }
      if (tMax <= tMin) tMax = tMin + 1
      function xOf(t) { return ML + clamp((num(t) === null ? tMin : num(t)) - tMin, 0, tMax - tMin) / (tMax - tMin) * (W - ML - MR) }

      var nodeMeta = []
      var byId = {}
      for (var ni = 0; ni < events.length; ni++) {
        var ev = asObj(events[ni])
        var lane = eventLane(ev)
        var y = lanesY[lane]
        var nsp = itemSpan(ev) || { t0: tMin, t1: tMin + (tMax - tMin) * 0.05 }
        var x = xOf((nsp.t0 + nsp.t1) / 2)
        var txt = String(ev.content || ev.kind || '事件').replace(/\s+/g, ' ').slice(0, 14)
        var w = Math.min(168, Math.max(78, 20 + txt.length * 12))
        var rx0 = clamp(x - w / 2, ML, W - MR - w)
        var cx = rx0 + w / 2
        var meta = { ev: ev, idx: ni, lane: lane, y: y, cx: cx, cy: y, halfW: w / 2, rx0: rx0, w: w, txt: txt, sp: nsp }
        nodeMeta.push(meta)
        var evId = ev.id !== undefined ? String(ev.id) : ('e' + ni)
        byId[evId] = meta
      }

      function edgeGeo(a, b) {
        if (a === b) {
          return { d: 'M ' + (a.cx - a.halfW * 0.5).toFixed(1) + ' ' + (a.cy - 16).toFixed(1) + ' C ' + (a.cx - 46).toFixed(1) + ' ' + (a.cy - 58).toFixed(1) + ', ' + (a.cx + 46).toFixed(1) + ' ' + (a.cy - 58).toFixed(1) + ', ' + (a.cx + a.halfW * 0.5).toFixed(1) + ' ' + (a.cy - 16).toFixed(1) }
        }
        var dir = b.cx >= a.cx ? 1 : -1
        var sx = a.cx + dir * a.halfW
        var sy = a.cy
        var tx = b.cx - dir * b.halfW
        var ty = b.cy
        if (dir === 1 && tx <= sx + 6) tx = sx + 8
        if (dir === -1 && tx >= sx - 6) tx = sx - 8
        var mx = (sx + tx) / 2
        return {
          d: 'M ' + sx.toFixed(1) + ' ' + sy.toFixed(1) + ' C ' + mx.toFixed(1) + ' ' + sy.toFixed(1) + ', ' + mx.toFixed(1) + ' ' + ty.toFixed(1) + ', ' + tx.toFixed(1) + ' ' + ty.toFixed(1),
        }
      }
      function zigzagGeo(a, b) {
        var sx = a.cx + a.halfW
        var tx = b.cx - b.halfW
        if (tx <= sx + 8) tx = sx + 14
        var my = (a.cy + b.cy) / 2
        var pts = [
          [sx, a.cy], [(sx + tx) / 2 - 8, a.cy], [(sx + tx) / 2 - 2, my + 8],
          [(sx + tx) / 2 + 2, my - 8], [(sx + tx) / 2 + 8, b.cy], [tx, b.cy],
        ]
        var d = 'M ' + pts[0][0].toFixed(1) + ' ' + pts[0][1].toFixed(1)
        for (var i = 1; i < pts.length; i++) d += ' L ' + pts[i][0].toFixed(1) + ' ' + pts[i][1].toFixed(1)
        return { d: d }
      }

      var edgeEls = []
      for (var li = 0; li < pageLinks.length; li++) {
        var lidx = pageStart + li
        var lk = asObj(pageLinks[li])
        var na = byId[String(lk.from)]
        var nb = byId[String(lk.to)]
        if (!na || !nb) continue
        var rel = String(lk.relation || '')
        var cls = edgeClass(rel)
        var geo = (String(rel).toLowerCase() === 'contradicts') ? zigzagGeo(na, nb) : edgeGeo(na, nb)
        var isSel = !!selected && selected.type === 'edge' && selected.idx === lidx
        edgeEls.push(h('g', { key: 'edge' + lidx }, [
          h('path', {
            key: 'hit', d: geo.d, stroke: 'transparent', strokeWidth: 12, fill: 'none',
            style: { cursor: 'pointer', pointerEvents: 'stroke' },
            onClick: function (e) { e.stopPropagation(); setSelected({ type: 'edge', idx: lidx, data: lk }) },
          }),
          h('path', {
            key: 'ln', d: geo.d, className: cls + (isSel ? ' is-selected' : ''),
            style: { cursor: 'pointer', pointerEvents: 'stroke' },
            onClick: function (e) { e.stopPropagation(); setSelected({ type: 'edge', idx: lidx, data: lk }) },
          }),
          edgeIsDouble(rel) ? h('path', { key: 'ln2', d: geo.d, className: cls, transform: 'translate(0,3)', style: { pointerEvents: 'none' } }) : null,
        ]))
      }

      var nodeEls = nodeMeta.map(function (nm, i) {
        var isSel = !!selected && selected.type === 'node' && selected.idx === nm.idx
        var laneCls = nm.lane === 'visual' ? 'sense-node-visual' : (nm.lane === 'text' ? 'sense-node-text' : 'sense-node-rect')
        return h('g', {
          key: 'node' + i, className: 'sense-gnode' + (isSel ? ' is-selected' : ''),
          style: { cursor: 'pointer' },
          onClick: function (e) { e.stopPropagation(); setSelected({ type: 'node', idx: nm.idx, data: nm.ev }) },
        }, [
          h('title', { key: 't' }, String(nm.ev.kind || '') + ' · ' + nm.txt + ' · ' + fmtShort(nm.sp.t0)),
          h('rect', { key: 'r', x: nm.rx0, y: nm.y - 16, width: nm.w, height: 32, rx: 16, className: laneCls }),
          h('text', { key: 'x', x: nm.cx, y: nm.y + 4, textAnchor: 'middle', className: 'sense-gtext' }, nm.txt),
        ])
      })

      var svgChildren = [
        h('line', { key: 'l1', x1: ML, y1: lanesY.audio, x2: W - MR, y2: lanesY.audio, className: 'sense-lane-line' }),
        h('line', { key: 'l2', x1: ML, y1: lanesY.visual, x2: W - MR, y2: lanesY.visual, className: 'sense-lane-line' }),
        h('line', { key: 'l3', x1: ML, y1: lanesY.text, x2: W - MR, y2: lanesY.text, className: 'sense-lane-line' }),
        h('text', { key: 'la', x: 8, y: lanesY.audio + 4, className: 'sense-lane-label', fill: '#38bdf8' }, '听'),
        h('text', { key: 'lv', x: 8, y: lanesY.visual + 4, className: 'sense-lane-label', fill: '#f59e0b' }, '视'),
        h('text', { key: 'lt', x: 8, y: lanesY.text + 4, className: 'sense-lane-label', fill: '#34d399' }, '文'),
        h('text', { key: 'tt0', x: ML, y: 14, className: 'sense-lane-label' }, fmtShort(tMin)),
        h('text', { key: 'tt1', x: W - MR, y: 14, textAnchor: 'end', className: 'sense-lane-label' }, fmtShort(tMax)),
        h('text', { key: 'ttl', x: W / 2, y: 14, textAnchor: 'middle', className: 'sense-lane-label' }, '时间 →'),
      ].concat(edgeEls).concat(nodeEls)

      var graphEmptyEl = h('div', { key: 'none', className: 'sense-empty-lane' }, [
        h('div', { key: 't' }, relResp ? '该范围没有抽取到事件节点；没有证据的边不建。' : '还没有事件图：先提取这一段的事件与候选关系（离线规则粗判，可再让判断卡复核）。'),
        h(Btn, { key: 'extract', white: true, onClick: extractRelations, disabled: relBusy || !selectedId }, relBusy ? '提取中…' : '一键提取事件与候选关系'),
        relBusy ? h('div', { key: 'ld', className: 'sense-small sense-muted' }, '正在提取事件与候选关系…') : null,
      ])
      var graphWrap = h('div', { className: 'sense-graph-wrap', key: 'gw' }, [
        events.length
          ? h('svg', { key: 'svg', className: 'sense-graph', viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'xMidYMid meet', role: 'img', 'aria-label': 'SVG 时间泳道因果图' }, svgChildren)
          : graphEmptyEl,
      ])

      // 选中详情
      var detail = null
      if (selected && selected.type === 'edge') {
        var se = asObj(selected.data)
        detail = h('div', { className: 'sense-detail' }, [
          h('div', { key: 't', className: 'sense-row' }, [
            h('span', { key: 'e', style: { fontWeight: 700 } }, String(se.from) + ' → ' + String(se.to)),
            h('span', { key: 'r', className: 'sense-chip ' + (edgeClass(se.relation).indexOf('contra') >= 0 ? 'is-bad' : (edgeClass(se.relation).indexOf('likely') >= 0 ? 'is-warn' : 'is-muted')) }, String(se.relation || '未知关系')),
            h(ConfidenceBar, { key: 'c', confidence: se.confidence }),
            se.evidence_kind ? h('span', { key: 'k', className: 'sense-chip is-muted' }, String(se.evidence_kind)) : null,
          ]),
          h('div', { key: 'why', className: 'sense-kvline' }, '理由：' + String(se.rationale || '（后端未给理由）')),
          h('div', { key: 'alt', className: 'sense-kvline' }, '替代解释：' + (asArray(se.alternatives).length ? asArray(se.alternatives).map(function (a) { return '· ' + (typeof a === 'string' ? a : JSON.stringify(a)) }).join('  ') : '（未给）')),
          h('div', { key: 'ev', className: 'sense-row' }, [h('span', { key: 'l', className: 'sense-small sense-muted' }, '证据时间码')].concat(asArray(se.evidence).map(function (it, i) {
            var sp = itemSpan(it) || { t0: tMin, t1: tMin }
            return h('button', { key: 'evb' + i, type: 'button', className: 'sense-evbtn', title: String(asObj(it).track || '') + ' · ' + fmtShort(sp.t0), onClick: function () { jumpTo(sp.t0, sp.t0, sp.t1) } }, '▶ ' + fmtShort(sp.t0) + (asObj(it).track ? ' ' + String(asObj(it).track) : ''))
          }))),
        ])
      } else if (selected && selected.type === 'node') {
        var sn = asObj(selected.data)
        var nsp2 = itemSpan(sn) || { t0: tMin, t1: tMin }
        detail = h('div', { className: 'sense-detail' }, [
          h('div', { key: 't', className: 'sense-row' }, [
            h('span', { key: 'e', style: { fontWeight: 700 } }, String(sn.id || '节点')),
            h('span', { key: 'k', className: 'sense-chip is-muted' }, String(sn.kind || 'kind ?')),
            sn.subject ? h('span', { key: 's', className: 'sense-chip is-muted' }, String(sn.subject)) : null,
            h(ConfidenceBar, { key: 'c', confidence: sn.confidence }),
          ]),
          h('div', { key: 'c', className: 'sense-kvline' }, '内容：' + String(sn.content || '（无文本）')),
          h('div', { key: 'ev', className: 'sense-row' }, [h('span', { key: 'l', className: 'sense-small sense-muted' }, '证据时间码')].concat(asArray(sn.evidence).map(function (it, i) {
            var sp = itemSpan(it) || { t0: nsp2.t0, t1: nsp2.t1 }
            return h('button', { key: 'evb' + i, type: 'button', className: 'sense-evbtn', title: String(asObj(it).track || ''), onClick: function () { jumpTo(sp.t0, sp.t0, sp.t1) } }, '▶ ' + fmtShort(sp.t0))
          }), [h('button', { key: 'self', type: 'button', className: 'sense-evbtn', onClick: function () { jumpTo(nsp2.t0, nsp2.t0, nsp2.t1) } }, '▶ ' + fmtShort(nsp2.t0) + ' 跳回证据台')])),
        ])
      } else {
        detail = h('div', { className: 'sense-detail sense-muted' }, '点击任意节点或连线，查看理由、替代解释与证据时间码；点 [▶ 时间码] 跳回观听分析台并定位。')
      }

      var graphCard = h('div', { className: 'sense-card', key: 'graph' }, [
        h('div', { key: 'h', className: 'sense-row sense-row-sp' }, [
          h('h3', { key: 't', className: 'sense-h2', style: { margin: 0 } }, '交互式 SVG 时间泳道因果图'),
          h('div', { key: 'c', className: 'sense-row' }, [
            h('span', { key: 'ev', className: 'sense-chip is-muted' }, '事件 ' + events.length),
            h('span', { key: 'lk', className: 'sense-chip is-muted' }, '候选关系 ' + links.length),
            relResp ? h('span', { key: 'g', className: 'sense-chip ' + (relObj.gate_ok === true ? 'is-ok' : 'is-muted') }, 'schema_gate ' + (relObj.gate_ok === true ? '✓' : '未过 / 未报告')) : null,
          ]),
        ]),
        relErr ? h('div', { key: 're', style: { marginTop: '6px' } }, h(ErrBox, { msg: relErr })) : null,
        busy && !relResp ? h('div', { key: 'ld', className: 'sense-small sense-muted', style: { marginTop: '6px' } }, '事件图生成中…') : null,
        h('div', { key: 'gw', style: { marginTop: '8px' } }, graphWrap),
        links.length > REL_PAGE_SIZE ? h('div', { key: 'pager', className: 'sense-pager' }, [
          h(Btn, { key: 'prev', ghost: true, disabled: curRelPage <= 1, onClick: function () { setRelPage(Math.max(1, curRelPage - 1)); setSelected(null) } }, '上一页'),
          h(Btn, { key: 'next', ghost: true, disabled: curRelPage >= relTotalPages, onClick: function () { setRelPage(Math.min(relTotalPages, curRelPage + 1)); setSelected(null) } }, '下一页'),
          h('span', { key: 'info', className: 'sense-small sense-muted' }, '第 ' + curRelPage + ' / ' + relTotalPages + ' 页 · 本页 ' + pageLinks.length + ' 条 · 共 ' + links.length + ' 条候选关系'),
        ]) : null,
        h('div', { key: 'legend', className: 'sense-row sense-small sense-muted', style: { marginTop: '6px', gap: '10px' } }, [
          h('span', { key: 'a', style: { color: 'rgba(255,255,255,0.5)' } }, '— precedes 实灰'),
          h('span', { key: 'b', style: { color: '#34d399' } }, '═ co-occurs / supports 绿'),
          h('span', { key: 'c', style: { color: '#38bdf8' } }, '— responds 细青'),
          h('span', { key: 'd', style: { color: '#f59e0b' } }, '┄ likely_contributes 琥珀虚线'),
          h('span', { key: 'e', style: { color: '#fb7185' } }, '╳ contradicts 珊瑚橙折线'),
        ]),
        detail,
        h('div', { key: 'note', className: 'sense-small sense-muted', style: { marginTop: '6px' } }, '候选关系 ≠ 因果证明；相关 ≠ 因果。没有证据的边不建。'),
      ])

      // ---- 右侧：判断卡 ----
      var card = asObj(asObj(judgeResp).card)
      var gate = asObj(asObj(judgeResp).gate)
      var stamp = verdictStamp(card.reviewed_by_agent)
      var claims = asArray(card.claims)
      var unsure = asArray(card.unsure)
      var missing = asArray(card.missing_evidence)

      // ---- VLM 复核状态条（移到判断卡顶部摘要正下方；常态显示本机内存状态） ----
      // 数据来源：GET /models → vlm_runtime.available_gib / min_available_gib / memory_ok / can_run / blocked_by（SensePage 每 5s 轮询）
      var memStatus = vlmMemoryStatus(props.models)
      var rvView = rvState.data
      var rvResultEl = null
      if (rvView) {
        var rvKids = [
          h('div', { key: 'stamp', className: 'sense-row', style: { flexWrap: 'wrap' } }, [
            h('span', { key: 'v', className: 'sense-chip is-muted' }, 'VLM 复核意见（独立分区 · 非已核准结论）'),
            rvView.shape === 'vlm_review'
              ? h('span', { key: 'k', className: 'sense-chip is-muted' }, 'vlm_review')
              : h('span', { key: 'k', className: 'sense-chip ' + reviewVerdictTone(rvView.verdict) }, 'verdict：' + rvView.verdictLabel),
            h('span', { key: 'm', className: 'sense-small sense-muted' }, 'model_inference · low 置信 · 本地 VLM 复核'),
          ]),
        ]
        if (rvView.shape === 'vlm_review') {
          var rvMeta = []
          if (rvView.model) rvMeta.push('模型 ' + rvView.model)
          if (rvView.memoryTier) rvMeta.push('memory_tier ' + rvView.memoryTier)
          if (rvView.framesUsed !== null) rvMeta.push('帧 ' + rvView.framesUsed)
          if (rvView.reviewedAt) rvMeta.push(rvView.reviewedAt)
          if (rvMeta.length) rvKids.push(h('div', { key: 'meta', className: 'sense-small sense-muted', style: { marginTop: '4px' } }, rvMeta.join(' · ')))
          if (rvView.claimChecks.length) {
            rvKids.push(h('div', { key: 'checks', className: 'sense-stack', style: { gap: '0', marginTop: '6px' } }, rvView.claimChecks.map(function (c, i) {
              return h('div', { key: 'c' + i, className: 'sense-hl-row', 'data-claim-verdict': c.verdict }, [
                h('span', { key: 'i', className: 'sense-small sense-muted' }, 'claim ' + (c.claimIndex === null ? (i + 1) : (c.claimIndex + 1))),
                h('span', { key: 'v', className: 'sense-chip ' + c.tone }, c.verdictLabel),
                c.visibleBasis ? h('span', { key: 'b', className: 'sense-hl-reason', style: { color: 'var(--s-text)' } }, c.visibleBasis) : null,
                c.frameT !== null ? h('button', {
                  key: 'f', type: 'button', className: 'sense-evbtn', title: '跳到 frame_t ' + fmtShort(c.frameT),
                  'aria-label': '跳到复核帧 frame_t ' + fmtShort(c.frameT),
                  onClick: function () { jumpTo(c.frameT, Math.max(0, c.frameT - 1), c.frameT + 2) },
                }, '▶ 帧 ' + c.frameText) : null,
              ])
            })))
          } else {
            rvKids.push(h('div', { key: 'nochk', className: 'sense-small sense-muted', style: { marginTop: '6px' } }, 'VLM 未返回逐条 claim_checks（不补造）。'))
          }
          if (rvView.frames.length) {
            rvKids.push(h('div', { key: 'frames', className: 'sense-small sense-muted', style: { marginTop: '4px' } }, '参考帧：' + rvView.frames.map(function (f) { return frameBaseName(f) }).join('、')))
          }
        } else {
          rvKids.push(h('div', { key: 'ans', className: 'sense-vlm-answer' }, rvView.answer || '（无回答）'))
          var rvMeta2 = []
          if (rvView.verdictLabel) rvMeta2.push('verdict：' + rvView.verdictLabel)
          if (rvView.reviewedBy) rvMeta2.push('reviewed_by ' + rvView.reviewedBy)
          if (rvView.t0 !== null || rvView.t1 !== null) rvMeta2.push('窗口 ' + (rvView.t0 !== null ? fmtShort(rvView.t0) : '?') + '–' + (rvView.t1 !== null ? fmtShort(rvView.t1) : '?'))
          if (rvMeta2.length) rvKids.push(h('div', { key: 'meta2', className: 'sense-small sense-muted', style: { marginTop: '4px' } }, rvMeta2.join(' · ')))
        }
        if (rvView.caveat) rvKids.push(h('div', { key: 'cav', className: 'sense-small sense-muted', style: { marginTop: '4px' } }, rvView.caveat))
        rvResultEl = h('div', { key: 'res', className: 'sense-vlm-res', 'data-vlm-review': rvView.shape === 'vlm_review' ? 'vlm_review' : rvView.verdict }, rvKids)
      }
      var rvEl = h('div', { key: 'vlm', className: 'sense-vlm', 'aria-live': 'polite', 'data-vlm-mem': memStatus.memOk === false ? 'low' : (memStatus.memOk === true ? 'ok' : 'unknown') }, [
        h('div', { key: 'h', className: 'sense-row sense-row-sp', style: { flexWrap: 'wrap' } }, [
          h('span', { key: 'l', className: 'sense-small sense-muted' }, 'VLM 复核（独立分区 · 不改写原判断卡）'),
          h('span', { key: 'mem', className: 'sense-memline' + (memStatus.memOk === false ? ' is-low' : ''), 'data-mem': 'vlm', 'aria-live': 'polite' }, memStatus.text),
          h(Btn, {
            key: 'go', ghost: true, onClick: doReview, disabled: rvState.busy || !selectedId || !memStatus.canClick,
            title: memStatus.canClick ? '用本机 VLM 复核这张判断卡的论点；需要可用内存 >= 6 GiB；结果不是已核准结论' : '本机内存不足，按钮暂不可用；释放内存后可复核',
            'aria-label': '用本机 VLM 复核（需 >= 6 GiB）',
          }, rvState.busy ? 'VLM 复核中…' : '用本机 VLM 复核（需 >= 6 GiB）'),
        ]),
        memStatus.hint ? h('div', { key: 'memhint', className: 'sense-small', style: { marginTop: '4px', color: memStatus.memOk === false ? 'var(--warn,#F59E0B)' : 'var(--s-muted)' } }, memStatus.hint) : null,
        rvState.err ? h('div', { key: 'e', style: { marginTop: '6px' } }, h(ErrBox, { msg: 'VLM 复核失败：' + reviewErrText(rvState.code, rvState.err) })) : null,
        (!rvResultEl && !rvState.busy && !rvState.err) ? h('div', { key: 'hint', className: 'sense-small sense-muted', style: { marginTop: '6px' } }, '本地小 VLM 复核：只给出 model_inference · low 置信的复核意见，不改写原判断卡，也不等于宿主 Agent 已核准。') : null,
        rvResultEl,
      ])

      var cardBody = []
      if (!judgeResp) {
        cardBody.push(h('div', { key: 'hint', className: 'sense-muted sense-small' }, busy ? '判断卡生成中…' : '选一个模板（或输入自己的问题），点「生成判断卡」。离线粗判会标明「◇ 离线粗判 · 未经复核」；只有宿主 Agent 复核过才盖「✦ 宿主 Agent 已复核」。'))
        cardBody.push(rvEl)
      } else {
        cardBody.push(h('div', { key: 'stamp', className: 'sense-row' }, [
          h('span', { key: 's', className: stamp.cls }, stamp.text),
          h('span', { key: 'g', className: 'sense-chip ' + (gate.ok === true ? 'is-ok' : (gate.ok === false ? 'is-bad' : 'is-muted')) }, gate.ok === true ? 'schema_gate ✓' : (gate.ok === false ? 'schema_gate 未过' + (gate.needs_rewrite === true ? ' · 需重写' : '') : 'schema_gate 未报告')),
          asObj(judgeResp).template ? h('span', { key: 't', className: 'sense-chip is-muted' }, '模板 ' + String(asObj(judgeResp).template)) : null,
        ]))
        var winTxt = asArray(card.window)
        cardBody.push(h('div', { key: 'win', className: 'sense-small sense-muted' },
          '窗口：' + (winTxt.length === 2 ? fmtClock(winTxt[0]) + '–' + fmtClock(winTxt[1]) : '未报告') +
          (card.question ? ' · 问：' + String(card.question) : '')))
        if (unsure.length) {
          cardBody.push(h('div', { key: 'unsure', className: 'sense-unsure' }, [
            h('div', { key: 'h', style: { fontWeight: 700, color: 'var(--s-warn)' } }, '拿不准 / unsure（置顶）'),
          ].concat(unsure.map(function (u, i) {
            return h('div', { key: 'u' + i }, '· ' + String(typeof u === 'string' ? u : (asObj(u).text || JSON.stringify(u))))
          }))))
        }
        cardBody.push(h('div', { key: 'ans', className: 'sense-answer' }, String(card.answer || '（无结论）')))
        // VLM 复核状态条紧贴顶部摘要（stamp / 窗口 / 拿不准 / 回答）正下方，之后才是 claims
        cardBody.push(rvEl)
        if (missing.length) {
          cardBody.push(h('div', { key: 'miss', className: 'sense-card-zone' }, [
            h('div', { key: 'h', className: 'sense-zonehead' }, 'missing_evidence · 缺什么证据（' + missing.length + '）'),
          ].concat(missing.map(function (m, i) {
            return h('div', { key: 'm' + i, className: 'sense-kvline' }, '· ' + String(typeof m === 'string' ? m : (asObj(m).text || JSON.stringify(m))))
          }))))
        }
        var claimsKids = [h('div', { key: 'claims-h', className: 'sense-h3' }, '论点 claims（' + claims.length + '）')]
        if (!claims.length) {
          claimsKids.push(h('div', { key: 'claims-none', className: 'sense-small sense-muted' }, '这张卡没有列论点。'))
        } else {
          claimsSlice(claims, claimsExpanded).forEach(function (c, i) {
            var cc = asObj(c)
            var evs = asArray(cc.evidence)
            var rev = asObj(cc.review)
            var row = [
              h('div', { key: 'head', className: 'sense-claim-head' }, [
                h('span', { key: 'i', className: 'sense-small sense-muted' }, (i + 1) + '.'),
                h(ConfidenceBar, { key: 'c', confidence: cc.confidence }),
                cc.kind ? h('span', { key: 'k', className: 'sense-chip is-muted' }, String(cc.kind)) : null,
              ].concat(asArray(cc.modalities).map(function (m, j) {
                return h('span', { key: 'mod' + j, className: 'sense-chip ' + (m === 'audio' ? 'is-audio' : (m === 'visual' ? 'is-visual' : 'is-muted')) }, String(m))
              }))),
              h('div', { key: 'txt', className: 'sense-kvline' }, String(cc.claim || '（无文本）')),
            ]
            if (evs.length) {
              row.push(h('div', { key: 'ev', className: 'sense-row', style: { gap: '5px' } }, [h('span', { key: 'l', className: 'sense-small sense-muted' }, '证据')].concat(evs.map(function (it, j) {
                var sp = itemSpan(it) || { t0: num(asObj(it).t) !== null ? num(asObj(it).t) : 0, t1: 0 }
                if (sp.t1 <= sp.t0) sp.t1 = sp.t0 + 5
                return h('button', { key: 'b' + j, type: 'button', className: 'sense-evbtn', title: String(asObj(it).track || ''), onClick: function () { jumpTo(sp.t0, sp.t0, sp.t1) } }, '▶ ' + fmtShort(sp.t0) + (asObj(it).track ? ' ' + String(asObj(it).track) : ''))
              }))))
            }
            if (asArray(cc.alternatives).length) {
              row.push(h('div', { key: 'alt', className: 'sense-small sense-muted' }, '替代解释：' + asArray(cc.alternatives).map(function (a) { return typeof a === 'string' ? a : JSON.stringify(a) }).join('；')))
            }
            if (asArray(cc.missing_evidence).length) {
              row.push(h('div', { key: 'cm', className: 'sense-small', style: { color: 'var(--s-warn)' } }, '缺证据：' + asArray(cc.missing_evidence).map(function (a) { return typeof a === 'string' ? a : JSON.stringify(a) }).join('；')))
            }
            if (rev.t !== undefined && rev.t !== null) {
              var rv = num(rev.t)
              row.push(h('div', { key: 'rev', className: 'sense-row' }, [
                h('span', { key: 'l', className: 'sense-small sense-muted' }, '回看点'),
                h('button', { key: 'b', type: 'button', className: 'sense-evbtn', onClick: function () { jumpTo(rv, rv, rv + 5) } }, '▶ ' + fmtShort(rv)),
                asArray(rev.frames).length ? h('span', { key: 'f', className: 'sense-small sense-muted' }, asArray(rev.frames).map(function (f) { return frameBaseName(f) }).join('、')) : null,
              ]))
            }
            claimsKids.push(h('div', { key: 'claim' + i, className: 'sense-claim' }, row))
          })
          if (claims.length > CLAIMS_COLLAPSED_COUNT) {
            claimsKids.push(h('div', { key: 'claims-more', className: 'sense-claims-more' }, [
              h(Btn, {
                key: 'ex', ghost: true, onClick: function () { setClaimsExpanded(function (x) { return !x }) },
                'aria-expanded': claimsExpanded ? 'true' : 'false',
                'aria-label': claimsExpanded ? '收起论点' : ('展开全部 ' + claims.length + ' 条论点'),
              }, claimsExpanded ? ('收起（仅看前 ' + CLAIMS_COLLAPSED_COUNT + ' 条）') : ('展开全部（' + claims.length + ' 条）')),
            ]))
          }
        }
        // claims 区内部独立滚动（右侧判断卡限高内）
        cardBody.push(h('div', { key: 'claims-wrap', className: 'sense-claims-scroll', 'data-claims-scroll': 'true' }, claimsKids))
        if (card.caveat) cardBody.push(h('div', { key: 'caveat', className: 'sense-banner is-warn' }, String(card.caveat)))
      }

      var judgeCard = h('div', { className: 'sense-card', key: 'judge' }, [
        h('div', { key: 'h', className: 'sense-row sense-row-sp' }, [
          h('h3', { key: 't', className: 'sense-h2', style: { margin: 0 } }, '判断卡'),
          judgeResp ? h('span', { key: 'w', className: 'sense-small sense-muted' }, '模板 ' + String(asObj(judgeResp).template || '—')) : null,
        ]),
        h('div', { key: 'body', className: 'sense-stack', style: { marginTop: '8px' } }, cardBody),
        h('div', { key: 'note', className: 'sense-small sense-muted', style: { marginTop: '8px' } }, '印章按卡片是否经宿主 Agent 复核来盖；离线粗判不会被标成已复核，离线卡置信不超过 medium。'),
      ])

      if (!mediaList.length) {
        return h('div', { className: 'sense-stack' }, [
          askCard,
          h('div', { className: 'sense-card', key: 'empty' }, h(EmptyBox, null, [
            h('div', { key: 't', style: { fontSize: '14px', fontWeight: 600 } }, '先选择已分析素材，再选模板提问'),
            h('div', { key: 'd', className: 'sense-small' }, '还没有分析过视频：去后台设置跑一次离线精析。'),
            h(Btn, { key: 'go', white: true, onClick: function () { if (props.onGotoConsole) props.onGotoConsole() } }, '去后台设置跑一次离线精析'),
          ])),
        ])
      }

      return h('div', { className: 'sense-stack' }, [
        askCard,
        h('div', { className: 'sense-reason-grid', key: 'grid' }, [graphCard, judgeCard]),
      ])
    }

    // =======================================================================
    // 侧耳（dsh-our-ear）界面内嵌（P8）：原 factory 主体原样移入独立作用域 IIFE，
    // 避免与 sense 的 CSS / 工具函数命名冲突；去掉原 ModuleLoader 外壳与 apply 注册。
    // 数据请求仍走同源 /api/our-ear/*（Host 代理），样式 <style> 随 EarPage 渲染（.ear-* 前缀）。
    // =======================================================================
    var EarEmbed = (function () {
    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef

    var NS = 'our-ear'
    var PANEL_ID = 'ear'
    var PANEL_ORDER = 57

    // ------------------------------------------------------------------ locale
    var ZH = {
      panelTitle: '侧耳',
      title: '侧耳',
      badge: '本地 · 只读分析',
      healthChecking: '正在检查 sidecar…',
      healthOk: 'sidecar 已连接',
      healthDown: 'sidecar 未启动：先运行 tools\\our-ear\\start-ear.cmd',
      pathPlaceholder: '本地音频/视频绝对路径，或 http(s):// 视频链接（链接会先下载再分析），例如 D:\\videos\\demo.mp4',
      analyze: '分析',
      analyzing: '分析中…（转写可能要几十秒）',
      busyHint: '正在分析：转写 + 声学 + 抽帧；先别离开这页。',
      fetching: '抓取中…（下载 + 分析可能要几分钟）',
      fetchBusyHint: '正在抓取链接并分析：下载 → 转写 + 声学 + 抽帧；先别离开这页。',
      needPath: '先填一个本地音频或视频的绝对路径，或 http(s):// 链接。',
      liveTitle: '实时听',
      liveBadgeOn: '正在听',
      liveBadgeIdle: '空闲',
      liveSourceLabel: '来源：',
      liveSrcLoopback: '系统回环',
      liveSrcMic: '麦克风',
      liveStart: '开始听',
      liveStop: '停',
      liveStarting: '启动中…',
      liveStopping: '停止中…',
      liveNote: '只听到开始之后的声音，不入历史档（不写分析记录）。麦克风 / 系统回环都不会自动开启，只有点了「开始听」才开。',
      liveElapsed: '已听',
      liveLevel: '电平',
      livePartialLabel: '在途（未断句）：',
      liveEmptyActive: '正在听…还没识别出句子。',
      liveEmptyIdle: '还没开始实时听。',
      livePollFailed: '实时听轮询失败：',
      liveAlreadyRunning: '实时听已在运行，正在接管显示。',
      liveStartFailed: '开启实时听失败：',
      liveStopFailed: '停止实时听失败：',
      copyLive: '复制实时字幕',
      copiedLive: '已复制实时字幕（最近 60s）',
      copyLiveFailed: '复制失败：请手动选中字幕文本',
      copyLiveEmpty: '还没有可复制的字幕。',
      copyLiveHint: '复制后粘贴到当前会话即可（当前 Client 无直送入口）。',
      tabConsole: '分析台',
      tabAdmin: '后台设置',
      adminSysTitle: '系统开销（实时）',
      adminPipeTitle: '处理流水线（实时分层）',
      adminPipeL1: 'L1 采集与解码',
      adminPipeL2: 'L2 多轨特征并行抽取',
      adminPipeL3: 'L3 深度语义理解（按需）',
      adminPipeL4: 'L4 融合输出',
      adminPipeLiveL1: 'L1 实时采集',
      adminPipeLiveL2: 'L2 流式转写',
      adminPipeOther: '其它',
      adminLayerDormant: '按需待命 · 不常驻',
      adminGateDegraded: '内存余量不足，已安全降级轻轨',
      adminStageRunning: '运行中',
      adminStageDone: '完成',
      adminStagePending: '待命',
      adminStageSkipped: '未启用 / 待命',
      adminStageError: '出错',
      adminRedlineStrip: '默认关麦不自动开 · 匿名说话人零克隆 · 原始时间轴不直写主记忆',
      adminRedlineMore: '▶ 展开红线详情',
      adminRedlineHide: '▲ 收起红线详情',
      adminLimitsTitle: '资源限制',
      adminLimitsBgLabel: '后台极限占用（MB）',
      adminLimitsPctLabel: '总运行内存占用比例（%）',
      adminLimitsBgRange: '范围 256–65536',
      adminLimitsPctRange: '范围 5–90',
      adminLimitsTotal: '物理内存总量',
      adminLimitsRss: '当前 sidecar RSS',
      adminLimitsEffective: '生效上限',
      adminLimitsOfTotal: '占总量',
      adminLimitsRemaining: '当前剩余可用预算',
      adminLimitsEffectiveNote: '上限取「后台极限」和「物理内存 × 比例」里较小的那个',
      adminLimitsUnitNote: '只在加载重模型前做预算检查。',
      adminLimitsSave: '保存',
      adminLimitsSaving: '保存中…',
      adminLimitsReset: '恢复默认',
      adminLimitsOk: '已保存，立即生效。',
      adminLimitsFail: '保存失败：',
      adminLimitsLoadFail: '读取资源限制失败：',
      adminLimitsReadonly: '总开关已关闭——资源限制只读（打开总开关后可修改）',
      adminLimitsBadBg: '后台极限占用需为 256–65536 之间的整数（MB）',
      adminLimitsBadBgInt: '后台极限占用只能是整数（MB）',
      adminLimitsBadPct: '总运行内存占用比例需为 5–90 之间的数字（%）',
      adminLimitsDefaultNote: '默认：后台极限 4096 MB、比例 50%，点「恢复默认」并保存。',
      adminVadShort: '语音活动',
      adminLayer1: '采集解码层',
      adminLayer2: '声学检测层',
      adminLayer3: '模型理解层',
      adminLayer4: '融合输出层',
      adminLayerOther: '其它',
      adminLayerEmpty: '本层无阶段',
      adminConnFail: '连接失败',
      adminWaiting: '读取中…',
      adminCpu: 'CPU 负载',
      adminGpu: 'GPU 负载',
      adminMemory: '内存负载',
      adminDisk: '硬盘负载',
      adminCores: '核数',
      adminCoresUnknown: '核数未知',
      adminUnavailable: '不可用',
      adminAdapterUnknown: '适配器未知',
      adminMemUsed: '已用',
      adminIoUnavailable: 'IO 不可用',
      adminVolumesUnavailable: '卷容量不可用',
      adminOpAnalyze: '分析',
      adminOpAsk: '语义深听',
      adminOpFetch: '抓取链接',
      adminOpLive: '实时听',
      adminElapsed: '已耗时',
      adminProgress: '总进度（阶段级）',
      adminLiveIng: '进行中',
      adminNoTask: '当前没有处理任务',
      adminLast: '上一次：',
      adminFinishedAt: '完成于',
      adminErrorPrefix: '错误：',
      adminNoStagesYet: '暂无阶段信息。',
      adminRedlineTitle: '红线提示',
      adminRedline1: '实时听默认关：不点「开始听」不会开麦克风 / 系统回环。',
      adminRedline2: '重模型按需加载：语义深听（MiDashengLM 0.6B）只在点「深听这 10 秒」时加载，不常驻。',
      adminRedline3: '内存红线：可用内存 <2 GiB 时拒绝加载重模型（INSUFFICIENT_MEMORY）；实时听空闲 120 秒自动停。',
      switchTitle: '插件总开关',
      switchOnState: '开启',
      switchOffState: '已关闭',
      switchLoading: '读取中…',
      switchOpen: '打开总开关',
      switchClose: '关闭总开关',
      switchBusy: '处理中…',
      switchOnHint: '当前开启：分析台的操作按钮可用。关闭后会先停掉实时听，并禁用分析台的分析 / 开始听 / 深听等操作。',
      switchOffHint: '当前已关闭：分析台禁用操作，并显示「插件已关闭——到后台设置打开总开关」。',
      switchFail: '总开关操作失败：',
      switchOffBanner: '插件已关闭——到后台设置打开总开关',
      switchOffBadge: '已停用 · 历史保留',
      switchPillOn: '已启用',
      switchPillOff: '已停用',
      dropOverlay: '松开即锁定文件路径',
      dropLockedPrefix: '已锁定路径：',
      dropMultiSuffix: '（一次只接一个，已取第一个）',
      dropNoPath: '拿不到本地路径：请手动把路径粘贴进输入框',
      dropNotMedia: '只接受音频/视频文件',
      dropOff: '插件已关闭，不能接收文件',
      deep: '深度分析',
      deepHint: '可忽略；传给 sidecar 的 deep 标记',
      kindAudio: '音频',
      kindVideo: '视频',
      sentences: '句',
      anchors: '锚点帧',
      notesLabel: 'notes',
      emptyResult: '还没有分析结果：输入本地音视频路径后点「分析」。',
      timeline: '时间轴',
      speech: '转写',
      noSpeech: '没有识别到语音。',
      noText: '（无文本）',
      seekHint: '点击：跳到这句开始，并载入当前窗口',
      noAnchors: '没有锚点帧（音频没有画面）。',
      acoustics: '声学简表',
      noAcoustics: '没有声学实测数据。',
      colTime: '时段',
      colRms: 'RMS dB',
      colPeak: '峰值 dB',
      colF0: 'F0 Hz',
      colSlope: 'F0 斜率',
      colRate: '语速 字/秒',
      colPause: '前停顿 秒',
      currentWindow: '当前窗口卡片',
      winLoading: '载入窗口…',
      winFailed: '读取窗口失败：',
      pickHint: '点一句转写或一张锚点帧，这里会显示该窗口的实测与推断。',
      zonePhysical: '物理实测',
      zoneModel: '模型推断 · 语义',
      zoneM1: '模型推断 · 说话人 / 事件',
      semanticOff: '还没有深听这个窗口：点「深听这 10 秒」按需加载模型（模型推断，可能不准）。',
      askBtn: '深听这 10 秒',
      askLoading: '正在按需加载模型…',
      askPlaceholder: '自定义问题（可选；留空 = Describe this audio in detail.）',
      askDisclaimer: '模型推断，可能不准；不可当字轨。',
      askWindowMissing: '当前窗口没有有效区间，先点一句转写或一张锚点帧。',
      speakers: '说话人',
      events: '事件',
      speakersEmpty: '未检测到说话人（轻轨模型可能未启用）',
      eventsEmpty: '未检测到事件（轻轨模型可能未启用）',
      speakerHint: '说话人（? = 不确定）',
      eventHint: '点击：跳到事件开始，并载入当前窗口',
      copyCard: '复制当前窗口卡片',
      copied: '已复制当前窗口卡片',
      copyFailed: '复制失败：请手动选中卡片文本',
      feedHint: '复制到对话：先复制卡片，再粘贴到当前会话里（DSH Client 未暴露「直接送入当前会话」的入口，这里已降级为复制）。',
      winReadFail: '窗口读取失败',
    }
    var EN = {
      panelTitle: "Side Ear",
      title: "Side Ear",
      badge: 'Local · read-only analysis',
      healthChecking: 'Checking sidecar…',
      healthOk: 'sidecar connected',
      healthDown: 'sidecar is not running: run tools\\our-ear\\start-ear.cmd first',
      pathPlaceholder: 'Absolute path of a local audio/video file, or an http(s):// video URL (URLs are downloaded first), e.g. D:\\videos\\demo.mp4',
      analyze: 'Analyze',
      analyzing: 'Analyzing… (transcription may take tens of seconds)',
      busyHint: 'Analyzing: transcript + acoustics + frames; stay on this page.',
      fetching: 'Fetching… (download + analysis may take a few minutes)',
      fetchBusyHint: 'Fetching the link and analyzing: download → transcript + acoustics + frames; stay on this page.',
      needPath: 'Enter an absolute path to a local audio/video file, or an http(s):// URL.',
      liveTitle: 'Live listen',
      liveBadgeOn: 'Listening',
      liveBadgeIdle: 'Idle',
      liveSourceLabel: 'Source: ',
      liveSrcLoopback: 'System loopback',
      liveSrcMic: 'Microphone',
      liveStart: 'Start listening',
      liveStop: 'Stop',
      liveStarting: 'Starting…',
      liveStopping: 'Stopping…',
      liveNote: 'Only sound after you start is heard, and nothing is written to history. The mic / loopback never opens automatically: press Start listening first.',
      liveElapsed: 'Elapsed',
      liveLevel: 'Level',
      livePartialLabel: 'Partial: ',
      liveEmptyActive: 'Listening… no sentences recognized yet.',
      liveEmptyIdle: 'Live listening is not started.',
      livePollFailed: 'Live polling failed: ',
      liveAlreadyRunning: 'Live listening is already running; showing it.',
      liveStartFailed: 'Failed to start live listening: ',
      liveStopFailed: 'Failed to stop live listening: ',
      copyLive: 'Copy live captions',
      copiedLive: 'Recent live captions copied (last 60s)',
      copyLiveFailed: 'Copy failed: select the caption text manually',
      copyLiveEmpty: 'No captions to copy yet.',
      copyLiveHint: 'Paste into the current session after copying (this Client has no direct-send entry).',
      tabConsole: 'Analyzer',
      tabAdmin: 'Backend',
      adminSysTitle: 'System load (live)',
      adminPipeTitle: 'Processing pipeline (live, layered)',
      adminPipeL1: 'L1 Capture & decode',
      adminPipeL2: 'L2 Parallel multi-track features',
      adminPipeL3: 'L3 Deep semantic understanding (on demand)',
      adminPipeL4: 'L4 Fusion & output',
      adminPipeLiveL1: 'L1 Live capture',
      adminPipeLiveL2: 'L2 Streaming transcription',
      adminPipeOther: 'Other',
      adminLayerDormant: 'On demand · not resident',
      adminGateDegraded: 'Low memory — safely degraded to the lightweight track',
      adminStageRunning: 'running',
      adminStageDone: 'done',
      adminStagePending: 'standby',
      adminStageSkipped: 'disabled / standby',
      adminStageError: 'error',
      adminRedlineStrip: 'Mic off by default · anonymous speakers · raw timeline never written to main memory',
      adminRedlineMore: '▶ Show safety details',
      adminRedlineHide: '▲ Hide safety details',
      adminLimitsTitle: 'Resource limits',
      adminLimitsBgLabel: 'Background cap (MB)',
      adminLimitsPctLabel: 'Total running-memory share (%)',
      adminLimitsBgRange: 'MB · range 256–65536',
      adminLimitsPctRange: '% · range 5–90',
      adminLimitsTotal: 'Physical memory',
      adminLimitsRss: 'Current sidecar RSS',
      adminLimitsEffective: 'Effective limit',
      adminLimitsOfTotal: 'of total',
      adminLimitsRemaining: 'Remaining available budget',
      adminLimitsEffectiveNote: 'The limit is the smaller of the background cap and physical memory × share',
      adminLimitsUnitNote: 'The budget is checked only before loading a heavy model.',
      adminLimitsSave: 'Save',
      adminLimitsSaving: 'Saving…',
      adminLimitsReset: 'Restore defaults',
      adminLimitsOk: 'Saved and applied immediately.',
      adminLimitsFail: 'Save failed: ',
      adminLimitsLoadFail: 'Failed to load limits: ',
      adminLimitsReadonly: 'Master switch is off — limits are read-only (turn it on to edit)',
      adminLimitsBadBg: 'Background cap must be a whole number between 256 and 65536 (MB)',
      adminLimitsBadBgInt: 'Background cap must be a whole number (MB)',
      adminLimitsBadPct: 'Total running-memory share must be a number between 5 and 90 (%)',
      adminLimitsDefaultNote: 'Defaults: 4096 MB cap, 50% share — press "Restore defaults" to apply.',
      adminVadShort: 'Voice activity',
      adminLayer1: 'Capture & decode',
      adminLayer2: 'Acoustic detection',
      adminLayer3: 'Model understanding',
      adminLayer4: 'Fusion & output',
      adminLayerOther: 'Other',
      adminLayerEmpty: 'No stages in this layer',
      adminConnFail: 'Connection failed',
      adminWaiting: 'Loading…',
      adminCpu: 'CPU load',
      adminGpu: 'GPU load',
      adminMemory: 'Memory load',
      adminDisk: 'Disk load',
      adminCores: 'cores',
      adminCoresUnknown: 'cores unknown',
      adminUnavailable: 'unavailable',
      adminAdapterUnknown: 'adapter unknown',
      adminMemUsed: 'used',
      adminIoUnavailable: 'IO unavailable',
      adminVolumesUnavailable: 'volume data unavailable',
      adminOpAnalyze: 'analyze',
      adminOpAsk: 'semantic deep listen',
      adminOpFetch: 'fetch link',
      adminOpLive: 'live listen',
      adminElapsed: 'elapsed',
      adminProgress: 'Overall progress (stage-level)',
      adminLiveIng: 'running',
      adminNoTask: 'No task is being processed',
      adminLast: 'Last: ',
      adminFinishedAt: 'finished',
      adminErrorPrefix: 'Error: ',
      adminNoStagesYet: 'No stages yet.',
      adminRedlineTitle: 'Safety notes',
      adminRedline1: 'Live listening is off by default: the mic / loopback never opens until you press "Start listening".',
      adminRedline2: 'Heavy models load on demand: semantic deep listening (MiDashengLM 0.6B) only loads when you press "Deep-listen this 10 s"; it is not kept resident.',
      adminRedline3: 'Memory limit: with <2 GiB free, loading heavy models is refused (INSUFFICIENT_MEMORY); live listening stops automatically after 120 s idle.',
      switchTitle: 'Plugin master switch',
      switchOnState: 'On',
      switchOffState: 'Off',
      switchLoading: 'Loading…',
      switchOpen: 'Turn on',
      switchClose: 'Turn off',
      switchBusy: 'Working…',
      switchOnHint: 'Currently on: analyzer action buttons are enabled. Turning it off stops live listening first and disables analyze / start-listening / deep-listen.',
      switchOffHint: 'Currently off: analyzer actions are disabled and the red banner "Plugin is off — open the master switch in Backend settings" is shown.',
      switchFail: 'Switch operation failed: ',
      switchOffBanner: 'Plugin is off — open the master switch in Backend settings',
      switchOffBadge: 'Disabled · history kept',
      switchPillOn: 'Enabled',
      switchPillOff: 'Disabled',
      dropOverlay: 'Drop to lock the local path',
      dropLockedPrefix: 'Path locked: ',
      dropMultiSuffix: ' (one file at a time — took the first)',
      dropNoPath: 'Cannot resolve the local path: paste it into the input manually',
      dropNotMedia: 'Only audio/video files are accepted',
      dropOff: 'Plugin is disabled — files cannot be accepted',
      deep: 'Deep analysis',
      deepHint: 'Ignored; passed to the sidecar as the deep flag',
      kindAudio: 'audio',
      kindVideo: 'video',
      sentences: 'sentences',
      anchors: 'anchor frames',
      notesLabel: 'notes',
      emptyResult: 'No analysis yet: enter a local audio/video path and press Analyze.',
      timeline: 'Timeline',
      speech: 'Transcript',
      noSpeech: 'No speech recognized.',
      noText: '(no text)',
      seekHint: 'Click: seek to the start of this sentence and load it as the current window',
      noAnchors: 'No anchor frames (audio has no picture).',
      acoustics: 'Acoustics',
      noAcoustics: 'No acoustic measurements.',
      colTime: 'Span',
      colRms: 'RMS dB',
      colPeak: 'Peak dB',
      colF0: 'F0 Hz',
      colSlope: 'F0 slope',
      colRate: 'Rate chars/s',
      colPause: 'Pause s',
      currentWindow: 'Current window card',
      winLoading: 'Loading window…',
      winFailed: 'Failed to read window: ',
      pickHint: 'Click a transcript row or an anchor frame to show its measurements and inferences here.',
      zonePhysical: 'Physical measurements',
      zoneModel: 'Model inference · semantic',
      zoneM1: 'Model inference · speakers / events',
      semanticOff: 'No deep-listen result for this window yet: press "Deep-listen this 10 s" to load the model on demand (model inference, may be wrong).',
      askBtn: 'Deep-listen this 10 s',
      askLoading: 'Loading the model on demand…',
      askPlaceholder: 'Custom question (optional; blank = Describe this audio in detail.)',
      askDisclaimer: 'Model inference; rough, may be wrong; not a verbatim transcript.',
      askWindowMissing: 'This window has no valid range yet: click a transcript row or an anchor frame first.',
      speakers: 'Speakers',
      events: 'Events',
      speakersEmpty: 'No speakers detected (light models may be off)',
      eventsEmpty: 'No events detected (light models may be off)',
      speakerHint: 'Speaker (? = uncertain)',
      eventHint: 'Click: seek to the event start and load it as the current window',
      copyCard: 'Copy current window card',
      copied: 'Current window card copied',
      copyFailed: 'Copy failed: select the card text manually',
      feedHint: 'Copy to chat: copy the card and paste it into the current session (the DSH Client exposes no direct "send to current session" entry here, so this is degraded to copy).',
      winReadFail: 'Window read failed',
    }

    // ------------------------------------------------------------------ helpers
    function pad2(n) { return String(n).padStart(2, '0') }
    function fmtClock(value) {
      var n = Number(value)
      if (!isFinite(n)) return '?'
      var sign = n < 0 ? '-' : ''
      var a = Math.abs(n)
      var m = Math.floor(a / 60)
      var s = a - m * 60
      return sign + pad2(m) + ':' + s.toFixed(1).padStart(4, '0')
    }
    function fmtNum(value, digits) {
      var n = Number(value)
      if (!isFinite(n)) return '—'
      return n.toFixed(digits === undefined ? 1 : digits)
    }
    function numOrDash(value, digits, unit) {
      if (value === null || value === undefined || value === '') return '—'
      if (typeof value === 'number') return fmtNum(value, digits) + unit
      return String(value)
    }
    function normSlope(value) {
      if (value === null || value === undefined || value === '') return '—'
      if (typeof value === 'number') return fmtNum(value, 2)
      return String(value)
    }
    function asArray(v) { return Array.isArray(v) ? v : [] }

    /** 说话人标签：'A' → 'A'；'U' 或缺失 → '?'（M1 字段：speech[].speaker / speakers[].id）。 */
    function speakerTag(sp) {
      var v = sp === null || sp === undefined ? '' : String(sp).trim()
      if (!v || v.toUpperCase() === 'U') return '?'
      return v
    }

    /** 事件 top → [{label, pct}]；score 0..1 → 置信% 0..100（越界 clamp），非数字分数 → pct:null。 */
    function eventTop(ev) {
      var out = []
      asArray(ev && ev.top).forEach(function (pair) {
        if (!Array.isArray(pair) || !pair.length) return
        var label = String(pair[0] === null || pair[0] === undefined ? '' : pair[0]).trim()
        if (!label) return
        var score = pair.length > 1 ? Number(pair[1]) : NaN
        var pct = null
        if (isFinite(score)) {
          var s = Math.max(0, Math.min(1, score))
          pct = Math.round(s * 100)
        }
        out.push({ label: label, pct: pct })
      })
      return out
    }

    /** 事件 top → "标签 82% · 标签2 12%"；空 → "（无标签）"。 */
    function eventTopText(ev) {
      var top = eventTop(ev)
      if (!top.length) return '（无标签）'
      return top.map(function (x) { return x.label + (x.pct === null ? '' : ' ' + x.pct + '%') }).join(' · ')
    }

    // ---- events 列表虚拟化：2393 行只渲染可见窗口内的十几行 ----
    // 固定行高 22px + gap 4px = 步长 26px；视口 .ear-evlist max-height 220px（CSS 同步）。
    var EAR_EV_ROW_H = 22
    var EAR_EV_ROW_STEP = 26
    var EAR_EV_VIEW_H = 220
    var EAR_EV_OVERSCAN = 3

    function earEventRange(total, scrollTop, viewH) {
      var n = Math.max(0, Number(total) || 0)
      if (!n) return [0, 0]
      var st = Math.max(0, Number(scrollTop) || 0)
      var vh = Number(viewH) > 0 ? Number(viewH) : EAR_EV_VIEW_H
      var first = Math.floor(st / EAR_EV_ROW_STEP)
      var last = Math.ceil((st + vh) / EAR_EV_ROW_STEP)
      var start = Math.max(0, first - EAR_EV_OVERSCAN)
      var end = Math.min(n, last + EAR_EV_OVERSCAN)
      return [start, end]
    }

    /** 事件列表（虚拟化）：spacer 撑总高，只挂可见窗口 [start,end) 的行（absolute 定位）。 */
    function EarEventList(props) {
      var events = asArray(props && props.events)
      var t = props && props.t ? props.t : function (k) { return k }
      var onEventClick = (props && props.onEventClick) || function () {}
      var st = useState(0); var scrollTop = st[0]; var setScrollTop = st[1]
      var total = events.length
      var range = earEventRange(total, scrollTop, EAR_EV_VIEW_H)
      var start = range[0]; var end = range[1]
      var rows = []
      for (var i = start; i < end; i++) {
        var ev = events[i]
        rows.push(h('button', {
          key: 'ev' + i, type: 'button', className: 'ear-srow ear-evrow', title: t('eventHint'),
          'data-ev-index': i,
          style: { position: 'absolute', left: 0, right: 0, top: (i * EAR_EV_ROW_STEP) + 'px',
                   height: EAR_EV_ROW_H + 'px' },
          onClick: (function (idx) {
            return function () { onEventClick(events[idx]) }
          })(i),
        }, [
          h('span', { key: 't', className: 'ear-ts' }, fmtClock(ev && ev.t0) + '–' + fmtClock(ev && ev.t1)),
          h('span', { key: 'x', className: 'ear-stext' }, eventTopText(ev)),
        ]))
      }
      return h('div', {
        key: 'list', className: 'ear-srowlist ear-evlist', 'data-ev-virtual': '1',
        style: { display: 'block', position: 'relative' },
        onScroll: function (e) { setScrollTop(e.currentTarget.scrollTop) },
      }, [
        h('div', { key: 'spacer', style: { position: 'relative', height: (total * EAR_EV_ROW_STEP) + 'px', width: '100%' } }, rows),
      ])
    }

    var DEFAULT_ASK_QUESTION = 'Describe this audio in detail.'

    /** 语义深听失败（业务错误码或传输错误）→ 可读中文提示。 */
    function askFailureText(code, message) {
      var c = String(code || '').trim()
      var why = String(message || '').trim()
      var hints = {
        INSUFFICIENT_MEMORY: '内存不足（INSUFFICIENT_MEMORY）：按需加载模型需要更多可用内存，先关掉吃内存的程序或稍后再试。',
        MODEL_NOT_CONFIGURED: '模型未配置（MODEL_NOT_CONFIGURED）：语义层还没有可用的本地模型。',
        TIMEOUT: '超时（TIMEOUT）：模型加载或推理超过时限，可以稍后再试，或换更短的窗口。',
        MODEL_LOAD_FAILED: '模型加载失败（MODEL_LOAD_FAILED）。',
        BACKEND_UNAVAILABLE: '推理后端不可用（BACKEND_UNAVAILABLE）：检查 Vulkan/CPU 后端是否可用。',
        INFERENCE_FAILED: '推理失败（INFERENCE_FAILED）。',
        LLM_FAILED: '模型推理失败（LLM_FAILED）：可稍后重试。',
        MEMORY_PROBE_FAILED: '读不到可用内存（MEMORY_PROBE_FAILED）：无法决定走 Vulkan 还是 CPU。',
        WINDOW_TOO_SHORT: '窗口太短（WINDOW_TOO_SHORT）：换一个更长的窗口再试。',
        AUDIO_CUT_FAILED: '音频切片失败（AUDIO_CUT_FAILED）：ffmpeg 没能切出这段音频。',
        QUESTION_TOO_LONG: '问题太长（QUESTION_TOO_LONG）：缩短问题再试。',
        MEDIA_NOT_FOUND: '媒体文件缺失（MEDIA_NOT_FOUND）：先重新分析这个文件。',
        PLUGIN_DISABLED: '侧耳总开关已关闭（PLUGIN_DISABLED）：到后台设置打开总开关后再试。',
        BUDGET_EXCEEDED: '超出你设置的内存预算：到后台设置 → 资源限制里调大。',
      }
      var head
      if (c && hints[c]) head = hints[c]
      else if (c) head = '语义分析失败（' + c + '）' + (why ? '：' + why : '。')
      else if (/超时|timed out|timeout/i.test(why)) head = '超时（TIMEOUT）：' + why
      else head = '语义分析失败：' + (why || '未知错误')
      if (c && hints[c] && why) return head + '（' + why + '）'
      return head
    }

    /** /fetch 失败 → 可读中文提示。 */
    function fetchFailureText(code, message) {
      var c = String(code || '').trim()
      var why = String(message || '').trim()
      var hints = {
        DOWNLOAD_FAILED: '下载失败（DOWNLOAD_FAILED）：没能下载这个链接，或平台不支持。',
        DOWNLOAD_TIMEOUT: '下载超时（DOWNLOAD_TIMEOUT）：下载超过时限，可稍后重试或换直链。',
        TIMEOUT: '抓取超时（TIMEOUT）：下载或分析超过时限。',
        INVALID_URL: '链接无效（INVALID_URL）：只接受 http:// 或 https:// 链接。',
        UNSUPPORTED_URL: '不支持的链接（UNSUPPORTED_URL）：既不是能解析的平台，也不是直链媒体。',
        ANALYZE_FAILED: '分析失败（ANALYZE_FAILED）：下载成功了，但转写/分析管线失败。',
        PLUGIN_DISABLED: '侧耳总开关已关闭（PLUGIN_DISABLED）：到后台设置打开总开关后再试。',
      }
      var head
      if (c && hints[c]) head = hints[c]
      else if (c) head = '抓取失败（' + c + '）' + (why ? '：' + why : '。')
      else head = '抓取失败：' + (why || '未知错误')
      if (c && hints[c] && why) return head + '（' + why + '）'
      return head
    }

    /** 实时听失败码 → 可读中文提示。 */
    function liveFailureText(code, message) {
      var c = String(code || '').trim()
      var why = String(message || '').trim()
      var hints = {
        LIVE_ALREADY_RUNNING: '实时听已在运行（LIVE_ALREADY_RUNNING）。',
        AUDIO_DEVICE_UNAVAILABLE: '音频设备不可用（AUDIO_DEVICE_UNAVAILABLE）：检查麦克风 / 系统回放设备。',
        DEVICE_UNAVAILABLE: '音频设备不可用（DEVICE_UNAVAILABLE）：检查麦克风 / 系统回放设备。',
        AUDIO_DEVICE_ERROR: '音频设备出错（AUDIO_DEVICE_ERROR）。',
        MODEL_NOT_CONFIGURED: '流式识别模型未配置（MODEL_NOT_CONFIGURED）。',
        MODEL_LOAD_FAILED: '流式识别模型加载失败（MODEL_LOAD_FAILED）。',
        STREAM_ASR_MODEL_MISSING: '流式识别模型缺失（STREAM_ASR_MODEL_MISSING）。',
        PLUGIN_DISABLED: '侧耳总开关已关闭（PLUGIN_DISABLED）：到后台设置打开总开关后再试。',
      }
      var head
      if (c && hints[c]) head = hints[c]
      else if (c) head = '实时听失败（' + c + '）' + (why ? '：' + why : '。')
      else head = why || '实时听失败'
      if (c && hints[c] && why) return head + '（' + why + '）'
      return head
    }

    /** 实时字幕文本：取最近 withinSec（默认 60）秒内、文本非空的 segments，每条 "[t0–t1] text"。 */
    function liveSegmentsText(segments, withinSec) {
      var list = asArray(segments).filter(function (s) { return s && typeof s.text === 'string' && s.text.trim() })
      if (!list.length) return ''
      var end = 0
      list.forEach(function (s) { var t1 = Number(s.t1); if (isFinite(t1) && t1 > end) end = t1 })
      var limit = withinSec === undefined ? 60 : Number(withinSec)
      var recent = list.filter(function (s) {
        var t1 = Number(s.t1)
        if (!isFinite(t1) || end <= 0 || !isFinite(limit)) return true
        return t1 >= end - limit
      })
      return recent.map(function (s) { return '[' + fmtClock(s.t0) + '–' + fmtClock(s.t1) + '] ' + s.text.trim() }).join('\n')
    }

    /** /switch 返回的开关值（兼容 enabled / on / switch 布尔字段）；缺省返回 fallback。 */
    function readSwitchValue(d, fallback) {
      if (d && typeof d === 'object') {
        if (typeof d.enabled === 'boolean') return d.enabled
        if (typeof d.on === 'boolean') return d.on
        if (typeof d.switch === 'boolean') return d.switch
      }
      return fallback
    }

    // ------------------------------------------------------------------ 文件拖放（拖进面板 → 锁定本地路径；不自动分析）
    var DROP_MEDIA_EXTS = ['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'opus', 'mp4', 'mkv', 'mov', 'webm', 'avi', 'flv', 'ts', 'm4v', 'mpg', 'mpeg', 'wmv', '3gp']

    /** 拖入文件名是否像音视频：扩展名白名单（大小写不敏感）；无扩展名 / 隐藏文件 / 末段为空 → false。 */
    function isDropMediaName(name) {
      var s = String(name === null || name === undefined ? '' : name).trim()
      if (!s) return false
      var base = s.split(/[\\/]/).pop() || ''
      var dot = base.lastIndexOf('.')
      if (dot <= 0 || dot === base.length - 1) return false
      return DROP_MEDIA_EXTS.indexOf(base.slice(dot + 1).toLowerCase()) >= 0
    }

    /** 只接「文件拖动」：dataTransfer.files 非空才算（纯文本拖拽不算）。 */
    function dropHasFiles(e) {
      var dt = e && e.dataTransfer
      return !!(dt && dt.files && dt.files.length > 0)
    }

    /** 拖入中判定：dragenter/dragover 期间 dataTransfer 受保护模式下 files 可能为空，但 types 会含 'Files'。 */
    function dropLooksLikeFiles(e) {
      if (dropHasFiles(e)) return true
      var dt = e && e.dataTransfer
      if (!dt || !dt.types) return false
      try {
        for (var i = 0; i < dt.types.length; i++) {
          if (String(dt.types[i]).toLowerCase() === 'files') return true
        }
      } catch (err) { /* ignore */ }
      return false
    }

    /** drop 的 File → 本地路径：window.__DSH_HOST_PATHS__.pathFor(file)（Electron 44）；缺失时回退 file.path；抛错/空/非字符串 → ''。 */
    function resolveDroppedPath(file) {
      try {
        var api = (typeof window !== 'undefined') ? window.__DSH_HOST_PATHS__ : null
        if (api && typeof api.pathFor === 'function') {
          var p = api.pathFor(file)
          return typeof p === 'string' ? p : ''
        }
        return (file && typeof file.path === 'string') ? file.path : ''
      } catch (e) {
        return ''
      }
    }

    /**
     * drop 核心（不依赖 DOM，可离线直测）：总开关 → 白名单 → 解析路径 → 派发动作。
     * deps: { t, switchOn, resolve?, setTab, setSrc, setDropNote, setDropErr }
     * 成功：setDropErr(null) → setTab('console')（从后台设置切回分析台）→ setSrc(path) → setDropNote('已锁定路径：<文件名>' + 多文件后缀)。
     * 不触碰 busy / liveActive（正在分析 / 实时听时只填输入框、不打断），也绝不调用 doAnalyze（不自动开始分析）。
     * 返回 { accepted, reason, path, name, multiple }；reason ∈ 'off' | 'empty' | 'notmedia' | 'nopath' | null。
     */
    function handleDropFiles(files, deps) {
      var d = deps || {}
      var tr = typeof d.t === 'function' ? d.t : function (k) { return k }
      var list = (files && typeof files.length === 'number') ? files : []
      function reject(reason, msg) {
        if (typeof d.setDropNote === 'function') d.setDropNote(null)
        if (msg && typeof d.setDropErr === 'function') d.setDropErr(msg)
        return { accepted: false, reason: reason, path: '', name: '', multiple: false }
      }
      if (d.switchOn === false) return reject('off', tr('dropOff'))
      if (!list.length) return reject('empty', '')
      var file = list[0]
      var name = String((file && file.name) || '')
      var multiple = list.length > 1
      if (!isDropMediaName(name)) return reject('notmedia', tr('dropNotMedia'))
      var p = ''
      try {
        p = typeof d.resolve === 'function' ? d.resolve(file) : resolveDroppedPath(file)
      } catch (e) { p = '' }
      if (typeof p !== 'string' || !p.trim()) return reject('nopath', tr('dropNoPath'))
      if (typeof d.setDropErr === 'function') d.setDropErr(null)
      if (typeof d.setTab === 'function') d.setTab('console')
      if (typeof d.setSrc === 'function') d.setSrc(p)
      var note = tr('dropLockedPrefix') + name + (multiple ? tr('dropMultiSuffix') : '')
      if (typeof d.setDropNote === 'function') d.setDropNote(note)
      return { accepted: true, reason: null, path: p, name: name, multiple: multiple }
    }

    function fetchJson(path, opts) {
      return fetch(path, opts).then(function (r) {
        return r.text().then(function (txt) {
          var data = null
          try { data = txt ? JSON.parse(txt) : null } catch (e) { data = null }
          if (!data || typeof data !== 'object') {
            throw new Error('接口返回了非 JSON（HTTP ' + r.status + '）')
          }
          if (!r.ok || data.ok === false) {
            var isAuth = r.status === 401 || data.code === 'UNAUTHORIZED'
            var err = new Error(isAuth
              ? '侧耳 sidecar 需要鉴权（UNAUTHORIZED）：请重启 sidecar（运行 start-ear.cmd）后重试。'
              : (data.error || ('HTTP ' + r.status)))
            err.code = data.code
            throw err
          }
          return data
        })
      }).catch(function (e) {
        if (e && e.name === 'TypeError') throw new Error('连接不到 Host 接口（插件可能还没生效，或 Host 路由未加载）')
        throw e
      })
    }

    /** 当前窗口卡片 → 纯文本（复制给当前会话用）。 */
    function buildCard(id, media, win, ask) {
      var w = win || {}
      var range = w.window || {}
      var lines = []
      lines.push('侧耳 · 当前窗口卡片')
      lines.push('媒体：' + ((media && (media.source_name || media.source_path)) || '—') + '（id：' + id + '）')
      lines.push('窗口：[' + fmtClock(range.t0) + '–' + fmtClock(range.t1) + ']（秒）')
      var speech = asArray(w.speech)
      lines.push('')
      lines.push('【物理实测 · 语音】' + (speech.length ? '' : '（无）'))
      speech.forEach(function (s) {
        lines.push('  [' + speakerTag(s.speaker) + '] ' + fmtClock(s.t0) + '–' + fmtClock(s.t1) + '  ' + (s.text || '（无文本）'))
      })
      var ac = asArray(w.acoustics)
      lines.push('')
      lines.push('【物理实测 · 声学】' + (ac.length ? '' : '（无）'))
      ac.forEach(function (a) {
        lines.push('  ' + fmtClock(a.t0) + '–' + fmtClock(a.t1) +
          '  RMS ' + numOrDash(a.rms_db, 1, ' dB') +
          ' · 峰值 ' + numOrDash(a.peak_db, 1, ' dB') +
          ' · F0 ' + numOrDash(a.f0_hz, 1, ' Hz') +
          ' · F0 斜率 ' + normSlope(a.f0_slope) +
          ' · 语速 ' + numOrDash(a.speech_rate, 1, ' 字/秒') +
          ' · 前停顿 ' + numOrDash(a.pause_before, 2, ' 秒'))
      })
      var anchors = asArray(w.anchors)
      lines.push('')
      lines.push('【物理实测 · 锚点帧】' + (anchors.length ? '' : '（无）'))
      anchors.forEach(function (a) { lines.push('  t=' + fmtNum(a.t, 2) + 's  ' + (a.file || '')) })
      var semantic = asArray(w.semantic)
      var askOk = !!(ask && ask.answer)
      lines.push('')
      lines.push('【模型推断 · 语义】' + (semantic.length || askOk ? '' : '还没有深听这个窗口（模型推断，可能不准）'))
      semantic.forEach(function (s) { lines.push('  ' + JSON.stringify(s)) })
      if (askOk) {
        if (ask.question) lines.push('  问：' + ask.question)
        lines.push('  ' + String(ask.answer))
        var askMeta = []
        if (ask.backend) askMeta.push('backend ' + ask.backend)
        if (ask.model) askMeta.push('模型 ' + ask.model)
        var askElapsed = Number(ask.elapsed_s)
        if (ask.elapsed_s !== null && ask.elapsed_s !== undefined && ask.elapsed_s !== '' && isFinite(askElapsed)) {
          askMeta.push('耗时 ' + askElapsed.toFixed(2) + 's')
        }
        if (askMeta.length) lines.push('  — ' + askMeta.join(' · '))
        lines.push('  — 模型推断，可能不准（不可当字轨）' + (ask.disclaimer ? '；sidecar: ' + ask.disclaimer : ''))
      }
      var speakers = asArray(w.speakers)
      lines.push('')
      lines.push('【模型推断 · 说话人】' + (speakers.length ? '' : '未检测到说话人（轻轨模型可能未启用）'))
      speakers.forEach(function (s) {
        lines.push('  [' + speakerTag(s && s.id) + '] ' + fmtClock(s && s.t0) + '–' + fmtClock(s && s.t1))
      })
      var events = asArray(w.events)
      lines.push('【模型推断 · 事件】' + (events.length ? '' : '未检测到事件（轻轨模型可能未启用）'))
      events.forEach(function (e) {
        lines.push('  ' + fmtClock(e && e.t0) + '–' + fmtClock(e && e.t1) + '  ' + eventTopText(e))
      })
      return lines.join('\n')
    }

    // ------------------------------------------------------------------ styles
    var CSS = [
      '.ear-wrap{position:relative;box-sizing:border-box;height:100%;overflow:auto;padding:24px 32px 48px;color:var(--dsw-alias-label-primary);font-size:13px;font-variant-numeric:tabular-nums;font-family:inherit}',
      '.ear-wrap.ear-wrap-embed{padding:10px 12px 56px}',
      '.ear-head{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}',
      '.ear-title{margin:0;font-size:16px;font-weight:600;letter-spacing:.01em}',
      '.ear-badge{border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:2px 9px;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.ear-health{font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '.ear-health[data-on="true"]{color:var(--dsw-alias-state-success-primary)}',
      '.ear-health[data-on="false"]{color:var(--dsw-alias-state-warn-primary)}',
      '.ear-inputrow{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:16px 0 6px}',
      '.ear-input{flex:1;min-width:240px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;color:var(--dsw-alias-label-primary);font-size:12.5px;padding:7px 10px;outline:none;font-family:inherit}',
      '.ear-input:focus{border-color:var(--accent,#10B981)}',
      '.ear-input::placeholder{color:var(--dsw-alias-label-secondary)}',
      '.ear-check{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap;cursor:pointer}',
      '.ear-btn{display:inline-flex;align-items:center;justify-content:center;background:rgba(255,255,255,0.04);border:1px solid var(--border-strong,#374151);border-radius:8px;color:var(--text-primary,#E5E7EB);font-size:12.5px;height:34px;padding:0 14px;cursor:pointer;font-family:inherit;line-height:1;white-space:nowrap}',
      '.ear-btn:hover{border-color:var(--dsw-alias-border-l2)}',
      '.ear-btn:disabled{opacity:.55;cursor:default}',
      '.ear-btn:focus-visible{outline:2px solid var(--accent-soft,#34D399);outline-offset:2px}',
      '.ear-btn-primary{background:#F3F4F6;border-color:#F3F4F6;color:#111827;font-weight:600}',
      '.ear-btn-primary:hover{background:#FFFFFF;border-color:#FFFFFF}',
      '.ear-error{margin:8px 0;color:var(--dsw-alias-state-error-primary);font-size:12.5px;line-height:1.6;white-space:pre-wrap;word-break:break-word}',
      '.ear-hint{font-size:12px;line-height:1.6;color:var(--text-secondary,#9CA3AF)}',
      '.ear-summary{margin:14px 0 10px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}',
      '.ear-summaryline{font-size:13px;font-weight:600;line-height:1.6;word-break:break-all}',
      '.ear-summarysub{font-size:11.5px;line-height:1.7;color:var(--dsw-alias-label-secondary);word-break:break-all}',
      '.ear-player{margin:10px 0 16px}',
      '.ear-media{width:100%;max-height:340px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);display:block}',
      '.ear-cols{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:22px;align-items:start}',
      '@media (max-width:960px){.ear-cols{grid-template-columns:minmax(0,1fr)}}',
      '.ear-col{min-width:0;display:flex;flex-direction:column;gap:16px}',
      '.ear-sec{border:1px solid var(--border-subtle,#262E3B);border-radius:10px;padding:16px;background:var(--bg-card,#161B22);min-width:0}',
      '.ear-h2{margin:0 0 8px;font-size:14px;font-weight:600;color:var(--text-primary,#E5E7EB)}',
      '.ear-srowlist{display:flex;flex-direction:column;gap:4px;max-height:340px;overflow:auto;padding-right:2px}',
      '.ear-srow{display:flex;gap:10px;align-items:flex-start;width:100%;text-align:left;background:transparent;border:1px solid transparent;border-radius:8px;padding:6px 8px;cursor:pointer;font-family:inherit;color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:1.55}',
      '.ear-srow:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.ear-srow[data-sel="true"]{border-color:var(--accent,#10B981);background:var(--dsw-alias-bg-layer-2)}',
      '.ear-ts{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;padding-top:2px}',
      '.ear-stext{flex:1;min-width:0;word-break:break-word}',
      '.ear-spk{flex:none;font-size:10.5px;line-height:1.5;color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:0 6px;white-space:nowrap;margin-top:1px}',
      '.ear-spklist{display:flex;flex-direction:column;gap:4px;max-height:200px;overflow:auto;padding-right:2px}',
      '.ear-spkrow{display:flex;gap:10px;align-items:center;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-primary)}',
      '.ear-evlist{max-height:220px}',
      '.ear-evlist .ear-evrow{height:22px;padding:0 8px;align-items:center;white-space:nowrap;overflow:hidden;box-sizing:border-box}',
      '.ear-evlist .ear-evrow .ear-ts{padding-top:0}',
      '.ear-evlist .ear-evrow .ear-stext{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.ear-empty{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.7;padding:4px 0}',
      '.ear-anchors{display:flex;flex-wrap:wrap;gap:8px}',
      '.ear-anchor{display:flex;flex-direction:column;gap:3px;padding:3px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:transparent;cursor:pointer;font-family:inherit;color:var(--dsw-alias-label-secondary)}',
      '.ear-anchor:hover{border-color:var(--accent,#10B981)}',
      '.ear-thumb{width:108px;height:61px;object-fit:cover;border-radius:5px;background:var(--dsw-alias-bg-layer-2);display:block}',
      '.ear-acap{font-size:10.5px;text-align:center}',
      '.ear-tablewrap{overflow-x:auto}',
      '.ear-table{width:100%;border-collapse:collapse;font-size:11.5px;white-space:nowrap}',
      '.ear-table th{font-weight:600;color:var(--dsw-alias-label-secondary);text-align:right;padding:4px 6px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.ear-table th:first-child,.ear-table td:first-child{text-align:left}',
      '.ear-table td{padding:4px 6px;text-align:right;border-bottom:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary)}',
      '.ear-arow{cursor:pointer}',
      '.ear-arow:hover td{background:var(--dsw-alias-bg-layer-2)}',
      '.ear-card{display:flex;flex-direction:column;gap:8px}',
      '.ear-cardhead{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap}',
      '.ear-cardbody{display:flex;flex-direction:column;gap:8px}',
      '.ear-zone{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:8px 10px;background:var(--dsw-alias-bg-base)}',
      '.ear-zone-gray{border-style:dashed;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}',
      '.ear-zonehead{font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-secondary);margin-bottom:4px}',
      '.ear-kv{font-size:12px;line-height:1.65;word-break:break-word}',
      '.ear-kv-sec{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary);margin-top:6px}',
      '.ear-answer{font-size:12.5px;line-height:1.7;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:8px 10px}',
      '.ear-disclaimer{font-size:11px;line-height:1.6;color:var(--dsw-alias-state-warn-primary)}',
      '.ear-askrow{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px}',
      '.ear-askinput{flex:1;min-width:180px;padding:5px 8px;font-size:12px}',
      '.ear-live{margin-top:14px}',
      '.ear-livebar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:6px 0}',
      '.ear-select{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;color:var(--dsw-alias-label-primary);font-size:12.5px;padding:5px 8px;font-family:inherit;outline:none}',
      '.ear-live-segs{display:flex;flex-direction:column;gap:3px;max-height:200px;overflow:auto;margin:6px 0;border-top:1px solid var(--dsw-alias-border-l1);border-bottom:1px solid var(--dsw-alias-border-l1);padding:6px 0}',
      '.ear-live-partial{font-size:12.5px;line-height:1.6;color:var(--accent-soft,#34D399);white-space:pre-wrap;word-break:break-word;margin:4px 0}',
      '.ear-tabs{display:flex;gap:6px;align-items:center;margin:14px 0 2px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.ear-tab{background:transparent;border:0;border-bottom:2px solid transparent;padding:6px 12px;font-size:13px;color:var(--dsw-alias-label-secondary);cursor:pointer;font-family:inherit}',
      '.ear-tab[data-on="true"]{color:var(--text-primary,#E5E7EB);border-bottom-color:var(--accent,#10B981);font-weight:600}',
      '.ear-pane{margin-top:4px}',
      '.ear-admin{display:flex;flex-direction:column;gap:14px;margin-top:12px;min-width:0}',
      '.ear-adminsec{display:flex;flex-direction:column;gap:8px}',
      '.ear-adminsec .ear-h2{margin:0}',
      '.ear-kpi-row{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;min-width:0}',
      '.ear-kpi{display:flex;flex-direction:column;gap:4px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:8px 10px;min-width:0}',
      '.ear-kpi-top{display:flex;justify-content:space-between;align-items:baseline;gap:6px;min-width:0}',
      '.ear-kpi-lbl{font-size:11.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.ear-kpi-val{font-size:12.5px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.ear-kpi-val.ear-lvl-green{color:var(--dsw-alias-state-success-primary)}',
      '.ear-kpi-val.ear-lvl-yellow{color:var(--dsw-alias-state-warn-primary)}',
      '.ear-kpi-val.ear-lvl-red{color:var(--dsw-alias-state-error-primary)}',
      '.ear-kpi-val.ear-lvl-idle{color:var(--dsw-alias-state-idle-primary)}',
      '.ear-kpi-track{height:4px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);overflow:hidden}',
      '.ear-kpi-fill{height:100%;border-radius:999px;background:var(--dsw-alias-label-secondary);transition:width .3s ease}',
      '.ear-kpi-fill.ear-lvl-green{background:var(--dsw-alias-state-success-primary)}',
      '.ear-kpi-fill.ear-lvl-yellow{background:var(--dsw-alias-state-warn-primary)}',
      '.ear-kpi-fill.ear-lvl-red{background:var(--dsw-alias-state-error-primary)}',
      '.ear-kpi-fill.ear-lvl-idle{background:var(--dsw-alias-state-idle-primary)}',
      '.ear-kpi-sub{font-size:10.5px;line-height:1.4;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '@media (max-width:900px){.ear-kpi-row{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '.ear-lockzone{transition:opacity .22s,filter .22s}',
      '.ear-lockzone[data-locked="true"]{opacity:.42;filter:grayscale(.45);pointer-events:none}',
      '.ear-loadpct{font-size:12px;font-weight:600;font-variant-numeric:tabular-nums}',
      '.ear-loadpct.ear-lvl-green{color:var(--dsw-alias-state-success-primary)}',
      '.ear-loadpct.ear-lvl-yellow{color:var(--dsw-alias-state-warn-primary)}',
      '.ear-loadpct.ear-lvl-red{color:var(--dsw-alias-state-error-primary)}',
      '.ear-loadpct.ear-lvl-idle{color:var(--dsw-alias-state-idle-primary)}',
      '.ear-loadtrack{height:6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);overflow:hidden}',
      '.ear-loadfill{height:100%;border-radius:999px;background:var(--accent,#10B981);transition:width .3s ease}',
      '.ear-admin-optag{font-size:12px;font-weight:600;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:1px 8px;background:var(--dsw-alias-bg-layer-2);white-space:nowrap}',
      '.ear-pipecard{width:100%;min-width:0}',
      '.ear-pipecard.is-idle{padding:10px 16px}',
      '.ear-pipecard.is-idle .ear-pipe-head{margin-bottom:2px}',
      '.ear-pipecard.is-idle .ear-empty{padding:2px 0}',
      '.ear-pipe-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:6px}',
      '.ear-pipe-head .ear-h2{margin:0;font-size:14px}',
      '.ear-pipe-headright{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}',
      '.ear-pipe-elapsed{font-size:11.5px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.ear-pipe-meta{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin:4px 0 8px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.ear-pipe-meta .ear-kv{color:var(--dsw-alias-label-primary)}',
      '.ear-pipe-prog{display:flex;flex-direction:column;gap:4px;margin-bottom:8px}',
      '.ear-pipe-proghead{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.ear-pipe-layers{display:flex;flex-direction:column;gap:0;min-width:0}',
      '.ear-layer{display:flex;flex-direction:column;gap:6px;border:1px solid var(--dsw-alias-border-l1);border-radius:11px;background:var(--dsw-alias-bg-layer-1);padding:9px 11px 10px;min-width:0}',
      '.ear-layer.is-dormant{border-style:dashed;opacity:.62}',
      '.ear-layer[data-layer-state="error"]{border-color:var(--dsw-alias-state-error-primary)}',
      '.ear-layer[data-layer="other"]{border-style:dashed}',
      '.ear-layerhead{display:flex;align-items:baseline;gap:8px;min-width:0}',
      '.ear-layername{flex:1 1 auto;min-width:0;font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.ear-layerfrac{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.ear-layerdormant{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary);border:1px dashed var(--dsw-alias-border-l1);border-radius:999px;padding:0 7px;white-space:nowrap}',
      '.ear-node-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;min-width:0}',
      '.ear-node-grid[data-grid="tracks"]{grid-template-columns:repeat(6,minmax(0,1fr))}',
      '@media (max-width:1100px){.ear-node-grid[data-grid="tracks"]{grid-template-columns:repeat(3,minmax(0,1fr))}}',
      '@media (max-width:900px){.ear-node-grid[data-grid="tracks"]{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '@media (max-width:520px){.ear-node-grid,.ear-node-grid[data-grid="tracks"]{grid-template-columns:minmax(0,1fr)}}',
      '.ear-layerempty{font-size:11px;color:var(--dsw-alias-label-secondary);padding:2px 0}',
      '.ear-stagerow{position:relative;display:flex;flex-direction:column;gap:3px;font-size:12px;line-height:1.5;padding:8px 9px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:var(--dsw-alias-bg-base);overflow:hidden;min-width:0;transition:border-color .22s,background-color .22s,opacity .22s}',
      '.ear-nodehead{display:flex;align-items:baseline;gap:6px;flex-wrap:nowrap;min-width:0}',
      '.ear-stagesym{flex:none;width:14px;text-align:center;font-weight:700}',
      '.ear-stagelbl{flex:1 1 auto;min-width:0;font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.ear-stagems{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.ear-nodemeta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}',
      '.ear-modelbadge{font-size:10.5px;line-height:1.5;color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:0 6px;background:var(--dsw-alias-bg-layer-2);white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}',
      '.ear-nodestatus{font-size:10.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.ear-gate-txt{color:var(--dsw-alias-state-warn-primary);font-weight:600;white-space:normal;text-align:left}',
      '.ear-stagedetail{font-size:11px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}',
      '.ear-stagerow[data-state="running"]{border-color:var(--accent,#10B981);background:var(--dsw-alias-bg-layer-2);box-shadow:inset 3px 0 0 var(--accent,#10B981)}',
      '.ear-stagerow[data-state="running"] .ear-stagesym{color:var(--accent-soft,#34D399)}',
      '.ear-stagerow[data-state="done"]{border-color:var(--dsw-alias-state-success-primary)}',
      '.ear-stagerow[data-state="done"] .ear-stagesym{color:var(--dsw-alias-state-success-primary)}',
      '.ear-stagerow[data-state="pending"]{color:var(--dsw-alias-label-secondary)}',
      '.ear-stagerow[data-state="skipped"]{border-style:dashed;opacity:.48}',
      '.ear-stagerow[data-state="error"]{border-color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-bg-layer-2)}',
      '.ear-stagerow[data-state="error"] .ear-stagesym{color:var(--dsw-alias-state-error-primary)}',
      '.ear-stagerow[data-gate="true"]{border-style:solid;border-color:var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-bg-layer-2);opacity:1}',
      '.ear-stagerow[data-gate="true"] .ear-stagesym{color:var(--dsw-alias-state-warn-primary)}',
      '.ear-pulse-dot{position:absolute;top:7px;right:7px;width:6px;height:6px;border-radius:50%;background:var(--accent,#10B981);animation:earPulse 1.6s ease-out infinite;pointer-events:none}',
      '@keyframes earPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.32;transform:scale(1.7)}}',
      '.ear-shimmer{position:absolute;left:0;bottom:0;height:2px;width:42%;background:linear-gradient(90deg,transparent,var(--accent-soft,#34D399),transparent);animation:earSlide 1.3s linear infinite;pointer-events:none}',
      '@keyframes earSlide{from{transform:translateX(-100%)}to{transform:translateX(260%)}}',
      '.ear-cost-track{position:absolute;left:0;right:0;bottom:0;height:3px;background:transparent}',
      '.ear-cost-fill{height:100%;background:var(--dsw-alias-state-success-primary);opacity:.72;transition:width .3s ease}',
      '.ear-pipe-wrap{display:block;width:100%;height:22px;flex:none}',
      '.ear-pipe-line{fill:none;stroke:var(--dsw-alias-border-l2);stroke-width:1.5;vector-effect:non-scaling-stroke}',
      '.ear-pipe-line.is-done{stroke:var(--dsw-alias-state-success-primary)}',
      '.ear-pipe-line.is-active{stroke:var(--accent,#10B981);stroke-dasharray:6 6;animation:earFlow .9s linear infinite}',
      '@keyframes earFlow{to{stroke-dashoffset:-24}}',
      '@media (prefers-reduced-motion: reduce){.ear-pulse-dot,.ear-shimmer,.ear-pipe-line.is-active{animation:none}}',
      '.ear-admin-last{font-size:12px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border:1px dashed var(--dsw-alias-border-l1);border-radius:8px;padding:6px 8px}',
      '.ear-pipe-lastwrap{margin-top:8px}',
      '.ear-pipe-layers-last{opacity:.72}',
      '.ear-pipe-layers-last .ear-pulse-dot,.ear-pipe-layers-last .ear-shimmer,.ear-pipe-layers-last .ear-pipe-line.is-active{animation:none}',
      '.ear-redline-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;background:var(--bg-inset,#11161D);border:1px solid var(--border-subtle,#262E3B);border-left:3px solid var(--warn,#F59E0B);border-radius:8px;padding:9px 48px 9px 12px;min-width:0}',
      '.ear-redline-strip{flex:1 1 260px;min-width:0;font-size:12px;line-height:1.6;color:var(--text-secondary,#9CA3AF);white-space:normal;word-break:break-word}',
      '.ear-redline-more{flex:none;font-size:12px;color:var(--text-secondary,#9CA3AF)}',
      '.ear-redline-sum{cursor:pointer;color:var(--text-secondary,#9CA3AF);white-space:nowrap;font-size:12px;list-style:none}',
      '.ear-redline-sum::-webkit-details-marker{display:none}',
      '.ear-redline-sum:hover{color:var(--accent-soft,#34D399)}',
      '.ear-redline-body{display:flex;flex-direction:column;gap:4px;margin-top:6px;padding-top:6px;border-top:1px solid var(--border-subtle,#262E3B)}',
      '.ear-redline-body .ear-kv{font-size:12px;line-height:1.6;color:var(--text-secondary,#9CA3AF)}',
      '.ear-head .ear-switchpill-wrap{margin-left:auto}',
      '.ear-switchpill-wrap{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}',
      '.ear-switchpill-label{font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.ear-switchpill{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:600;padding:4px 10px;cursor:pointer;font-family:inherit;transition:border-color .22s,color .22s,background-color .22s}',
      '.ear-switchpill.is-on{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-label-primary)}',
      '.ear-switchpill:disabled{opacity:.55;cursor:default}',
      '.ear-switchpill-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary)}',
      '.ear-switchpill.is-on .ear-switchpill-dot{background:var(--dsw-alias-state-success-primary)}',
      '.ear-switchpill-txt{white-space:nowrap}',
      '.ear-switchpill-wrap .ear-error{margin:0;font-size:11px;flex-basis:100%;text-align:right}',
      '.ear-dropoverlay{position:absolute;left:8px;right:8px;top:8px;bottom:8px;z-index:10;display:flex;align-items:center;justify-content:center;border:2px dashed var(--accent,#10B981);border-radius:12px;background:var(--dsw-alias-bg-layer-2);pointer-events:none}',
      '.ear-dropoverlay-txt{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary);letter-spacing:.02em}',
      '.ear-dropnote{font-size:12px;line-height:1.6;color:var(--dsw-alias-state-success-primary);margin:6px 0 2px;word-break:break-all}',
      '.ear-drop-err{margin:6px 0 2px}',
      '.ear-limitscard{display:flex;flex-direction:column;gap:8px}',
      '.ear-limitsgrid{display:flex;flex-wrap:wrap;gap:14px;align-items:flex-start}',
      '.ear-limitfield{display:flex;flex-direction:column;gap:4px;min-width:0;flex:0 1 200px;width:200px;max-width:100%}',
      '.ear-limitlbl{font-size:12px;font-weight:600;color:var(--text-primary,#E5E7EB)}',
      '.ear-limitinputwrap{position:relative;display:block;width:100%;min-width:0}',
      '.ear-limitinput{width:100%;box-sizing:border-box;height:34px;background:var(--bg-inset,#11161D);border:1px solid var(--border-subtle,#262E3B);border-radius:8px;color:var(--text-primary,#E5E7EB);font-size:12.5px;padding:0 44px 0 10px;outline:none;font-family:inherit;font-variant-numeric:tabular-nums}',
      '.ear-limitinput:focus{border-color:var(--accent,#10B981);box-shadow:0 0 0 2px rgba(16,185,129,0.14)}',
      '.ear-limitinput:disabled{opacity:.55}',
      '.ear-limitunit{position:absolute;right:10px;top:50%;transform:translateY(-50%);font-size:12px;color:var(--text-muted,#6B7280);pointer-events:none;line-height:1}',
      '.ear-limitstats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;background:transparent;border:0;border-radius:0;padding:0}',
      '.ear-limitrow{display:flex;flex-direction:column;gap:4px;background:var(--bg-inset,#11161D);border:1px solid var(--border-subtle,#262E3B);border-radius:8px;padding:10px 12px;font-size:12px;line-height:1.4;min-width:0}',
      '.ear-limitrow .ear-kv{font-size:12px;line-height:1.4;color:var(--text-secondary,#9CA3AF)}',
      '.ear-limitrow-em{margin-top:0;padding-top:10px;border-top:1px solid var(--border-subtle,#262E3B);border-left:1px solid var(--border-subtle,#262E3B)}',
      '.ear-limitrow-em .ear-kv{color:var(--text-secondary,#9CA3AF);font-weight:400}',
      '.ear-limitrow-em .ear-limitval{color:var(--text-primary,#E5E7EB);font-weight:600}',
      '.ear-limitval{color:var(--text-primary,#E5E7EB);font-size:16px;font-weight:600;line-height:1.3;font-variant-numeric:tabular-nums;text-align:left;word-break:break-word;overflow-wrap:anywhere}',
      '.ear-membar{display:flex;flex-direction:column;gap:5px;min-width:0}',
      '.ear-membar-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:12px;line-height:1.5;color:var(--text-secondary,#9CA3AF)}',
      '.ear-membar-val{font-variant-numeric:tabular-nums;color:var(--text-primary,#E5E7EB);font-weight:600;white-space:nowrap}',
      '.ear-membar-track{height:6px;border-radius:999px;background:var(--bg-inset,#11161D);border:1px solid var(--border-subtle,#262E3B);overflow:hidden}',
      '.ear-membar-fill{height:100%;border-radius:999px;background:var(--accent,#10B981);transition:width .3s ease}',
      '.ear-membar-fill.is-warn{background:var(--warn,#F59E0B)}',
      '.ear-membar-fill.is-danger{background:var(--danger,#EF4444)}',
      '@media (max-width:640px){.ear-limitsgrid{flex-direction:column}.ear-limitfield{flex:1 1 auto;width:100%}.ear-limitstats{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '.ear-limits-ok{font-size:12px;color:var(--dsw-alias-state-success-primary);line-height:1.6}',
      '.ear-limits-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.ear-switch-off-banner{margin:10px 0 4px;padding:8px 12px;border-radius:8px;background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-bg-base);font-size:13px;font-weight:600}',
      '.ear-badge-off{border-color:var(--dsw-alias-state-idle-primary);color:var(--dsw-alias-label-secondary)}',
      '.ear-copyrow{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.ear-hidden-ta{position:absolute;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none}',
      '.ear-foot{margin-top:6px}',
    ].join('\n')

    // ------------------------------------------------------------------ icon
    function EarIcon(props) {
      var s = Number(props && props.size) || 16
      return h('svg', {
        viewBox: '0 0 16 16', width: s, height: s, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', 'data-dsh-panel-entry': PANEL_ID, style: { display: 'block' },
      }, [
        h('path', { key: 'p1', d: 'M6.2 13.4c-1.1-.6-1.7-1.9-1.7-3.5 0-2.7 1.6-4.9 4-4.9 2.2 0 3.7 1.6 3.7 3.7 0 1.7-.9 2.8-2.2 3.4-.8.4-1.2.8-1.2 1.6v.6c0 .5-.4.9-.9.9s-.9-.4-.9-.9v-.7' }),
        h('path', { key: 'p2', d: 'M6.8 9.6c-.4-.3-.6-.8-.6-1.3 0-1 .7-1.8 1.7-1.8.8 0 1.4.6 1.4 1.4 0 .6-.3 1.1-.8 1.4' }),
        h('path', { key: 'p3', d: 'M12.4 2.9c.9.9 1.4 2.1 1.4 3.5 0 .8-.1 1.5-.4 2.1' }),
      ])
    }

    // ------------------------------------------------------------------ page
    function EarPage(props) {
      var t = props && props.t ? props.t : function (k) { return k }
      var embedded = props && props.embedded === true
      var [src, setSrc] = useState('')
      var [deep, setDeep] = useState(false)
      var [busy, setBusy] = useState(false)
      var [error, setError] = useState(null)
      var [data, setData] = useState(null)
      var [win, setWin] = useState(null)
      var [winBusy, setWinBusy] = useState(false)
      var [winError, setWinError] = useState(null)
      var [selKey, setSelKey] = useState(null)
      var [copyNote, setCopyNote] = useState(null)
      var [health, setHealth] = useState(null)
      var [askResult, setAskResult] = useState(null)
      var [askBusy, setAskBusy] = useState(false)
      var [askError, setAskError] = useState(null)
      var [askQ, setAskQ] = useState('')
      var [busyKind, setBusyKind] = useState(null)
      var [liveSource, setLiveSource] = useState('loopback')
      var [liveActive, setLiveActive] = useState(false)
      var [liveBusy, setLiveBusy] = useState(false)
      var [liveErr, setLiveErr] = useState(null)
      var [liveSnap, setLiveSnap] = useState(null)
      var [liveLast, setLiveLast] = useState(null)
      var [liveCopyNote, setLiveCopyNote] = useState(null)
      var [tab, setTab] = useState('console')
      var [switchOn, setSwitchOn] = useState(null)
      var [switchBusy, setSwitchBusy] = useState(false)
      var [switchErr, setSwitchErr] = useState(null)
      var [dropActive, setDropActive] = useState(false)
      var [dropNote, setDropNote] = useState(null)
      var [dropErr, setDropErr] = useState(null)

      var mediaRef = useRef(null)
      var reqSeq = useRef(0)
      var askSeq = useRef(0)
      var switchSeq = useRef(0)
      var dropDepth = useRef(0)
      var liveSnapRef = useRef(null)
      var liveActiveRef = useRef(false)
      var liveCopyTimer = useRef(null)
      var liveTaRef = useRef(null)
      var copyTimer = useRef(null)
      var taRef = useRef(null)
      var mounted = useRef(true)
      liveActiveRef.current = liveActive

      useEffect(function () {
        mounted.current = true
        fetchJson('/api/our-ear/health').then(function (d) {
          if (mounted.current) setHealth({ ok: true, version: d.version || '', notes: asArray(d.notes) })
        }).catch(function (e) {
          if (mounted.current) setHealth({ ok: false, error: String((e && e.message) || e) })
        })
        // M5 总开关：面板挂载时读一次状态（读不到按「开启」处理，不误伤分析台）
        fetchJson('/api/our-ear/switch').then(function (d) {
          if (mounted.current) setSwitchOn(readSwitchValue(d, true))
        }).catch(function () {
          if (mounted.current) setSwitchOn(function (prev) { return prev === null ? true : prev })
        })
        return function () {
          mounted.current = false
          if (copyTimer.current) clearTimeout(copyTimer.current)
          if (liveCopyTimer.current) clearTimeout(liveCopyTimer.current)
          // 离开面板时若还在实时听，fire-and-forget 让 sidecar 停掉（不常开麦）
          if (liveActiveRef.current) {
            liveActiveRef.current = false
            try {
              fetch('/api/our-ear/live/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(function () {})
            } catch (e) { /* ignore */ }
          }
        }
      }, [])

      // 实时听轮询（只有点了「开始听」、liveActive=true 后才有；每 1s 一次 /live）
      useEffect(function () {
        if (!liveActive) return undefined
        var stopped = false
        function tick() {
          fetchJson('/api/our-ear/live').then(function (d) {
            if (stopped || !mounted.current) return
            var prevSnap = liveSnapRef.current
            liveSnapRef.current = d
            setLiveSnap(d)
            if (d.active === true) return
            // 空闲自动停（或外部停止）：停止轮询并保留最后一段字幕
            setLiveActive(false)
            setLiveBusy(false)
            var segs = asArray(d.segments)
            if (!segs.length && prevSnap && prevSnap.segments) segs = asArray(prevSnap.segments)
            setLiveLast({
              segments: segs,
              duration_s: (d.elapsed_s !== undefined && d.elapsed_s !== null) ? d.elapsed_s : (prevSnap && prevSnap.elapsed_s),
              source: d.source || (prevSnap && prevSnap.source) || null,
            })
          }).catch(function (e) {
            if (stopped || !mounted.current) return
            setLiveActive(false)
            setLiveBusy(false)
            setLiveErr(t('livePollFailed') + liveFailureText(e && e.code, e && e.message))
          })
        }
        tick()
        var timer = setInterval(tick, 1000)
        return function () { stopped = true; clearInterval(timer) }
      }, [liveActive])

      function openWindow(id, t0, t1, key) {
        var seq = ++reqSeq.current
        askSeq.current += 1
        setAskResult(null); setAskError(null); setAskBusy(false)
        setSelKey(key)
        setWinBusy(true)
        setWinError(null)
        fetchJson('/api/our-ear/window', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: id, t0: Number(t0) || 0, t1: Number(t1) || 0 }),
        }).then(function (d) {
          if (mounted.current && seq === reqSeq.current) { setWin(d); setWinBusy(false) }
        }).catch(function (e) {
          if (mounted.current && seq === reqSeq.current) {
            setWin(null); setWinError(String((e && e.message) || e)); setWinBusy(false)
          }
        })
      }

      function doAnalyze() {
        var p = String(src || '').trim()
        if (!p) { setError(t('needPath')); return }
        if (busy) return
        if (switchOn === false) return
        var isUrl = /^https?:\/\//i.test(p)
        setBusy(true); setBusyKind(isUrl ? 'url' : 'file'); setError(null); setData(null); setWin(null); setWinError(null)
        setSelKey(null); setCopyNote(null); reqSeq.current += 1
        askSeq.current += 1
        setAskResult(null); setAskError(null); setAskBusy(false)
        fetchJson(isUrl ? '/api/our-ear/fetch' : '/api/our-ear/analyze', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(isUrl ? { url: p } : (deep ? { src: p, deep: true } : { src: p })),
        }).then(function (d) {
          if (!mounted.current) return
          setData(d)
          setBusy(false); setBusyKind(null)
          var tl = d.timeline || {}
          var sp = asArray(tl.speech)
          var dur = Number((d.media || tl.media || {}).duration) || 0
          if (sp.length) openWindow(d.id, sp[0].t0, sp[0].t1, 0)
          else openWindow(d.id, 0, Math.min(dur || 5, 5), null)
        }).catch(function (e) {
          if (!mounted.current) return
          setBusy(false); setBusyKind(null)
          if (e && e.code === 'PLUGIN_DISABLED') setSwitchOn(false)
          setError(isUrl ? fetchFailureText(e && e.code, e && e.message) : String((e && e.message) || e))
        })
      }

      function seek(t0) {
        var el = mediaRef.current
        if (!el) return
        try { el.currentTime = Number(t0) || 0 } catch (e) { /* ignore */ }
        try {
          var p = el.play()
          if (p && typeof p.catch === 'function') p.catch(function () { /* autoplay / interrupt */ })
        } catch (e) { /* ignore */ }
      }

      function onAcousticClick(a, i) {
        var sp = asArray((data && data.timeline && data.timeline.speech) || [])
        if (i >= 0 && i < sp.length) {
          seek(sp[i].t0)
          openWindow(data.id, sp[i].t0, sp[i].t1, i)
        } else {
          seek(a.t0)
          openWindow(data.id, a.t0, a.t1, null)
        }
      }

      function onAnchorClick(a) {
        var tSec = Number(a.t) || 0
        seek(tSec)
        var sp = asArray((data && data.timeline && data.timeline.speech) || [])
        var idx = -1
        for (var i = 0; i < sp.length; i++) {
          if (tSec >= Number(sp[i].t0) - 0.01 && tSec <= Number(sp[i].t1) + 0.01) { idx = i; break }
        }
        if (idx >= 0) {
          openWindow(data.id, sp[idx].t0, sp[idx].t1, idx)
        } else {
          var duration = Number((media && media.duration) || 0)
          var end = duration > 0 ? Math.min(tSec + 2, duration) : tSec + 2
          openWindow(data.id, tSec, end, null)
        }
      }

      function onEventClick(ev) {
        var t0 = Number(ev && ev.t0) || 0
        var t1 = Number(ev && ev.t1)
        if (!isFinite(t1) || t1 < t0) t1 = t0
        seek(t0)
        openWindow(data.id, t0, t1, null)
      }

      function doAsk() {
        if (!data || !win || askBusy) return
        if (switchOn === false) return
        var range = win.window || {}
        var t0 = Number(range.t0)
        var t1 = Number(range.t1)
        if (!isFinite(t0) || !isFinite(t1) || t1 <= t0) { setAskError(t('askWindowMissing')); return }
        var seq = ++askSeq.current
        var q = String(askQ || '').trim() || DEFAULT_ASK_QUESTION
        setAskBusy(true); setAskError(null); setAskResult(null)
        fetchJson('/api/our-ear/ask', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: data.id, t0: t0, t1: t1, question: q }),
        }).then(function (d) {
          if (!mounted.current || seq !== askSeq.current) return
          setAskBusy(false)
          setAskResult(Object.assign({}, d, { question: q }))
        }).catch(function (e) {
          if (!mounted.current || seq !== askSeq.current) return
          setAskBusy(false); setAskResult(null)
          if (e && e.code === 'PLUGIN_DISABLED') setSwitchOn(false)
          setAskError(askFailureText(e && e.code, e && e.message))
        })
      }

      function showCopyNote(msg) {
        setCopyNote(msg)
        if (copyTimer.current) clearTimeout(copyTimer.current)
        copyTimer.current = setTimeout(function () { if (mounted.current) setCopyNote(null) }, 2400)
      }

      function showLiveCopyNote(msg) {
        setLiveCopyNote(msg)
        if (liveCopyTimer.current) clearTimeout(liveCopyTimer.current)
        liveCopyTimer.current = setTimeout(function () { if (mounted.current) setLiveCopyNote(null) }, 2400)
      }

      function doStartLive() {
        if (liveBusy || liveActive) return
        if (switchOn === false) return
        setLiveBusy(true); setLiveErr(null); setLiveCopyNote(null)
        fetchJson('/api/our-ear/live/start', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ source: liveSource }),
        }).then(function (d) {
          if (!mounted.current) return
          liveActiveRef.current = true
          setLiveBusy(false)
          setLiveLast(null)
          var initial = { active: true, source: d.source || liveSource, elapsed_s: 0, segments: [], partial: '', level_db: null }
          liveSnapRef.current = initial
          setLiveSnap(initial)
          setLiveActive(true)
        }).catch(function (e) {
          if (!mounted.current) return
          setLiveBusy(false)
          if (e && e.code === 'LIVE_ALREADY_RUNNING') {
            liveActiveRef.current = true
            setLiveErr(t('liveAlreadyRunning'))
            setLiveActive(true)
            return
          }
          if (e && e.code === 'PLUGIN_DISABLED') setSwitchOn(false)
          setLiveErr(t('liveStartFailed') + liveFailureText(e && e.code, e && e.message))
        })
      }

      function doToggleSwitch(next) {
        if (switchBusy) return
        var seq = ++switchSeq.current
        setSwitchBusy(true); setSwitchErr(null)
        // 关开关前先停实时听（sidecar 也会自动 stop）；即便 stop 失败也继续关开关
        var stopFirst = Promise.resolve()
        if (next === false && liveActiveRef.current) {
          stopFirst = fetchJson('/api/our-ear/live/stop', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
          }).catch(function () { /* sidecar 也会自动 stop */ })
        }
        stopFirst.then(function () {
          return fetchJson('/api/our-ear/switch', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: next, on: next }),
          })
        }).then(function (d) {
          if (!mounted.current || seq !== switchSeq.current) return
          setSwitchBusy(false)
          var val = readSwitchValue(d, next)
          setSwitchOn(val)
          if (val === false && liveActiveRef.current) {
            // 关掉后本地实时听收尾：停止轮询并保留最后一段字幕
            liveActiveRef.current = false
            setLiveActive(false)
            setLiveBusy(false)
            var snap = liveSnapRef.current
            if (snap && asArray(snap.segments).length) {
              setLiveLast({ segments: asArray(snap.segments), duration_s: snap.elapsed_s, source: snap.source || null })
            }
          }
        }).catch(function (e) {
          if (!mounted.current || seq !== switchSeq.current) return
          setSwitchBusy(false)
          setSwitchErr(t('switchFail') + String((e && e.message) || e))
        })
      }

      function doStopLive() {
        if (liveBusy) return
        setLiveBusy(true); setLiveErr(null)
        var snapBefore = liveSnapRef.current
        fetchJson('/api/our-ear/live/stop', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
        }).then(function (d) {
          if (!mounted.current) return
          liveActiveRef.current = false
          setLiveBusy(false)
          setLiveActive(false)
          var segs = asArray(d.segments)
          if (!segs.length && snapBefore && snapBefore.segments) segs = asArray(snapBefore.segments)
          setLiveLast({
            segments: segs,
            duration_s: (d.duration_s !== undefined && d.duration_s !== null) ? d.duration_s : (snapBefore && snapBefore.elapsed_s),
            source: (snapBefore && snapBefore.source) || liveSource,
          })
        }).catch(function (e) {
          if (!mounted.current) return
          setLiveBusy(false)
          setLiveErr(t('liveStopFailed') + liveFailureText(e && e.code, e && e.message))
        })
      }

      var tl = (data && data.timeline) || {}
      var media = (data && (data.media || tl.media)) || null
      var speech = asArray(tl.speech)
      var speakers = asArray(tl.speakers)
      var events = asArray(tl.events)
      var acoustics = asArray(tl.acoustics)
      var anchors = asArray(tl.anchors)
      if (!anchors.length && data) anchors = asArray(data.frames)
      var notes = asArray(tl.notes)
      var isVideo = !!(media && (media.kind === 'video' || media.has_video))
      var fileBase = data ? '/api/our-ear/file?id=' + encodeURIComponent(data.id) : ''
      var cardText = data && win ? buildCard(data.id, media, win, askResult) : ''
      var healthOk = !!(health && health.ok)

      var liveSegs = asArray(liveActive
        ? ((liveSnap && liveSnap.segments) || [])
        : ((liveLast && liveLast.segments) || (liveSnap && liveSnap.segments) || []))
      var livePartial = liveActive && liveSnap && liveSnap.partial ? String(liveSnap.partial) : ''
      var liveElapsed = liveActive
        ? Number(liveSnap && liveSnap.elapsed_s)
        : Number((liveLast && liveLast.duration_s) || NaN)
      var liveLevel = (liveActive && liveSnap && liveSnap.level_db !== null && liveSnap.level_db !== undefined && liveSnap.level_db !== '')
        ? Number(liveSnap.level_db) : null
      var liveSourceShown = liveActive ? ((liveSnap && liveSnap.source) || liveSource) : liveSource
      var liveCopyText = liveSegmentsText(liveSegs)

      function copyLive() {
        if (!liveCopyText) { showLiveCopyNote(t('copyLiveEmpty')); return }
        var fallback = function () {
          var ta = liveTaRef.current
          if (!ta) { showLiveCopyNote(t('copyLiveFailed')); return }
          try {
            ta.focus(); ta.select()
            var ok = document.execCommand && document.execCommand('copy')
            showLiveCopyNote(ok ? t('copiedLive') : t('copyLiveFailed'))
          } catch (e) { showLiveCopyNote(t('copyLiveFailed')) }
        }
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(liveCopyText).then(function () { showLiveCopyNote(t('copiedLive')) }, fallback)
        } else fallback()
      }

      function copyCard() {
        if (!data || !win) return
        var text = cardText
        var fallback = function () {
          var ta = taRef.current
          if (!ta) { showCopyNote(t('copyFailed')); return }
          try {
            ta.focus(); ta.select()
            var ok = document.execCommand && document.execCommand('copy')
            showCopyNote(ok ? t('copied') : t('copyFailed'))
          } catch (e) { showCopyNote(t('copyFailed')) }
        }
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(text).then(function () { showCopyNote(t('copied')) }, fallback)
        } else {
          fallback()
        }
      }

      // ---- header
      var healthText = health === null
        ? t('healthChecking')
        : healthOk
          ? t('healthOk') + (health.version ? ' v' + health.version : '')
          : t('healthDown') + (health.error ? '（' + health.error + '）' : '')

      var header = h('div', { className: 'ear-head' }, [
        h('h1', { key: 'title', className: 'ear-title' }, t('title')),
        h('span', { key: 'badge', className: 'ear-badge' }, t('badge')),
        switchOn === false ? h('span', { key: 'offbadge', className: 'ear-badge ear-badge-off', 'data-switch-badge': 'true' }, t('switchOffBadge')) : null,
        h('span', { key: 'health', className: 'ear-health', 'data-on': health === null ? 'idle' : (healthOk ? 'true' : 'false') }, healthText),
        h(SwitchPill, { key: 'pill', t: t, switchOn: switchOn, switchBusy: switchBusy, switchErr: switchErr, onToggleSwitch: doToggleSwitch }),
      ])

      var inputRow = h('div', { className: 'ear-inputrow' }, [
        h('input', {
          key: 'path', className: 'ear-input', value: src, placeholder: t('pathPlaceholder'),
          spellCheck: false, 'aria-label': t('pathPlaceholder'),
          onChange: function (e) { setSrc(e.target.value) },
          onKeyDown: function (e) { if (e.key === 'Enter') doAnalyze() },
        }),
        h('label', { key: 'deep', className: 'ear-check', title: t('deepHint') }, [
          h('input', { key: 'c', type: 'checkbox', checked: deep, onChange: function (e) { setDeep(e.target.checked) } }),
          h('span', { key: 's' }, t('deep')),
        ]),
        h('button', { key: 'go', type: 'button', className: 'ear-btn ear-btn-primary', onClick: doAnalyze, disabled: busy || switchOn === false }, busy ? t(busyKind === 'url' ? 'fetching' : 'analyzing') : t('analyze')),
      ])

      var statusLines = []
      if (error) statusLines.push(h('div', { key: 'err', className: 'ear-error' }, error))
      if (busy) statusLines.push(h('div', { key: 'busy', className: 'ear-hint' }, t(busyKind === 'url' ? 'fetchBusyHint' : 'busyHint')))

      // ---- 实时听区（M3）：麦克风/系统回环必须点「开始听」才开；只听到开始之后的声音，不入历史档
      var liveSection = h('section', { key: 'live', className: 'ear-sec ear-live' }, [
        h('div', { key: 'head', className: 'ear-cardhead' }, [
          h('h2', { key: 'h', className: 'ear-h2', style: { margin: 0 } }, t('liveTitle')),
          h('span', { key: 'badge', className: 'ear-badge' }, liveActive ? t('liveBadgeOn') : t('liveBadgeIdle')),
        ]),
        h('div', { key: 'bar', className: 'ear-livebar' }, [
          h('label', { key: 'srcwrap', className: 'ear-check' }, [
            h('span', { key: 'lbl' }, t('liveSourceLabel')),
            h('select', {
              key: 'src', className: 'ear-select', value: liveSourceShown, disabled: liveActive || liveBusy,
              onChange: function (e) { setLiveSource(e.target.value) },
            }, [
              h('option', { key: 'loopback', value: 'loopback' }, t('liveSrcLoopback')),
              h('option', { key: 'mic', value: 'mic' }, t('liveSrcMic')),
            ]),
          ]),
          liveActive
            ? h('button', { key: 'stop', type: 'button', className: 'ear-btn', onClick: doStopLive, disabled: liveBusy }, liveBusy ? t('liveStopping') : t('liveStop'))
            : h('button', { key: 'start', type: 'button', className: 'ear-btn ear-btn-primary', onClick: doStartLive, disabled: liveBusy || switchOn === false }, liveBusy ? t('liveStarting') : t('liveStart')),
          h('span', { key: 'meta', className: 'ear-hint' }, [
            (liveElapsed !== null && isFinite(liveElapsed)) ? t('liveElapsed') + ' ' + liveElapsed.toFixed(1) + 's' : null,
            (liveLevel !== null && isFinite(liveLevel)) ? t('liveLevel') + ' ' + liveLevel.toFixed(1) + ' dB' : null,
          ].filter(function (x) { return !!x }).join(' · ')),
        ]),
        h('div', { key: 'note', className: 'ear-hint' }, t('liveNote')),
        liveErr ? h('div', { key: 'err', className: 'ear-error' }, liveErr) : null,
        h('div', { key: 'segs', className: 'ear-live-segs' }, liveSegs.length
          ? liveSegs.map(function (s, i) {
            return h('div', { key: 'ls' + i, className: 'ear-kv' },
              h('span', { key: 't', className: 'ear-ts' }, fmtClock(s && s.t0) + '–' + fmtClock(s && s.t1)),
              ' ' + String((s && s.text) || ''))
          })
          : h('div', { key: 'empty', className: 'ear-empty' }, liveActive ? t('liveEmptyActive') : t('liveEmptyIdle'))),
        livePartial ? h('div', { key: 'partial', className: 'ear-live-partial' }, t('livePartialLabel') + livePartial) : null,
        h('div', { key: 'actions', className: 'ear-copyrow' }, [
          h('button', { key: 'copyLive', type: 'button', className: 'ear-btn', onClick: copyLive, disabled: !liveCopyText }, t('copyLive')),
          h('span', { key: 'copyNote', className: 'ear-hint' }, liveCopyNote || ''),
        ]),
        h('div', { key: 'copyHint', className: 'ear-hint' }, t('copyLiveHint')),
        h('textarea', { key: 'lta', ref: liveTaRef, className: 'ear-hidden-ta', readOnly: true, value: liveCopyText, tabIndex: -1, 'aria-hidden': 'true' }),
      ])

      // ---- result
      var result = null
      if (data) {
        var summary = h('div', { key: 'summary', className: 'ear-summary' }, [
          h('div', { key: 'l1', className: 'ear-summaryline' },
            (media && (media.source_name || media.source_path)) || data.id),
          h('div', { key: 'l2', className: 'ear-summarysub' }, [
            (isVideo ? t('kindVideo') : t('kindAudio')),
            fmtClock(media && media.duration),
            speech.length + ' ' + t('sentences'),
            anchors.length + ' ' + t('anchors'),
            media && media.fps !== null && media.fps !== undefined ? 'fps ' + fmtNum(media.fps, 2) : null,
          ].filter(function (x) { return x !== null && x !== undefined && x !== '' }).join(' · ')),
          h('div', { key: 'l3', className: 'ear-summarysub' }, 'id：' + data.id),
          data.source_url ? h('div', { key: 'l3b', className: 'ear-summarysub' }, '来源链接：' + data.source_url) : null,
          notes.length ? h('div', { key: 'l4', className: 'ear-summarysub' }, t('notesLabel') + '：' + notes.join('；')) : null,
        ])

        var player = h('div', { key: 'player', className: 'ear-player' },
          isVideo
            ? h('video', { key: data.id, ref: mediaRef, className: 'ear-media', controls: true, preload: 'metadata', src: fileBase + '&name=source' })
            : h('audio', { key: data.id, ref: mediaRef, className: 'ear-media', controls: true, preload: 'metadata', src: fileBase + '&name=source' }))

        var speechBlock = h('section', { key: 'speech', className: 'ear-sec' }, [
          h('h2', { key: 'h', className: 'ear-h2' }, t('timeline') + ' · ' + t('speech') + '（' + speech.length + '）'),
          speech.length
            ? h('div', { key: 'list', className: 'ear-srowlist' }, speech.map(function (s, i) {
              return h('button', {
                key: 's' + i, type: 'button', className: 'ear-srow',
                'data-sel': selKey === i ? 'true' : 'false', title: t('seekHint'),
                onClick: function () { seek(s.t0); openWindow(data.id, s.t0, s.t1, i) },
              }, [
                h('span', { key: 'sp', className: 'ear-spk', title: t('speakerHint') }, '[' + speakerTag(s.speaker) + ']'),
                h('span', { key: 't', className: 'ear-ts' }, fmtClock(s.t0) + '–' + fmtClock(s.t1)),
                h('span', { key: 'x', className: 'ear-stext' }, s.text || t('noText')),
              ])
            }))
            : h('div', { key: 'empty', className: 'ear-empty' }, t('noSpeech')),
        ])

        var speakerBlock = h('section', { key: 'speakers', className: 'ear-sec' }, [
          h('h2', { key: 'h', className: 'ear-h2' }, t('speakers') + '（' + speakers.length + '）'),
          speakers.length
            ? h('div', { key: 'list', className: 'ear-spklist' }, speakers.map(function (sp, i) {
              return h('div', { key: 'sp' + i, className: 'ear-spkrow' }, [
                h('span', { key: 'id', className: 'ear-spk', title: t('speakerHint') }, '[' + speakerTag(sp && sp.id) + ']'),
                h('span', { key: 't', className: 'ear-ts' }, fmtClock(sp && sp.t0) + '–' + fmtClock(sp && sp.t1)),
              ])
            }))
            : h('div', { key: 'empty', className: 'ear-empty' }, t('speakersEmpty')),
        ])

        var eventBlock = h('section', { key: 'events', className: 'ear-sec' }, [
          h('h2', { key: 'h', className: 'ear-h2' }, t('events') + '（' + events.length + '）'),
          events.length
            ? h(EarEventList, {
              key: 'evlist-' + (data ? data.id : '') + '-' + events.length,
              events: events, t: t, onEventClick: onEventClick,
            })
            : h('div', { key: 'empty', className: 'ear-empty' }, t('eventsEmpty')),
        ])

        var anchorsBlock = h('section', { key: 'anchors', className: 'ear-sec' }, [
          h('h2', { key: 'h', className: 'ear-h2' }, t('anchors') + '（' + anchors.length + '）'),
          anchors.length
            ? h('div', { key: 'g', className: 'ear-anchors' }, anchors.map(function (a, i) {
              var url = fileBase + '&name=frame&t=' + encodeURIComponent(a.t)
              return h('button', {
                key: 'a' + i + '-' + a.t, type: 'button', className: 'ear-anchor', title: 't=' + fmtNum(a.t, 2) + 's',
                onClick: function () { onAnchorClick(a) },
              }, [
                h('img', { key: 'img', className: 'ear-thumb', src: url, alt: 't=' + fmtNum(a.t, 2) + 's', loading: 'lazy' }),
                h('span', { key: 'cap', className: 'ear-acap' }, fmtNum(a.t, 2) + 's'),
              ])
            }))
            : h('div', { key: 'empty', className: 'ear-empty' }, t('noAnchors')),
        ])

        var cols = [t('colTime'), t('colRms'), t('colPeak'), t('colF0'), t('colSlope'), t('colRate'), t('colPause')]
        var acousticsBlock = h('section', { key: 'acoustics', className: 'ear-sec' }, [
          h('h2', { key: 'h', className: 'ear-h2' }, t('acoustics') + '（' + acoustics.length + '）'),
          acoustics.length
            ? h('div', { key: 'wrap', className: 'ear-tablewrap' }, h('table', { className: 'ear-table' }, [
              h('thead', { key: 'thead' }, h('tr', null, cols.map(function (x, i) { return h('th', { key: 'th' + i }, x) }))),
              h('tbody', { key: 'tbody' }, acoustics.map(function (a, i) {
                return h('tr', {
                  key: 'ar' + i, className: 'ear-arow', title: t('seekHint'),
                  onClick: function () { onAcousticClick(a, i) },
                }, [
                  h('td', { key: 't' }, fmtClock(a.t0) + '–' + fmtClock(a.t1)),
                  h('td', { key: 'r' }, fmtNum(a.rms_db, 1)),
                  h('td', { key: 'p' }, fmtNum(a.peak_db, 1)),
                  h('td', { key: 'f' }, a.f0_hz === null || a.f0_hz === undefined ? '—' : fmtNum(a.f0_hz, 1)),
                  h('td', { key: 's' }, normSlope(a.f0_slope)),
                  h('td', { key: 'v' }, a.speech_rate === null || a.speech_rate === undefined ? '—' : fmtNum(a.speech_rate, 1)),
                  h('td', { key: 'w' }, a.pause_before === null || a.pause_before === undefined ? '—' : fmtNum(a.pause_before, 2)),
                ])
              })),
            ]))
            : h('div', { key: 'empty', className: 'ear-empty' }, t('noAcoustics')),
        ])

        // ---- current window card
        var cardChildren = [
          h('div', { key: 'head', className: 'ear-cardhead' }, [
            h('h2', { key: 'h', className: 'ear-h2', style: { margin: 0 } }, t('currentWindow')),
            h('span', { key: 'range', className: 'ear-ts' }, win && win.window ? fmtClock(win.window.t0) + '–' + fmtClock(win.window.t1) : '—'),
          ]),
        ]
        if (winBusy) cardChildren.push(h('div', { key: 'busy', className: 'ear-hint' }, t('winLoading')))
        if (winError) cardChildren.push(h('div', { key: 'err', className: 'ear-error' }, t('winFailed') + winError))
        if (!win && !winBusy && !winError) cardChildren.push(h('div', { key: 'none', className: 'ear-empty' }, t('pickHint')))

        if (win) {
          var wSpeech = asArray(win.speech)
          var wAc = asArray(win.acoustics)
          var wAnchors = asArray(win.anchors)
          var wSem = asArray(win.semantic)
          var wSpeakers = asArray(win.speakers)
          var wEvents = asArray(win.events)

          var physChildren = [h('div', { key: 'zh', className: 'ear-zonehead' }, t('zonePhysical'))]
          physChildren.push(h('div', { key: 'kh', className: 'ear-kv ear-kv-sec' }, t('speech') + '（' + wSpeech.length + '）'))
          if (wSpeech.length) {
            wSpeech.forEach(function (s, i) {
              physChildren.push(h('div', { key: 'ws' + i, className: 'ear-kv' },
                '[' + speakerTag(s.speaker) + '] ' + fmtClock(s.t0) + '–' + fmtClock(s.t1) + '  ' + (s.text || t('noText'))))
            })
          } else {
            physChildren.push(h('div', { key: 'ws0', className: 'ear-hint' }, '—'))
          }
          physChildren.push(h('div', { key: 'kh2', className: 'ear-kv ear-kv-sec' }, t('acoustics') + '（' + wAc.length + '）'))
          if (wAc.length) {
            wAc.forEach(function (a, i) {
              physChildren.push(h('div', { key: 'wa' + i, className: 'ear-kv' },
                fmtClock(a.t0) + '–' + fmtClock(a.t1) +
                '  RMS ' + numOrDash(a.rms_db, 1, ' dB') +
                ' · 峰值 ' + numOrDash(a.peak_db, 1, ' dB') +
                ' · F0 ' + numOrDash(a.f0_hz, 1, ' Hz') +
                ' · 斜率 ' + normSlope(a.f0_slope) +
                ' · 语速 ' + numOrDash(a.speech_rate, 1, ' 字/秒') +
                ' · 前停顿 ' + numOrDash(a.pause_before, 2, ' 秒')))
            })
          } else {
            physChildren.push(h('div', { key: 'wa0', className: 'ear-hint' }, '—'))
          }
          physChildren.push(h('div', { key: 'kh3', className: 'ear-kv ear-kv-sec' }, t('anchors') + '（' + wAnchors.length + '）'))
          if (wAnchors.length) {
            wAnchors.forEach(function (a, i) {
              physChildren.push(h('div', { key: 'wn' + i, className: 'ear-kv' }, 't=' + fmtNum(a.t, 2) + 's  ' + (a.file || '')))
            })
          } else {
            physChildren.push(h('div', { key: 'wn0', className: 'ear-hint' }, '—'))
          }

          var askOk = !!(askResult && askResult.answer)
          var semChildren = [h('div', { key: 'mh', className: 'ear-zonehead' }, t('zoneModel'))]
          if (wSem.length) {
            wSem.forEach(function (s, i) {
              semChildren.push(h('div', { key: 'sm' + i, className: 'ear-kv' }, typeof s === 'string' ? s : JSON.stringify(s)))
            })
          }
          if (askBusy) {
            semChildren.push(h('div', { key: 'askbusy', className: 'ear-hint' }, t('askLoading')))
          } else if (askError) {
            semChildren.push(h('div', { key: 'askerr', className: 'ear-error' }, askError))
          } else if (askOk) {
            if (askResult.question) semChildren.push(h('div', { key: 'askq-shown', className: 'ear-hint' }, '问：' + askResult.question))
            semChildren.push(h('div', { key: 'askanswer', className: 'ear-answer' }, String(askResult.answer)))
            var askMetaParts = []
            if (askResult.backend) askMetaParts.push('backend：' + askResult.backend)
            if (askResult.model) askMetaParts.push('模型：' + askResult.model)
            var askElapsed = Number(askResult.elapsed_s)
            if (askResult.elapsed_s !== null && askResult.elapsed_s !== undefined && askResult.elapsed_s !== '' && isFinite(askElapsed)) {
              askMetaParts.push('耗时：' + askElapsed.toFixed(2) + 's')
            }
            if (askMetaParts.length) semChildren.push(h('div', { key: 'askmeta', className: 'ear-hint' }, askMetaParts.join(' · ')))
            semChildren.push(h('div', { key: 'askdisc', className: 'ear-disclaimer' },
              t('askDisclaimer') + (askResult.disclaimer ? '（' + askResult.disclaimer + '）' : '')))
          } else if (!wSem.length) {
            semChildren.push(h('div', { key: 'sm0', className: 'ear-kv' }, t('semanticOff')))
          }
          semChildren.push(h('div', { key: 'askrow', className: 'ear-askrow' }, [
            h('input', {
              key: 'askq', className: 'ear-input ear-askinput', value: askQ, placeholder: t('askPlaceholder'),
              spellCheck: false, disabled: askBusy || switchOn === false, 'aria-label': t('askPlaceholder'),
              onChange: function (e) { setAskQ(e.target.value) },
              onKeyDown: function (e) { if (e.key === 'Enter') doAsk() },
            }),
            h('button', { key: 'askgo', type: 'button', className: 'ear-btn ear-btn-primary', onClick: doAsk, disabled: askBusy || switchOn === false }, t('askBtn')),
          ]))

          var m1Children = [h('div', { key: 'm1h', className: 'ear-zonehead' }, t('zoneM1'))]
          m1Children.push(h('div', { key: 'm1a-h', className: 'ear-kv ear-kv-sec' }, t('speakers') + '（' + wSpeakers.length + '）'))
          if (wSpeakers.length) {
            wSpeakers.forEach(function (sp, i) {
              m1Children.push(h('div', { key: 'm1a' + i, className: 'ear-kv' },
                '[' + speakerTag(sp && sp.id) + '] ' + fmtClock(sp && sp.t0) + '–' + fmtClock(sp && sp.t1)))
            })
          } else {
            m1Children.push(h('div', { key: 'm1a0', className: 'ear-kv' }, t('speakersEmpty')))
          }
          m1Children.push(h('div', { key: 'm1b-h', className: 'ear-kv ear-kv-sec' }, t('events') + '（' + wEvents.length + '）'))
          if (wEvents.length) {
            wEvents.forEach(function (ev, i) {
              m1Children.push(h('div', { key: 'm1b' + i, className: 'ear-kv' },
                fmtClock(ev && ev.t0) + '–' + fmtClock(ev && ev.t1) + '  ' + eventTopText(ev)))
            })
          } else {
            m1Children.push(h('div', { key: 'm1b0', className: 'ear-kv' }, t('eventsEmpty')))
          }
          var m1Has = wSpeakers.length > 0 || wEvents.length > 0

          cardChildren.push(h('div', { key: 'body', className: 'ear-cardbody' }, [
            h('div', { key: 'phys', className: 'ear-zone' }, physChildren),
            h('div', { key: 'model', className: 'ear-zone' + (askOk || wSem.length ? '' : ' ear-zone-gray') }, semChildren),
            h('div', { key: 'm1', className: 'ear-zone' + (m1Has ? '' : ' ear-zone-gray') }, m1Children),
          ]))
        }

        cardChildren.push(h('div', { key: 'actions', className: 'ear-copyrow' }, [
          h('button', { key: 'copy', type: 'button', className: 'ear-btn ear-btn-primary', onClick: copyCard, disabled: !win }, t('copyCard')),
          h('span', { key: 'note', className: 'ear-hint' }, copyNote || ''),
        ]))
        cardChildren.push(h('div', { key: 'feed', className: 'ear-hint' }, t('feedHint')))
        cardChildren.push(h('textarea', {
          key: 'ta', ref: taRef, className: 'ear-hidden-ta', readOnly: true, value: cardText,
          tabIndex: -1, 'aria-hidden': 'true',
        }))

        var cardBlock = h('section', { key: 'card', className: 'ear-sec ear-card' }, cardChildren)

        result = h('div', { key: 'result', className: 'ear-result' }, [
          summary,
          player,
          h('div', { key: 'cols', className: 'ear-cols' }, [
            h('div', { key: 'left', className: 'ear-col' }, [speechBlock, speakerBlock, eventBlock, anchorsBlock, acousticsBlock]),
            h('div', { key: 'right', className: 'ear-col' }, [cardBlock]),
          ]),
        ])
      } else if (!busy) {
        result = h('div', { key: 'empty', className: 'ear-empty' }, t('emptyResult'))
      }

      // ---- 文件拖放事件：挂在 EarPage 根（分析台 + 后台设置两个 tab 都接）；只接文件拖动（纯文本忽略）；dragDepth 计数防子元素抖动
      function onWrapDragEnter(e) {
        if (!dropLooksLikeFiles(e)) return
        e.preventDefault()
        dropDepth.current += 1
        if (mounted.current) setDropActive(true)
      }
      function onWrapDragOver(e) {
        if (!dropLooksLikeFiles(e)) return
        e.preventDefault()
      }
      function onWrapDragLeave(e) {
        if (dropDepth.current <= 0) return
        dropDepth.current -= 1
        if (dropDepth.current === 0 && mounted.current) setDropActive(false)
      }
      function onWrapDrop(e) {
        if (!dropHasFiles(e)) return
        e.preventDefault()
        dropDepth.current = 0
        if (mounted.current) setDropActive(false)
        handleDropFiles(e.dataTransfer.files, {
          t: t, switchOn: switchOn,
          setTab: setTab, setSrc: setSrc, setDropNote: setDropNote, setDropErr: setDropErr,
        })
      }

      var tabBar = h('div', { key: 'tabs', className: 'ear-tabs', role: 'tablist' }, [
        h('button', {
          key: 'tab-console', type: 'button', role: 'tab', className: 'ear-tab',
          'aria-selected': tab === 'console' ? 'true' : 'false', 'data-on': tab === 'console' ? 'true' : 'false',
          onClick: function () { setTab('console') },
        }, t('tabConsole')),
        h('button', {
          key: 'tab-admin', type: 'button', role: 'tab', className: 'ear-tab',
          'aria-selected': tab === 'admin' ? 'true' : 'false', 'data-on': tab === 'admin' ? 'true' : 'false',
          onClick: function () { setTab('admin') },
        }, t('tabAdmin')),
      ])
      // M5 总开关关闭：分析台顶部显眼红条 + 操作按钮禁用
      var switchOff = switchOn === false
      var switchOffBanner = switchOff
        ? h('div', { key: 'switch-off-banner', className: 'ear-switch-off-banner', role: 'alert', 'data-switch-off': 'true' }, t('switchOffBanner'))
        : null
      // 分析台锁区：关闭总开关时输入 / 按钮 / 实时听降灰锁定（红条在锁区外，保持清晰）
      var consoleLock = h('div', {
        key: 'console-lock', className: 'ear-lockzone', 'data-locked': switchOff ? 'true' : 'false',
      }, [inputRow, liveSection].concat(statusLines).concat([result]))
      // 分析台用 display:none 隐藏而不是卸载 → 分析结果 / 播放进度等 state 与 DOM 都保留
      var consolePane = h('div', {
        key: 'console-pane', className: 'ear-pane', 'data-tab': 'console',
        style: tab === 'console' ? undefined : { display: 'none' },
      }, [switchOffBanner, consoleLock])

      // ---- 拖放提示（两个 tab 都可见）：拖入中高亮遮罩 + 小字（已锁定）/ 红字（失败）提示行
      var dropOverlay = dropActive
        ? h('div', { key: 'drop-overlay', className: 'ear-dropoverlay', 'data-drop-overlay': 'true' }, [
            h('span', { key: 'txt', className: 'ear-dropoverlay-txt' }, t('dropOverlay')),
          ])
        : null
      var dropLines = (dropErr || dropNote)
        ? h('div', { key: 'drop-lines', className: 'ear-droplines' }, [
            dropErr ? h('div', { key: 'droperr', className: 'ear-error ear-drop-err', role: 'alert', 'data-drop-error': 'true' }, dropErr) : null,
            dropNote ? h('div', { key: 'dropnote', className: 'ear-dropnote', 'data-drop-note': 'true' }, dropNote) : null,
          ])
        : null

      return h('div', {
        className: 'ear-wrap' + (embedded ? ' ear-wrap-embed' : ''), 'data-drop-root': 'true', 'data-embedded': embedded ? 'true' : 'false',
        onDragEnter: onWrapDragEnter, onDragOver: onWrapDragOver, onDragLeave: onWrapDragLeave, onDrop: onWrapDrop,
      }, [
        h('style', { key: 'style' }, CSS),
        embedded ? null : header,
        tabBar,
        dropLines,
        consolePane,
        tab === 'admin' ? h(AdminPage, {
          key: 'admin-pane', t: t, embedded: embedded,
          switchOn: switchOn, switchBusy: switchBusy, switchErr: switchErr, onToggleSwitch: doToggleSwitch,
        }) : null,
        dropOverlay,
      ])
    }

    // ------------------------------------------------------------------ 后台设置（M4）
    // 纯函数：阈值颜色 / 阶段符号 / 操作名 / 系统开销 4 条负载条的展示模型（__test 可直测）
    function adminLevelClass(pct) {
      var n = Number(pct)
      if (pct === null || pct === undefined || pct === '' || !isFinite(n)) return 'ear-lvl-idle'
      if (n > 85) return 'ear-lvl-red'
      if (n >= 60) return 'ear-lvl-yellow'
      return 'ear-lvl-green'
    }

    function adminStageSymbol(state) {
      if (state === 'running') return '●'
      if (state === 'done') return '✓'
      if (state === 'error') return '✕'
      if (state === 'skipped') return '–'
      return '○'
    }

    function adminOpLabel(op, t) {
      if (op === 'analyze') return t('adminOpAnalyze')
      if (op === 'ask') return t('adminOpAsk')
      if (op === 'fetch') return t('adminOpFetch')
      if (op === 'live') return t('adminOpLive')
      return op ? String(op) : '—'
    }

    function adminNum(v) {
      if (v === null || v === undefined || v === '') return null
      var n = Number(v)
      return isFinite(n) ? n : null
    }

    function adminPctText(v) {
      var n = adminNum(v)
      return n === null ? null : n.toFixed(1) + '%'
    }

    function adminGb(v) {
      var n = adminNum(v)
      return n === null ? '—' : n.toFixed(1)
    }

    /** /system → 4 条负载条模型：[{key,label,pct,sub,level,text}]（cpu / gpu / memory / disk）。 */
    function adminSystemModel(sys, t) {
      var s = sys || {}
      var cpu = s.cpu || {}
      var mem = s.memory || {}
      var gpu = s.gpu || {}
      var disk = s.disk || {}
      var cpuPct = adminNum(cpu.percent)
      var cores = adminNum(cpu.cores)
      var cpuSub = (cores !== null ? (t('adminCores') + ' ' + String(cpu.cores)) : t('adminCoresUnknown')) + (cpu.source ? '（' + String(cpu.source) + '）' : '')
      var gpuPct = adminNum(gpu.percent)
      var gpuSub
      if (gpuPct === null) {
        gpuSub = t('adminUnavailable') + (gpu.note ? '（' + String(gpu.note) + '）' : (gpu.source ? '（' + String(gpu.source) + '）' : ''))
      } else {
        gpuSub = (gpu.adapter ? String(gpu.adapter) : t('adminAdapterUnknown')) + (gpu.source ? '（' + String(gpu.source) + '）' : '')
      }
      var memPct = adminNum(mem.percent)
      var usedGb = adminNum(mem.used_gb)
      var totalGb = adminNum(mem.total_gb)
      var availGb = adminNum(mem.available_gb)
      if (usedGb === null && totalGb !== null && availGb !== null) usedGb = totalGb - availGb
      var memSub = t('adminMemUsed') + ' ' + adminGb(usedGb) + ' / ' + adminGb(totalGb) + ' GB'
      var vols = asArray(disk.volumes)
      var volParts = vols.map(function (v) {
        var vp = adminPctText(v && v.percent)
        return String((v && v.drive) || '?') + ' ' + adminGb(v && v.used_gb) + '/' + adminGb(v && v.total_gb) + ' GB' + (vp ? '（' + vp + '）' : '')
      })
      var maxVol = null
      vols.forEach(function (v) {
        var vp = adminNum(v && v.percent)
        if (vp !== null && (maxVol === null || vp > maxVol)) maxVol = vp
      })
      var io = adminNum(disk.io_percent)
      var ioText = io !== null ? ('IO ' + io.toFixed(1) + '%' + (disk.source ? '（' + String(disk.source) + '）' : '')) : t('adminIoUnavailable')
      var diskSub = (volParts.length ? volParts.join(' · ') : t('adminVolumesUnavailable')) + ' · ' + ioText
      return [
        { key: 'cpu', label: t('adminCpu'), pct: cpuPct, sub: cpuSub, level: adminLevelClass(cpuPct), text: adminPctText(cpuPct) },
        { key: 'gpu', label: t('adminGpu'), pct: gpuPct, sub: gpuSub, level: adminLevelClass(gpuPct), text: adminPctText(gpuPct) },
        { key: 'memory', label: t('adminMemory'), pct: memPct, sub: memSub, level: adminLevelClass(memPct), text: adminPctText(memPct) },
        { key: 'disk', label: t('adminDisk'), pct: maxVol, sub: diskSub, level: adminLevelClass(maxVol), text: adminPctText(maxVol) },
      ]
    }

    // M6 · 资源限制（后台「资源限制」卡）：默认值 / 校验 / 生效上限
    var ADMIN_LIMITS_DEFAULT_BG = 4096
    var ADMIN_LIMITS_DEFAULT_PCT = 50
    var ADMIN_LIMITS_BG_MIN = 256
    var ADMIN_LIMITS_BG_MAX = 65536
    var ADMIN_LIMITS_PCT_MIN = 5
    var ADMIN_LIMITS_PCT_MAX = 90

    /** 校验两个输入：后台极限 MB ∈ [256, 65536]、比例 % ∈ [5, 90]；非法返回对应错误键。 */
    function adminLimitsValidate(bgRaw, pctRaw) {
      var bg = adminNum(bgRaw)
      var pct = adminNum(pctRaw)
      if (bg === null || bg < ADMIN_LIMITS_BG_MIN || bg > ADMIN_LIMITS_BG_MAX) return { ok: false, code: 'bg', errorKey: 'adminLimitsBadBg' }
      if (Math.floor(bg) !== bg) return { ok: false, code: 'bg', errorKey: 'adminLimitsBadBgInt' }
      if (pct === null || pct < ADMIN_LIMITS_PCT_MIN || pct > ADMIN_LIMITS_PCT_MAX) return { ok: false, code: 'pct', errorKey: 'adminLimitsBadPct' }
      return { ok: true, code: null, errorKey: null, bg: bg, pct: pct }
    }

    /** 生效上限（MB）= min(后台极限 MB, 物理内存总量 MB × 比例%)；后台极限/物理内存/比例无效 → null。 */
    function adminLimitsEffective(totalMb, bgMb, pct) {
      var total = adminNum(totalMb)
      var bg = adminNum(bgMb)
      var pc = adminNum(pct)
      if (bg === null || bg <= 0) return null
      if (total === null || total <= 0 || pc === null) return null
      return Math.min(bg, total * pc / 100)
    }

    /** 后台「资源限制」卡展示模型（响应字段 + 当前输入 → 显示文本；公式与契约一致）。 */
    function adminLimitsModel(limits, bgRaw, pctRaw) {
      var l = limits || {}
      var totalMb = adminNum(l.total_mem_mb)
      var rssMb = adminNum(l.current_rss_mb)
      var eff = adminLimitsEffective(totalMb, bgRaw, pctRaw)
      if (eff === null) eff = adminNum(l.effective_limit_mb)
      var effPct = null
      if (eff !== null && totalMb !== null && totalMb > 0) effPct = eff / totalMb * 100
      var remainingMb = (eff !== null && rssMb !== null) ? eff - rssMb : null
      return {
        totalMb: totalMb,
        rssMb: rssMb,
        effectiveMb: eff,
        effectiveText: eff === null ? '—' : (Math.round(eff * 10) / 10).toFixed(1) + ' MB',
        effectivePctText: effPct === null ? null : effPct.toFixed(1) + '%',
        remainingMb: remainingMb,
        remainingText: remainingMb === null ? '—' : (Math.round(remainingMb * 10) / 10).toFixed(1) + ' MB',
        note: l.note ? String(l.note) : '',
      }
    }

    // M5 v2 · 分层可视化：按 op 呈现，L1–L4 纵向堆叠 + 未知 key 兜底「其它」层
    // analyze/fetch 4 层（L3 为按需休眠支路）；ask 只呈现 L3；live 极简 2 层
    var ADMIN_PIPE_DEFS = {
      analyze: [
        { id: 'l1', nameKey: 'adminPipeL1', keys: ['download', 'probe', 'decode'], link: 'fanout' },
        { id: 'l2', nameKey: 'adminPipeL2', keys: ['vad', 'asr', 'dsp', 'speaker', 'events', 'anchors'], grid: 'tracks', link: 'fanin' },
        { id: 'l3', nameKey: 'adminPipeL3', keys: ['gate', 'cut', 'llm', 'parse'], optional: true, link: 'straight' },
        { id: 'l4', nameKey: 'adminPipeL4', keys: ['merge'], link: 'straight' },
      ],
      ask: [
        { id: 'l3', nameKey: 'adminPipeL3', keys: ['gate', 'cut', 'llm', 'parse'] },
      ],
      live: [
        { id: 'l1', nameKey: 'adminPipeLiveL1', keys: ['capture'], link: 'straight' },
        { id: 'l2', nameKey: 'adminPipeLiveL2', keys: ['stream-asr'] },
      ],
    }
    ADMIN_PIPE_DEFS.fetch = ADMIN_PIPE_DEFS.analyze
    var ADMIN_PIPE_OTHER = { id: 'other', nameKey: 'adminPipeOther', keys: [] }
    // 缺省阶段（sidecar 没给时补位展示；不伪造执行，一律 skipped/preset）
    var ADMIN_PRESET_STAGES = {
      download: { key: 'download', label: '下载媒体', model: 'yt-dlp / HTTP', state: 'skipped', elapsed_ms: null, detail: '', preset: true },
      gate: { key: 'gate', label: '内存准入', model: 'Windows 内存', state: 'skipped', elapsed_ms: null, detail: '', preset: true },
      cut: { key: 'cut', label: '切取窗口音频', model: 'ffmpeg', state: 'skipped', elapsed_ms: null, detail: '', preset: true },
      llm: { key: 'llm', label: '音频理解', model: 'MiDashengLM 0.6B Q4', state: 'skipped', elapsed_ms: null, detail: '', preset: true },
      parse: { key: 'parse', label: '解析回答', model: '—', state: 'skipped', elapsed_ms: null, detail: '', preset: true },
    }

    function adminPipeOp(op) {
      return op === 'ask' ? 'ask' : op === 'live' ? 'live' : (op === 'fetch' ? 'fetch' : 'analyze')
    }

    /** stage.key 在当前 op 下属于哪一层：层 id（l1..l4）/ 未知（含缺失）→ 'other'。 */
    function adminLayerIndex(op, key) {
      var defs = ADMIN_PIPE_DEFS[adminPipeOp(op)] || ADMIN_PIPE_DEFS.analyze
      var k = String(key === null || key === undefined ? '' : key).trim().toLowerCase()
      for (var i = 0; i < defs.length; i++) {
        if (defs[i].keys.indexOf(k) >= 0) return defs[i].id
      }
      return 'other'
    }

    /** gate 内存拦截：真实（非预置）gate 阶段处于 skipped/error 时视为「已安全降级」，不算红错。 */
    function adminIsGateBlock(st) {
      var s = st || {}
      return !s.preset && s.key === 'gate' && (s.state === 'skipped' || s.state === 'error')
    }

    function adminBuildLayer(def, stages, t) {
      var tr = typeof t === 'function' ? t : function (k) { return k }
      var list = asArray(stages)
      var done = 0, running = 0, error = 0, skipped = 0, pending = 0, gateBlock = 0, presetCount = 0
      list.forEach(function (st) {
        var state = String((st && st.state) || 'pending')
        if (st && st.preset) { presetCount++; return }
        if (state === 'done') done++
        else if (state === 'running') running++
        else if (state === 'error') { if (adminIsGateBlock(st)) gateBlock++; else error++ }
        else if (state === 'skipped') { if (adminIsGateBlock(st)) gateBlock++; else skipped++ }
        else pending++
      })
      // 只有真实阶段（排除预置补位）参与进度与完成判定
      var total = done + running + error + skipped + pending + gateBlock
      var finished = done + skipped + gateBlock
      var state = 'empty'
      if (error > 0) state = 'error'
      else if (running > 0) state = 'running'
      else if (def.optional && running === 0 && error === 0 && done === 0) state = 'dormant'
      else if (total === 0) state = presetCount > 0 ? 'pending' : 'empty'
      else if (finished === total) state = 'done'
      else state = 'pending'
      var pct = total > 0 ? Math.round(100 * (finished + 0.5 * running) / total) : 0
      return {
        id: def.id, name: tr(def.nameKey), nameKey: def.nameKey, grid: def.grid || 'flow',
        optional: !!def.optional, dormant: state === 'dormant', link: def.link || null,
        stages: list, total: total, done: done, finished: finished, running: running,
        error: error, skipped: skipped, pending: pending, gateBlock: gateBlock, presetCount: presetCount, pct: pct, state: state,
      }
    }

    /**
     * op + stages → 分层模型（按 op 呈现）：
     *   analyze/fetch：L1 采集与解码（analyze 时 download 以 skipped 预置补位；fetch 按真实 stage 状态）→ L2 六轨并行 → L3 按需休眠（无真实 L3 阶段时 4 个 skipped 预置）→ L4 融合输出
     *   ask：只呈现 L3（gate→cut→llm→parse），不把其它层显示成 pending
     *   live：只呈现 L1 实时采集（capture）→ L2 流式转写（stream-asr）
     *   未知 key：追加「其它」兜底层（不丢 stage）。同层保持 sidecar 原始顺序。
     * 层状态：error（非 gate 拦截）> running > optional 且无真实进度 → dormant > 全终态 done > pending > empty。
     */
    function adminPipelineLayers(op, stages, t) {
      var opKey = adminPipeOp(op)
      var defs = ADMIN_PIPE_DEFS[opKey] || ADMIN_PIPE_DEFS.analyze
      var list = asArray(stages)
      var buckets = {}
      defs.forEach(function (d) { buckets[d.id] = [] })
      var others = []
      list.forEach(function (st) {
        var lid = adminLayerIndex(opKey, st && st.key)
        if (buckets[lid] !== undefined) buckets[lid].push(st)
        else others.push(st)
      })
      if (opKey === 'analyze' || opKey === 'fetch') {
        var l1 = buckets.l1 || []
        if (!l1.some(function (s) { return s && s.key === 'download' })) l1.unshift(ADMIN_PRESET_STAGES.download)
        buckets.l1 = l1
        var l3 = buckets.l3 || []
        if (!l3.some(function (s) { return s && !s.preset })) {
          buckets.l3 = ['gate', 'cut', 'llm', 'parse'].map(function (k) { return ADMIN_PRESET_STAGES[k] })
        }
      }
      var layers = defs.map(function (def) { return adminBuildLayer(def, buckets[def.id], t) })
      if (others.length) layers.push(adminBuildLayer(ADMIN_PIPE_OTHER, others, t))
      return layers
    }

    /** 统计全部阶段里的最大耗时（done 节点相对耗时占比微条的分母；无有效值 → 0）。 */
    function adminMaxStageMs(stages) {
      var max = 0
      asArray(stages).forEach(function (st) {
        var ms = adminNum(st && st.elapsed_ms)
        if (ms !== null && ms > max) max = ms
      })
      return max
    }

    /** 相对耗时占比（%）：elapsed_ms / maxStageMs；有耗时至少 4% 便于看见；无效 → 0。 */
    function adminStageCostPct(elapsedMs, maxMs) {
      var e = adminNum(elapsedMs)
      var m = adminNum(maxMs)
      if (e === null || m === null || e <= 0 || m <= 0) return 0
      return Math.max(4, Math.min(100, Math.round(e * 100 / m)))
    }

    /** 层间连线状态：上/下游 running → active（虚线流光）；上下游都完成 → done；休眠/错误/其余 → idle。 */
    function adminPipeLinkState(upper, lower) {
      var u = String((upper && upper.state) || '')
      var l = String((lower && lower.state) || '')
      if (u === 'error' || l === 'error') return 'idle'
      if (u === 'dormant' || l === 'dormant') return 'idle'
      if (u === 'running' || l === 'running') return 'active'
      if ((u === 'done' || u === 'empty') && (l === 'done' || l === 'empty')) return 'done'
      return 'idle'
    }

    /** SVG 连接线路径：fanout 分叉 1→多 / fanin 汇流 多→1 / straight 直连。 */
    function adminPipePaths(mode) {
      if (mode === 'fanout') {
        return ['M 50 0 L 50 10', 'M 10 10 L 90 10', 'M 10 10 L 10 22', 'M 30 10 L 30 22', 'M 50 10 L 50 22', 'M 70 10 L 70 22', 'M 90 10 L 90 22']
      }
      if (mode === 'fanin') {
        return ['M 10 0 L 10 12', 'M 30 0 L 30 12', 'M 50 0 L 50 12', 'M 70 0 L 70 12', 'M 90 0 L 90 12', 'M 10 12 L 90 12', 'M 50 12 L 50 22']
      }
      return ['M 50 0 L 50 22']
    }

    function adminPipeLinkSvg(mode, state) {
      var cls = 'ear-pipe-line' + (state === 'active' ? ' is-active' : state === 'done' ? ' is-done' : '')
      return h('svg', {
        key: 'link-' + mode + '-' + state, className: 'ear-pipe-wrap', viewBox: '0 0 100 22', preserveAspectRatio: 'none', 'aria-hidden': 'true',
      }, adminPipePaths(mode).map(function (d, i) { return h('path', { key: i, d: d, className: cls, vectorEffect: 'non-scaling-stroke' }) }))
    }

    /** gate 内存拦截：琥珀盾牌（inline SVG，currentColor 由 [data-gate] 着色），不是红叉。 */
    function adminGateShield() {
      return h('svg', {
        className: 'ear-gate-shield', viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      }, [
        h('path', { key: 'p1', d: 'M8 1.6 L13.4 3.6 V7.8 C13.4 10.8 11 13 8 14.4 C5 13 2.6 10.8 2.6 7.8 V3.6 Z' }),
        h('path', { key: 'p2', d: 'M5.5 8 L7.3 9.8 L10.6 6.3' }),
      ])
    }

    /**
     * 单个节点（6 态）：符号（gate 拦截→琥珀盾牌）+ label + 耗时 ms + model 徽章 + 状态词 + detail（title 看全）。
     * running：雷达微点 + 底部扫光；done：勾 + 精确 ms + 底部 3px 相对耗时占比微条；skipped：虚线 + – + 「未启用 / 待命」。
     */
    function adminStageRow(st, i, ctx) {
      var c = ctx || {}
      var tr = typeof c.t === 'function' ? c.t : function (k) { return k }
      var s = st || {}
      var state = String(s.state || 'pending')
      var ms = adminNum(s.elapsed_ms)
      var isGate = adminIsGateBlock(s)
      var detail = String(s.detail || s.error || '')
      var costPct = adminStageCostPct(ms, c.maxMs)
      var statusText = ''
      if (isGate) statusText = tr('adminGateDegraded')
      else if (state === 'running') statusText = tr('adminStageRunning')
      else if (state === 'done') statusText = tr('adminStageDone')
      else if (state === 'skipped') statusText = tr('adminStageSkipped')
      else if (state === 'error') statusText = tr('adminStageError')
      else statusText = tr('adminStagePending')
      var symCls = 'ear-stagesym' + (isGate ? ' ear-gatesym' : '')
      var symProps = { key: 'sym', className: symCls, 'aria-label': isGate ? 'gate' : state }
      if (isGate) symProps['data-gate'] = 'true'
      var symNode = isGate ? adminGateShield() : adminStageSymbol(state)
      var metaNode = h('div', { key: 'meta', className: 'ear-nodemeta' }, [
        s.model ? h('span', { key: 'model', className: 'ear-modelbadge' }, String(s.model)) : null,
        isGate ? null : h('span', { key: 'status', className: 'ear-nodestatus' }, statusText),
      ])
      var children = []
      if (state === 'running') children.push(h('span', { key: 'pulse', className: 'ear-pulse-dot' }))
      children.push(h('div', { key: 'top', className: 'ear-nodehead' }, [
        h('span', symProps, symNode),
        h('span', { key: 'lbl', className: 'ear-stagelbl' }, String(s.key || '') === 'vad' ? tr('adminVadShort') : String(s.label || s.key || '')),
        ms !== null ? h('span', { key: 'ms', className: 'ear-stagems' }, Math.round(ms) + ' ms') : null,
      ]))
      children.push(metaNode)
      if (detail) children.push(h('span', { key: 'det', className: 'ear-stagedetail', title: detail }, detail))
      if (isGate) children.push(h('span', { key: 'gate-detail', className: 'ear-gate-txt ear-stagedetail', title: statusText }, statusText))
      if (state === 'running') children.push(h('span', { key: 'shimmer', className: 'ear-shimmer' }))
      if (state === 'done' && costPct > 0) {
        children.push(h('div', { key: 'cost', className: 'ear-cost-track' }, [
          h('div', { key: 'fill', className: 'ear-cost-fill', style: { width: costPct + '%' } }),
        ]))
      }
      return h('div', {
        key: 'st' + i + '-' + String(s.key || ''), className: 'ear-stagerow ear-node', 'data-state': state,
        'data-key': String(s.key || ''), 'data-gate': isGate ? 'true' : 'false', 'data-preset': s.preset ? 'true' : 'false',
        title: detail || undefined,
      }, children)
    }

    /** 一个层框（纵向）：层头（层名 + x/y 或休眠标）+ 节点网格（L2 = tracks 六轨；其余 flow 自适应）。 */
    function adminLayerBox(layer, t, ctx) {
      var L = layer || {}
      var tr = typeof t === 'function' ? t : function (k) { return k }
      var c = Object.assign({}, ctx || {}, { t: tr })
      var nodes = asArray(L.stages)
      var headRight = L.dormant
        ? h('span', { key: 'dormant', className: 'ear-layerdormant' }, tr('adminLayerDormant'))
        : h('span', { key: 'frac', className: 'ear-layerfrac' }, L.total ? String(L.finished) + '/' + String(L.total) : '—')
      var body = nodes.length
        ? h('div', { key: 'grid', className: 'ear-node-grid', 'data-grid': String(L.grid || 'flow') },
            nodes.map(function (st, i) { return adminStageRow(st, i, c) }))
        : h('div', { key: 'empty', className: 'ear-layerempty' }, tr('adminLayerEmpty'))
      return h('section', {
        key: 'layer-' + String(L.id || ''),
        className: 'ear-layer' + (L.dormant ? ' is-dormant' : ''),
        'data-layer': String(L.id || ''), 'data-layer-state': String(L.state || 'empty'), 'data-dormant': L.dormant ? 'true' : 'false',
      }, [
        h('div', { key: 'head', className: 'ear-layerhead' }, [
          h('span', { key: 'name', className: 'ear-layername' }, String(L.name || '')),
          headRight,
        ]),
        body,
      ])
    }

    /** 分层视图（活跃 / 上一次灰显共用）：纵向堆叠各层 + 层间 SVG 分叉/汇流连线（active 时虚线流光）。 */
    function adminPipelineView(op, stages, t, opts) {
      var layers = adminPipelineLayers(op, stages, t)
      var isLast = !!(opts && opts.last)
      var maxMs = adminMaxStageMs(stages)
      var children = []
      layers.forEach(function (L, i) {
        children.push(adminLayerBox(L, t, { maxMs: maxMs }))
        if (i < layers.length - 1 && L.link) {
          children.push(adminPipeLinkSvg(L.link, adminPipeLinkState(L, layers[i + 1])))
        }
      })
      return h('div', {
        key: isLast ? 'layers-last' : 'layers',
        className: 'ear-pipe-layers' + (isLast ? ' ear-pipe-layers-last' : ''),
        'data-layers': String(layers.length), 'data-last': isLast ? 'true' : 'false', 'data-op': adminPipeOp(op),
      }, children)
    }

    // 后台设置页（M5 v2）：
    // 上遥测条（4 格紧凑 KPI，1s 轮询，开关关闭也继续）→ 中全宽「处理流水线」分层主画布（500ms 轮询，关闭即停/保留快照、降灰锁定）→ 下红线脚条（单行 + details 展开，始终清晰）。
    // 只在页签可见时挂载 → 轮询随挂载/卸载启停（页签不可见即暂停）。
    function AdminPage(props) {
      var t = props && props.t ? props.t : function (k) { return k }
      var embedded = props && props.embedded === true
      var swOn = props && props.switchOn
      var locked = swOn === false
      var [sys, setSys] = useState(null)
      var [sysErr, setSysErr] = useState(null)
      var [pipe, setPipe] = useState(null)
      var [pipeErr, setPipeErr] = useState(null)
      var [limits, setLimits] = useState(null)
      var [limitsErr, setLimitsErr] = useState(null)
      var [limitsBusy, setLimitsBusy] = useState(false)
      var [limitsNote, setLimitsNote] = useState(null)
      var [limBg, setLimBg] = useState(String(ADMIN_LIMITS_DEFAULT_BG))
      var [limPct, setLimPct] = useState(String(ADMIN_LIMITS_DEFAULT_PCT))
      var [redlineOpen, setRedlineOpen] = useState(false)
      var lastPipeRef = useRef(null)
      var mounted = useRef(true)

      // system 遥测：1s 轮询，始终运行（开关关闭也继续；关掉耳朵时正想看内存降没降）
      useEffect(function () {
        mounted.current = true
        var stopped = false
        function pollSys() {
          fetchJson('/api/our-ear/system').then(function (d) {
            if (stopped || !mounted.current) return
            setSys(d); setSysErr(null)
          }).catch(function (e) {
            if (stopped || !mounted.current) return
            setSysErr(String((e && e.message) || e))
          })
        }
        pollSys()
        var sysTimer = setInterval(pollSys, 1000)
        return function () {
          stopped = true
          clearInterval(sysTimer)
          mounted.current = false
        }
      }, [])

      // pipeline：500ms 轮询，只在总开关开启时运行；关闭时清理 timer 并保留上次快照（静态显示），重开（swOn 变 true）立即恢复
      useEffect(function () {
        if (props.switchOn === false) return undefined
        var stopped = false
        function pollPipe() {
          fetchJson('/api/our-ear/pipeline').then(function (d) {
            if (stopped || !mounted.current) return
            if (d.active === true) lastPipeRef.current = d
            else if (asArray(d.stages).length > 0) lastPipeRef.current = d
            setPipe(d); setPipeErr(null)
          }).catch(function (e) {
            if (stopped || !mounted.current) return
            setPipeErr(String((e && e.message) || e))
          })
        }
        pollPipe()
        var pipeTimer = setInterval(pollPipe, 500)
        return function () { stopped = true; clearInterval(pipeTimer) }
      }, [props.switchOn])

      // 资源限制：挂载时 GET 一次；不随总开关停（关闭时仍可查看）；保存走 POST
      useEffect(function () {
        var stopped = false
        fetchJson('/api/our-ear/limits').then(function (d) {
          if (stopped || !mounted.current) return
          setLimits(d)
          if (adminNum(d.max_background_mb) !== null) setLimBg(String(d.max_background_mb))
          if (adminNum(d.max_total_mem_percent) !== null) setLimPct(String(d.max_total_mem_percent))
          setLimitsErr(null)
        }).catch(function (e) {
          if (stopped || !mounted.current) return
          setLimitsErr(t('adminLimitsLoadFail') + String((e && e.message) || e))
        })
        return function () { stopped = true }
      }, [])

      // ---- 顶部 4 格紧凑硬件遥测条（CPU / GPU / 内存 / 硬盘；阈值色保留；始终清晰，不进锁区）
      var sysChildren = []
      if (sysErr) sysChildren.push(h('div', { key: 'syserr', className: 'ear-error' }, t('adminConnFail') + '：' + sysErr))
      var bars = adminSystemModel(sys || {}, t)
      var kpiChildren = bars.map(function (b) {
        var width = b.pct === null ? '0.0%' : Math.max(0, Math.min(100, b.pct)).toFixed(1) + '%'
        return h('div', {
          key: 'kpi-' + b.key, className: 'ear-kpi', 'data-bar': b.key, 'data-level': b.level.replace('ear-lvl-', ''), title: b.sub || '',
        }, [
          h('div', { key: 'top', className: 'ear-kpi-top' }, [
            h('span', { key: 'lbl', className: 'ear-kpi-lbl' }, b.label),
            h('span', { key: 'val', className: 'ear-kpi-val ' + b.level }, b.text || t('adminUnavailable')),
          ]),
          h('div', { key: 'track', className: 'ear-kpi-track' }, [
            h('div', { key: 'fill', className: 'ear-kpi-fill ' + b.level, style: { width: width } }),
          ]),
          b.sub ? h('div', { key: 'sub', className: 'ear-kpi-sub' }, b.sub) : null,
        ])
      })
      if (!embedded) sysChildren.push(h('div', { key: 'kpis', className: 'ear-kpi-row', 'data-telemetry': 'true' }, kpiChildren))
      if (!embedded && !sys && !sysErr) sysChildren.push(h('div', { key: 'wait', className: 'ear-empty' }, t('adminWaiting')))
      var telemetrySection = (embedded && !sysChildren.length) ? null : h('section', { key: 'telemetry', className: 'ear-telemetry', 'aria-label': t('adminSysTitle') }, sysChildren)

      // ---- 处理管线（分层可视化：L1→L4 四列 + 兜底「其它」；活跃与空闲上一次共用同一分层视图）
      var pipeChildren = []
      var pipeHeadRight = null
      if (pipeErr) pipeChildren.push(h('div', { key: 'pipeerr', className: 'ear-error' }, t('adminConnFail') + '：' + pipeErr))
      var activePipe = pipe && pipe.active === true ? pipe : null
      if (activePipe) {
        var pctN = adminNum(activePipe.percent)
        var pctStr = pctN === null ? t('adminLiveIng') : pctN.toFixed(1) + '%'
        var elapsedN = adminNum(activePipe.elapsed_s)
        var nameBits = []
        if (activePipe.src) nameBits.push(String(activePipe.src))
        if (activePipe.media_id) nameBits.push(String(activePipe.media_id))
        pipeHeadRight = h('div', { key: 'headright', className: 'ear-pipe-headright' }, [
          h('span', { key: 'op', className: 'ear-admin-optag' }, adminOpLabel(activePipe.op, t)),
          h('span', { key: 'elapsed', className: 'ear-pipe-elapsed' }, t('adminElapsed') + ' ' + (elapsedN === null ? '—' : elapsedN.toFixed(1) + 's')),
        ])
        var metaBits = [h('span', { key: 'name', className: 'ear-kv' }, nameBits.join(' · ') || '—')]
        var finishedAt = adminNum(activePipe.finished_at)
        if (finishedAt !== null && finishedAt < 1e12) finishedAt = finishedAt * 1000
        if (finishedAt !== null) {
          try { metaBits.push(h('span', { key: 'fin', className: 'ear-pipe-elapsed' }, t('adminFinishedAt') + ' ' + new Date(finishedAt).toLocaleTimeString())) } catch (e) { /* ignore */ }
        }
        pipeChildren.push(h('div', { key: 'meta', className: 'ear-pipe-meta' }, metaBits))
        pipeChildren.push(h('div', { key: 'prog', className: 'ear-pipe-prog' }, [
          h('div', { key: 'proghead', className: 'ear-pipe-proghead' }, [
            h('span', { key: 'lbl', className: 'ear-hint' }, t('adminProgress')),
            h('span', { key: 'pct', className: 'ear-loadpct' }, pctStr),
          ]),
          h('div', { key: 'ptrack', className: 'ear-loadtrack' }, [
            h('div', { key: 'pfill', className: 'ear-loadfill', style: { width: (pctN === null ? 0 : Math.max(0, Math.min(100, pctN))).toFixed(1) + '%' } }),
          ]),
        ]))
        if (activePipe.error) pipeChildren.push(h('div', { key: 'perr', className: 'ear-error' }, t('adminErrorPrefix') + String(activePipe.error)))
        var stages = asArray(activePipe.stages)
        pipeChildren.push(h('div', { key: 'stages', className: 'ear-pipe-stagewrap' }, stages.length
          ? adminPipelineView(activePipe.op, activePipe.stages, t)
          : h('div', { key: 'nostages', className: 'ear-empty' }, t('adminNoStagesYet'))))
      } else {
        pipeChildren.push(h('div', { key: 'idle', className: 'ear-empty' }, t('adminNoTask')))
        var last = (pipe && (asArray(pipe.stages).length > 0 || pipe.op || pipe.error)) ? pipe : lastPipeRef.current
        if (last) {
          var lastBits = [adminOpLabel(last.op, t)]
          if (last.src) lastBits.push(String(last.src))
          if (last.media_id) lastBits.push(String(last.media_id))
          var lastPct = adminNum(last.percent)
          if (lastPct !== null) lastBits.push(lastPct.toFixed(1) + '%')
          var lastElapsed = adminNum(last.elapsed_s)
          if (lastElapsed !== null) lastBits.push(t('adminElapsed') + ' ' + lastElapsed.toFixed(1) + 's')
          var finished = adminNum(last.finished_at)
          if (finished !== null && finished < 1e12) finished = finished * 1000
          if (finished !== null) {
            try { lastBits.push(t('adminFinishedAt') + ' ' + new Date(finished).toLocaleTimeString()) } catch (e) { /* ignore */ }
          }
          pipeChildren.push(h('div', { key: 'lasthead', className: 'ear-admin-last' }, t('adminLast') + lastBits.join(' · ')))
          if (last.error) pipeChildren.push(h('div', { key: 'lasterr', className: 'ear-error' }, t('adminErrorPrefix') + String(last.error)))
          var lastStages = asArray(last.stages)
          if (lastStages.length) {
            // 空闲上一次：同一分层视图灰显（淡化但可读，保留阶段状态）
            pipeChildren.push(h('div', { key: 'lastlayers', className: 'ear-pipe-lastwrap' }, adminPipelineView(last.op, lastStages, t, { last: true })))
          }
        }
      }
      var pipeSection = h('section', { key: 'pipe', className: 'ear-sec ear-adminsec ear-pipecard' + ((!activePipe && !pipeErr) ? ' is-idle' : ''), 'data-pipe-card': 'true' }, [
        h('div', { key: 'head', className: 'ear-pipe-head' }, [
          h('h2', { key: 'h', className: 'ear-h2' }, t('adminPipeTitle')),
          pipeHeadRight,
        ]),
      ].concat(pipeChildren))

      // 主画布（管线）在关闭时降灰锁定；顶部遥测条与底部红线脚条不进锁区、保持 100% 清晰
      var pipeCanvas = h('div', { key: 'canvas', className: 'ear-lockzone', 'data-locked': locked ? 'true' : 'false' }, [pipeSection])

      // ---- 资源限制卡（M6）：红线脚条之前；不在锁区（总开关关闭时仍可查看，输入/按钮只读）
      function doSaveLimits(overrideBg, overridePct) {
        if (limitsBusy || locked) return
        var bgRaw = overrideBg !== undefined ? overrideBg : limBg
        var pctRaw = overridePct !== undefined ? overridePct : limPct
        var v = adminLimitsValidate(bgRaw, pctRaw)
        if (!v.ok) { setLimitsNote(null); setLimitsErr(t(v.errorKey)); return }
        setLimitsBusy(true); setLimitsErr(null); setLimitsNote(null)
        fetchJson('/api/our-ear/limits', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ max_background_mb: v.bg, max_total_mem_percent: v.pct }),
        }).then(function (d) {
          if (!mounted.current) return
          setLimitsBusy(false)
          setLimits(d)
          if (adminNum(d.max_background_mb) !== null) setLimBg(String(d.max_background_mb))
          if (adminNum(d.max_total_mem_percent) !== null) setLimPct(String(d.max_total_mem_percent))
          setLimitsNote(t('adminLimitsOk'))
        }).catch(function (e) {
          if (!mounted.current) return
          setLimitsBusy(false)
          setLimitsErr(t('adminLimitsFail') + String((e && e.message) || e))
        })
      }
      function doResetLimits() {
        if (limitsBusy || locked) return
        setLimBg(String(ADMIN_LIMITS_DEFAULT_BG))
        setLimPct(String(ADMIN_LIMITS_DEFAULT_PCT))
        doSaveLimits(String(ADMIN_LIMITS_DEFAULT_BG), String(ADMIN_LIMITS_DEFAULT_PCT))
      }
      var limModel = adminLimitsModel(limits, limBg, limPct)
      var limTotalText = limModel.totalMb === null ? t('adminUnavailable') : (Math.round(limModel.totalMb * 10) / 10).toFixed(1) + ' MB'
      var limRssText = limModel.rssMb === null ? t('adminUnavailable') : limModel.rssMb.toFixed(1) + ' MB'
      var limEffText = limModel.effectiveText + (limModel.effectivePctText ? ' · ' + t('adminLimitsOfTotal') + ' ' + limModel.effectivePctText : '')
      var limRemainText = limModel.remainingText
      var limRssPct = (limModel.rssMb !== null && limModel.effectiveMb !== null && limModel.effectiveMb > 0) ? clamp(limModel.rssMb / limModel.effectiveMb * 100, 0, 100) : null
      var limRssPctText = limRssPct === null ? '—' : limRssPct.toFixed(1) + '%'
      var limBarCls = limRssPct === null ? '' : (limRssPct >= 90 ? ' is-danger' : (limRssPct >= 75 ? ' is-warn' : ''))
      var limitsChildren = [
        h('h2', { key: 'h', className: 'ear-h2', style: { margin: 0 } }, t('adminLimitsTitle')),
        limitsErr ? h('div', { key: 'lerr', className: 'ear-error', role: 'alert', 'data-limits-error': 'true' }, limitsErr) : null,
        h('div', { key: 'grid', className: 'ear-limitsgrid' }, [
          h('label', { key: 'bg', className: 'ear-limitfield' }, [
            h('span', { key: 'lbl', className: 'ear-limitlbl' }, t('adminLimitsBgLabel')),
            h('span', { key: 'inw', className: 'ear-limitinputwrap' }, [
              h('input', {
                key: 'in', type: 'number', className: 'ear-limitinput', value: limBg, min: ADMIN_LIMITS_BG_MIN, max: ADMIN_LIMITS_BG_MAX, step: 1,
                disabled: locked || limitsBusy, 'aria-label': t('adminLimitsBgLabel'), 'data-limit-input': 'bg',
                onChange: function (e) { setLimBg(e.target.value); setLimitsNote(null) },
              }),
              h('span', { key: 'u', className: 'ear-limitunit', 'aria-hidden': 'true' }, 'MB'),
            ]),
            h('span', { key: 'range', className: 'ear-hint' }, t('adminLimitsBgRange')),
          ]),
          h('label', { key: 'pct', className: 'ear-limitfield' }, [
            h('span', { key: 'lbl', className: 'ear-limitlbl' }, t('adminLimitsPctLabel')),
            h('span', { key: 'inw', className: 'ear-limitinputwrap' }, [
              h('input', {
                key: 'in', type: 'number', className: 'ear-limitinput', value: limPct, min: ADMIN_LIMITS_PCT_MIN, max: ADMIN_LIMITS_PCT_MAX, step: 1,
                disabled: locked || limitsBusy, 'aria-label': t('adminLimitsPctLabel'), 'data-limit-input': 'pct',
                onChange: function (e) { setLimPct(e.target.value); setLimitsNote(null) },
              }),
              h('span', { key: 'u', className: 'ear-limitunit', 'aria-hidden': 'true' }, '%'),
            ]),
            h('span', { key: 'range', className: 'ear-hint' }, t('adminLimitsPctRange')),
          ]),
        ]),
        h('div', { key: 'stats', className: 'ear-limitstats', 'data-limits-kpi': 'true' }, [
          h('div', { key: 'total', className: 'ear-limitrow' }, [
            h('span', { key: 'lbl', className: 'ear-kv' }, t('adminLimitsTotal')),
            h('span', { key: 'val', className: 'ear-limitval', 'data-limit-total': 'true' }, limTotalText),
          ]),
          h('div', { key: 'rss', className: 'ear-limitrow' }, [
            h('span', { key: 'lbl', className: 'ear-kv' }, t('adminLimitsRss')),
            h('span', { key: 'val', className: 'ear-limitval', 'data-limit-rss': 'true' }, limRssText),
          ]),
          h('div', { key: 'eff', className: 'ear-limitrow' }, [
            h('span', { key: 'lbl', className: 'ear-kv' }, t('adminLimitsEffective')),
            h('span', { key: 'val', className: 'ear-limitval', 'data-limit-effective': 'true' }, limEffText),
          ]),
          h('div', { key: 'remaining', className: 'ear-limitrow ear-limitrow-em' }, [
            h('span', { key: 'lbl', className: 'ear-kv' }, t('adminLimitsRemaining')),
            h('span', { key: 'val', className: 'ear-limitval', 'data-limit-remaining': 'true' }, limRemainText),
          ]),
        ]),
        h('div', { key: 'membar', className: 'ear-membar', 'data-limits-membar': 'true' }, [
          h('div', { key: 'head', className: 'ear-membar-head' }, [
            h('span', { key: 'l' }, t('adminLimitsRss') + ' / ' + t('adminLimitsEffective')),
            h('span', { key: 'v', className: 'ear-membar-val' }, limRssText + ' / ' + limModel.effectiveText + '（' + limRssPctText + '）'),
          ]),
          h('div', { key: 'track', className: 'ear-membar-track', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': limRssPct === null ? 0 : limRssPct.toFixed(1) }, [
            h('div', { key: 'fill', className: 'ear-membar-fill' + limBarCls, style: { width: (limRssPct === null ? 0 : limRssPct).toFixed(1) + '%' } }),
          ]),
        ]),
        h('div', { key: 'notes', className: 'ear-hint', style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, [
          h('span', { key: 'calc' }, t('adminLimitsEffectiveNote')),
          h('span', { key: 'unit' }, t('adminLimitsUnitNote')),
          limModel.note ? h('span', { key: 'note' }, limModel.note) : null,
        ]),
        h('div', { key: 'actions', className: 'ear-limits-actions' }, [
          h('button', {
            key: 'save', type: 'button', className: 'ear-btn ear-btn-primary', 'data-limit-save': 'true',
            disabled: locked || limitsBusy, onClick: function () { doSaveLimits() },
          }, limitsBusy ? t('adminLimitsSaving') : t('adminLimitsSave')),
          h('button', {
            key: 'reset', type: 'button', className: 'ear-btn', 'data-limit-reset': 'true',
            disabled: locked || limitsBusy, onClick: function () { doResetLimits() },
          }, t('adminLimitsReset')),
          h('span', { key: 'defnote', className: 'ear-hint' }, t('adminLimitsDefaultNote')),
        ]),
        limitsNote ? h('div', { key: 'lok', className: 'ear-limits-ok', role: 'status' }, limitsNote) : null,
        locked ? h('div', { key: 'ro', className: 'ear-hint', 'data-limits-readonly': 'true' }, t('adminLimitsReadonly')) : null,
        (!embedded && !limits && !limitsErr) ? h('div', { key: 'wait', className: 'ear-empty' }, t('adminWaiting')) : null,
      ]
      var limitsSection = h('section', { key: 'limits', className: 'ear-sec ear-limitscard', 'data-limits-card': 'true' }, limitsChildren)

      // ---- 底部红线脚条：单行要点 + 原生 <details> 展开详细红线（始终清晰可读、不裁切）
      var redlineBody = h('div', { key: 'body', className: 'ear-redline-body' }, [
        h('div', { key: 'r1', className: 'ear-kv' }, '① ' + t('adminRedline1')),
        h('div', { key: 'r2', className: 'ear-kv' }, '② ' + t('adminRedline2')),
        h('div', { key: 'r3', className: 'ear-kv' }, '③ ' + t('adminRedline3')),
      ])
      var redlineFoot = h('footer', { key: 'redline', className: 'ear-redline-foot', 'data-redline-foot': 'true' }, [
        h('span', { key: 'strip', className: 'ear-redline-strip' }, t('adminRedlineStrip')),
        h('details', { key: 'more', className: 'ear-redline-more', onToggle: function (e) { setRedlineOpen(!!e.currentTarget.open) } }, [
          h('summary', { key: 'sum', className: 'ear-redline-sum' }, t(redlineOpen ? 'adminRedlineHide' : 'adminRedlineMore')),
          redlineBody,
        ]),
      ])

      return h('div', { className: 'ear-admin', 'data-admin': 'true' }, [telemetrySection, pipeCanvas, limitsSection, redlineFoot])
    }

    // 标题栏右侧 pill 总开关（两个 tab 共用，全页唯一开关控件）；品牌状态点绿→灰、状态「已启用 / 已停用」
    function SwitchPill(props) {
      var t = props && props.t ? props.t : function (k) { return k }
      var swOn = props && props.switchOn
      var swBusy = !!(props && props.switchBusy === true)
      var swErr = props && props.switchErr
      var off = swOn === false
      var unknown = swOn === null || swOn === undefined
      var stateTxt = swBusy ? t('switchBusy') : (unknown ? t('switchLoading') : (off ? t('switchPillOff') : t('switchPillOn')))
      return h('div', { className: 'ear-switchpill-wrap', 'data-switch-card': 'true' }, [
        h('button', {
          key: 'go', type: 'button', className: 'ear-switchpill' + (off || unknown ? '' : ' is-on'),
          'data-switch-toggle': 'true',
          'data-switch-state': swOn === null || swOn === undefined ? 'unknown' : (swOn ? 'on' : 'off'),
          role: 'switch', 'aria-checked': off ? 'false' : 'true', 'aria-label': t('switchTitle'),
          // 传的是「目标状态」：当前关闭 -> true（打开）；当前开启/未知 -> false（关闭）
          onClick: function () { if (props && typeof props.onToggleSwitch === 'function') props.onToggleSwitch(swOn === false) },
          disabled: swBusy,
        }, [
          h('span', { key: 'dot', className: 'ear-switchpill-dot' }),
          h('span', { key: 'txt', className: 'ear-switchpill-txt' }, stateTxt),
        ]),
        swErr ? h('div', { key: 'err', className: 'ear-error' }, swErr) : null,
      ])
    }
      function earT(key) {
        if (Object.prototype.hasOwnProperty.call(ZH, key)) return ZH[key]
        return key
      }
    return { EarPage: EarPage, AdminPage: AdminPage, SwitchPill: SwitchPill, CSS: CSS, ZH: ZH, EN: EN, t: earT, earEventRange: earEventRange }
    })()

    // =======================================================================
    // 根组件
    // =======================================================================

    function SensePage() {
      var stTab = useState('evidence'); var tab = stTab[0]; var setTab = stTab[1]
      var stPow = useState(true); var power = stPow[0]; var setPower = stPow[1]
      var stH = useState({ loading: true, ok: false, version: '', error: '' }); var health = stH[0]; var setHealth = stH[1]
      var stS = useState(null); var status = stS[0]; var setStatus = stS[1]
      var stSE = useState(null); var statusErr = stSE[0]; var setStatusErr = stSE[1]
      var stM = useState(null); var models = stM[0]; var setModels = stM[1]
      var stME = useState(null); var modelsErr = stME[0]; var setModelsErr = stME[1]
      var stML = useState([]); var mediaList = stML[0]; var setMediaList = stML[1]
      var stMLE = useState(null); var mediaErr = stMLE[0]; var setMediaErr = stMLE[1]
      var stMLD = useState(false); var mediaLoading = stMLD[0]; var setMediaLoading = stMLD[1]
      var stSel = useState(''); var selectedId = stSel[0]; var setSelectedId = stSel[1]
      var stF = useState(null); var focus = stF[0]; var setFocus = stF[1]
      var stPB = useState(false); var panicBusy = stPB[0]; var setPanicBusy = stPB[1]
      var stTS = useState(null); var toolsSw = stTS[0]; var setToolsSw = stTS[1]
      var stTSB = useState(false); var toolsSwBusy = stTSB[0]; var setToolsSwBusy = stTSB[1]
      var stN = useState(null); var notice = stN[0]; var setNotice = stN[1]
      var stSeq = useState(0); var sysSeq = stSeq[0]; var setSysSeq = stSeq[1]
      var stAS = useState(0); var analysisSeq = stAS[0]; var setAnalysisSeq = stAS[1]
      var stExt = useState(senseExtTabs()); var extTabsRaw = stExt[0]; var setExtTabs = stExt[1]
      var stTasks = useState([]); var tasks = stTasks[0]; var setTasks = stTasks[1]
      var stAct = useState(null); var activeTask = stAct[0]; var setActiveTask = stAct[1]
      var stSys = useState(null); var sysRaw = stSys[0]; var setSysRaw = stSys[1]

      var aliveRef = useRef(true)
      var noticeTimer = useRef(null)

      // 扩展页签注册表（P8）：运行时注册/变更 → 刷新页签列表
      useEffect(function () {
        function refreshExt() { setExtTabs(senseExtTabs()) }
        refreshExt()
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('our-sense:ext-changed', refreshExt)
        }
        return function () {
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('our-sense:ext-changed', refreshExt)
          }
        }
      }, [])

      function showNotice(tone, text) {
        setNotice({ tone: tone, text: text })
        if (noticeTimer.current) clearTimeout(noticeTimer.current)
        noticeTimer.current = setTimeout(function () { setNotice(null) }, 6000)
      }

      function refreshSystems() { setSysSeq(function (x) { return x + 1 }) }

      // 工具总开关状态（Host 本地路由 /api/our-sense/api/tools-switch；不经 sidecar）
      useEffect(function () {
        var alive = true
        api('/api/tools-switch').then(function (d) {
          if (alive) setToolsSw(asObj(d))
        }).catch(function () {
          if (alive) setToolsSw({ ok: false })
        })
        return function () { alive = false }
      }, [])

      // 系统状态轮询（health / status / models，5s 一次）
      useEffect(function () {
        var alive = true
        function tick() {
          api('/health').then(function (d) {
            if (alive) setHealth({ loading: false, ok: true, version: String(asObj(d).version || ''), error: '' })
          }).catch(function (e) {
            if (alive) setHealth({ loading: false, ok: false, version: '', error: shortError((e && e.message) || e), code: (e && e.code) || '' })
          })
          api('/status').then(function (d) {
            if (alive) { setStatus(asObj(d)); setStatusErr(null) }
          }).catch(function (e) {
            if (alive) { setStatus(null); setStatusErr(shortError((e && e.message) || e)) }
          })
          api('/models').then(function (d) {
            if (alive) { setModels(asObj(d)); setModelsErr(null) }
          }).catch(function (e) {
            if (alive) { setModels(null); setModelsErr(shortError((e && e.message) || e)) }
          })
        }
        tick()
        var iv = setInterval(tick, 5000)
        return function () { alive = false; clearInterval(iv) }
      }, [sysSeq])

      // 顶层任务轮询：有 active 800ms，空闲 5s；404 / 网络失败静默容忍（保持旧行为）
      useEffect(function () {
        var alive = true
        var timer = null
        function schedule(ms) {
          if (!alive) return
          if (timer) clearTimeout(timer)
          timer = setTimeout(tick, ms)
        }
        function tick() {
          api('/api/sense/tasks').then(function (d) {
            if (!alive) return
            var list = asArray(asObj(d).tasks)
            setTasks(list)
            var act = pickActiveTask(list)
            setActiveTask(act)
            schedule(act ? 800 : 5000)
          }).catch(function () {
            if (!alive) return
            schedule(5000)
          })
        }
        tick()
        return function () { alive = false; if (timer) clearTimeout(timer) }
      }, [])

      // 顶层遥测轮询（/api/sense/system）：常规 2.5s，界面冻结时 5s；404 / 网络失败静默回退到 /status
      useEffect(function () {
        var alive = true
        var timer = null
        function schedule(ms) {
          if (!alive) return
          if (timer) clearTimeout(timer)
          timer = setTimeout(tick, ms)
        }
        function tick() {
          api('/api/sense/system').then(function (d) {
            if (!alive) return
            setSysRaw(asObj(d))
            schedule(power ? 2500 : 5000)
          }).catch(function () {
            if (!alive) return
            setSysRaw(null)
            schedule(5000)
          })
        }
        tick()
        return function () { alive = false; if (timer) clearTimeout(timer) }
      }, [power, sysSeq])

      function loadMedia() {
        if (!aliveRef.current) return
        setMediaLoading(true)
        api('/api/sense/media').then(function (d) {
          if (!aliveRef.current) return
          var items = asArray(asObj(d).items).map(asObj)
          setMediaList(items)
          setMediaErr(null)
          setSelectedId(function (cur) {
            if (cur && items.some(function (it) { return String(it.id || it.media_id) === String(cur) })) return cur
            var first = items[0]
            return first ? String(first.id || first.media_id || '') : ''
          })
        }).catch(function (e) {
          if (!aliveRef.current) return
          setMediaErr(shortError((e && e.message) || e))
        }).then(function () {
          if (aliveRef.current) setMediaLoading(false)
        })
      }

      useEffect(function () {
        aliveRef.current = true
        loadMedia()
        return function () {
          aliveRef.current = false
          if (noticeTimer.current) clearTimeout(noticeTimer.current)
        }
      }, [])

      // 切到证据台/推理台时顺手刷一次素材列表（开销小；失败只更新 mediaErr）
      useEffect(function () {
        if (tab !== 'evidence' && tab !== 'reason') return
        if (mediaLoading) return
        loadMedia()
      }, [tab])

      var statusActiveTask = asObj(asObj(status).active_task)
      var activeCount = num(asObj(status).active_tasks)
      var hlLock = readHeavyLock(status, models)
      var isBusy = isLockHeld(hlLock) || (activeCount !== null && activeCount > 0) || statusActiveTask.running === true || String(statusActiveTask.state || '') === 'running' || (statusActiveTask.task_id !== undefined && statusActiveTask.task_id !== null && String(statusActiveTask.state || '') !== 'done' && String(statusActiveTask.state || '') !== 'error') || !!activeTask

      function doPanic() {
        if (panicBusy) return
        setPanicBusy(true)
        api('/api/sense/panic', { method: 'POST', body: {} }).then(function (d) {
          var dd = asObj(d)
          showNotice('ok', '已全停' + (dd.note || dd.message ? '：' + String(dd.note || dd.message) : '（停止活跃任务 / 清缓冲 / 停重模型）'))
          refreshSystems()
          loadMedia()
        }).catch(function (e) {
          showNotice('bad', '全停失败：' + shortError((e && e.message) || e))
        }).then(function () { setPanicBusy(false) })
      }

      function doToggleTools() {
        if (toolsSwBusy) return
        if (toolsSw === null || asObj(toolsSw).ok === false) {
          // 还没读到/上次读失败：重试拉一次状态，不盲切
          api('/api/tools-switch').then(function (d) { setToolsSw(asObj(d)) }).catch(function () {})
          return
        }
        var next = asObj(toolsSw).enabled === true ? false : true
        setToolsSwBusy(true)
        api('/api/tools-switch', { method: 'POST', body: { enabled: next } }).then(function (d) {
          var dd = asObj(d)
          setToolsSw(dd)
          showNotice('ok', dd.note ? String(dd.note) : (dd.enabled === true ? '工具已开启' : '工具已关闭'))
        }).catch(function (e) {
          showNotice('bad', '工具开关失败：' + shortError((e && e.message) || e))
        }).then(function () { setToolsSwBusy(false) })
      }

      function handleJump(target) {
        var tg = asObj(target)
        if (tg.mediaId) setSelectedId(String(tg.mediaId))
        setFocus({ mediaId: tg.mediaId ? String(tg.mediaId) : '', t: tg.t, t0: tg.t0, t1: tg.t1, seq: tg.seq || Date.now() })
        setTab('evidence')
      }
      function consumeFocus(seqNo) {
        setFocus(function (f) { return f && f.seq === seqNo ? null : f })
      }

      // ---- 顶栏：品牌 + 版本 + 5 枚单行微胶囊 + 全停 + 界面冻结胶囊 ----
      var sysModel = readSystemTelemetry(sysRaw, status)
      var pills = buildSystemPills(sysModel, hlLock)
      var pillEls = pills.map(function (p) {
        var pv = num(p.pct)
        var w = pv !== null ? clamp(pv, 0, 100).toFixed(0) + '%' : '0%'
        var kids = [h('span', { key: 't' }, p.text)]
        if (p.pct !== null && p.key !== 'lock') kids.push(h('span', { key: 'b', className: 'bar', style: { width: w } }))
        return h('span', { key: 'pill-' + p.key, className: 'sense-tm-pill' + (p.level ? ' ' + p.level : ''), title: p.title || p.text, 'data-tm': p.key }, kids)
      })
      var senseOk = health.ok === true
      var toolsSwObj = asObj(toolsSw)
      var toolsKnown = !!toolsSw && toolsSwObj.ok !== false
      var toolsOn = toolsKnown && toolsSwObj.enabled === true
      var toolsPillText = toolsSw === null ? '工具：读取中…' : (!toolsKnown ? '工具：未知' : (toolsOn ? '工具：开' : '工具：关'))
      var toolsPillTitle = !toolsKnown
        ? '工具总开关状态没读到（Host 路由 /api/our-sense/api/tools-switch）；点一下重试'
        : (toolsOn
            ? '工具总开关：当前 ' + num(toolsSwObj.registered) + ' / ' + num(toolsSwObj.total) + ' 个工具已注册在上下文里。点一下全部注销（下一轮模型步起模型看不到它们）；面板与 sidecar 照常。'
            : '工具总开关：当前 0 个工具已注册（上下文里没有它们）。点一下重新注册全部工具。')
      var header = h('div', { className: 'sense-cmdbar sense-top', key: 'top' }, [
        h('div', { key: 'brand', className: 'sense-brand' }, '观听·见微'),
        h('span', { key: 'ver', className: 'sense-brand-badge', title: health.error || '服务健康检查' }, health.loading ? '检测中…' : (senseOk ? 'v' + (health.version || '?') : '离线')),
        h('div', { key: 'tm', className: 'sense-tm-row', 'data-telemetry-row': 'true' }, pillEls),
        h('div', { key: 'right', className: 'sense-top-right' }, [
          h('button', {
            key: 'tools', type: 'button', role: 'switch', 'aria-checked': toolsOn ? 'true' : 'false',
            'data-tools-switch': toolsKnown ? (toolsOn ? 'on' : 'off') : 'unknown',
            className: 'sense-ui-pill' + (toolsOn ? '' : ' is-off'),
            disabled: toolsSwBusy,
            title: toolsPillTitle,
            'aria-label': '工具总开关：' + (toolsKnown ? (toolsOn ? '开' : '关') : '未知'),
            onClick: doToggleTools,
          }, [
            h('span', { key: 'dot', className: 'dot', 'aria-hidden': 'true' }),
            h('span', { key: 't' }, toolsSwBusy ? '工具：切换中…' : toolsPillText),
          ]),
          h('button', {
            key: 'panic', type: 'button', className: 'sense-btn sense-btn-danger sense-panic-btn' + (isBusy ? ' is-live' : ''),
            title: '全停：停止活跃任务 / 清缓冲 / 停重模型',
            'aria-label': '全停：停止活跃任务 / 清缓冲 / 停重模型',
            disabled: panicBusy, onClick: doPanic,
          }, panicBusy ? '全停中…' : '■ 全停'),
          h('button', {
            key: 'power', type: 'button', role: 'switch', 'aria-checked': power ? 'true' : 'false',
            'data-ui-freeze': power ? 'false' : 'true',
            className: 'sense-ui-pill' + (power ? '' : ' is-off'),
            title: '界面开关：关闭只冻结主画布（遥测 / 全停 / 脚条保持清晰），不是启停插件',
            onClick: function () { setPower(function (x) { return !x }) },
          }, [
            h('span', { key: 'dot', className: 'dot', 'aria-hidden': 'true' }),
            h('span', { key: 't' }, power ? '界面：正常' : '界面：冻结'),
          ]),
        ]),
      ])

      var extTabs = sortExtTabs(extTabsRaw)
      var tabs = buildSenseTabs(extTabs)
      // 页签键盘导航：←/→ 循环切页签，Home/End 到首尾；切换后聚焦新页签（roving tabindex）
      function onTabKeyDown(ev) {
        if (!ev || !tabs || !tabs.length) return
        var key = ev.key
        var idx = -1
        for (var i = 0; i < tabs.length; i++) if (tabs[i].id === tab) idx = i
        var ni = idx
        if (key === 'ArrowRight') ni = (idx + 1) % tabs.length
        else if (key === 'ArrowLeft') ni = (idx - 1 + tabs.length) % tabs.length
        else if (key === 'Home') ni = 0
        else if (key === 'End') ni = tabs.length - 1
        else return
        if (typeof ev.preventDefault === 'function') ev.preventDefault()
        var nextId = tabs[ni].id
        setTab(nextId)
        setTimeout(function () {
          try {
            var el = typeof document !== 'undefined' ? document.querySelector('[data-tab="' + nextId + '"]') : null
            if (el && typeof el.focus === 'function') el.focus()
          } catch (e) { /* ignore */ }
        }, 0)
      }
      var tabBar = h('div', { className: 'sense-tabbar', key: 'tabs', role: 'tablist', 'aria-label': '观听·见微页签', onKeyDown: onTabKeyDown }, tabs.map(function (t) {
        var kids = [t.label]
        if (t.id === 'console' && activeTask) {
          kids.push(h('span', { key: 'dot', className: 'sense-tab-dot', 'aria-hidden': 'true' }))
          var badge = tabTaskBadge(activeTask)
          if (badge) kids.push(h('span', { key: 'meta', className: 'sense-tab-meta', title: '当前任务 ' + String(activeTask.task_id || '') }, badge))
        }
        return h('button', {
          key: t.id, type: 'button', className: 'sense-tab', role: 'tab',
          'data-on': tab === t.id ? 'true' : 'false', 'aria-selected': tab === t.id ? 'true' : 'false',
          'aria-label': t.label, tabIndex: tab === t.id ? 0 : -1,
          'data-tab': t.id,
          onClick: function () { setTab(t.id) },
        }, kids)
      }))

      var noticeLive = !!(notice && (notice.tone === 'bad' || String(notice.text || '').indexOf('全停') >= 0))
      var noticeEl = notice ? h('div', {
        key: 'notice', className: 'sense-notice ' + (notice.tone === 'bad' ? 'is-bad' : 'is-ok'),
        role: noticeLive ? 'alert' : 'status',
        'aria-live': noticeLive ? 'assertive' : 'polite',
      }, notice.text) : null

      var pageProps = {
        mediaList: mediaList, mediaErr: mediaErr, mediaLoading: mediaLoading,
        loadMedia: loadMedia, selectedId: selectedId, setSelectedId: setSelectedId,
        status: status, statusErr: statusErr, models: models, modelsErr: modelsErr,
        refreshSystems: refreshSystems, analysisSeq: analysisSeq,
        onAnalyzed: function () { loadMedia(); setAnalysisSeq(function (x) { return x + 1 }) },
        showNotice: showNotice,
        tasks: tasks, activeTask: activeTask, systemTelemetry: sysModel,
      }

      var workPages = [
        noticeEl,
        h('div', { className: 'sense-page', key: 'p-console', style: { display: tab === 'console' ? 'block' : 'none' } }, h(ConsolePage, Object.assign({}, pageProps, { onSelectMedia: setSelectedId }))),
        h('div', { className: 'sense-page', key: 'p-evidence', style: { display: tab === 'evidence' ? 'block' : 'none' } }, h(EvidencePage, Object.assign({}, pageProps, {
          active: tab === 'evidence', focus: focus, onFocusConsumed: consumeFocus, onGotoConsole: function () { setTab('console') },
          onJump: handleJump, onGotoEvidence: function () { setTab('evidence') },
        }))),
        h('div', { className: 'sense-page', key: 'p-reason', style: { display: tab === 'reason' ? 'block' : 'none' } }, h(ReasonPage, Object.assign({}, pageProps, {
          onGotoConsole: function () { setTab('console') }, onJump: handleJump,
        }))),
        // 侧耳内嵌页（P8）：常驻挂载 + display:none，切走再切回保留分析结果 / 播放进度 / 内部子页签；embedded 隐藏侧耳自己的标题与遥感 KPI 行
        h('div', { className: 'sense-page sense-ear-page', key: 'p-ear', 'data-ear-page': 'true', style: { display: tab === 'ear' ? 'block' : 'none' } }, h(EarEmbed.EarPage, { t: EarEmbed.t, embedded: true })),
      ]
      extTabs.forEach(function (et) {
        var extKey = 'ext:' + String(et.id)
        var extBody
        try { extBody = et.render(h, pageProps) } catch (e) {
          extBody = h('div', { className: 'sense-errbox', key: 'ext-err' }, '扩展页签渲染失败：' + shortError((e && e.message) || e))
        }
        workPages.push(h('div', {
          className: 'sense-page sense-ext-page', key: 'p-' + extKey, 'data-ext-tab': String(et.id),
          style: { display: tab === extKey ? 'block' : 'none' },
        }, extBody))
      })
      var work = h('div', { className: 'sense-work-zone', key: 'work' }, workPages)

      var footInfo = footerInfo(tabs, tab)
      var footer = h('div', { className: 'sense-footer' + (footInfo.tone ? ' is-' + footInfo.tone : ''), key: 'foot' }, [
        h('span', { key: 't' }, footInfo.text),
        h('span', { key: 'r', className: 'sense-small' }, '数据只在本机 127.0.0.1 · 无第三方依赖'),
      ])

      return h('div', { className: 'sense-root' + (power ? '' : ' is-off'), 'data-sense-root': 'true' }, [
        h('style', { key: 'css' }, CSS),
        header,
        tabBar,
        h('div', { className: 'sense-main', key: 'main' }, work),
        footer,
      ])
    }
    // =======================================================================
    // 侧栏图标 / apply
    // =======================================================================

    function SenseIcon() {
      return h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, [
        h('circle', { key: 'eye', cx: 9, cy: 10, r: 5 }),
        h('circle', { key: 'pupil', cx: 9, cy: 10, r: 1.8 }),
        h('path', { key: 'ear', d: 'M16 6c2 1.6 3 4 3 7 0 3.4-2 6.4-5 8' }),
        h('path', { key: 'wave', d: 'M2 20h4l2-3 2 5 2-4 1 2h3' }),
      ])
    }

    function apply(ctx) {
      ctx.effect(function () {
        return ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register({
            name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER,
            label: function () { return '观听·见微' },
          }, SenseIcon)
        })
      }, 'our-sense:sidebar')
      ctx.effect(function () {
        return ctx.slots.inject('main', function () {
          return ctx.slots.register({ name: 'main', key: PANEL_ID }, function () {
            return h(SensePage, null)
          })
        })
      }, 'our-sense:main')
    }

    return {
      inject: ['slots'],
      apply: apply,
      // 离线测试钩子（DSH 只读取 inject / apply）
      __test: {
        fmtClock: fmtClock, fmtShort: fmtShort, fmtNum: fmtNum, fmtMs: fmtMs, fmtBytes: fmtBytes,
        normalizePhaseState: normalizePhaseState, normPhaseId: normPhaseId, normPhaseIds: normPhaseIds, phaseEntryIds: phaseEntryIds, mapPhases: mapPhases,
        badgeForPhase: badgeForPhase, alignmentChip: alignmentChip, buildDegradeChips: buildDegradeChips,
        edgeClass: edgeClass, edgeIsDouble: edgeIsDouble, eventLane: eventLane,
        confValue: confValue, verdictStamp: verdictStamp, itemSpan: itemSpan,
        windowCounts: windowCounts, windowSummary: windowSummary, buildWindowCard: buildWindowCard,
        readTelemetry: readTelemetry, readHeavyLock: readHeavyLock, isLockHeld: isLockHeld, lockLine: lockLine,
        normalizeTimeline: normalizeTimeline, frameBaseName: frameBaseName, mediaFrameUrl: mediaFrameUrl,
        microProbeView: microProbeView, microProbeUrl: microProbeUrl, microArtifactUrl: microArtifactUrl,
        // 0.3.0 五项扩展纯函数
        fmtClockShort: fmtClockShort, fmtVttTime: fmtVttTime,
        reviewView: reviewView, reviewVerdictLabel: reviewVerdictLabel, reviewVerdictTone: reviewVerdictTone,
        claimVerdictLabel: claimVerdictLabel, claimVerdictTone: claimVerdictTone,
        reviewErrText: reviewErrText, apiErrText: apiErrText, judgmentIdOf: judgmentIdOf,
        librarySearchView: librarySearchView, libraryView: libraryView, librarySearchGroups: librarySearchGroups,
        LIBRARY_FACT_TRACKS: LIBRARY_FACT_TRACKS, libraryTracksParam: libraryTracksParam, libraryGroupLabels: libraryGroupLabels,
        escapeHtmlText: escapeHtmlText, highlightKeywordParts: highlightKeywordParts,
        highlightsView: highlightsView, HIGHLIGHT_CUT_DISPLAY: HIGHLIGHT_CUT_DISPLAY,
        fmtHighlightScore: fmtHighlightScore, mergeHighlightOverlaps: mergeHighlightOverlaps,
        highlightExportUrl: highlightExportUrl, HIGHLIGHT_EXPORT_FORMATS: HIGHLIGHT_EXPORT_FORMATS,
        notesView: notesView, notesHasContent: notesHasContent, minutesView: minutesView, minutesMarkdown: minutesMarkdown,
        audiosetLabelText: audiosetLabelText, objectLabelText: objectLabelText,
        normalizeSpeechSegments: normalizeSpeechSegments, pickSubtitleAt: pickSubtitleAt,
        nextSubtitleAfter: nextSubtitleAfter, subtitleGapText: subtitleGapText,
        SUBTITLE_SIZES: SUBTITLE_SIZES, subtitleSizePx: subtitleSizePx, normalizeSubtitlePx: normalizeSubtitlePx,
        readStoredSubtitlePx: readStoredSubtitlePx, writeStoredSubtitlePx: writeStoredSubtitlePx, SUBTITLE_SIZE_KEY: SUBTITLE_SIZE_KEY,
        subscribeSubtitlePx: subscribeSubtitlePx, notifySubtitlePx: notifySubtitlePx,
        liveSubtitlesView: liveSubtitlesView, liveFlowView: liveFlowView,
        livePollPath: livePollPath, liveSegKey: liveSegKey, mergeLiveSegments: mergeLiveSegments,
        mergeLiveIncremental: mergeLiveIncremental, livePollNext: livePollNext,
        speakerCore: speakerCore, liveSpeakerTag: liveSpeakerTag, offlineSpeakerLabel: offlineSpeakerLabel, speakerColorIdx: speakerColorIdx,
        eventBadgeText: eventBadgeText, normalizeAudioEvents: normalizeAudioEvents, pickEventsAt: pickEventsAt,
        changeSummaryEntries: changeSummaryEntries, changeSummaryText: changeSummaryText, changeSummaryVtt: changeSummaryVtt,
        briefGentleHint: briefGentleHint,
        vlmMemoryStatus: vlmMemoryStatus,
        claimsSlice: claimsSlice, CLAIMS_COLLAPSED_COUNT: CLAIMS_COLLAPSED_COUNT,
        ANALYSIS_TOOL_TABS: ANALYSIS_TOOL_TABS, analysisToolLabel: analysisToolLabel,
        ttsAvailable: ttsAvailable,
        describeItem: describeItem, PHASE_DEFS: PHASE_DEFS, TEMPLATES: TEMPLATES, CSS: CSS,
        ensureExtRegistry: ensureExtRegistry, sortExtTabs: sortExtTabs, senseExtTabs: senseExtTabs,
        buildSenseTabs: buildSenseTabs, SENSE_BUILTIN_TABS: SENSE_BUILTIN_TABS,
        fmtElapsedMs: fmtElapsedMs, baseNameOf: baseNameOf, shortTaskId: shortTaskId,
        liveAudioLabel: liveAudioLabel, liveWindowText: liveWindowText, liveCueKind: liveCueKind,
        liveStartBody: liveStartBody, liveSourceLine: liveSourceLine,
        liveClipText: liveClipText, liveSegmentsView: liveSegmentsView, liveCuesView: liveCuesView,
        isActiveTaskState: isActiveTaskState, pickActiveTask: pickActiveTask, pickTaskCapsules: pickTaskCapsules,
        taskElapsedMs: taskElapsedMs, taskLabel: taskLabel,
        fmtPctDec: fmtPctDec, telemetryLevel: telemetryLevel, gpuShortName: gpuShortName, pickDiskVolumes: pickDiskVolumes,
        readSystemTelemetry: readSystemTelemetry, buildSystemPills: buildSystemPills,
        phaseGroupTitle: phaseGroupTitle, phaseGroups: phaseGroups, mergePhaseStates: mergePhaseStates,
        stepStateOf: stepStateOf, stepProgressValue: stepProgressValue, taskProgress: taskProgress, tabTaskBadge: tabTaskBadge,
        PARALLEL_STEP_KEYS: PARALLEL_STEP_KEYS, PARALLEL_STEP_NAMES: PARALLEL_STEP_NAMES,
        parallelStepKey: parallelStepKey, isParallelStepKey: isParallelStepKey, isParallelPhaseGroup: isParallelPhaseGroup,
        parallelGroupState: parallelGroupState, parallelGroupBadge: parallelGroupBadge,
        parallelLineView: parallelLineView, parallelGroupView: parallelGroupView,
        footerInfo: footerInfo, objectDensityBins: objectDensityBins, densityBinTitle: densityBinTitle,
        audioLaneSegmentCount: audioLaneSegmentCount, audioLaneCompact: audioLaneCompact,
        visibleEventDots: visibleEventDots,
        pickPosterFrame: pickPosterFrame, outlineSections: outlineSections, searchHits: searchHits,
        warningTexts: warningTexts, audioStateOf: audioStateOf, needsAttachAudio: needsAttachAudio,
        ConsolePage: ConsolePage, EvidencePage: EvidencePage, ReasonPage: ReasonPage, SensePage: SensePage,
        EarPage: EarEmbed.EarPage, AdminPage: EarEmbed.AdminPage, earT: EarEmbed.t, earCSS: EarEmbed.CSS, earZH: EarEmbed.ZH,
        earEventRange: EarEmbed.earEventRange,
      },
    }
  },
})
