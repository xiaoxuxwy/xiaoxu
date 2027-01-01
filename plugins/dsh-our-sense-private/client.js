/**
 * dsh-our-sense-private — Client 半（「观听·见微」私有扩展）。
 *
 * 注入方式：不再占左侧栏、不再注册 main；等公开「观听·见微」client 就绪后，
 * 通过 window.__OUR_SENSE_EXT__.registerTab 注册两个页签（注入公开面板）：
 *   - priv-faces  order 40  人脸档案室
 *   - priv-live   order 41  实时观听窗
 * 公开 client 加载好时 dispatch window CustomEvent('our-sense:ext-ready')；
 * 本 client 若先加载，则监听该事件 + 250ms 短轮询（最多 15s）；始终没就绪就安静降级。
 *
 * 两页签（均带紫标 #A78BFA + 锁形徽章）：
 *   1) 人脸档案室：人脸库状态 / 人物列表 / 添加、匹配测试、改名、删除、匿名聚类、facial_cue 外观线索
 *   2) 实时观听窗：默认关；只有本面板按钮能开启摄像头；心跳 15s、45s 未续自动关；全停只走顶栏 ■ 全停（不重复放按钮）
 *
 * 数据面：全部同源 /api/our-sense-private/*（Host 半 lib/index.js 转发；浏览器不接触 token）。
 * 无 JSX、无构建、无第三方库。私有能力只在私有包里，公开包不含这些。
 * 边界：只做「人脸库认人」+ 可选可见外观线索；不判断真实情绪；本地、仅自用、不外发。
 */
window.__ModuleLoader__.load({
  id: 'dsh-our-sense-private',
  factory: function (require) {
    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef
    var ReactComp = React.Component

    var EXT_GLOBAL = '__OUR_SENSE_EXT__'
    var EXT_READY_EVENT = 'our-sense:ext-ready'
    var EXT_WAIT_MS = 15000
    var EXT_POLL_MS = 250
    var BASE = '/api/our-sense-private'
    var PUBLIC_SENSE_BASE = '/api/our-sense'
    var PRIVATE_COLOR = '#A78BFA'
    var CAMERA_HOLDER = 'panel'
    var HEARTBEAT_MS = 15000
    var LEASE_EXPIRE_MS = 45000
    var POLL_MS = 1000
    var ANALYSIS_POLL_MS = 1500
    var ANALYSIS_MAX_MS = 240000
    var CAMERA_DEFAULT_OPEN = false

    // 注入公开「观听·见微」面板的两个页签：id / label / order
    // 可选 tone / footerText：公开侧支持就透传到页脚，不支持时被忽略（不影响注册）。
    var TABS = [
      { id: 'priv-faces', label: '人脸档案室', order: 40, key: 'faces', tone: 'ext', footerText: '自用私有扩展 · 数据仅存本机 · 不外发' },
      { id: 'priv-live', label: '实时观听窗', order: 41, key: 'live', tone: 'ext', footerText: '自用私有扩展 · 数据仅存本机 · 不外发' },
    ]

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
    function trimStr(v) { return typeof v === 'string' ? v.trim() : '' }
    function shortError(s) {
      var t = String(s === undefined || s === null ? '' : s).replace(/\s+/g, ' ').trim()
      if (t.length > 240) t = t.slice(0, 240) + '…'
      return t || '未知错误'
    }
    function errText(e) {
      if (!e) return '未知错误'
      return shortError(e.message || e)
    }
    function mkErr(message, code, extra) {
      var e = new Error(message)
      e.code = code || 'ERR_UNKNOWN'
      if (extra) {
        for (var k in extra) {
          if (Object.prototype.hasOwnProperty.call(extra, k)) e[k] = extra[k]
        }
      }
      return e
    }

    function fmtScore(v) {
      var n = num(v)
      return n === null ? '—' : n.toFixed(4)
    }
    function fmtTime(v) {
      if (v === undefined || v === null || v === '') return '—'
      var s = String(v)
      return s.length >= 19 ? s.slice(0, 19).replace('T', ' ') : s
    }
    function formatCountdown(sec) {
      if (sec === null || sec === undefined || !isFinite(Number(sec))) return '—'
      var s = Math.max(0, Math.ceil(Number(sec)))
      var m = Math.floor(s / 60)
      var r = s % 60
      return m > 0 ? (m + ':' + (r < 10 ? '0' : '') + r) : (s + ' s')
    }
    function formatResolution(v) {
      if (typeof v === 'string') return v || '—'
      if (Array.isArray(v) && v.length >= 2 && num(v[0]) !== null && num(v[1]) !== null) {
        return String(num(v[0])) + '×' + String(num(v[1]))
      }
      var o = asObj(v)
      if (num(o.width) !== null && num(o.height) !== null) return String(num(o.width)) + '×' + String(num(o.height))
      if (num(o.w) !== null && num(o.h) !== null) return String(num(o.w)) + '×' + String(num(o.h))
      return '—'
    }

    // ---- 回看（录像）展示口径 ----
    function formatBytes(v) {
      var n = num(v)
      if (n === null || n < 0) return '—'
      if (n < 1024) return String(Math.round(n)) + ' B'
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
      if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB'
      return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
    }
    function formatDurationS(v) {
      var n = num(v)
      if (n === null || n < 0) return '—'
      if (n < 60) return n.toFixed(1) + ' s'
      var s = Math.round(n)
      var m = Math.floor(s / 60)
      var r = s % 60
      if (m >= 60) {
        var h = Math.floor(m / 60)
        return h + ':' + (m % 60 < 10 ? '0' : '') + (m % 60) + ':' + (r < 10 ? '0' : '') + r
      }
      return m + ':' + (r < 10 ? '0' : '') + r
    }
    // ---- 实时线索（GET /camera/cues）展示口径 ----
    var EXPRESSION_TAG = '表情线索·模型推断'
    var CUE_TYPE_LABELS = {
      face_known: '认出人脸', face_uncertain: '疑似人脸', speech_start: '语音',
      audio_event: '声音事件', object_moving: '物体移动',
    }

    /** 身份三档 → 人话：known→名字；uncertain→「疑似 name」；unknown/缺省→「未知」。 */
    function identityLabel(identity) {
      var id = asObj(identity)
      var st = String(id.status || 'unknown')
      var nm = id.name ? String(id.name) : ''
      if (st === 'known') return nm || '未知'
      if (st === 'uncertain') return '疑似 ' + (nm || '未知')
      return '未知'
    }

    function fmtCueTime(t) {
      var n = num(t)
      return n === null ? '—' : n.toFixed(1) + 's'
    }

    function audioEventLabel(ev) {
      var v = asObj(ev)
      var top = asArray(v.top)
      if (top.length) {
        var first = top[0]
        if (Array.isArray(first)) return String(first[0] || '未知声音')
        if (first && typeof first === 'object') return String(first.label || first.name || '未知声音')
      }
      return v.label ? String(v.label) : '声音事件'
    }

    /** 线索事件 → 人话文字（引擎自带 text 优先，缺字段容错）。 */
    function cueEventText(cue) {
      var c = asObj(cue)
      var t = String(c.type || '')
      var name = c.name ? String(c.name) : ''
      var text = c.text ? String(c.text) : ''
      if (t === 'face_known') return '认出：' + (name || '已登记的人')
      if (t === 'face_uncertain') return '疑似：' + (name || '未知候选') + '（未达认出阈值，待核对）'
      if (t === 'object_moving') {
        var px = num(c.displacement_px)
        return '物体移动：' + (c.cls ? String(c.cls) : '未知物体') + (px !== null ? ' · 位移 ' + px + 'px' : '')
      }
      if (t === 'speech_start') return text || '听到语音'
      if (t === 'audio_event') return text || '声音事件线索（模型推断）'
      if (t) return text || t
      return text || '—'
    }

    function expressionView(e) {
      var v = asObj(e)
      return {
        label: v.label ? String(v.label) : 'unclear',
        tag: EXPRESSION_TAG,
        confidence: v.confidence ? String(v.confidence) : 'low',
        note: '只作线索',
      }
    }

    /**
     * GET /camera/cues（或 /camera/recordings 的 analysis）→ 视图数据。
     * 容错：非对象/缺字段/空数组都返回空态，不编假数据。
     */
    function cuesView(data) {
      var d = asObj(data)
      var active = d.active === true
      var faces = asArray(d.faces).map(function (f) {
        var o = asObj(f)
        var id = asObj(o.identity)
        var exp = o.expression && typeof o.expression === 'object' && !Array.isArray(o.expression) ? o.expression : null
        return {
          identity: identityLabel(id),
          status: String(id.status || 'unknown'),
          name: id.name ? String(id.name) : null,
          score: num(id.score),
          scoreText: fmtScore(id.score),
          expression: exp ? expressionView(exp) : null,
        }
      })
      var objects = asArray(d.objects).map(function (o) {
        var v = asObj(o)
        var disp = num(v.displacement_px)
        var mv = v.moving === true
        return {
          trackId: v.track_id === undefined || v.track_id === null ? '—' : String(v.track_id),
          cls: v.cls ? String(v.cls) : '未知物体',
          moving: mv,
          movingText: mv ? '在动' : '静止',
          displacementPx: disp,
          displacementText: disp !== null ? ('位移 ' + disp + 'px') : '位移 —',
        }
      })
      var expressions = asArray(d.expressions).map(function (e) {
        return expressionView(e)
      })
      var cues = asArray(d.cues).map(function (c) {
        var v = asObj(c)
        var type = String(v.type || '')
        return {
          t: num(v.t),
          timeText: fmtCueTime(v.t),
          type: type,
          typeLabel: CUE_TYPE_LABELS[type] || '事件',
          text: cueEventText(v),
        }
      })
      var speech = asArray(d.speech).map(function (s) {
        var v = asObj(s)
        return { t0: num(v.t0), timeText: fmtCueTime(v.t0), text: v.text ? String(v.text) : '' }
      })
      var events = asArray(d.events).map(function (e) {
        var v = asObj(e)
        return { t0: num(v.t0), timeText: fmtCueTime(v.t0), label: audioEventLabel(v) }
      })
      var hasAny = (faces.length + objects.length + expressions.length + cues.length + speech.length + events.length) > 0
      return {
        active: active, tRel: num(d.t_rel), hasAny: hasAny,
        faces: faces, objects: objects, expressions: expressions, cues: cues, speech: speech, events: events,
        analysis: analysisView(d.analysis),
      }
    }

    /** 本次记录（analysis）→ 展示数据：state=d.length? analyzing/done/error。 */
    function analysisView(a) {
      var x = asObj(a)
      var state = String(x.state || '')
      var summary = asObj(x.summary)
      var counts = asObj(summary.counts)
      var label = state === 'analyzing' ? '分析中…'
        : (state === 'done' ? '分析完成' : (state === 'error' ? '分析失败' : ''))
      return {
        present: !!state,
        state: state,
        label: label,
        error: x.error ? String(x.error) : '',
        recordPath: x.record_path ? String(x.record_path) : '',
        recordId: x.record_id ? String(x.record_id) : '',
        durationText: num(summary.duration_s) !== null ? formatDurationS(num(summary.duration_s)) : '',
        counts: {
          faces: num(counts.faces) || 0,
          identities: num(counts.identities) || 0,
          expressions: num(counts.expressions) || 0,
          objects: num(counts.objects) || 0,
          speech: num(counts.speech) || 0,
          events: num(counts.events) || 0,
          cues: num(counts.cues) || 0,
        },
        speech: asArray(summary.speech).map(function (s) {
          var v = asObj(s)
          return { t0: num(v.t0), timeText: fmtCueTime(v.t0), text: v.text ? String(v.text) : '' }
        }),
        events: asArray(summary.events).map(function (e) {
          var v = asObj(e)
          return { t0: num(v.t0), timeText: fmtCueTime(v.t0), label: audioEventLabel(v) }
        }),
      }
    }

    function normalizeRecordings(d) {
      var o = asObj(d)
      return {
        max_total_s: num(o.max_total_s),
        seg_s: num(o.seg_s),
        total_duration_s: num(o.total_duration_s),
        recording_enabled: o.recording_enabled !== false,
        records: asArray(o.records).map(function (r) {
          var x = asObj(r)
          var segs = asArray(x.segments).map(function (sg) {
            var z = asObj(sg)
            return {
              index: num(z.index),
              file: String(z.file || ''),
              duration_s: num(z.duration_s),
              size: num(z.size),
              has_audio: z.has_audio === true,
              media_id: z.media_id ? String(z.media_id) : '',
              play_url: String(z.play_url || ''),
              warnings: asArray(z.warnings),
            }
          }).filter(function (s) { return s.index !== null && s.play_url })
          return {
            rec_id: String(x.rec_id || ''),
            started_ts: num(x.started_ts),
            started_at: x.started_at || null,
            ended_at: x.ended_at || null,
            status: String(x.status || ''),
            stop_reason: x.stop_reason || null,
            duration_s: num(x.duration_s),
            size: num(x.size),
            has_audio: x.has_audio === true,
            truncated: x.truncated === true,
            evicted_segments: num(x.evicted_segments) || 0,
            audio_note: x.audio_note || null,
            segments: segs,
          }
        }).filter(function (r) { return !!r.rec_id })
      }
    }
    /** 探针表单（字符串输入）→ POST /api/sense/micro_probe 的 body，或 {error}。 */
    function buildProbeBody(seg, form) {
      var s = asObj(seg)
      var f = asObj(form)
      var mediaId = trimStr(s.media_id)
      if (!mediaId) return { error: '这一段没有 media 登记（可能是淘汰后/登记失败），不能做显微探针' }
      var t0 = num(f.t0)
      var t1 = num(f.t1)
      if (t0 === null || t1 === null) return { error: 't0 / t1 需要是数字（秒）' }
      if (t0 < 0 || t1 <= t0) return { error: '窗口不对：需要 0 <= t0 < t1' }
      if (t1 - t0 > 15 + 1e-9) return { error: '窗口最多 15 秒（当前 ' + (t1 - t0).toFixed(2) + ' 秒）' }
      var dur = num(s.duration_s)
      if (dur !== null && t1 > dur + 0.05) return { error: 't1 超过本段时长（' + dur.toFixed(2) + ' 秒）' }
      var fps = num(trimStr(f.fps) || '30')
      if (fps === null || (fps !== 15 && fps !== 30 && fps !== 60)) return { error: 'fps 只允许 15 / 30 / 60' }
      var body = { id: mediaId, t0: t0, t1: t1, fps: fps }
      var roiRaw = trimStr(f.roi)
      if (roiRaw) {
        var parts = roiRaw.split(',').map(function (x) { return num(trimStr(x)) })
        if (parts.length !== 4 || parts.some(function (x) { return x === null || x < 0 || x !== Math.floor(x) }) || parts[2] <= 0 || parts[3] <= 0) {
          return { error: 'roi 需要 4 个整数像素 [x,y,w,h]（w/h > 0），逗号分隔' }
        }
        body.roi = parts
      }
      var seedRaw = trimStr(f.seed)
      if (seedRaw) {
        var rawPts = seedRaw.split(';').filter(function (p) { return trimStr(p) !== '' })
        if (rawPts.length < 2 || rawPts.length > 16) return { error: 'seed_points 需要 2~16 个点，格式 x,y;x,y' }
        var pts = []
        for (var i = 0; i < rawPts.length; i++) {
          var xy = rawPts[i].split(',').map(function (x) { return num(trimStr(x)) })
          if (xy.length !== 2 || xy[0] === null || xy[1] === null) return { error: 'seed_points 每个点都要是 x,y 数字' }
          pts.push([xy[0], xy[1]])
        }
        body.seed_points = pts
      }
      // 唇动量测档（可选，不识字）：仅勾选时才带 lip；lip_roi 仅勾选且填了时带
      if (f.lip === true) {
        body.lip = true
        var lipRaw = trimStr(f.lipRoi)
        if (lipRaw) {
          var lipParts = lipRaw.split(',').map(function (x) { return num(trimStr(x)) })
          if (lipParts.length !== 4 || lipParts.some(function (x) { return x === null || x < 0 || x !== Math.floor(x) }) || lipParts[2] <= 0 || lipParts[3] <= 0) {
            return { error: 'lip_roi 需要 4 个整数像素 [x,y,w,h]（w/h > 0），逗号分隔；留空则自动找脸' }
          }
          body.lip_roi = lipParts
        }
      }
      return { body: body }
    }
    function probeArtifactUrl(u) {
      var s = String(u || '')
      if (!s) return ''
      if (s.indexOf('/api/our-sense/') === 0) return s
      if (s.indexOf('/api/sense/') === 0) return PUBLIC_SENSE_BASE + s
      return ''
    }

    // ---- 人脸库展示口径 ----
    var STATE_LABELS = {
      matched: '已认到',
      uncertain: '疑似（仅候选）',
      unknown: '不认识',
      no_face: '没检出人脸',
    }
    function stateLabel(state) {
      var s = String(state || '')
      return STATE_LABELS[s] || (s || '未知')
    }
    function stateClass(state) {
      var s = String(state || '')
      if (s === 'matched') return 'priv-chip-ok'
      if (s === 'uncertain' || s === 'no_face') return 'priv-chip-warn'
      return 'priv-chip-muted'
    }

    // 只做纯可见外观标签；不出现任何「真实情绪」判断词
    var CUE_LABELS = {
      smile: '微笑（可见外观）',
      frown: '皱眉（可见外观）',
      surprise: '惊讶（可见外观）',
      mouth_open_talking: '张嘴（可见外观）',
      squint_blink: '眯眼/眨眼（可见外观）',
      head_turn_away: '侧头（可见外观）',
      neutral: '中性（可见外观）',
      unclear: '拿不准（unclear）',
    }
    function cueLabel(label) {
      var s = String(label || '')
      // 未在可见外观白名单里的标签不回显原文，避免把任意/情绪类标签带到界面
      return CUE_LABELS[s] || '未知标签（仅按可见外观线索口径，不展示原文）'
    }

    function normalizeFaces(d) {
      var o = asObj(d)
      var persons = asArray(o.persons).map(function (p) {
        var x = asObj(p)
        return {
          person_id: String(x.person_id || ''),
          name: String(x.name || ''),
          count: num(x.count) !== null ? num(x.count) : asArray(x.embeddings).length,
          source: asArray(x.source),
          created_at: x.created_at || null,
          updated_at: x.updated_at || null,
        }
      }).filter(function (p) { return !!p.person_id })
      return {
        gallery: String(o.gallery || ''),
        exists: o.exists === true,
        count: num(o.count) !== null ? num(o.count) : persons.length,
        persons: persons,
      }
    }

    function enrollFailureText(d) {
      var o = asObj(d)
      var skipped = asArray(o.skipped)
      var reasons = skipped.slice(0, 3).map(function (s) { return (s && s.reason) || 'unknown' })
      return '入库失败：' + (o.name || '—') + ' 没有可用人脸（新增 ' + (num(o.added) || 0) + ' 张，跳过 ' + skipped.length + ' 张' +
        (reasons.length ? '：' + reasons.join('；') : '') + '）。'
    }
    function addResultText(d) {
      var o = asObj(d)
      var skipped = asArray(o.skipped)
      return '已入库：' + (o.name || '—') + '（' + (o.person_id || '—') + '），' + (o.created ? '新建人物' : '追加到已有条目') +
        '，新增 ' + (num(o.added) || 0) + ' 张人脸' + (skipped.length ? '，跳过 ' + skipped.length + ' 张' : '') + '。'
    }

    // ---- 摄像头状态口径 ----
    function leaseSeconds(st) {
      var s = asObj(st)
      var lease = asObj(s.lease)
      var v = num(lease.expires_in_s)
      if (v !== null) return Math.max(0, v)
      if (lease.expires_at !== undefined && lease.expires_at !== null) {
        var t = typeof lease.expires_at === 'number' ? lease.expires_at : Date.parse(String(lease.expires_at))
        if (isFinite(t)) return Math.max(0, (t - Date.now()) / 1000)
      }
      return null
    }
    function leaseText(st) {
      var s = asObj(st)
      var lease = asObj(s.lease)
      if (!s.running && !lease.holder) return '未持有（摄像头关闭）'
      var sec = leaseSeconds(s)
      var who = lease.holder ? String(lease.holder) : '—'
      var ttl = num(lease.ttl_s)
      var hb = num(lease.heartbeat_s)
      return '持有者 ' + who + ' · 剩余 ' + formatCountdown(sec) +
        (ttl !== null ? ' / TTL ' + ttl + 's' : '') + (hb !== null ? ' · 心跳 ' + hb + 's' : '')
    }
    function cameraStatusView(st) {
      var s = asObj(st)
      var buf = asObj(s.buffer)
      var warnings = asArray(s.warnings)
      return [
        { label: '采集运行', value: s.running ? '运行中' : '未运行' },
        { label: '摄像头', value: s.camera_open ? '已开启' : '未开启' },
        { label: '设备', value: (s.device === undefined || s.device === null || s.device === '') ? '—' : String(s.device) },
        { label: '模拟', value: s.simulated === true ? '是（模拟）' : (s.simulated === false ? '否' : '—') },
        { label: '帧率', value: num(s.fps) !== null ? num(s.fps).toFixed(1) + ' fps' : '—' },
        { label: '已采集', value: num(s.frames) !== null ? String(num(s.frames)) + ' 帧' : '—' },
        { label: '分辨率', value: formatResolution(s.resolution) },
        { label: '最近帧龄', value: num(s.last_frame_age_s) !== null ? num(s.last_frame_age_s).toFixed(2) + ' s' : '—' },
        { label: '租约', value: leaseText(s) },
        { label: '缓冲', value: (num(buf.frames) !== null ? String(num(buf.frames)) : '—') + ' / ' +
          (num(buf.capacity) !== null ? String(num(buf.capacity)) : '—') + ' 帧' +
          (num(buf.span_s) !== null ? ' · ' + num(buf.span_s).toFixed(1) + ' s' : '') },
        { label: '警告', value: warnings.length ? warnings.join('；') : '无' },
        { label: '最近错误', value: s.last_error ? String(s.last_error) : '无' },
      ]
    }
    function cameraErrorText(err) {
      var code = String((err && err.code) || '')
      var msg = shortError((err && err.message) || err || '')
      if (code === 'ERR_CAMERA_OFFLINE') return '摄像头服务未启动（ERR_CAMERA_OFFLINE）。只显示真实状态，不假装有画面。'
      if (code === 'ERR_CAMERA_OPEN') return '摄像头设备打不开：' + msg + '（ERR_CAMERA_OPEN）'
      if (code === 'ERR_CAMERA_CLOSED') return '摄像头已关闭或暂无画面（ERR_CAMERA_CLOSED）'
      if (code === 'ERR_CAMERA_TIMEOUT') return '摄像头服务没有响应（ERR_CAMERA_TIMEOUT）'
      if (code && msg.indexOf(code) < 0) return msg + '（' + code + '）'
      return msg
    }

    // =======================================================================
    // 网络（同源代理）
    // =======================================================================

    function api(path, opts) {
      var o = opts || {}
      var init = { method: o.method || 'GET', cache: 'no-store', headers: { accept: 'application/json' } }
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
          if (!r.ok) {
            var code = String(data.code || ('HTTP_' + r.status))
            throw mkErr(shortError(data.error || ('HTTP ' + r.status)), code, { status: r.status, data: data })
          }
          return data
        })
      }, function () {
        throw mkErr('连接不到 Host 接口（插件可能还没生效，或 Host 路由未加载）', 'ERR_NETWORK')
      })
    }

    function camStatus() { return api('/camera/status') }
    function camOpen() { return api('/camera/open', { method: 'POST', body: { holder: CAMERA_HOLDER } }) }
    function camLease() { return api('/camera/lease', { method: 'POST', body: { holder: CAMERA_HOLDER } }) }
    function camClose() { return api('/camera/close', { method: 'POST', body: {} }) }
    function camPanic() { return api('/camera/panic', { method: 'POST', body: {} }) }
    function camSnapshotUrl(bust) {
      return BASE + '/camera/snapshot?t=' + encodeURIComponent(String(bust === undefined ? Date.now() : bust))
    }
    function camCues() { return api('/camera/cues') }
    function camRecordings() { return api('/camera/recordings') }
    function camRecordingDelete(recId) { return api('/camera/recordings/delete', { method: 'POST', body: { rec_id: recId } }) }
    function camStash() { return api('/camera/stash') }
    function camStashClear() { return api('/camera/stash/clear', { method: 'POST', body: {} }) }
    function camStashPin(id, pinned) { return api('/camera/stash/pin', { method: 'POST', body: { id: id, pinned: pinned !== false } }) }
    /** 显微探针走公开「观听·见微」同源代理（公开 Host 代理 → sidecar 18770）。 */
    function runMicroProbe(body) {
      var url = PUBLIC_SENSE_BASE + '/api/sense/micro_probe'
      return fetch(url, {
        method: 'POST', cache: 'no-store',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      }).then(function (r) {
        return r.text().then(function (txt) {
          var data = null
          try { data = txt ? JSON.parse(txt) : null } catch (e) { data = null }
          if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw mkErr('显微探针接口返回了非 JSON（HTTP ' + r.status + '）', 'ERR_PROBE_BAD_RESPONSE')
          }
          if (!r.ok || data.ok === false) {
            throw mkErr(shortError(data.error || ('HTTP ' + r.status)), String(data.code || 'ERR_PROBE_FAILED'))
          }
          return data
        })
      }, function () {
        throw mkErr('连接不到显微探针代理（/api/our-sense/api/sense/micro_probe）；观听 sidecar / Host 公开代理未就绪', 'ERR_NETWORK')
      })
    }

    /** 拉一张快照。返回 {ok:true, blob} 或 {ok:false, code, message, status}；网络错误 reject。 */
    function fetchSnapshot(bust) {
      var url = camSnapshotUrl(bust)
      return fetch(url, { cache: 'no-store', headers: { accept: 'image/jpeg' } }).then(function (r) {
        var ct = ''
        try { ct = (r.headers && r.headers.get ? r.headers.get('content-type') : '') || '' } catch (e) { ct = '' }
        if (r.ok && /^image\//i.test(ct)) {
          return r.blob().then(function (b) { return { ok: true, blob: b } })
        }
        return r.text().then(function (txt) {
          var data = null
          try { data = txt ? JSON.parse(txt) : null } catch (e) { data = null }
          var code = (data && data.code) || (r.status === 409 ? 'ERR_CAMERA_CLOSED' : ('HTTP_' + r.status))
          var message = (data && data.error) || ('HTTP ' + r.status)
          return { ok: false, code: String(code), message: String(message), status: r.status }
        })
      })
    }

    // =======================================================================
    // 样式（私有紫标 #A78BFA 只在私有包里；class 前缀 priv-）
    // =======================================================================

    // 共享 token 全部走 var(--xxx, fallback)，不依赖公开 client.js 的 :root 加载顺序。
    var CSS = [
      '.priv-root{--priv-bg:var(--bg-canvas,#0F1217);--priv-card:var(--bg-card,#161B22);--priv-elev:var(--bg-inset,#11161D);--priv-border:var(--border-subtle,#262E3B);--priv-border-strong:var(--border-strong,#374151);--priv-text:var(--text-primary,#E5E7EB);--priv-muted:var(--text-secondary,#9CA3AF);--priv-muted-2:var(--text-muted,#6B7280);--priv-accent:var(--accent,#10B981);--priv-accent-soft:var(--accent-soft,#34D399);--priv-audio:#38bdf8;--priv-visual:var(--warn,#F59E0B);--priv-ok:var(--ok,#22C55E);--priv-warn:var(--danger,#EF4444);--priv-purple:var(--private,#A78BFA);box-sizing:border-box;min-width:0;display:flex;flex-direction:column;gap:14px;padding:14px 2px 56px;background:var(--priv-bg);color:var(--priv-text);font-family:inherit;font-size:13px;line-height:1.6;font-variant-numeric:tabular-nums;color-scheme:dark}',
      '.priv-root *{box-sizing:border-box}',
      '.priv-num{font-variant-numeric:tabular-nums}',
      '.priv-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:12px}',
      '.priv-head-l{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}',
      '.priv-title{margin:0;font-size:16px;font-weight:600;letter-spacing:.01em}',
      '.priv-sub{font-size:12px}',
      '.priv-badge{display:inline-flex;align-items:center;gap:4px;height:22px;border-radius:999px;padding:0 8px;font-size:12px;border:1px solid rgba(167,139,250,.45);color:var(--priv-purple);background:rgba(167,139,250,.10);white-space:nowrap}',
      '.priv-tabs{display:flex;gap:6px;border-bottom:1px solid var(--priv-border);margin-bottom:14px;flex-wrap:wrap}',
      '.priv-tabbtn{display:inline-flex;align-items:center;gap:6px;background:transparent;border:1px solid transparent;border-bottom:2px solid transparent;color:var(--priv-muted);font-family:inherit;font-size:13px;padding:8px 14px;cursor:pointer;border-radius:8px 8px 0 0}',
      '.priv-tabbtn:hover{color:var(--priv-text);background:var(--priv-card)}',
      '.priv-tabbtn.is-active{color:var(--priv-accent-soft);border-bottom-color:var(--priv-accent);background:var(--priv-card);font-weight:600}',
      '.priv-tab{display:flex;flex-direction:column;gap:14px;min-width:0}',
      '.priv-card{background:var(--priv-card);border:1px solid var(--priv-border);border-radius:10px;padding:16px;min-width:0;display:flex;flex-direction:column;gap:10px}',
      '.priv-cardhead{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}',
      '.priv-h2{margin:0;font-size:14px;font-weight:600;letter-spacing:0;color:var(--priv-text);display:flex;align-items:center;gap:6px}',
      '.priv-kv{display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.priv-kvrow{display:flex;gap:10px;align-items:baseline;flex-wrap:wrap;font-size:12.5px}',
      '.priv-k{flex:none;width:74px;color:var(--priv-muted)}',
      '.priv-v{min-width:0;word-break:break-all}',
      '.priv-strong{font-weight:600}',
      '.priv-muted{color:var(--priv-muted)}',
      '.priv-ok{color:var(--priv-ok)}',
      '.priv-warn-text{color:var(--priv-warn);font-size:12px;line-height:1.5}',
      '.priv-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;color:#c9d4e3;background:var(--priv-elev);border:1px solid var(--priv-border);border-radius:5px;padding:1px 5px;word-break:break-all}',
      '.priv-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:34px;background:transparent;border:1px solid var(--priv-border-strong);border-radius:8px;color:var(--priv-text);font-family:inherit;font-size:13px;font-weight:500;padding:0 14px;cursor:pointer;white-space:nowrap;transition:background .15s ease,border-color .15s ease}',
      '.priv-btn:hover{background:rgba(255,255,255,.04);border-color:var(--priv-border-strong)}',
      '.priv-btn:disabled{opacity:.45;cursor:not-allowed}',
      '.priv-btn-sm{height:28px;font-size:12px;padding:0 10px;border-radius:7px}',
      '.priv-btn-primary{background:#F3F4F6;border-color:#F3F4F6;color:#111827;font-weight:600}',
      '.priv-btn-primary:hover{background:#FFFFFF;border-color:#FFFFFF}',
      '.priv-btn-danger{background:rgba(239,68,68,.10);border-color:rgba(239,68,68,.45);color:#FCA5A5}',
      '.priv-btn-danger:hover{background:rgba(239,68,68,.18);border-color:rgba(239,68,68,.55)}',
      '.priv-btn-panic{background:rgba(239,68,68,.16);border-color:rgba(239,68,68,.55);color:#FCA5A5;font-weight:600;letter-spacing:.02em}',
      '.priv-btn-panic:hover{background:rgba(239,68,68,.28);border-color:rgba(239,68,68,.7)}',
      '.priv-input{background:var(--priv-elev);border:1px solid var(--priv-border);border-radius:8px;color:var(--priv-text);font-family:inherit;font-size:13px;padding:7px 10px;outline:none;min-width:150px;flex:1}',
      '.priv-input:focus{border-color:var(--priv-accent);box-shadow:0 0 0 2px rgba(16,185,129,.18)}',
      '.priv-input::placeholder{color:var(--priv-muted-2)}',
      '.priv-input-sm{font-size:12px;padding:4px 8px;min-width:110px}',
      '.priv-input-wide{flex:2;min-width:260px}',
      '.priv-formrow{display:flex;gap:10px;align-items:center;flex-wrap:wrap}',
      '.priv-hint{font-size:12px;line-height:1.65;color:var(--priv-muted)}',
      '.priv-notes{font-size:12px;color:var(--priv-purple);letter-spacing:.02em}',
      '.priv-err{margin:0;color:var(--priv-warn);font-size:12.5px;line-height:1.6;white-space:pre-wrap;word-break:break-word}',
      '.priv-okbox{color:var(--priv-ok);font-size:12.5px;line-height:1.6;word-break:break-word}',
      '.priv-alert{padding:8px 12px;border-radius:8px;background:var(--priv-card);border:1px solid var(--priv-border)}',
      '.priv-empty{font-size:12px;color:var(--priv-muted);line-height:1.7;padding:6px 0}',
      '.priv-empty-dashed{border:1px dashed var(--priv-border);border-radius:10px;padding:18px 14px;text-align:center;background:var(--priv-elev)}',
      '.priv-faces-grid{display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,1fr);gap:14px;align-items:start}',
      '.priv-col{display:flex;flex-direction:column;gap:14px;min-width:0}',
      '@media (max-width:1099px){.priv-faces-grid{grid-template-columns:minmax(0,1fr)}}',
      '.priv-title-sm{font-size:16px}',
      '.priv-person{display:flex;flex-direction:column;gap:8px;border:1px solid var(--priv-border);background:var(--priv-elev);border-radius:10px;padding:10px;min-width:0}',
      '.priv-person-main{min-width:0;display:flex;flex-direction:column;gap:2px}',
      '.priv-wall{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px}',
      '.priv-cover{height:96px;border-radius:8px;display:flex;align-items:center;justify-content:center;font-size:26px;font-weight:700;color:var(--priv-accent-soft);letter-spacing:.02em;background:linear-gradient(150deg,rgba(52,211,153,.14),rgba(56,189,248,.06) 70%);border:1px solid var(--priv-border)}',
      '.priv-details{font-size:12px;color:var(--priv-muted)}',
      '.priv-details>summary{cursor:pointer;list-style:none;display:inline-flex;align-items:center;gap:5px;color:var(--priv-muted);font-size:12px;padding:2px 0;user-select:none}',
      '.priv-details>summary::-webkit-details-marker{display:none}',
      '.priv-details>summary::before{content:"▸";font-size:10px;color:var(--priv-muted)}',
      '.priv-details[open]>summary::before{content:"▾"}',
      '.priv-details-body{margin-top:6px;padding:8px 10px;border:1px solid var(--priv-border);border-radius:8px;background:var(--priv-elev)}',
      '.priv-stash{flex-direction:row;align-items:stretch;justify-content:space-between;gap:14px;flex-wrap:wrap}',
      '.priv-stash-info{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;font-size:12.5px}',
      '.priv-stash-left{flex:1 1 320px;min-width:0;display:flex;flex-direction:column;gap:8px}',
      '.priv-stash-right{flex:0 0 auto;min-width:0;display:flex;flex-direction:column;align-items:flex-end;justify-content:space-between;gap:10px}',
      '.priv-stash-acts{display:flex;gap:12px;align-items:center;flex-wrap:wrap}',
      '.priv-stash-counts{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;font-size:12.5px;color:var(--priv-text);font-variant-numeric:tabular-nums}',
      '.priv-capbar{height:6px;border-radius:999px;background:var(--priv-elev);border:1px solid var(--priv-border);overflow:hidden}',
      '.priv-capbar-fill{display:block;height:100%;border-radius:999px;background:var(--priv-accent);transition:width .2s ease}',
      '.priv-help{display:inline-flex;align-items:center;gap:5px;cursor:pointer;color:var(--priv-muted);font-size:12px;list-style:none}',
      '.priv-help::-webkit-details-marker{display:none}',
      '.priv-help-badge{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:50%;border:1px solid var(--priv-border);font-size:11px;line-height:1}',
      '.priv-person-name{font-size:13px;font-weight:600;word-break:break-word}',
      '.priv-person-meta{font-size:12px;color:var(--priv-muted);display:flex;align-items:center;gap:4px;flex-wrap:wrap}',
      '.priv-person-act{display:flex;align-items:center;gap:12px;flex-wrap:wrap}',
      '.priv-sliders{display:flex;gap:16px;flex-wrap:wrap;align-items:center}',
      '.priv-thresh{display:flex;flex-direction:column;gap:10px;min-width:0;max-width:460px;width:100%}',
      '.priv-thresh-rows{display:flex;flex-direction:column;gap:8px;min-width:0}',
      '.priv-slider{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--priv-muted);width:100%;min-width:0}',
      '.priv-slider-label{display:flex;align-items:baseline;gap:6px}',
      '.priv-slider-label b{color:var(--priv-text);font-weight:600;font-variant-numeric:tabular-nums}',
      '.priv-slider input[type=range]{-webkit-appearance:none;appearance:none;width:100%;height:16px;margin:0;background:transparent;cursor:pointer}',
      '.priv-slider input[type=range]:focus{outline:none}',
      '.priv-slider input[type=range]::-webkit-slider-runnable-track{height:4px;border-radius:999px;background:var(--priv-border-strong)}',
      '.priv-slider input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:14px;height:14px;margin-top:-5px;border-radius:50%;background:var(--priv-accent);border:2px solid var(--priv-card);box-shadow:0 0 0 2px rgba(16,185,129,.25);cursor:pointer}',
      '.priv-slider input[type=range]::-moz-range-track{height:4px;border-radius:999px;background:var(--priv-border-strong)}',
      '.priv-slider input[type=range]::-moz-range-thumb{width:12px;height:12px;border-radius:50%;background:var(--priv-accent);border:2px solid var(--priv-card);box-shadow:0 0 0 2px rgba(16,185,129,.25);cursor:pointer}',
      '.priv-slider input[type=range]:disabled{opacity:.45;cursor:not-allowed}',
      '.priv-band{display:flex;width:100%;height:8px;border-radius:999px;overflow:hidden;border:1px solid var(--priv-border);background:var(--priv-elev)}',
      '.priv-band-seg{display:block;height:100%;transition:width .12s ease}',
      '.priv-band-reject{background:var(--priv-muted-2,#6B7280)}',
      '.priv-band-warn{background:var(--priv-visual)}',
      '.priv-band-ok{background:var(--priv-accent)}',
      '.priv-band-legend{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:11.5px;color:var(--priv-muted-2);font-variant-numeric:tabular-nums}',
      '.priv-band-lg-reject{color:var(--priv-muted)}',
      '.priv-band-lg-warn{color:#F59E0B}',
      '.priv-band-lg-ok{color:var(--priv-accent-soft)}',
      '.priv-result{border:1px solid var(--priv-border);background:var(--priv-elev);border-radius:9px;padding:9px 11px;display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.priv-result-line{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px}',
      '.priv-chip{display:inline-flex;align-items:center;height:22px;border-radius:999px;padding:0 8px;font-size:12px;font-weight:500;border:1px solid var(--priv-border);color:var(--priv-muted);background:rgba(107,114,128,.12);white-space:nowrap}',
      '.priv-chip-ok{color:var(--priv-ok);border-color:rgba(34,197,94,.45);background:rgba(34,197,94,.12)}',
      '.priv-chip-warn{color:var(--priv-visual);border-color:rgba(245,158,11,.45);background:rgba(245,158,11,.12)}',
      '.priv-chip-muted{color:var(--priv-muted);border-color:var(--priv-border);background:rgba(107,114,128,.12)}',
      '.priv-chip-purple{color:var(--priv-muted);border-color:var(--priv-border);background:rgba(107,114,128,.12)}',
      '.priv-cands{display:flex;flex-direction:column;gap:4px}',
      '.priv-cand{display:grid;grid-template-columns:minmax(0,1fr) 64px minmax(80px,1fr);gap:8px;align-items:center;font-size:12px}',
      '.priv-cand-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.priv-cand-score{text-align:right}',
      '.priv-bar{height:5px;border-radius:999px;background:var(--priv-elev);overflow:hidden}',
      '.priv-bar-fill{display:block;height:100%;background:var(--priv-accent);border-radius:999px}',
      '.priv-cue-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px}',
      '.priv-live-head{gap:8px}',
      '.priv-live-btns{display:flex;gap:8px;flex-wrap:wrap;align-items:center}',
      '.priv-live-grid{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,1fr);gap:14px;align-items:stretch}',
      '@media (max-width:860px){.priv-live-grid{grid-template-columns:minmax(0,1fr)}}',
      '.priv-status{display:flex;flex-direction:column;gap:10px;min-width:0}',
      '.priv-kpi-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}',
      '.priv-kpi{background:var(--priv-elev);border:1px solid var(--priv-border);border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.priv-kpi-label{font-size:12px;color:var(--priv-muted)}',
      '.priv-kpi-value{font-size:15px;font-weight:600;color:var(--priv-text);line-height:1.35;word-break:break-word;font-variant-numeric:tabular-nums}',
      '.priv-status-more{margin-top:0}',
      '.priv-replay-list{display:flex;flex-direction:column;gap:10px;min-width:0}',
      '.priv-replay-rec{border:1px solid var(--priv-border);background:var(--priv-elev);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:8px;min-width:0}',
      '.priv-replay-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px;min-width:0}',
      '.priv-replay-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-left:auto}',
      '.priv-replay-id{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--priv-muted-2);white-space:nowrap;cursor:default}',
      '.priv-replay-segs{display:flex;flex-direction:column;gap:8px;min-width:0}',
      '.priv-replay-seg-wrap{display:flex;flex-direction:column;gap:8px;min-width:0}',
      '.priv-replay-seg{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border-top:1px dashed var(--priv-border);padding-top:8px;font-size:12px;min-width:0}',
      '.priv-replay-video{display:block;width:100%;max-height:360px;border-radius:8px;background:#000;border:1px solid var(--priv-border)}',
      '.priv-replay-probe{border:1px solid var(--priv-border);border-radius:8px;background:var(--priv-card);padding:8px 10px;display:flex;flex-direction:column;gap:8px;min-width:0}',
      '.priv-replay-num{width:92px;min-width:92px;flex:none;font-variant-numeric:tabular-nums}',
      '.priv-stage{min-height:240px;align-items:stretch;justify-content:center}',
      '.priv-frame{display:block;width:100%;max-height:420px;object-fit:contain;border-radius:9px;background:#0a0c10;border:1px solid var(--priv-border)}',
      '.priv-stage-empty{display:flex;align-items:center;justify-content:center;min-height:220px;border:1px dashed var(--priv-border);border-radius:10px;color:var(--priv-muted);font-size:12px;text-align:center;padding:16px;background:var(--priv-elev)}',
      '.priv-glass{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;min-height:260px;border:1px solid var(--priv-border);border-radius:10px;background:linear-gradient(160deg,var(--priv-elev),var(--priv-bg) 70%);padding:22px;text-align:center}',
      '.priv-glass-lock{color:var(--priv-muted)}',
      '.priv-glass-title{font-size:14px;font-weight:600}',
      '.priv-glass-desc{font-size:12px;color:var(--priv-muted);max-width:380px;line-height:1.7}',
      '.priv-cues-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;align-items:stretch}',
      '@media (max-width:1100px){.priv-cues-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '@media (max-width:640px){.priv-cues-grid{grid-template-columns:minmax(0,1fr)}}',
      '.priv-cue-col{background:var(--priv-elev);border:1px solid var(--priv-border);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:6px;min-width:0;min-height:120px}',
      '.priv-cue-col>.priv-empty{margin:auto;text-align:center;padding:8px 0;opacity:.85}',
      '.priv-cue-col-title{font-size:12px;font-weight:600;color:var(--priv-muted);letter-spacing:.03em;display:flex;align-items:center;justify-content:space-between;gap:6px}',
      '.priv-cue-row2{display:flex;flex-direction:column;gap:2px;border-top:1px dashed var(--priv-border);padding-top:6px;font-size:12.5px;min-width:0}',
      '.priv-cue-row2:first-of-type{border-top:none;padding-top:0}',
      '.priv-cue-main{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}',
      '.priv-cue-sub{font-size:12px;color:var(--priv-muted);line-height:1.6;word-break:break-word}',
      '.priv-cue-tag{display:inline-flex;align-items:center;height:22px;border-radius:999px;padding:0 8px;font-size:12px;border:1px solid var(--priv-border);color:var(--priv-muted);background:rgba(107,114,128,.12);white-space:nowrap}',
      '.priv-cue-tag-warn{color:var(--priv-visual);border-color:rgba(245,158,11,.45);background:rgba(245,158,11,.12)}',
      '.priv-cue-tag-ok{color:var(--priv-ok);border-color:rgba(34,197,94,.45);background:rgba(34,197,94,.12)}',
      '.priv-cue-tag-purple{color:var(--priv-muted);border-color:var(--priv-border);background:rgba(107,114,128,.12)}',
      '.priv-record-box{margin-top:8px;border-top:1px solid var(--priv-border);padding-top:8px;display:flex;flex-direction:column;gap:4px;font-size:12px}',
      '.priv-cue-now{font-size:12px;color:var(--priv-muted);font-variant-numeric:tabular-nums}',
      '.priv-root input[type=checkbox]{-webkit-appearance:none;appearance:none;width:14px;height:14px;border-radius:4px;border:1px solid var(--priv-border-strong);background:var(--priv-elev);vertical-align:-2px;cursor:pointer;position:relative;margin:0 3px 0 0}',
      '.priv-root input[type=checkbox]:checked{background:var(--priv-accent);border-color:var(--priv-accent)}',
      '.priv-root input[type=checkbox]:checked::after{content:"";position:absolute;left:4px;top:1px;width:4px;height:8px;border:solid #0F1217;border-width:0 2px 2px 0;transform:rotate(42deg)}',
      '.priv-root input[type=checkbox]:disabled{opacity:.45;cursor:not-allowed}',
      // 防宿主/公开全局 button 样式盖掉四级按钮：提高私有按钮规则优先级（只动外观，不动交互）。
      '.priv-root .priv-btn.priv-btn-primary{background:#F3F4F6!important;border-color:#F3F4F6!important;color:#111827!important;font-weight:600}',
      '.priv-root .priv-btn.priv-btn-primary:hover{background:#FFFFFF!important;border-color:#FFFFFF!important}',
      '.priv-root .priv-btn.priv-btn-danger{background:rgba(239,68,68,.10)!important;border-color:rgba(239,68,68,.45)!important;color:#FCA5A5!important}',
      '.priv-root .priv-btn.priv-btn-danger:hover{background:rgba(239,68,68,.18)!important;border-color:rgba(239,68,68,.55)!important}',
      '@media (prefers-reduced-motion: reduce){.priv-root *{animation:none!important;transition:none!important}}',
    ].join('\n')

    // =======================================================================
    // 小图标
    // =======================================================================

    function LockIcon(props) {
      var size = (props && props.size) || 12
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
        style: { verticalAlign: '-0.15em', display: 'inline-block', flex: 'none' },
      }, [
        h('rect', { key: 'b', x: 4.5, y: 10.5, width: 15, height: 10, rx: 2 }),
        h('path', { key: 's', d: 'M8 10.5V7.5a4 4 0 0 1 8 0v3' }),
      ])
    }

    // =======================================================================
    // 页签一：人脸档案室
    // =======================================================================

    function FacesTab() {
      var listS = useState(null); var list = listS[0], setList = listS[1]
      var loadingS = useState(true); var loading = loadingS[0], setLoading = loadingS[1]
      var listErrS = useState(''); var listErr = listErrS[0], setListErr = listErrS[1]
      var busyS = useState(''); var busy = busyS[0], setBusy = busyS[1]
      var errS = useState(''); var err = errS[0], setErr = errS[1]
      var msgS = useState(''); var msg = msgS[0], setMsg = msgS[1]

      var addNameS = useState(''); var addName = addNameS[0], setAddName = addNameS[1]
      var addImageS = useState(''); var addImage = addImageS[0], setAddImage = addImageS[1]

      var matchImgS = useState(''); var matchImg = matchImgS[0], setMatchImg = matchImgS[1]
      var matchTS = useState(0.45); var matchT = matchTS[0], setMatchT = matchTS[1]
      var matchUS = useState(0.30); var matchU = matchUS[0], setMatchU = matchUS[1]
      var matchResS = useState(null); var matchRes = matchResS[0], setMatchRes = matchResS[1]

      var renamingS = useState(''); var renaming = renamingS[0], setRenaming = renamingS[1]
      var renameTextS = useState(''); var renameText = renameTextS[0], setRenameText = renameTextS[1]
      var confirmDelS = useState(''); var confirmDel = confirmDelS[0], setConfirmDel = confirmDelS[1]

      var clusterDirS = useState(''); var clusterDir = clusterDirS[0], setClusterDir = clusterDirS[1]
      var clusterResS = useState(null); var clusterRes = clusterResS[0], setClusterRes = clusterResS[1]

      var cueImgS = useState(''); var cueImg = cueImgS[0], setCueImg = cueImgS[1]
      var cueResS = useState(null); var cueRes = cueResS[0], setCueRes = cueResS[1]

      function refresh() {
        setLoading(true)
        setListErr('')
        return api('/faces').then(function (d) {
          setList(normalizeFaces(d))
          setLoading(false)
        }, function (e) {
          setListErr(errText(e))
          setLoading(false)
        })
      }

      function runAction(name, fn) {
        if (busy) return
        setBusy(name)
        setErr('')
        setMsg('')
        Promise.resolve().then(fn).catch(function (e) {
          setErr(errText(e))
        }).then(function () {
          setBusy('')
        })
      }

      useEffect(function () {
        refresh()
      }, [])

      function doAdd() {
        runAction('add', function () {
          return api('/faces/enroll', {
            method: 'POST',
            body: { name: trimStr(addName), image: trimStr(addImage) },
          }).then(function (d) {
            if (d && d.ok === false) {
              setErr(enrollFailureText(d))
              return refresh()
            }
            setMsg(addResultText(d))
            setAddName('')
            setAddImage('')
            return refresh()
          })
        })
      }

      function doMatch() {
        runAction('match', function () {
          var body = { image: trimStr(matchImg), match_t: matchT, uncertain_t: matchU }
          return api('/faces/match', { method: 'POST', body: body }).then(function (d) {
            setMatchRes(d)
          })
        })
      }

      function startRename(p) {
        setRenaming(p.person_id)
        setRenameText(p.name || '')
        setConfirmDel('')
        setErr('')
        setMsg('')
      }

      function doRename(p) {
        runAction('rename', function () {
          return api('/faces/rename', {
            method: 'POST',
            body: { person_id: p.person_id, new_name: trimStr(renameText) },
          }).then(function (d) {
            setMsg('已改名：' + (d.old_name || p.name) + ' → ' + (d.new_name || trimStr(renameText)))
            setRenaming('')
            setRenameText('')
            return refresh()
          })
        })
      }

      function doDelete(p) {
        runAction('delete', function () {
          return api('/faces/delete', { method: 'POST', body: { person_id: p.person_id } }).then(function (d) {
            var deleted = asArray(d.deleted).map(function (x) { return x.name + '（' + x.person_id + '）' }).join('、')
            setMsg('已删除 ' + (num(d.count) || asArray(d.deleted).length || 1) + ' 人：' + (deleted || p.name))
            setConfirmDel('')
            return refresh()
          })
        })
      }

      function doCluster() {
        runAction('cluster', function () {
          return api('/faces/cluster', { method: 'POST', body: { dir: trimStr(clusterDir) } }).then(function (d) {
            setClusterRes(d)
          })
        })
      }

      function doCues() {
        runAction('cues', function () {
          return api('/faces/cues', { method: 'POST', body: { image: trimStr(cueImg) } }).then(function (d) {
            setCueRes(d)
          })
        })
      }

      var persons = (list && list.persons) || []

      function personRow(p) {
        var isRen = renaming === p.person_id
        var isDel = confirmDel === p.person_id
        var act
        if (isRen) {
          act = [
            h('input', {
              key: 'in', className: 'priv-input priv-input-sm', value: renameText, placeholder: '新名字',
              'aria-label': '新名字', onChange: function (e) { setRenameText(e.target.value) },
              onKeyDown: function (e) { if (e.key === 'Enter') doRename(p) },
            }),
            h('button', {
              key: 'ok', className: 'priv-btn priv-btn-sm priv-btn-primary',
              disabled: busy === 'rename' || !trimStr(renameText),
              onClick: function () { doRename(p) },
            }, busy === 'rename' ? '改名中…' : '确认改名'),
            h('button', {
              key: 'no', className: 'priv-btn priv-btn-sm', disabled: busy === 'rename',
              onClick: function () { setRenaming(''); setRenameText('') },
            }, '取消'),
          ]
        } else if (isDel) {
          act = [
            h('span', { key: 'w', className: 'priv-warn-text' }, '确认删除「' + (p.name || p.person_id) + '」？含库图，不可撤销'),
            h('button', {
              key: 'ok', className: 'priv-btn priv-btn-sm priv-btn-danger', disabled: busy === 'delete',
              onClick: function () { doDelete(p) },
            }, busy === 'delete' ? '删除中…' : '确认删除'),
            h('button', {
              key: 'no', className: 'priv-btn priv-btn-sm', disabled: busy === 'delete',
              onClick: function () { setConfirmDel('') },
            }, '取消'),
          ]
        } else {
          act = [
            h('button', {
              key: 'ren', className: 'priv-btn priv-btn-sm', disabled: !!busy,
              onClick: function () { startRename(p) },
            }, '改名'),
            h('button', {
              key: 'del', className: 'priv-btn priv-btn-sm priv-btn-danger', disabled: !!busy,
              style: { marginLeft: 'auto' },
              onClick: function () { setConfirmDel(p.person_id); setRenaming(''); setErr(''); setMsg('') },
            }, '删除'),
          ]
        }
        var initial = trimStr(p.name || '').charAt(0) || '?'
        return h('div', { key: p.person_id, className: 'priv-person', 'data-person-id': p.person_id }, [
          h('div', { key: 'cover', className: 'priv-cover', 'aria-hidden': 'true' }, initial),
          h('div', { key: 'main', className: 'priv-person-main' }, [
            h('div', { key: 'name', className: 'priv-person-name' }, p.name || '（未命名）'),
            h('div', { key: 'meta', className: 'priv-person-meta' }, [
              h('code', { key: 'id', className: 'priv-code' }, p.person_id),
              h('span', { key: 'cnt', className: 'priv-num' }, ' · ' + p.count + ' 张'),
              h('span', { key: 't', className: 'priv-muted' }, ' · 更新 ' + fmtTime(p.updated_at || p.created_at)),
            ]),
          ]),
          h('div', { key: 'act', className: 'priv-person-act' }, act),
        ])
      }

      var matchBody = null
      if (matchRes) {
        var m = asObj(matchRes)
        var mState = String(m.state || 'unknown')
        var cands = asArray(m.candidates)
        matchBody = h('div', { key: 'mres', className: 'priv-result' }, [
          h('div', { key: 'line', className: 'priv-result-line' }, [
            h('span', { key: 'st', className: 'priv-chip ' + stateClass(mState) }, stateLabel(mState)),
            m.name ? h('span', { key: 'nm', className: 'priv-strong' }, String(m.name)) : null,
            h('span', { key: 'sc', className: 'priv-num priv-muted' }, '相似度 ' + fmtScore(m.score) +
              (m.det_score !== undefined ? ' · 检测分 ' + fmtScore(m.det_score) : '')),
          ]),
          m.person_id ? h('div', { key: 'pid', className: 'priv-muted' }, ['person_id ', h('code', { key: 'c', className: 'priv-code' }, String(m.person_id))]) : null,
          cands.length ? h('div', { key: 'cands', className: 'priv-cands' }, cands.map(function (c, i) {
            var x = asObj(c)
            var sc = num(x.score)
            return h('div', { key: 'c' + i, className: 'priv-cand' }, [
              h('span', { key: 'n', className: 'priv-cand-name' }, String(x.name || '（未命名）')),
              h('span', { key: 's', className: 'priv-num priv-cand-score' }, fmtScore(sc)),
              h('span', { key: 'b', className: 'priv-bar' }, h('span', {
                className: 'priv-bar-fill',
                style: { width: Math.max(0, Math.min(100, (sc === null ? 0 : sc) * 100)).toFixed(1) + '%' },
              })),
            ])
          })) : null,
          h('div', { key: 'note', className: 'priv-hint' }, 'state：matched = 库中认到；uncertain = 仅疑似候选；unknown = 库里没有足够相似的；no_face = 没检出人脸。只说明库里相似度，不是身份核实，也不是情绪判断。'),
        ])
      }

      var cueBody = null
      if (cueRes) {
        var cr = asObj(cueRes)
        var cf = asArray(cr.faces)
        cueBody = h('div', { key: 'cres', className: 'priv-result' }, [
          h('div', { key: 'line', className: 'priv-result-line priv-strong' }, cr.state === 'no_face' ? '无脸（no_face）' : ('检出 ' + cf.length + ' 张脸 · 外观线索')),
          cf.map(function (f, i) {
            var x = asObj(f)
            var cue = asObj(x.cue)
            return h('div', { key: 'f' + i, className: 'priv-cue-row' }, [
              h('span', { key: 'l', className: 'priv-chip priv-chip-purple' }, cueLabel(cue.label)),
              h('span', { key: 's', className: 'priv-num priv-muted' }, '状态 ' + String(cue.state || '—') +
                (cue.reason ? '（' + cue.reason + '）' : '') + (x.det_score !== undefined ? ' · 检测 ' + fmtScore(x.det_score) : '')),
              h('span', { key: 'e', className: 'priv-muted' }, String(cue.evidence_kind || 'model_inference')),
            ])
          }),
          h('div', { key: 'dis', className: 'priv-hint' }, (cr.disclaimer ? String(cr.disclaimer) + ' ' : '') + '只做可见外观线索（model_inference），拿不准就标 unclear；不判断真实情绪。'),
        ])
      }

      var clusterBody = null
      if (clusterRes) {
        var cl = asObj(clusterRes)
        var tracks = asArray(cl.tracks)
        clusterBody = h('div', { key: 'clres', className: 'priv-result' }, [
          h('div', { key: 'line', className: 'priv-result-line' }, '聚类结果：图片 ' + (num(cl.images) || 0) + ' 张 · 检出 ' + (num(cl.faces) || 0) + ' 张脸 · ' + tracks.length + ' 组' +
            (num(cl.cluster_t) !== null ? ' · cluster_t ' + fmtScore(cl.cluster_t) : '')),
          tracks.length ? h('div', { key: 'tl', className: 'priv-cands' }, tracks.map(function (t, i) {
            var x = asObj(t)
            return h('div', { key: 't' + i, className: 'priv-cue-row' }, [
              h('code', { key: 'id', className: 'priv-code' }, String(x.track_id || ('track_' + i))),
              h('span', { key: 'n', className: 'priv-muted' }, String(num(x.size) !== null ? num(x.size) : asArray(x.members).length) + ' 张脸'),
            ])
          })) : h('div', { key: 'none', className: 'priv-empty' }, '没有聚出人脸组。'),
          h('div', { key: 'note', className: 'priv-hint' }, '只读：不写人脸库，不产生身份，不判断情绪。' + (asArray(cl.skipped).length ? ' 跳过 ' + asArray(cl.skipped).length + ' 张。' : '')),
        ])
      }

      return h('div', { className: 'priv-tab', 'data-priv-tab': 'faces' }, [
        err ? h('div', { key: 'err', className: 'priv-err priv-alert', role: 'alert' }, err) : null,
        msg ? h('div', { key: 'msg', className: 'priv-okbox priv-alert', role: 'status' }, msg) : null,
        h('section', { key: 'lib', className: 'priv-card priv-faces-head' }, [
          h('div', { key: 'head', className: 'priv-cardhead' }, [
            h('div', { key: 'l', className: 'priv-head-l' }, [
              h('h2', { key: 't', className: 'priv-title priv-title-sm' }, [h(LockIcon, { key: 'lk', size: 13 }), ' 人脸档案室']),
              h('span', { key: 'b', className: 'priv-badge' }, '本地私有'),
              list ? h('span', { key: 'c', className: 'priv-muted priv-num' }, String(list.count) + ' 人 · ' + persons.length + ' 条档案') : null,
            ]),
            h('button', { key: 'r', className: 'priv-btn priv-btn-sm', disabled: loading || !!busy, onClick: refresh }, loading ? '读取中…' : '刷新'),
          ]),
          listErr ? h('div', { key: 'listerr', className: 'priv-err' }, [listErr, ' ', h('button', { key: 'retry', className: 'priv-btn priv-btn-sm', onClick: refresh }, '重试')]) : null,
          h('details', { key: 'libd', className: 'priv-details' }, [
            h('summary', { key: 's' }, '库详情'),
            list ? h('div', { key: 'body', className: 'priv-details-body priv-kv' }, [
              h('div', { key: 'k1', className: 'priv-kvrow' }, [
                h('span', { key: 'l', className: 'priv-k' }, '库文件'),
                h('code', { key: 'v', className: 'priv-code' }, list.gallery || '—'),
              ]),
              h('div', { key: 'k2', className: 'priv-kvrow' }, [
                h('span', { key: 'l', className: 'priv-k' }, '已建库'),
                h('span', { key: 'v', className: list.exists ? 'priv-ok' : 'priv-muted' }, list.exists ? '是（gallery.json 存在）' : '否（尚未建库）'),
              ]),
              h('div', { key: 'k3', className: 'priv-kvrow' }, [
                h('span', { key: 'l', className: 'priv-k' }, '人物数'),
                h('span', { key: 'v', className: 'priv-num priv-strong' }, String(list.count) + ' 人'),
              ]),
              h('div', { key: 'bounds', className: 'priv-notes' }, '本地 · 仅自用 · 不外发 · 不用于情绪判断'),
            ]) : h('div', { key: 'loading', className: 'priv-empty' }, '读取人脸库…'),
          ]),
        ]),
        h('div', { key: 'grid', className: 'priv-faces-grid' }, [
          h('div', { key: 'col-l', className: 'priv-col' }, [
            h('section', { key: 'persons', className: 'priv-card' }, [
              h('div', { key: 'head', className: 'priv-cardhead' }, [
                h('h2', { key: 't', className: 'priv-h2' }, '人物档案 · 封面墙'),
                h('span', { key: 'c', className: 'priv-muted priv-num' }, persons.length + ' 人'),
              ]),
              !list && loading ? h('div', { key: 'l', className: 'priv-empty' }, '读取中…') : null,
              list && persons.length === 0 ? h('div', { key: 'e', className: 'priv-empty priv-empty-dashed' }, '还没有人脸档案，先添加一张正面照。') : null,
              persons.length ? h('div', { key: 'pl', className: 'priv-wall' }, persons.map(personRow)) : null,
            ]),
            h('section', { key: 'add', className: 'priv-card' }, [
              h('h2', { key: 't', className: 'priv-h2' }, '添加人脸'),
              h('div', { key: 'row', className: 'priv-formrow' }, [
                h('input', {
                  key: 'name', className: 'priv-input', placeholder: '姓名（同名自动追加）', value: addName,
                  'aria-label': '姓名', onChange: function (e) { setAddName(e.target.value) },
                  onKeyDown: function (e) { if (e.key === 'Enter') doAdd() },
                }),
                h('input', {
                  key: 'img', className: 'priv-input priv-input-wide', placeholder: '本地图片路径，如 D:\\图片\\face.jpg', value: addImage,
                  'aria-label': '本地图片路径', onChange: function (e) { setAddImage(e.target.value) },
                  onKeyDown: function (e) { if (e.key === 'Enter') doAdd() },
                }),
                h('button', {
                  key: 'go', className: 'priv-btn priv-btn-primary', disabled: !!busy || !trimStr(addName) || !trimStr(addImage),
                  onClick: doAdd,
                }, busy === 'add' ? '入库中…' : '添加人脸'),
              ]),
              h('div', { key: 'hint', className: 'priv-hint' }, '只接受本机路径（不接受 URL）；一次一张正面照；同名 = 追加。图片只在本机处理，不上传、不外发。'),
            ]),
            h('section', { key: 'cluster', className: 'priv-card' }, [
              h('details', { key: 'cd', className: 'priv-details' }, [
                h('summary', { key: 's' }, '匿名聚类（可选）'),
                h('div', { key: 'cb', className: 'priv-details-body' }, [
                  h('div', { key: 'row', className: 'priv-formrow' }, [
                    h('input', {
                      key: 'dir', className: 'priv-input priv-input-wide', placeholder: '本地目录路径（批量取图聚成匿名 track）', value: clusterDir,
                      'aria-label': '聚类目录', onChange: function (e) { setClusterDir(e.target.value) },
                      onKeyDown: function (e) { if (e.key === 'Enter') doCluster() },
                    }),
                    h('button', { key: 'go', className: 'priv-btn', disabled: !!busy || !trimStr(clusterDir), onClick: doCluster }, busy === 'cluster' ? '聚类中…' : '聚类'),
                  ]),
                  clusterBody,
                ]),
              ]),
            ]),
          ]),
          h('div', { key: 'col-r', className: 'priv-col' }, [
            h('section', { key: 'match', className: 'priv-card' }, [
              h('h2', { key: 't', className: 'priv-h2' }, '匹配测试'),
              h('div', { key: 'row', className: 'priv-formrow' }, [
                h('input', {
                  key: 'img', className: 'priv-input priv-input-wide', placeholder: '本地图片路径（要测试认谁的图）', value: matchImg,
                  'aria-label': '匹配测试图片路径', onChange: function (e) { setMatchImg(e.target.value) },
                  onKeyDown: function (e) { if (e.key === 'Enter') doMatch() },
                }),
                h('button', { key: 'go', className: 'priv-btn priv-btn-primary', disabled: !!busy || !trimStr(matchImg), onClick: doMatch }, busy === 'match' ? '匹配中…' : '匹配测试'),
              ]),
              h('div', { key: 'sl', className: 'priv-thresh' }, [
                h('div', { key: 'rows', className: 'priv-thresh-rows' }, [
                  h('label', { key: 'mt', className: 'priv-slider' }, [
                    h('span', { key: 'l', className: 'priv-slider-label' }, ['命中阈值 ', h('b', { key: 'v' }, matchT.toFixed(2))]),
                    h('input', {
                      key: 'r', type: 'range', min: 0, max: 1, step: 0.01, value: matchT, disabled: !!busy,
                      'aria-label': '命中阈值 matched', 'data-priv-threshold': 'matched',
                      onChange: function (e) { var v = Number(e.target.value); setMatchT(v); if (v < matchU) setMatchU(v) },
                    }),
                  ]),
                  h('label', { key: 'ut', className: 'priv-slider' }, [
                    h('span', { key: 'l', className: 'priv-slider-label' }, ['待确认阈值 ', h('b', { key: 'v' }, matchU.toFixed(2))]),
                    h('input', {
                      key: 'r', type: 'range', min: 0, max: 1, step: 0.01, value: matchU, disabled: !!busy,
                      'aria-label': '待确认阈值 uncertain', 'data-priv-threshold': 'uncertain',
                      onChange: function (e) { var v = Number(e.target.value); setMatchU(v); if (v > matchT) setMatchT(v) },
                    }),
                  ]),
                ]),
                h('div', { key: 'band', className: 'priv-band', 'aria-hidden': 'true', 'data-priv-band': 'true' }, [
                  h('span', { key: 'reject', className: 'priv-band-seg priv-band-reject', style: { width: (matchU * 100).toFixed(1) + '%' } }),
                  h('span', { key: 'warn', className: 'priv-band-seg priv-band-warn', style: { width: (Math.max(0, matchT - matchU) * 100).toFixed(1) + '%' } }),
                  h('span', { key: 'ok', className: 'priv-band-seg priv-band-ok', style: { width: (Math.max(0, 1 - matchT) * 100).toFixed(1) + '%' } }),
                ]),
                h('div', { key: 'legend', className: 'priv-band-legend priv-num' }, [
                  h('span', { key: 'r', className: 'priv-band-lg-reject' }, '拒认 0.00–' + matchU.toFixed(2)),
                  h('span', { key: 'w', className: 'priv-band-lg-warn' }, '待确认 ' + matchU.toFixed(2) + '–' + matchT.toFixed(2)),
                  h('span', { key: 'o', className: 'priv-band-lg-ok' }, '命中 ' + matchT.toFixed(2) + '–1.00'),
                ]),
                h('div', { key: 'd', className: 'priv-hint' }, '默认 0.45 / 0.30（未校准）；宁可不认，不硬认。（对应字段 matched / uncertain）'),
              ]),
              matchBody,
            ]),
            h('section', { key: 'cues', className: 'priv-card' }, [
              h('h2', { key: 't', className: 'priv-h2' }, '外观线索（可选）'),
              h('div', { key: 'row', className: 'priv-formrow' }, [
                h('input', {
                  key: 'img', className: 'priv-input priv-input-wide', placeholder: '本地图片路径', value: cueImg,
                  'aria-label': '外观线索图片路径', onChange: function (e) { setCueImg(e.target.value) },
                  onKeyDown: function (e) { if (e.key === 'Enter') doCues() },
                }),
                h('button', { key: 'go', className: 'priv-btn', disabled: !!busy || !trimStr(cueImg), onClick: doCues }, busy === 'cues' ? '分析中…' : '看外观线索'),
              ]),
              h('div', { key: 'hint', className: 'priv-hint' }, '只给可见外观标签（微笑 / 皱眉 / 惊讶 / 张嘴 / 眯眼眨眼 / 侧头 / 中性 / unclear），属 model_inference；不判断真实情绪。'),
              cueBody,
            ]),
          ]),
        ]),
      ])
    }

    // 双闸清理：读 camera_server /status.buffer 的 frames/capacity/bytes/pinned/ttl_s/latest_id。
    // 自动清理只针对未收藏帧（默认 24h 或 100 张）；收藏固定不删；清空暂存保留收藏、不碰录像。
    // 长 ID 降级：仅显示头尾短码，完整值放 title（tooltip）。
    function shortId(s) {
      var t = String(s || '')
      if (t.length <= 14) return t
      return t.slice(0, 8) + '…' + t.slice(-4)
    }
    function formatStashTtl(sec) {
      var v = num(sec)
      if (v === null) return '—'
      if (v <= 0) return '仅按数量'
      if (v >= 3600) return (v / 3600).toFixed(v % 3600 === 0 ? 0 : 1) + 'h'
      if (v >= 60) return (v / 60).toFixed(v % 60 === 0 ? 0 : 1) + ' min'
      return v + ' s'
    }
    function stashSummary(st) {
      var o = asObj(st)
      var buf = asObj(o.buffer)
      var frames = num(buf.frames)
      var cap = num(buf.capacity)
      var n = frames === null ? 0 : Math.max(0, Math.floor(frames))
      var c = cap === null ? null : Math.max(0, Math.floor(cap))
      var bytes = num(buf.bytes)
      var pinned = num(buf.pinned)
      var ttl = num(buf.ttl_s)
      var latestId = num(buf.latest_id)
      var parts = ['当前暂存 ' + n + ' 张' + (c === null ? '' : ' / 容量 ' + c + ' 张')]
      if (bytes !== null) parts.push('字节 ' + formatBytes(bytes))
      if (pinned !== null) parts.push('收藏 ' + Math.max(0, Math.floor(pinned)) + ' 张')
      if (ttl !== null) parts.push('自动清理 ' + formatStashTtl(ttl) + ' / ≥' + (c === null ? '—' : c) + ' 张删旧')
      return {
        frames: n,
        capacity: c,
        bytes: bytes,
        pinned: pinned === null ? 0 : Math.max(0, Math.floor(pinned)),
        ttl_s: ttl,
        latest_id: latestId === null ? null : Math.floor(latestId),
        text: parts.join(' · '),
      }
    }

    // =======================================================================
    // 页签二：实时观听窗
    // =======================================================================

    // ---- 回看面板：录像列表 / 播放 / 显微探针 ----
    function probeSummaryText(d) {
      var o = asObj(d)
      var tr = asObj(o.result)
      var frames = asObj(tr.frames)
      var track = asObj(tr.track)
      var audio = asObj(tr.audio)
      var align = tr.align && typeof tr.align === 'object' ? tr.align : null
      var n = num(frames.frame_count)
      var vf = num(track.valid_frames_total)
      var st = num(track.sample_total)
      var onset = num(audio.onset_count)
      var act = num(audio.active_count)
      var peak = num(audio.peak_rms)
      var lag = align ? num(align.lag_ms) : null
      var corr = align ? num(align.peak_corr) : null
      var reliable = align && align.reliable === true
      var lipRaw = tr.lip && typeof tr.lip === 'object' && !Array.isArray(tr.lip) ? tr.lip : null
      var lip = null
      if (lipRaw) {
        var secText = function (v) { var n = num(v); return n === null ? '—' : n.toFixed(2) + ' s' }
        lip = {
          ok: lipRaw.ok !== false,
          alignment: String(lipRaw.alignment || ''),
          error: String(lipRaw.error || ''),
          mouth: secText(lipRaw.mouth_active_s),
          audio: secText(lipRaw.audio_active_s),
          overlap: secText(lipRaw.overlap_s),
          mouthOnly: secText(lipRaw.mouth_without_audio_s),
          audioOnly: secText(lipRaw.audio_without_mouth_s),
          confidence: String(lipRaw.confidence || ''),
          notSpeech: lipRaw.not_speech_recognition === true,
        }
      }
      return {
        frames: n === null ? '—' : String(n),
        track: (vf === null ? '—' : String(vf)) + ' / ' + (st === null ? '—' : String(st)),
        audio: {
          onset: onset === null ? '—' : String(onset),
          active: act === null ? '—' : String(act),
          peak: peak === null ? '—' : peak.toFixed(4),
        },
        align: align ? {
          lag: lag === null ? '—' : lag.toFixed(2) + ' ms',
          corr: corr === null ? '—' : corr.toFixed(3),
          reliable: reliable,
        } : null,
        lip: lip,
      }
    }
    function probeProjectionUrl(d) {
      var arts = asArray(asObj(d).artifacts)
      for (var i = 0; i < arts.length; i++) {
        var a = asObj(arts[i])
        if (a.name === 'projection.png' || a.kind === 'projection') {
          var u = probeArtifactUrl(a.url)
          if (u) return u
        }
      }
      return ''
    }
    function ProbeResultView(props) {
      var d = asObj((props || {}).data)
      var s = probeSummaryText(d)
      var img = probeProjectionUrl(d)
      var tr = asObj(d.result)
      var warnings = asArray(tr.warnings).concat(asArray(d.warnings))
      var lipLine = null
      if (s.lip) {
        if (!s.lip.ok) {
          lipLine = h('div', { key: 'l5', className: 'priv-result-line priv-num', 'data-priv-probe-lip': 'true' },
            '唇动量测：未完成' + (s.lip.error ? '（' + s.lip.error + '）' : '') + ' — 量测线索，不识字、不做转写')
        } else {
          lipLine = h('div', { key: 'l5', className: 'priv-result-line priv-num', 'data-priv-probe-lip': 'true' },
            '唇动量测：' + (s.lip.alignment || 'uncertain') + ' · 嘴动 ' + s.lip.mouth + ' · 有声 ' + s.lip.audio +
            ' · 同拍 ' + s.lip.overlap + ' · 嘴动无声 ' + s.lip.mouthOnly + ' · 有声嘴静 ' + s.lip.audioOnly +
            ' · 置信 ' + (s.lip.confidence || '—') + '（量测线索，不识字、不做转写）')
        }
      }
      return h('div', { key: 'eres', className: 'priv-result', 'data-priv-probe-result': 'true' }, [
        h('div', { key: 'l1', className: 'priv-result-line' }, [
          h('span', { key: 'chip', className: 'priv-chip priv-chip-ok' }, '探针完成'),
          h('span', { key: 'pid', className: 'priv-code' }, String(d.probe_id || '—')),
        h('span', { key: 't', className: 'priv-hint' }, '素材 ' + String(d.id || '—')),
        ]),
        h('div', { key: 'l2', className: 'priv-result-line priv-num' }, '帧 ' + s.frames + ' · 轨道有效点 ' + s.track + '（有效/采样）'),
        h('div', { key: 'l3', className: 'priv-result-line priv-num', title: '底层字段：onset_count · active_count · peak_rms' }, '音频：起始 ' + s.audio.onset + ' · 活跃区间 ' + s.audio.active + ' · 峰值 ' + s.audio.peak),
        h('div', { key: 'l4', className: 'priv-result-line priv-num', title: '底层字段：lag_ms · peak_corr · reliable' }, s.align
          ? ('对齐：时延 ' + s.align.lag + ' · 相关度 ' + s.align.corr + ' · 可信 ' + (s.align.reliable ? '是' : '否'))
          : '对齐：无'),
        lipLine,
        warnings.length ? h('div', { key: 'w', className: 'priv-warn-text' }, '提示：' + warnings.slice(0, 4).join('；')) : null,
        img
          ? h('img', { key: 'img', className: 'priv-frame', src: img, alt: '显微探针 projection.png 产物', 'data-priv-probe-img': 'true' })
          : h('div', { key: 'noimg', className: 'priv-hint' }, '（没有 projection.png 产物）'),
      ])
    }
    function ReplayPanel(props) {
      var p = props || {}
      var listS = useState(null); var list = listS[0], setList = listS[1]
      var loadingS = useState(true); var loading = loadingS[0], setLoading = loadingS[1]
      var errS = useState(''); var err = errS[0], setErr = errS[1]
      var playS = useState(''); var playing = playS[0], setPlaying = playS[1]
      var probeKeyS = useState(''); var probeKey = probeKeyS[0], setProbeKey = probeKeyS[1]
      var formS = useState({ t0: '0', t1: '1.5', fps: '30', roi: '', seed: '', lip: false, lipRoi: '' }); var form = formS[0], setForm = formS[1]
      var probeBusyS = useState(false); var probeBusy = probeBusyS[0], setProbeBusy = probeBusyS[1]
      var probeErrS = useState(''); var probeErr = probeErrS[0], setProbeErr = probeErrS[1]
      var probeResS = useState(null); var probeRes = probeResS[0], setProbeRes = probeResS[1]
      var expandedRecS = useState(''); var expandedRec = expandedRecS[0], setExpandedRec = expandedRecS[1]
      var mountedRef = useRef(true)

      function load() {
        setLoading(true)
        camRecordings().then(function (d) {
          if (!mountedRef.current) return
          setList(normalizeRecordings(d)); setErr(''); setLoading(false)
        }, function (e) {
          if (!mountedRef.current) return
          setErr(cameraErrorText(e)); setLoading(false)
        })
      }
      useEffect(function () {
        mountedRef.current = true
        load()
        return function () { mountedRef.current = false }
      }, [p.refreshKey])

      function setField(k, v) {
        setForm(function (prev) {
          var n = Object.assign({}, prev || {})
          n[k] = v
          return n
        })
      }
      function toggleProbe(rec, seg) {
        var key = rec.rec_id + ':' + seg.index
        if (probeKey === key) { setProbeKey(''); return }
        setProbeKey(key); setProbeErr(''); setProbeRes(null)
        var dur = seg.duration_s === null ? 0 : seg.duration_s
        var t1 = Math.min(15, Math.max(0.1, dur))
        setForm({ t0: '0', t1: t1.toFixed(3), fps: '30', roi: '', seed: '', lip: false, lipRoi: '' })
      }
      function doProbe(rec, seg) {
        if (probeBusy) return
        var built = buildProbeBody(seg, form)
        if (built.error) { setProbeErr(built.error); return }
        setProbeBusy(true); setProbeErr(''); setProbeRes(null)
        runMicroProbe(built.body).then(function (d) {
          if (!mountedRef.current) return
          setProbeRes({ segKey: rec.rec_id + ':' + seg.index, data: d })
          setProbeBusy(false)
        }, function (e) {
          if (!mountedRef.current) return
          var code = String((e && e.code) || '')
          var msg = shortError((e && e.message) || e)
          setProbeErr(code && msg.indexOf(code) < 0 ? msg + '（' + code + '）' : msg)
          setProbeBusy(false)
        })
      }

      var recs = list ? list.records : []
      var summary = null
      if (list) {
        summary = '保存 ' + formatDurationS(list.total_duration_s) + ' / 上限 ' + formatDurationS(list.max_total_s) +
          ' · 每段 ' + formatDurationS(list.seg_s) + ' · 滚动保留最近 60 分钟'
        if (!list.recording_enabled) summary = '录制开关当前关闭（OUR_SENSE_CAM_RECORD=0）· 仍可回看已保存的段'
      }
      return h('section', { key: 'replay', className: 'priv-card', 'data-priv-replay': 'true' }, [
        h('div', { key: 'head', className: 'priv-cardhead' }, [
          h('h2', { key: 't', className: 'priv-h2' }, '回看录像 · 本机摄像头（带麦克风音轨）'),
          h('div', { key: 'btns', className: 'priv-live-btns' }, [
            h('button', { key: 'refresh', className: 'priv-btn priv-btn-sm', disabled: loading, onClick: load }, loading ? '读取中…' : '刷新回看'),
          ]),
        ]),
        h('div', { key: 'hint', className: 'priv-hint' }, '开摄像头时自动录（视频 + 默认麦克风音轨），分段保存、滚动淘汰最旧段，视频总时长不超过 1 小时。每段可做显微探针（窗口 ≤15 秒，帧率 15/30/60，可选指定区域 / 跟踪点）。'),
        h('details', { key: 'phelp', className: 'priv-details' }, [
          h('summary', { key: 's', className: 'priv-help', title: '回看参数与底层字段名' }, [h('span', { key: 'b', className: 'priv-help-badge' }, '?'), ' 参数说明']),
          h('div', { key: 'hb', className: 'priv-details-body priv-hint' }, '底层字段：t0 / t1（相对本段的秒数）、fps（帧率）、roi（指定区域 x,y,w,h）、seed_points（跟踪点 x1,y1;x2,y2）、lip_roi（唇动区域）。音频走默认麦克风采集，不走 loopback 回环。探针结果字段：frames / track / onset_count / active_count / peak_rms / lag_ms / peak_corr / reliable，分别对应帧数 / 轨道有效点 / 音频起始 / 活跃区间 / 峰值 / 对齐时延 / 相关度 / 可信。'),
        ]),
        summary ? h('div', { key: 'sum', className: 'priv-hint priv-num' }, summary) : null,
        err ? h('div', { key: 'err', className: 'priv-err priv-alert', role: 'alert' }, [err, ' ', h('button', { key: 'retry', className: 'priv-btn priv-btn-sm', onClick: load }, '重试')]) : null,
        loading && !list ? h('div', { key: 'loading', className: 'priv-empty' }, '读取回看清单中…') : null,
        list && recs.length === 0 ? h('div', { key: 'empty', className: 'priv-empty priv-empty-dashed' }, '还没有回看录像。开摄像头并关闭后（或录满一段后）这里会出现录像段。') : null,
        recs.length ? h('div', { key: 'list', className: 'priv-replay-list' }, recs.map(function (rec) {
          var segCount = rec.segments.length
          var single = segCount === 1
          var expanded = single || expandedRec === rec.rec_id
          var recTime = fmtTime(rec.started_at) + ' → ' + (rec.ended_at ? fmtTime(rec.ended_at).slice(11) : '录制中')
          var segs = rec.segments.map(function (seg) {
            var key = rec.rec_id + ':' + seg.index
            var playBtn = h('button', {
              key: 'play', className: 'priv-btn priv-btn-sm',
              onClick: function () { setPlaying(playing === seg.play_url ? '' : seg.play_url) },
            }, playing === seg.play_url ? '收起播放' : '播放')
            var probeBtn = h('button', {
              key: 'probe', className: 'priv-btn priv-btn-sm',
              disabled: !seg.media_id,
              onClick: function () { toggleProbe(rec, seg) },
            }, probeKey === key ? '收起探针' : '显微探针')
            var row = single
              ? h('div', { key: 'row', className: 'priv-replay-head' }, [
                h('span', { key: 'time', className: 'priv-strong priv-num' }, recTime),
                h('span', { key: 'dur', className: 'priv-chip priv-chip-muted priv-num' }, formatDurationS(seg.duration_s)),
                h('span', { key: 'size', className: 'priv-chip priv-chip-muted priv-num' }, formatBytes(seg.size)),
                h('span', { key: 'a', className: 'priv-chip ' + (seg.has_audio ? 'priv-chip-ok' : 'priv-chip-muted') }, seg.has_audio ? '有音轨' : '无音轨'),
                rec.truncated ? h('span', { key: 'trunc', className: 'priv-chip priv-chip-warn', title: '已淘汰 ' + rec.evicted_segments + ' 个最旧段' }, '已淘汰最旧 ' + rec.evicted_segments + ' 段') : null,
                h('span', { key: 'id', className: 'priv-replay-id priv-num', title: '录像 ID：' + rec.rec_id }, shortId(rec.rec_id)),
                h('div', { key: 'acts', className: 'priv-replay-actions' }, [playBtn, probeBtn]),
              ])
              : h('div', { key: 'row', className: 'priv-replay-seg' }, [
                h('span', { key: 'i', className: 'priv-strong' }, '段 #' + seg.index),
                h('span', { key: 'd', className: 'priv-chip priv-chip-muted priv-num' }, formatDurationS(seg.duration_s)),
                h('span', { key: 's', className: 'priv-chip priv-chip-muted priv-num' }, formatBytes(seg.size)),
                h('span', { key: 'a', className: 'priv-chip ' + (seg.has_audio ? 'priv-chip-ok' : 'priv-chip-muted') }, seg.has_audio ? '有音轨' : '无音轨'),
                h('span', { key: 'm', className: 'priv-code', title: '媒体 ID：' + (seg.media_id || '未登记 media') }, seg.media_id ? shortId(seg.media_id) : '未登记 media'),
                h('div', { key: 'acts', className: 'priv-replay-actions' }, [playBtn, probeBtn]),
              ])
            var rows = [row]
            if (playing === seg.play_url) {
              rows.push(h('video', { key: 'video', className: 'priv-replay-video', controls: true, preload: 'metadata', src: seg.play_url, 'data-priv-replay-video': key }))
            }
            if (probeKey === key) {
              rows.push(h('div', { key: 'probe', className: 'priv-replay-probe', 'data-priv-replay-probe': key }, [
                h('div', { key: 'row1', className: 'priv-formrow' }, [
                  h('span', { key: 'l', className: 'priv-hint' }, '窗口 t0 / t1（秒，相对本段）'),
                  h('input', { key: 't0', className: 'priv-input priv-input-sm priv-replay-num', 'aria-label': 't0 秒', value: form.t0, onChange: function (e) { setField('t0', e.target.value) } }),
                  h('input', { key: 't1', className: 'priv-input priv-input-sm priv-replay-num', 'aria-label': 't1 秒', value: form.t1, onChange: function (e) { setField('t1', e.target.value) } }),
                  h('select', { key: 'fps', className: 'priv-input priv-input-sm priv-replay-num', 'aria-label': 'fps', value: form.fps, onChange: function (e) { setField('fps', e.target.value) } }, [
                    h('option', { key: '15', value: '15' }, '15 fps'),
                    h('option', { key: '30', value: '30' }, '30 fps'),
                    h('option', { key: '60', value: '60' }, '60 fps'),
                  ]),
                ]),
                h('div', { key: 'row2', className: 'priv-formrow' }, [
                  h('input', { key: 'roi', className: 'priv-input priv-input-sm', 'aria-label': 'roi', placeholder: '可选区域 x,y,w,h', value: form.roi, onChange: function (e) { setField('roi', e.target.value) } }),
                  h('input', { key: 'seed', className: 'priv-input priv-input-sm priv-input-wide', 'aria-label': 'seed_points', placeholder: '可选跟踪点 x1,y1;x2,y2', value: form.seed, onChange: function (e) { setField('seed', e.target.value) } }),
                  h('button', { key: 'go', className: 'priv-btn priv-btn-primary priv-btn-sm', disabled: probeBusy, onClick: function () { doProbe(rec, seg) } }, probeBusy ? '探针运行中…' : '运行显微探针'),
                ]),
                h('div', { key: 'row3', className: 'priv-formrow' }, [
                  h('label', { key: 'lip', className: 'priv-hint' }, [
                    h('input', {
                      key: 'c', type: 'checkbox', 'aria-label': '唇动量测（可选，不识字）',
                      checked: form.lip === true,
                      onChange: function (e) { setField('lip', !!e.target.checked) },
                    }),
                    ' 唇动量测（可选，不识字）',
                  ]),
                  h('input', {
                    key: 'liproi', className: 'priv-input priv-input-sm priv-input-wide', 'aria-label': 'lip_roi',
                    placeholder: '可选唇动区域 x,y,w,h（全画面坐标；留空自动找脸）',
                    value: form.lipRoi, onChange: function (e) { setField('lipRoi', e.target.value) },
                  }),
                ]),
                probeErr ? h('div', { key: 'perr', className: 'priv-err priv-alert', role: 'alert' }, probeErr) : null,
                (probeRes && probeRes.segKey === key) ? ProbeResultView({ data: probeRes.data }) : null,
              ]))
            }
            return h('div', { key: 'seg' + seg.index, className: 'priv-replay-seg-wrap' }, rows)
          })
          var recHead = single ? null : h('div', { key: 'head', className: 'priv-replay-head' }, [
            h('span', { key: 'time', className: 'priv-strong priv-num' }, recTime),
            h('span', { key: 'dur', className: 'priv-chip priv-chip-muted priv-num' }, formatDurationS(rec.duration_s)),
            h('span', { key: 'size', className: 'priv-chip priv-chip-muted priv-num' }, formatBytes(rec.size)),
            h('span', { key: 'audio', className: 'priv-chip ' + (rec.has_audio ? 'priv-chip-ok' : 'priv-chip-muted') }, rec.has_audio ? '含麦克风音轨' : '无音轨'),
            rec.truncated ? h('span', { key: 'trunc', className: 'priv-chip priv-chip-warn', title: '已淘汰 ' + rec.evicted_segments + ' 个最旧段' }, '已淘汰最旧 ' + rec.evicted_segments + ' 段') : null,
            h('span', { key: 'n', className: 'priv-replay-id priv-num', title: '录像 ID：' + rec.rec_id }, segCount + ' 段 · ' + shortId(rec.rec_id)),
            segCount >= 2 ? h('div', { key: 'acts', className: 'priv-replay-actions' }, [
              h('button', { key: 'toggle', className: 'priv-btn priv-btn-sm', onClick: function () { setExpandedRec(expandedRec === rec.rec_id ? '' : rec.rec_id) } }, expanded ? '收起子段' : '展开子段（' + segCount + '）'),
            ]) : null,
          ])
          return h('div', { key: rec.rec_id, className: 'priv-replay-rec', 'data-priv-replay-rec': rec.rec_id }, [
            recHead,
            rec.audio_note ? h('div', { key: 'anote', className: 'priv-warn-text' }, '音频：' + String(rec.audio_note)) : null,
            rec.segments.length === 0 ? h('div', { key: 'noseg', className: 'priv-empty' }, rec.status === 'recording' ? '正在录第一段（段写完后出现在这里）…' : '这一条已没有保留的段（已滚动淘汰）') : null,
            (expanded && segs.length) ? h('div', { key: 'segs', className: 'priv-replay-segs' }, segs) : null,
          ])
        })) : null,
      ])
    }

    // 实时线索区：画面下方的四块（人物 / 物品 / 表情 / 事件）+ 本次记录状态
    function LiveCuesPanel(props) {
      var p = props || {}
      var view = cuesView(p.data)
      var active = p.active === true
      var a = p.analysis ? analysisView(p.analysis) : view.analysis
      var timeout = p.analysisTimedOut === true
      var err = p.err ? String(p.err) : ''
      var waitText = active
        ? ((view.tRel !== null && view.tRel < 0.5) ? '模型加载 / 启动中，还没有线索…' : '还没有线索（画面里暂时没检测到）')
        : '开启摄像头后显示'
      function emptyBox(text) { return h('div', { key: 'empty', className: 'priv-empty' }, text) }

      var facesRows = view.faces.length ? view.faces.map(function (f, i) {
        return h('div', { key: 'f' + i, className: 'priv-cue-row2' }, [
          h('div', { key: 'm', className: 'priv-cue-main' }, [
            h('span', { key: 'n', className: 'priv-strong', 'data-cue-identity': f.identity, 'data-cue-status': f.status }, f.identity),
            f.status === 'unknown' ? null
              : h('span', { key: 's', className: 'priv-cue-now priv-num' }, '相似度 ' + f.scoreText),
            f.expression
              ? h('span', { key: 'e', className: 'priv-cue-tag priv-cue-tag-purple' }, f.expression.label + ' · ' + f.expression.tag)
              : null,
          ]),
        ])
      }) : [emptyBox(active ? (view.tRel !== null && view.tRel < 0.5 ? waitText : '还没有检测到人脸') : '开启摄像头后显示')]

      var objRows = view.objects.length ? view.objects.map(function (o, i) {
        return h('div', { key: 'o' + i, className: 'priv-cue-row2' }, [
          h('div', { key: 'm', className: 'priv-cue-main', title: '轨迹 ' + o.trackId }, [
            h('span', { key: 'c', className: 'priv-strong' }, o.cls),
            h('span', { key: 'mv', className: 'priv-cue-tag ' + (o.moving ? 'priv-cue-tag-warn' : 'priv-cue-tag') }, o.movingText),
            h('span', { key: 'd', className: 'priv-cue-now priv-num' }, o.displacementText),
          ]),
        ])
      }) : [emptyBox(active ? '还没有检测到物品' : '开启摄像头后显示')]

      var expRows = view.expressions.length ? view.expressions.map(function (e, i) {
        return h('div', { key: 'e' + i, className: 'priv-cue-row2' }, [
          h('div', { key: 'm', className: 'priv-cue-main' }, [
            h('span', { key: 'l', className: 'priv-strong' }, e.label),
            h('span', { key: 't', className: 'priv-cue-tag priv-cue-tag-purple' }, e.tag),
            h('span', { key: 'c', className: 'priv-cue-tag' }, e.confidence),
          ]),
        ])
      }) : [emptyBox(active ? '还没有表情线索' : '开启摄像头后显示')]

      var evRows = []
      if (active) {
        view.cues.slice(-20).reverse().forEach(function (c, i) {
          evRows.push(h('div', { key: 'c' + i, className: 'priv-cue-row2' }, [
            h('div', { key: 'm', className: 'priv-cue-main' }, [
              h('span', { key: 't', className: 'priv-cue-now priv-num' }, c.timeText),
              h('span', { key: 'k', className: 'priv-cue-tag priv-cue-tag-purple' }, c.typeLabel),
            ]),
            h('div', { key: 'x', className: 'priv-cue-sub' }, c.text),
          ]))
        })
        if (!view.cues.length) {
          evRows.push(emptyBox('还没有事件线索；语音转写停后才有'))
        } else if (!view.speech.length) {
          evRows.push(h('div', { key: 'sp-note', className: 'priv-cue-sub' }, '语音转写：停摄像头后才有'))
        }
      } else if (a.present && a.state === 'done') {
        a.speech.slice(0, 20).forEach(function (s, i) {
          evRows.push(h('div', { key: 'sp' + i, className: 'priv-cue-row2' }, [
            h('div', { key: 'm', className: 'priv-cue-main' }, [
              h('span', { key: 't', className: 'priv-cue-now priv-num' }, s.timeText),
              h('span', { key: 'k', className: 'priv-cue-tag priv-cue-tag-ok' }, '语音转写'),
            ]),
            h('div', { key: 'x', className: 'priv-cue-sub' }, s.text || '（空）'),
          ]))
        })
        a.events.slice(0, 20).forEach(function (e, i) {
          evRows.push(h('div', { key: 'ae' + i, className: 'priv-cue-row2' }, [
            h('div', { key: 'm', className: 'priv-cue-main' }, [
              h('span', { key: 't', className: 'priv-cue-now priv-num' }, e.timeText),
              h('span', { key: 'k', className: 'priv-cue-tag priv-cue-tag-purple' }, '声音事件·模型推断'),
            ]),
            h('div', { key: 'x', className: 'priv-cue-sub' }, e.label),
          ]))
        })
        if (!a.speech.length) evRows.push(emptyBox('本次记录没有语音转写'))
      } else if (a.present && a.state === 'analyzing') {
        evRows.push(emptyBox('分析中…（语音转写 / 声学 / 声音事件在后台进行）'))
      } else if (a.present && a.state === 'error') {
        evRows.push(emptyBox('本次记录分析失败'))
      } else {
        evRows.push(emptyBox(timeout ? '没有拿到本次识别记录（已停止刷新）' : '开启摄像头后显示'))
      }

      var recordBox = null
      if (a.present) {
        var countsLine = '人脸 ' + a.counts.faces + ' · 身份 ' + a.counts.identities +
          ' · 表情 ' + a.counts.expressions + ' · 轨迹 ' + a.counts.objects +
          ' · 语音 ' + a.counts.speech + ' · 声音事件 ' + a.counts.events +
          ' · 线索 ' + a.counts.cues
        var stateCls = a.state === 'done' ? 'priv-cue-tag-ok' : (a.state === 'error' ? 'priv-cue-tag-warn' : 'priv-cue-tag-purple')
        recordBox = h('div', { key: 'record', className: 'priv-record-box', 'data-cue-record-state': a.state }, [
          h('div', { key: 'h', className: 'priv-cue-main' }, [
            h('span', { key: 'l', className: 'priv-strong' }, '本次记录'),
            h('span', { key: 's', className: 'priv-cue-tag ' + stateCls }, a.label || a.state),
            a.durationText ? h('span', { key: 'd', className: 'priv-cue-now priv-num' }, '时长 ' + a.durationText) : null,
            timeout ? h('span', { key: 'to', className: 'priv-cue-tag priv-cue-tag-warn' }, '已停止刷新') : null,
          ]),
          a.state === 'done' ? h('div', { key: 'c', className: 'priv-cue-sub priv-num' }, countsLine) : null,
          a.state === 'error' && a.error ? h('div', { key: 'e', className: 'priv-warn-text' }, '分析失败：' + a.error) : null,
          timeout && a.state === 'analyzing' ? h('div', { key: 'tl', className: 'priv-cue-sub' }, '分析可能仍在后台进行，稍后可在回看里查看') : null,
          a.recordPath ? h('div', { key: 'p', className: 'priv-cue-sub' }, ['记录：', h('span', { key: 'c', className: 'priv-code' }, a.recordPath)]) : null,
        ])
      }

      return h('section', { key: 'cues', className: 'priv-card priv-cues', 'data-priv-cues': 'true' }, [
        h('div', { key: 'head', className: 'priv-cardhead' }, [
          h('h2', { key: 't', className: 'priv-h2' }, '实时线索'),
          h('span', { key: 'now', className: 'priv-cue-now priv-num' }, active ? (view.tRel !== null ? '已运行 ' + view.tRel.toFixed(1) + ' s' : '已运行 —') : '未运行'),
        ]),
        h('div', { key: 'hint', className: 'priv-hint' }, '人物 / 物品移动 / 表情线索 / 事件四块。表情与声音事件是模型推断线索（低置信），只作线索、不作判断依据。'),
        h('details', { key: 'help', className: 'priv-details' }, [
          h('summary', { key: 's', className: 'priv-help', title: '时间轴与线索口径' }, [h('span', { key: 'b', className: 'priv-help-badge' }, '?'), ' 说明']),
          h('div', { key: 'hb', className: 'priv-details-body priv-hint' }, '时间按会话相对时间（秒，底层字段 t_rel）排序，最新在上。表情旁注与声音事件均为模型推断线索（低置信），只作线索、不作判断依据。'),
        ]),
        err ? h('div', { key: 'err', className: 'priv-warn-text' }, '线索拉取失败：' + err) : null,
        h('div', { key: 'grid', className: 'priv-cues-grid' }, [
          h('div', { key: 'faces', className: 'priv-cue-col', 'data-cue-col': 'faces' }, [
            h('div', { key: 't', className: 'priv-cue-col-title', title: '表情旁注为「表情线索·模型推断」· 只作线索，不作判断依据' }, [h('span', { key: 'l' }, '人物信息'), h('span', { key: 'n', className: 'priv-num' }, String(view.faces.length))]),
            facesRows,
          ]),
          h('div', { key: 'objects', className: 'priv-cue-col', 'data-cue-col': 'objects' }, [
            h('div', { key: 't', className: 'priv-cue-col-title' }, [h('span', { key: 'l' }, '物品移动'), h('span', { key: 'n', className: 'priv-num' }, String(view.objects.length))]),
            objRows,
          ]),
          h('div', { key: 'expressions', className: 'priv-cue-col', 'data-cue-col': 'expressions' }, [
            h('div', { key: 't', className: 'priv-cue-col-title', title: '模型推断·低置信，只作线索，不作判断依据' }, [h('span', { key: 'l' }, '表情线索'), h('span', { key: 'n', className: 'priv-num' }, String(view.expressions.length))]),
            expRows,
          ]),
          h('div', { key: 'events', className: 'priv-cue-col', 'data-cue-col': 'events' }, [
            h('div', { key: 't', className: 'priv-cue-col-title' }, [h('span', { key: 'l' }, '事件'), h('span', { key: 'n', className: 'priv-num' }, String(active ? view.cues.length : (a.present && a.state === 'done' ? (a.speech.length + a.events.length) : 0)))]),
            h('div', { key: 'tag', className: 'priv-cue-sub' }, '按会话相对时间排序 · 最新在上'),
            evRows,
          ]),
        ]),
        recordBox,
      ])
    }

    function LiveTab() {
      var statusS = useState(null); var status = statusS[0], setStatus = statusS[1]
      var svcErrS = useState(''); var svcErr = svcErrS[0], setSvcErr = svcErrS[1]
      var liveS = useState(false); var live = liveS[0], setLive = liveS[1]
      var busyS = useState(''); var busy = busyS[0], setBusy = busyS[1]
      var errS = useState(''); var err = errS[0], setErr = errS[1]
      var msgS = useState(''); var msg = msgS[0], setMsg = msgS[1]
      var frameS = useState(''); var frameUrl = frameS[0], setFrameUrl = frameS[1]
      var frameErrS = useState(''); var frameErr = frameErrS[0], setFrameErr = frameErrS[1]
      var frameAtS = useState(null); var frameAt = frameAtS[0], setFrameAt = frameAtS[1]
      var replayKeyS = useState(0); var replayKey = replayKeyS[0], setReplayKey = replayKeyS[1]
      var cuesS = useState(null); var cuesData = cuesS[0], setCuesData = cuesS[1]
      var cuesErrS = useState(''); var cuesErr = cuesErrS[0], setCuesErr = cuesErrS[1]
      var analysisS = useState(null); var analysis = analysisS[0], setAnalysis = analysisS[1]
      var analysisTimeoutS = useState(false); var analysisTimeout = analysisTimeoutS[0], setAnalysisTimeout = analysisTimeoutS[1]
      var stashBusyS = useState(''); var stashBusy = stashBusyS[0], setStashBusy = stashBusyS[1]

      var liveRef = useRef(false)
      var urlRef = useRef('')
      var closedByUserRef = useRef(false)
      var mountedRef = useRef(true)
      var analysisTimerRef = useRef(null)
      var analysisDeadlineRef = useRef(0)
      var replayedRef = useRef('')

      function clearFrame() {
        if (urlRef.current) {
          try { URL.revokeObjectURL(urlRef.current) } catch (e) { /* ignore */ }
          urlRef.current = ''
        }
        setFrameUrl('')
        setFrameAt(null)
      }

      function stopLive(message) {
        if (message) setErr(message)
        setLive(false)
        beginAnalysisWatch()
        fetchCuesOnce()
      }

      function stopAnalysisWatch() {
        if (analysisTimerRef.current) {
          try { clearInterval(analysisTimerRef.current) } catch (e) { /* ignore */ }
          analysisTimerRef.current = null
        }
      }

      function applyAnalysis(a) {
        if (!a || typeof a !== 'object') return
        var av = analysisView(a)
        setAnalysis(a)
        var key = (av.recordId || av.state) + '|' + av.state
        if (av.state === 'done' && replayedRef.current !== key) {
          replayedRef.current = key
          setReplayKey(function (n) { return (n || 0) + 1 })
        }
        if (av.state === 'done' || av.state === 'error') stopAnalysisWatch()
      }

      function fetchCuesOnce() {
        return camCues().then(function (d) {
          if (!mountedRef.current) return null
          setCuesData(d)
          setCuesErr('')
          var o = asObj(d)
          if (o.analysis) applyAnalysis(o.analysis)
          return d
        }, function (e) {
          if (mountedRef.current) setCuesErr(cameraErrorText(e))
          return null
        })
      }

      function beginAnalysisWatch() {
        stopAnalysisWatch()
        var started = Date.now()
        setAnalysisTimeout(false)
        analysisDeadlineRef.current = started + ANALYSIS_MAX_MS
        analysisTimerRef.current = setInterval(function () {
          if (!mountedRef.current) { stopAnalysisWatch(); return }
          fetchCuesOnce().then(function (d) {
            if (!d) return
            var a = asObj(d).analysis
            if (a && (a.state === 'done' || a.state === 'error')) { stopAnalysisWatch(); return }
            var now = Date.now()
            if (!a && now - started > 15000) { stopAnalysisWatch(); setAnalysisTimeout(true); return }
            if (now > analysisDeadlineRef.current) { stopAnalysisWatch(); setAnalysisTimeout(true) }
          })
        }, ANALYSIS_POLL_MS)
      }

      function pullStatusOnce() {
        return camStatus().then(function (d) {
          if (!mountedRef.current) return
          var st = normalizeCamStatus(d)
          setStatus(st)
          setSvcErr('')
          var sec = leaseSeconds(st)
          var lease = asObj(st.lease)
          if (liveRef.current && lease.holder && sec !== null && sec <= 0) {
            stopLive('租约已到期（45s 未续），摄像头已自动关闭')
          }
        }, function (e) {
          if (mountedRef.current) setSvcErr(cameraErrorText(e))
        })
      }

      // 未开启时：低频读状态（2s），只读；组件卸载/切走时停止
      useEffect(function () {
        mountedRef.current = true
        pullStatusOnce()
        var t = setInterval(function () {
          if (!liveRef.current) pullStatusOnce()
        }, 2000)
        return function () {
          mountedRef.current = false
          clearInterval(t)
          stopAnalysisWatch()
        }
      }, [])

      // 开启后：每 1s 拉 status + snapshot + cues；每 15s 续租；卸载/切走时停心跳与轮询，并请求 close
      useEffect(function () {
        if (!live) return
        liveRef.current = true
        var stopped = false
        var inFlight = false

        function pullFrame() {
          return fetchSnapshot(Date.now()).then(function (r) {
            if (stopped || !mountedRef.current) return
            if (r.ok) {
              var u = ''
              try { u = URL.createObjectURL(r.blob) } catch (e) { u = '' }
              if (u) {
                if (urlRef.current) { try { URL.revokeObjectURL(urlRef.current) } catch (e) { /* ignore */ } }
                urlRef.current = u
                setFrameUrl(u)
                setFrameErr('')
                setFrameAt(Date.now())
              } else {
                setFrameErr('浏览器无法创建快照预览（blob URL 失败）')
              }
              return
            }
            if (r.code === 'ERR_CAMERA_OFFLINE') {
              setSvcErr(cameraErrorText({ code: r.code, message: r.message }))
              stopLive('摄像头服务断开（ERR_CAMERA_OFFLINE），已停止轮询')
              return
            }
            clearFrame()
            if (r.code === 'ERR_CAMERA_CLOSED') {
              setFrameErr('画面暂不可用：' + cameraErrorText({ code: r.code, message: r.message }))
            } else {
              setFrameErr(cameraErrorText({ code: r.code, message: r.message }))
            }
          }, function () {
            if (!stopped && mountedRef.current) setFrameErr('拉取快照失败（网络错误）')
          })
        }

        var tickTimer = setInterval(function () {
          if (inFlight || stopped) return
          inFlight = true
          pullStatusOnce().then(function () { return pullFrame() }, function () { return null }).then(function () {
            return fetchCuesOnce()
          }).then(function () {
            inFlight = false
          }, function () { inFlight = false })
        }, POLL_MS)

        var hbTimer = setInterval(function () {
          if (stopped) return
          camLease().then(function (d) {
            if (stopped || !mountedRef.current) return
            var o = asObj(d)
            if (o.lease && typeof o.lease === 'object') {
              setStatus(function (prev) {
                var base = prev || {}
                return Object.assign({}, base, {
                  running: o.running !== undefined ? o.running : base.running,
                  camera_open: o.camera_open !== undefined ? o.camera_open : base.camera_open,
                  lease: o.lease,
                })
              })
            } else {
              camStatus().then(function (s) {
                if (!stopped && mountedRef.current) setStatus(normalizeCamStatus(s))
              }, function () { /* ignore */ })
            }
          }, function (e) {
            if (stopped) return
            var code = e && e.code
            if (code === 'ERR_CAMERA_OFFLINE' || code === 'ERR_CAMERA_CLOSED' || /lease|expired|过期/i.test(String((e && e.message) || ''))) {
              stopLive('续租失败，已停止轮询：' + cameraErrorText(e))
            } else {
              setSvcErr('续租失败：' + cameraErrorText(e))
            }
          })
        }, HEARTBEAT_MS)

        pullStatusOnce()
        pullFrame()

        return function () {
          stopped = true
          liveRef.current = false
          clearInterval(tickTimer)
          clearInterval(hbTimer)
          clearFrame()
          // 卸载/切走页签：停止心跳与轮询；仍由本面板开启时请求关闭（防泄漏）
          if (!closedByUserRef.current) {
            try { camClose().catch(function () { /* ignore */ }) } catch (e) { /* ignore */ }
          }
          closedByUserRef.current = false
        }
      }, [live])

      function doOpen() {
        if (busy) return
        setBusy('open')
        setErr('')
        setMsg('')
        setCuesData(null); setCuesErr(''); setAnalysis(null); setAnalysisTimeout(false); replayedRef.current = ''
        stopAnalysisWatch()
        camOpen().then(function (d) {
          if (d && d.ok === false) {
            throw mkErr(d.error || '开启失败', d.code || 'ERR_CAMERA_OPEN')
          }
          closedByUserRef.current = false
          setFrameErr('')
          setLive(true)
          setReplayKey(function (n) { return (n || 0) + 1 })
          setStatus(function (prev) {
            return Object.assign({}, prev || {}, { running: true, camera_open: true })
          })
          setBusy('')
          return camStatus().then(function (s) {
            if (mountedRef.current) setStatus(normalizeCamStatus(s))
          }, function () { /* ignore */ })
        }).catch(function (e) {
          setErr(cameraErrorText(e))
          setBusy('')
        })
      }

      function doClose() {
        if (busy === 'close') return
        setBusy('close')
        setErr('')
        setMsg('')
        closedByUserRef.current = true
        camClose().then(function () {
          setLive(false)
          setStatus(function (prev) {
            return Object.assign({}, prev || {}, { running: false, camera_open: false })
          })
          setReplayKey(function (n) { return (n || 0) + 1 })
          setMsg('摄像头已关闭')
          setBusy('')
          setAnalysis(null); setAnalysisTimeout(false)
          fetchCuesOnce()
          beginAnalysisWatch()
        }, function (e) {
          setErr(cameraErrorText(e))
          setLive(false)
          setBusy('')
        })
      }

      function doStashPin() {
        var cur = stashSummary(status)
        if (stashBusy || cur.latest_id === null) return
        setStashBusy('pin')
        camStashPin(cur.latest_id, true).then(function (d) {
          if (!mountedRef.current) return
          setErr('')
          var o = asObj(d)
          setMsg('已收藏最新帧（id ' + String(o.id === undefined ? cur.latest_id : o.id) + '）：自动清理与清空暂存都会保留它')
          return pullStatusOnce().then(function () { setStashBusy('') }, function () { setStashBusy('') })
        }).catch(function (e) {
          if (mountedRef.current) { setErr(cameraErrorText(e)); setStashBusy('') }
        })
      }

      function doStashClear() {
        var cur = stashSummary(status)
        if (stashBusy || cur.frames === 0) return
        setStashBusy('clear')
        camStashClear().then(function (d) {
          if (!mountedRef.current) return
          setErr('')
          var o = asObj(d)
          var rm = num(o.removed)
          setMsg('已清空暂存：移除 ' + (rm === null ? '若干' : String(rm)) + ' 张未收藏帧，收藏与录像未动')
          return pullStatusOnce().then(function () { setStashBusy('') }, function () { setStashBusy('') })
        }).catch(function (e) {
          if (mountedRef.current) { setErr(cameraErrorText(e)); setStashBusy('') }
        })
      }

      var st = status
      var active = live
      var view = st ? cameraStatusView(st) : null
      var stash = stashSummary(st)
      var buf = asObj(st && st.buffer)
      var leaseObj = asObj(st && st.lease)
      var bufFrames = num(buf.frames)
      var bufCap = num(buf.capacity)
      var ageS = st ? num(st.last_frame_age_s) : null
      var kpiCells = st ? [
        { k: '采集状态', v: st.running ? '运行中' : '未运行' },
        { k: '租约', v: leaseObj.holder ? ('剩余 ' + formatCountdown(leaseSeconds(st))) : '未持有' },
        { k: '缓冲', v: (bufFrames === null ? '—' : String(Math.floor(bufFrames))) + ' / ' + (bufCap === null ? '—' : String(Math.floor(bufCap))) },
        { k: '最近帧龄', v: ageS === null ? '—' : ageS.toFixed(2) + ' s' },
      ] : []
      var viewDetail = view ? view.filter(function (row) { return ['采集运行', '租约', '缓冲', '最近帧龄'].indexOf(row.label) < 0 }) : null
      var stashBytesText = stash.bytes === null ? '— B' : formatBytes(stash.bytes)
      var stashCounts = (stash.capacity === null ? String(stash.frames) + ' 张' : (stash.frames + ' / ' + stash.capacity + ' 张')) + ' · ' + stashBytesText + ' · 收藏 ' + stash.pinned + ' 张'
      var capPct = (stash.capacity && stash.capacity > 0) ? Math.max(0, Math.min(100, (stash.frames / stash.capacity) * 100)) : 0

      return h('div', { className: 'priv-tab', 'data-priv-tab': 'live' }, [
        h('section', { key: 'top', className: 'priv-card priv-live-head' }, [
          h('div', { key: 'head', className: 'priv-cardhead' }, [
            h('h2', { key: 't', className: 'priv-h2' }, [h(LockIcon, { key: 'lk', size: 12 }), '实时观听窗 · 本机摄像头']),
            h('div', { key: 'btns', className: 'priv-live-btns' }, [
              !active
                ? h('button', {
                  key: 'open', className: 'priv-btn priv-btn-primary',
                  disabled: busy === 'open' || busy === 'close',
                  onClick: doOpen,
                }, busy === 'open' ? '开启中…' : '开启摄像头（仅本面板）')
                : h('button', {
                  key: 'close', className: 'priv-btn',
                  disabled: busy === 'close',
                  onClick: doClose,
                }, busy === 'close' ? '关闭中…' : '关闭摄像头'),
            ]),
          ]),
          h('div', { key: 'hint', className: 'priv-hint' }, '默认关闭。只有本面板的按钮能开启摄像头；没有任何 Agent 工具可以开启摄像头。心跳 15s，45s 未续租自动关闭。开启后自动分段录像（带默认麦克风音轨），滚动保留最近 60 分钟。'),
          err ? h('div', { key: 'err', className: 'priv-err priv-alert', role: 'alert' }, err) : null,
          msg ? h('div', { key: 'msg', className: 'priv-okbox priv-alert', role: 'status' }, msg) : null,
          (svcErr && !active) ? h('div', { key: 'svc', className: 'priv-err' }, [svcErr, ' ', h('button', { key: 'retry', className: 'priv-btn priv-btn-sm', onClick: function () { pullStatusOnce() } }, '重试')]) : null,
        ]),
        h('div', { key: 'grid', className: 'priv-live-grid' }, [
          h('section', { key: 'left', className: 'priv-card priv-stage' }, active ? [
            frameUrl
              ? h('img', { key: 'img', className: 'priv-frame', src: frameUrl, alt: '摄像头实时画面', 'data-priv-frame': 'true' })
              : h('div', { key: 'wait', className: 'priv-stage-empty' }, busy === 'open' ? '开启中…' : '等待第一帧…'),
            frameErr ? h('div', { key: 'ferr', className: 'priv-warn-text' }, frameErr) : null,
            h('div', { key: 'fmeta', className: 'priv-muted priv-num' }, frameAt ? '已收到画面 · ' + new Date(frameAt).toLocaleTimeString() : '尚未收到画面'),
          ] : [
            h('div', { key: 'glass', className: 'priv-glass' }, [
              h('div', { key: 'lock', className: 'priv-glass-lock' }, h(LockIcon, { size: 34 })),
              h('div', { key: 't', className: 'priv-glass-title' }, '摄像头默认关闭'),
              h('div', { key: 'd', className: 'priv-glass-desc' }, '开不开由你亲手点。没有画面就如实显示「未开启」，不假装有画面。'),
            ]),
          ]),
          h('section', { key: 'right', className: 'priv-card priv-status' }, [
            h('h2', { key: 't', className: 'priv-h2' }, '当前状态'),
            view
              ? h('div', { key: 'kpis', className: 'priv-kpi-grid' }, kpiCells.map(function (c, i) {
                return h('div', { key: 'k' + i, className: 'priv-kpi' }, [
                  h('span', { key: 'l', className: 'priv-kpi-label' }, c.k),
                  h('span', { key: 'v', className: 'priv-kpi-value priv-num' }, c.v),
                ])
              }))
              : h('div', { key: 'none', className: 'priv-empty' }, svcErr ? '摄像头服务未启动（ERR_CAMERA_OFFLINE）' : '读取状态中…'),
            viewDetail
              ? h('details', { key: 'more', className: 'priv-details priv-status-more' }, [
                h('summary', { key: 's' }, '设备与连接详情'),
                h('div', { key: 'body', className: 'priv-details-body priv-kv' }, viewDetail.map(function (row, i) {
                  return h('div', { key: 'r' + i, className: 'priv-kvrow' }, [
                    h('span', { key: 'l', className: 'priv-k' }, row.label),
                    h('span', { key: 'v', className: 'priv-v priv-num' }, row.value),
                  ])
                })),
              ])
              : null,
            h('div', { key: 'leasehint', className: 'priv-hint' }, '快照约每秒刷新一次。'),
          ]),
        ]),
        h(LiveCuesPanel, { key: 'cues', data: cuesData, active: active, err: cuesErr, analysis: analysis, analysisTimedOut: analysisTimeout }),
        h('section', { key: 'stash', className: 'priv-card priv-stash' }, [
          h('div', { key: 'left', className: 'priv-stash-left' }, [
            h('h2', { key: 'k', className: 'priv-h2' }, '双闸清理'),
            h('div', { key: 'counts', className: 'priv-stash-counts priv-num', 'data-priv-stash-counts': 'true' }, stashCounts),
            h('div', { key: 'bar', className: 'priv-capbar', title: '暂存容量占用', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': stash.capacity === null ? undefined : stash.capacity, 'aria-valuenow': stash.frames }, [
              h('span', { key: 'fill', className: 'priv-capbar-fill', style: { width: capPct.toFixed(1) + '%' } }),
            ]),
            h('div', { key: 't', className: 'priv-hint' }, '自动清理未收藏帧（时间闸 + 数量闸）· 收藏固定不删'),
          ]),
          h('div', { key: 'right', className: 'priv-stash-right' }, [
            h('div', { key: 'acts', className: 'priv-stash-acts' }, [
              h('button', {
                key: 'pin', className: 'priv-btn priv-btn-sm',
                disabled: !!stashBusy || stash.latest_id === null,
                onClick: doStashPin,
                title: stash.latest_id === null ? '暂存里暂时没有帧' : '收藏最新帧（id ' + stash.latest_id + '）：自动清理与清空暂存都不删它',
              }, stashBusy === 'pin' ? '收藏中…' : '收藏最新帧'),
              h('button', {
                key: 'clear', className: 'priv-btn priv-btn-sm priv-btn-danger',
                disabled: !!stashBusy || stash.frames === 0,
                onClick: doStashClear,
                title: '只清未收藏的暂存帧，不碰录像与收藏',
              }, stashBusy === 'clear' ? '清理中…' : '清空暂存（保留收藏）'),
            ]),
            h('details', { key: 'help', className: 'priv-details' }, [
              h('summary', { key: 's', className: 'priv-help', title: '暂存说明与数据流' }, [h('span', { key: 'b', className: 'priv-help-badge' }, '?'), ' 说明']),
              h('div', { key: 'hb', className: 'priv-details-body priv-hint' }, [
                stash.text + '。暂存是内存环形缓冲；未收藏帧在时间闸（默认 24h）或数量闸（默认 100 张）触发时自动删最旧的（可配）；收藏帧固定不删。单独清空暂存只删未收藏帧，不碰录像和收藏。',
                h('div', { key: 'net', className: 'priv-hint' }, '数据只在本机：Host 同源代理补 X-Cam-Token 转发到 127.0.0.1:18780；浏览器不接触 token，也不直连摄像头服务。切走页签或组件卸载时停止心跳与轮询并请求关闭。'),
              ]),
            ]),
          ]),
        ]),
        h(ReplayPanel, { key: 'replay', refreshKey: replayKey }),
      ])
    }

    function normalizeCamStatus(d) {
      var o = asObj(d)
      return {
        ok: o.ok !== false,
        running: o.running === true,
        camera_open: o.camera_open === true,
        device: o.device === undefined ? null : o.device,
        simulated: o.simulated === true,
        since: o.since === undefined ? null : o.since,
        fps: num(o.fps),
        resolution: o.resolution === undefined ? null : o.resolution,
        frames: num(o.frames),
        last_frame_age_s: num(o.last_frame_age_s),
        lease: asObj(o.lease),
        buffer: asObj(o.buffer),
        warnings: asArray(o.warnings),
        last_error: o.last_error === undefined ? null : o.last_error,
      }
    }

    // =======================================================================
    // 面板主体 + 错误边界（局部失败不拖垮别的面板）
    // =======================================================================

    // 公开面板 tab 的内容：正常流块（不写死 100vh、不自己 overflow），滚动交给公开 .sense-root。
    function PrivateFacesPage() {
      return h('div', { className: 'priv-root', 'data-sense-private-root': 'true', 'data-priv-page': 'faces' }, [
        h('style', { key: 'css' }, CSS),
        h(FacesTab, { key: 'faces' }),
      ])
    }

    function PrivateLivePage() {
      var rootRef = useRef(null)
      var visS = useState(true); var visible = visS[0], setVisible = visS[1]

      // 公开面板把扩展页常驻挂载、用 display:none 切换（`.sense-ext-page` 的 style.display）。
      // 为了让「切走页签 = 卸载」的原清理语义成立（停心跳/轮询并 close），这里观察根节点是否
      // 真的在布局中：祖先 display:none → getClientRects() 为空 → 不渲染 LiveTab（等同卸载）；
      // 重新可见 → 重新挂载。无 DOM / 无 MutationObserver 时退回常驻（visible 保持 true）。
      useEffect(function () {
        var el = rootRef.current
        if (!el || typeof document === 'undefined' || !document.body || typeof el.getClientRects !== 'function') return
        var MO = (typeof MutationObserver === 'function') ? MutationObserver : null
        if (!MO) { setVisible(true); return }
        var sync = function () { setVisible(el.getClientRects().length > 0) }
        sync()
        var mo = new MO(sync)
        try {
          var node = el
          while (node && node !== document.documentElement) {
            mo.observe(node, { attributes: true, attributeFilter: ['style', 'class'] })
            node = node.parentElement
          }
          mo.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] })
        } catch (e) { return }
        return function () { try { mo.disconnect() } catch (e) { /* ignore */ } }
      }, [])

      return h('div', { className: 'priv-root', 'data-sense-private-root': 'true', 'data-priv-page': 'live', ref: rootRef }, [
        h('style', { key: 'css' }, CSS),
        visible ? h(LiveTab, { key: 'live' }) : null,
      ])
    }

    class PrivErrorBoundary extends ReactComp {
      constructor(props) {
        super(props)
        this.state = { failed: false, message: '' }
      }
      static getDerivedStateFromError(e) {
        return { failed: true, message: String((e && e.message) || e) }
      }
      componentDidCatch() { /* 不把错误细节外发；只在面板内降级 */ }
      render() {
        if (this.state.failed) {
          return h('div', { className: 'priv-root', 'data-sense-private-root': 'true' }, [
            h('style', { key: 'css' }, CSS),
            h('div', { className: 'priv-card priv-err', role: 'alert' }, '私有面板加载失败：' + this.state.message + '。其他面板不受影响，刷新后可重试。'),
          ])
        }
        return this.props.children
      }
    }

    // =======================================================================
    // 公开扩展注入（window.__OUR_SENSE_EXT__）
    // =======================================================================

    // 两个 tab 的 render 都用本 factory 的 h（require('react').createElement）生成元素；
    // 公开 client 只把返回的元素插进树里。
    function renderFacesTab() { return h(PrivErrorBoundary, null, h(PrivateFacesPage, null)) }
    function renderLiveTab() { return h(PrivErrorBoundary, null, h(PrivateLivePage, null)) }

    /**
     * 等公开 client 的登记表就绪后注册两个 tab。
     * 就绪判断：win.__OUR_SENSE_EXT__ 存在且 registerTab 是函数。
     * 等待：监听 'our-sense:ext-ready' 事件 + 每 250ms 轮询，15s 后安静放弃（不抛错、不注册自己的侧栏）。
     * 返回清理函数（DSH effect 收集）。
     * opts.{ setInterval, clearInterval, pollMs, maxMs, onRegistered } 仅供离线测试注入。
     */
    function setupExtTabs(win, opts) {
      opts = opts || {}
      var pollMs = (typeof opts.pollMs === 'number' && opts.pollMs > 0) ? opts.pollMs : EXT_POLL_MS
      var maxMs = (typeof opts.maxMs === 'number' && opts.maxMs > 0) ? opts.maxMs : EXT_WAIT_MS
      var setT = typeof opts.setInterval === 'function' ? opts.setInterval : (typeof setInterval === 'function' ? setInterval : null)
      var clearT = typeof opts.clearInterval === 'function' ? opts.clearInterval : (typeof clearInterval === 'function' ? clearInterval : null)
      var startedAt = Date.now()
      var timer = null
      var listener = null
      var done = false

      function cleanup() {
        if (done) return
        done = true
        if (timer !== null && clearT) { try { clearT(timer) } catch (e) { /* ignore */ } timer = null }
        if (listener && win && typeof win.removeEventListener === 'function') {
          try { win.removeEventListener(EXT_READY_EVENT, listener) } catch (e) { /* ignore */ }
        }
        listener = null
      }

      function attempt() {
        if (done) return true
        if (!win) return false
        var ext = win[EXT_GLOBAL]
        if (!ext || typeof ext.registerTab !== 'function') return false
        var registered = 0
        for (var i = 0; i < TABS.length; i++) {
          var def = TABS[i]
          try {
            if (ext.registerTab({
              id: def.id, label: def.label, order: def.order,
              tone: def.tone, footerText: def.footerText,
              render: def.key === 'faces' ? renderFacesTab : renderLiveTab,
            }) === true) registered += 1
          } catch (e) { /* 单个 tab 注册失败不影响另一个 */ }
        }
        if (typeof opts.onRegistered === 'function') {
          try { opts.onRegistered(registered) } catch (e) { /* ignore */ }
        }
        cleanup()
        return true
      }

      if (!win) { cleanup(); return function () {} }
      if (attempt()) return function () {}

      if (typeof win.addEventListener === 'function') {
        listener = function () { attempt() }
        try { win.addEventListener(EXT_READY_EVENT, listener) } catch (e) { listener = null }
      }
      if (setT) {
        timer = setT(function () {
          if (attempt()) return
          if (Date.now() - startedAt >= maxMs) cleanup()
        }, pollMs)
        if (timer && typeof timer.unref === 'function') timer.unref()
      }
      return cleanup
    }

    // =======================================================================
    // apply
    // =======================================================================

    function apply(ctx) {
      ctx.effect(function () {
        var win = (typeof window !== 'undefined') ? window : null
        return setupExtTabs(win)
      }, 'our-sense-private:ext-tabs')
    }

    return {
      inject: [],
      apply: apply,
      // 离线测试钩子（DSH 只读取 inject / apply）
      __test: {
        EXT_GLOBAL: EXT_GLOBAL, EXT_READY_EVENT: EXT_READY_EVENT,
        EXT_WAIT_MS: EXT_WAIT_MS, EXT_POLL_MS: EXT_POLL_MS,
        BASE: BASE, PRIVATE_COLOR: PRIVATE_COLOR,
        TABS: TABS, HEARTBEAT_MS: HEARTBEAT_MS, LEASE_EXPIRE_MS: LEASE_EXPIRE_MS, POLL_MS: POLL_MS,
        CAMERA_DEFAULT_OPEN: CAMERA_DEFAULT_OPEN, CAMERA_HOLDER: CAMERA_HOLDER, CSS: CSS,
        api: api, camStatus: camStatus, camOpen: camOpen, camLease: camLease, camClose: camClose, camPanic: camPanic,
        camStash: camStash, camStashClear: camStashClear, camStashPin: camStashPin,
        camSnapshotUrl: camSnapshotUrl, fetchSnapshot: fetchSnapshot,
        cameraErrorText: cameraErrorText, leaseSeconds: leaseSeconds, leaseText: leaseText, formatCountdown: formatCountdown,
        normalizeFaces: normalizeFaces, fmtScore: fmtScore, stateLabel: stateLabel, stateClass: stateClass,
        cueLabel: cueLabel, enrollFailureText: enrollFailureText, addResultText: addResultText,
        formatResolution: formatResolution, cameraStatusView: cameraStatusView, normalizeCamStatus: normalizeCamStatus,
        stashSummary: stashSummary, formatStashTtl: formatStashTtl,
        PUBLIC_SENSE_BASE: PUBLIC_SENSE_BASE,
        formatBytes: formatBytes, formatDurationS: formatDurationS,
        normalizeRecordings: normalizeRecordings, buildProbeBody: buildProbeBody, probeArtifactUrl: probeArtifactUrl,
        probeSummaryText: probeSummaryText, probeProjectionUrl: probeProjectionUrl,
        camRecordings: camRecordings, camRecordingDelete: camRecordingDelete, runMicroProbe: runMicroProbe,
        camCues: camCues, cuesView: cuesView, analysisView: analysisView, identityLabel: identityLabel,
        cueEventText: cueEventText, audioEventLabel: audioEventLabel, EXPRESSION_TAG: EXPRESSION_TAG,
        LiveCuesPanel: LiveCuesPanel, ANALYSIS_POLL_MS: ANALYSIS_POLL_MS, ANALYSIS_MAX_MS: ANALYSIS_MAX_MS,
        ReplayPanel: ReplayPanel, ProbeResultView: ProbeResultView,
        errText: errText, shortError: shortError,
        FacesTab: FacesTab, LiveTab: LiveTab, PrivateFacesPage: PrivateFacesPage, PrivateLivePage: PrivateLivePage,
        PrivErrorBoundary: PrivErrorBoundary, setupExtTabs: setupExtTabs,
        renderFacesTab: renderFacesTab, renderLiveTab: renderLiveTab,
      },
    }
  },
})
