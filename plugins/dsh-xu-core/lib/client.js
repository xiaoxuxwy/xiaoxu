// dsh-xu-core — merged Xu-Core panel. Hand-written lazy-CJS bundle in the
// exact protocol the DSH web client expects: window.__ModuleLoader__.load + require("react").
// Four original panels are embedded and rendered as five tabs in one shell:
//   总览 / 大脑 / 自唤醒 / 体检 / 护甲.
// Left sidebar: ONE entry (id 'xu-core', label Xu-Core); main slot: key 'xu-core'.
window.__ModuleLoader__.load({
  id: 'dsh-xu-core',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    // ---- embedded original client factories ----
    const __xuCerebrum = (function (require) {

    var module = { exports: {} }
    var exports = module.exports
    var react = require('react')
    var useState = react.useState
    var useEffect = react.useEffect
    var useRef = react.useRef
    var createElement = react.createElement

    var PORTS = Array.from({ length: 10 }, function (_, i) { return 18734 + i })
    var XU_API_TIMEOUT_MS = 4000
    var __xuPorts = function () { return Array.isArray(window.__XU_CEREBRUM_PORTS__) ? window.__XU_CEREBRUM_PORTS__ : [] }
    // D33: host 默认回环；需要时可通过 window.__XU_CEREBRUM_HOST__ 覆写。
    var __xuApiHost = function () {
      try { if (window.__XU_CEREBRUM_HOST__) return String(window.__XU_CEREBRUM_HOST__) } catch (err) {}
      return '127.0.0.1'
    }
    var __xuApiBase = function (port) { return 'http://' + __xuApiHost() + ':' + port }
    var __xuPortsPromise = null
    // P0-05: 只缓存非空成功结果；失败/空数组/超时都把槽位清回 null，下次调用（或 force=true）重拉。
    // 请求带 AbortController 超时，且永不 reject（失败 resolve []），调用方不会卡死。
    var __xuEnsurePorts = function (force) {
      if (force) __xuPortsPromise = null
      if (!__xuPortsPromise) {
        var ctl = typeof AbortController === 'function' ? new AbortController() : null
        var timer = ctl ? setTimeout(function () { try { ctl.abort() } catch (err) {} }, XU_API_TIMEOUT_MS) : null
        var clearTimer = function () { if (timer) { clearTimeout(timer); timer = null } }
        var opts = { credentials: 'same-origin' }
        if (ctl) opts.signal = ctl.signal
        var raw = null
        try {
          raw = fetch('/api/xu-core/config', opts)
        } catch (err) {
          clearTimer()
          window.__XU_CEREBRUM_PORTS__ = []
          return Promise.resolve([])
        }
        var p = raw
          .then(function (r) { if (!r.ok) throw new Error('config HTTP ' + r.status); return r.json() })
          .then(function (j) {
            return j && Array.isArray(j.cerebrumApiPorts)
              ? j.cerebrumApiPorts.map(Number).filter(function (n) { return Number.isInteger(n) && n > 0 && n < 65536 })
              : []
          })
          .then(function (list) { window.__XU_CEREBRUM_PORTS__ = list; return list })
          .catch(function () { window.__XU_CEREBRUM_PORTS__ = []; return [] })
          .then(function (list) {
            clearTimer()
            if (!list.length && __xuPortsPromise === p) __xuPortsPromise = null
            return list
          })
        __xuPortsPromise = p
      }
      return __xuPortsPromise
    }
    var activePort = 0
    var POLL_MS = 5000

    // Probe the standard port first; if another app owns it, walk the range.
    // Optional shared secret: set `config.api.token` and `localStorage['cerebrum.token']`.
    // D32/D33: 从上次成功的 activePort 起环形走完所有端口——非 2xx 也换下一个口，
    // 走完一圈回到前置端口重探（不回探的旧逻辑会让换端口的服务永久失联）；每个请求带超时。
    var get = function (path, force) {
      return __xuEnsurePorts(force).then(function () {
        var token = null
        try {
          token = localStorage.getItem('cerebrum.token')
        } catch (err) {}
        var ports = __xuPorts()
        if (!ports.length) return null
        var start = Math.min(Math.max(0, activePort), ports.length - 1)
        var attempt = function (offset) {
          var index = (start + offset) % ports.length
          var ctl = typeof AbortController === 'function' ? new AbortController() : null
          var timer = ctl ? setTimeout(function () { try { ctl.abort() } catch (err) {} }, XU_API_TIMEOUT_MS) : null
          var clearTimer = function () { if (timer) { clearTimeout(timer); timer = null } }
          var init = {}
          if (token) init.headers = { 'x-cerebrum-token': token }
          if (ctl) init.signal = ctl.signal
          var req = null
          try {
            req = fetch(__xuApiBase(ports[index]) + path, init)
          } catch (err) {
            req = Promise.reject(err)
          }
          return req
            .then(function (r) {
              if (!r.ok) return null
              return r.json().catch(function () { return null }).then(function (j) {
                if (j != null) activePort = index
                return j
              })
            })
            .catch(function () { return null })
            .then(function (data) {
              clearTimer()
              if (data != null) return data
              return offset + 1 < ports.length ? attempt(offset + 1) : null
            })
        }
        return attempt(0)
      })
    }

    // 样式对齐 dsh-wake / dsh-botwatch：全部走主题 token（--dsw-alias-*）。
    // 以前这里写死 var(--dsw-alias-bg-layer-1) / var(--dsw-alias-label-secondary) 这类颜色，切浅色主题就会有一半字看不见。
    var S = {
      wrap: { padding: '24px 32px', overflowY: 'auto', overflowX: 'hidden', height: '100%', color: 'var(--dsw-alias-label-primary)', fontSize: 13, fontVariantNumeric: 'tabular-nums' },
      // 2026-12-13 设计重置（emil 规范）：层级靠留白和字重，不靠边框——
      // 卡片改成「分组标题 + 细分隔线 + 16px 留白」，标题用小号大写字母。
      h1: { fontSize: 11, fontWeight: 600, margin: '0 0 8px', letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--dsw-alias-label-secondary)' },
      sub: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11, margin: '0 0 12px' },
      card: {
        border: 'none',
        borderTop: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 0,
        padding: '16px 0',
        marginBottom: 0,
        background: 'transparent',
        minWidth: 0,
        wordBreak: 'break-word',
      },
      row: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      label: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 },
    }

    var BAR_BLOCKS = 6
    var bar = function (label, value) {
      var v = Math.max(0, Math.min(1, Number(value) || 0))
      var filled = Math.round(v * BAR_BLOCKS)
      return createElement(
        'span',
        { style: { marginLeft: label ? '8px' : '0', whiteSpace: 'nowrap' } },
        label ? createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, label + ' ') : null,
        createElement('span', { style: { color: 'var(--dsw-alias-brand-primary)', letterSpacing: '1px' } },
          '█'.repeat(filled) + '░'.repeat(BAR_BLOCKS - filled) + ' ' + (v * 100).toFixed(0) + '%'),
      )
    }

        var row=function(label,children,hint,stacked){return stacked?createElement('div',{style:{padding:'5px 0'}},createElement('div',{style:{color:'var(--dsw-alias-label-secondary)',fontSize:'11px',marginBottom:'2px',cursor:hint?'help':'default'},title:hint||''},label),createElement('div',{style:{paddingLeft:'2px',wordBreak:'break-word'}},children)):createElement('div',{style:{display:'flex',justifyContent:'space-between',alignItems:'flex-start',gap:'10px',padding:'3px 0'}},createElement('span',{style:{color:'var(--dsw-alias-label-secondary)',flexShrink:0,cursor:hint?'help':'default'},title:hint||''},label),createElement('span',{style:{textAlign:'right',minWidth:0}},children))}

    // Phase 2 UI: 5px rounded thin bar (replaces block glyphs). opts.tick draws a danger tick (5-HT 0.45).
    bar = function (label, value, opts) {
      var v = Math.max(0, Math.min(1, Number(value) || 0))
      var tick = opts && typeof opts.tick === 'number' ? opts.tick : null
      var danger = tick != null && v <= tick + 0.12
      var fill = danger ? '#f0a08a' : '#64b5c9'
      return createElement(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: label ? '10px' : '0', whiteSpace: 'nowrap', verticalAlign: 'middle' } },
        label ? createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11 } }, label) : null,
        createElement('span', { style: { position: 'relative', display: 'inline-block', width: 110, height: 5, borderRadius: 999, background: 'rgba(148,163,184,.22)', overflow: 'hidden', verticalAlign: 'middle' } },
          createElement('span', { style: { position: 'absolute', left: 0, top: 0, bottom: 0, width: (v * 100).toFixed(1) + '%', borderRadius: 999, background: fill, opacity: danger ? 0.95 : 0.82 } }),
          tick != null ? createElement('span', { title: '红线 ' + tick.toFixed(2), style: { position: 'absolute', top: 0, bottom: 0, left: (tick * 100).toFixed(1) + '%', width: 2, marginLeft: -1, background: '#f87171', opacity: 0.85 } }) : null,
        ),
        createElement('span', { style: { color: danger ? '#f0a08a' : 'var(--dsw-alias-label-secondary)', fontSize: 11, fontVariantNumeric: 'tabular-nums', minWidth: 30, textAlign: 'right' } }, (v * 100).toFixed(0) + '%'),
      )
    }

    // 2026-12-12：情绪日志视图用的小工具。
    // localDayStr 走本机时区（北京）——turn-v.log 的 ts 是 UTC，按本地日期归日才跟人看到的一致。
    var localDayStr = function (d) {
      var x = d || new Date()
      return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0')
    }
    var hhmm = function (at) {
      var d = new Date(Number(at) || 0)
      return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
    }
    // 三色小条：DA 琥珀 / 5-HT 钢蓝 / NE 砖红——用来在一行里分辨三条调质的高低，不抢主题色。
    var miniBar = function (value, color, hint) {
      var v = Math.max(0, Math.min(1, Number(value) || 0))
      return createElement(
        'span',
        { title: (hint || '') + '=' + v.toFixed(2), style: { display: 'inline-block', width: 34, height: 5, borderRadius: 3, background: 'var(--dsw-alias-border-l2)', verticalAlign: 'middle', overflow: 'hidden' } },
        createElement('span', { style: { display: 'block', width: Math.round(v * 100) + '%', height: '100%', background: color } }),
      )
    }

    var PAD_HINT = 'PAD 三维情绪：P 愉悦（效价）· A 唤醒（激活度）· D 支配（可控感）。都由评价产生，也影响记忆与判断。'
    var DA_HINT = 'DA 多巴胺（奖赏/动机）· 5-HT 血清素（稳定/耐心）。成功、夸奖会抬 DA；冲突、挫败会抬 NE。'
    var NE_HINT = 'NE 去甲肾上腺素（警觉/压力）· ACh 乙酰胆碱（学习率/注意）· OT 催产素（联结/靠近）· END 内啡肽（疼后舒缓，只影响心境回弹）。数值是相对基线 0..1 的激活水平。'

    function BrainChip(props) {
      var sessionId = props.sessionId
      var [state, setState] = useState(null)
      var isPage = props.variant === 'page'
      // 一律横排（标签左、值右）——竖排看起来像菜单列表
      var r = function (label, children, hint) { return row(label, children, hint, false) }
      var [open, setOpen] = useState(isPage)
      var [pinned, setPinned] = useState(false)
      var [pos, setPos] = useState(function () {
        try {
          var raw = localStorage.getItem('cerebrum.pos')
          return raw ? JSON.parse(raw) : null
        } catch (err) {
          return null
        }
      })
      var [uiEnabled, setUiEnabled] = useState(true)
      var [hidden, setHidden] = useState(function () {
        try {
          return localStorage.getItem('cerebrum.hidden') === '1'
        } catch (err) {
          return false
        }
      })
      var [miniPos, setMiniPos] = useState(function () {
        try {
          var raw = localStorage.getItem('cerebrum.miniPos')
          return raw ? JSON.parse(raw) : null
        } catch (err) {
          return null
        }
      })
      var [moodRows, setMoodRows] = useState([])
      var [nebula, setNebula] = useState(null)
      // 2026-12-12：整页多一个「情绪日志」视图；它自己拉轮记录和日趋势，切走就停。
      var [view, setView] = useState('dashboard')
      var [rounds, setRounds] = useState([])
      var [daily, setDaily] = useState([])
      var [health, setHealth] = useState(null)
      var [decisions, setDecisions] = useState([])
      var [rpeRows, setRpeRows] = useState([])
      var [refreshing, setRefreshing] = useState(false)
      var [searchQ, setSearchQ] = useState('')
      var [searchRows, setSearchRows] = useState([])
      var [searching, setSearching] = useState(false)
      var panelRef = useRef(null)
      var dragRef = useRef(null)
      var dragCleanupRef = useRef(null)
      var aliveRef = useRef(true)
      var searchSeqRef = useRef(0)

      // D39/D37: 卸载时摘掉进行中的拖拽 window 监听器，并标记已卸载（晚到的响应不再 setState）。
      useEffect(function () {
        aliveRef.current = true
        return function () {
          aliveRef.current = false
          if (dragCleanupRef.current) {
            try { dragCleanupRef.current() } catch (err) {}
            dragCleanupRef.current = null
          }
        }
      }, [])

      useEffect(function () {
        var alive = true
        // The host decides whether users opted out of the whole chip.
        get('/ui').then(function (data) {
          if (data) {
            if (!alive) return
            if (data.enabled === false) setUiEnabled(false)
          }
        })
        // 每小时情绪快照（memory\logs\mood-hourly.jsonl，刻意不进检索范围）
        get('/mood').then(function (data) {
          if (!alive) return
          if (data && Array.isArray(data.rows)) setMoodRows(data.rows)
        })
        // 星云（host 读 memory\docs\nebula-*.html 或 我的星云-*.html 解析出来）
        get('/nebula').then(function (data) {
          if (!alive) return
          if (data && data.ok) setNebula({ nodes: data.nodes, links: data.links, file: data.file })
        })
        // 2026-12-12：今日健康度（日记 / 交接单 / 快照 / 备份），给面板最上面那张卡。
        get('/health').then(function (data) {
          if (!alive) return
          if (data) setHealth(data)
        })

        var tick = function () {
          var qs = sessionId ? '?session=' + encodeURIComponent(sessionId) : ''
          get('/state' + qs).then(function (data) {
            if (alive && data) setState(data)
          })
          // 2026-12-12：最近拍板 / RPE 账本（面板两张卡，每 5 秒随状态一起刷新；各看最近 30 条，框内滚动）
          get('/decisions?n=30').then(function (data) {
            if (alive && data && Array.isArray(data.rows)) setDecisions(data.rows)
          })
          get('/rpe?n=30').then(function (data) {
            if (alive && data && Array.isArray(data.rows)) setRpeRows(data.rows)
          })
        }
        tick()
        var timer = setInterval(tick, POLL_MS)
        return function () {
          alive = false
          clearInterval(timer)
        }
      }, [sessionId])

      // 2026-12-12：情绪日志视图激活时才拉数据——切回仪表盘就清掉定时器，不留后台轮询。
      // 15 秒一次（比 /state 的 5 秒松一档）：轮记录一天才几十行，没必要更勤。
      useEffect(function () {
        if (!isPage || view !== 'log') return undefined
        var alive = true
        var load = function () {
          get('/emotion/rounds?day=' + localDayStr() + '&limit=60').then(function (data) {
            if (alive && data && Array.isArray(data.rows)) setRounds(data.rows)
          })
          get('/emotion/daily?days=14').then(function (data) {
            if (alive && data && Array.isArray(data.days)) setDaily(data.days)
          })
        }
        load()
        var timer = setInterval(load, 15000)
        return function () {
          alive = false
          clearInterval(timer)
        }
      }, [isPage, view])

      var hideChip = function () {
        setHidden(true)
        try {
          localStorage.setItem('cerebrum.hidden', '1')
        } catch (err) {}
      }

      var restoreChip = function () {
        setHidden(false)
        try {
          localStorage.removeItem('cerebrum.hidden')
        } catch (err) {}
      }

      var startMiniDrag = function (event) {
        var rect = event.currentTarget.getBoundingClientRect()
        var start = { mx: event.clientX, my: event.clientY, x: rect.left, y: rect.top, moved: 0 }
        var latest = null
        var cleanup = function () {
          window.removeEventListener('mousemove', move)
          window.removeEventListener('mouseup', up)
          if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null
        }
        var move = function (ev) {
          var dx = ev.clientX - start.mx
          var dy = ev.clientY - start.my
          start.moved = Math.max(start.moved, Math.abs(dx) + Math.abs(dy))
          latest = {
            x: Math.max(4, Math.min(window.innerWidth - 30, start.x + dx)),
            y: Math.max(4, Math.min(window.innerHeight - 30, start.y + dy)),
          }
          setMiniPos(latest)
        }
        var up = function () {
          cleanup()
          if (latest) {
            try {
              localStorage.setItem('cerebrum.miniPos', JSON.stringify(latest))
            } catch (err) {}
          }
          if (start.moved < 4) restoreChip()
        }
        if (dragCleanupRef.current) { try { dragCleanupRef.current() } catch (err) {} }
        dragCleanupRef.current = cleanup
        window.addEventListener('mousemove', move)
        window.addEventListener('mouseup', up)
        event.preventDefault()
      }

      if (!uiEnabled) return null
      if (hidden) {
        var miniStyle = {
          position: 'fixed',
          zIndex: 1001,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '24px',
          height: '24px',
          borderRadius: '999px',
          background: 'rgba(16,26,40,.85)',
          border: '1px solid var(--dsw-alias-border-l2)',
          cursor: 'grab',
          fontSize: '13px',
          userSelect: 'none',
          opacity: 0.75,
          boxShadow: '0 2px 10px rgba(0,0,0,.35)',
        }
        if (miniPos) {
          miniStyle.left = miniPos.x + 'px'
          miniStyle.top = miniPos.y + 'px'
        } else {
          miniStyle.right = '16px'
          // 2026-11-12：原 96px 和生图插件按钮完美重合（他拖动也拖不动），上移到 170px。
          miniStyle.bottom = '170px'
        }
        return createElement('span', {
          style: miniStyle,
          title: '拖动可移动；单击恢复状态芯片（config.ui.enabled=false 可彻底关闭）',
          onMouseDown: startMiniDrag,
        }, createElement(SideIcon, { size: 16 }))
      }

      var chipStyle = {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        padding: '3px 10px',
        borderRadius: '999px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        cursor: 'pointer',
        userSelect: 'none',
        width: 'fit-content',
        maxWidth: '100%',
        margin: '0 auto',
      }

      if (!state) {
        if (isPage) {
          var probedPorts = __xuPorts()
          var retryConnect = function () {
            var qs = sessionId ? '?session=' + encodeURIComponent(sessionId) : ''
            // P0-05: 「重新连接」强制重拉 config（force=true），不再复用失败缓存
            get('/state' + qs, true).then(function (data) {
              if (data) setState(data)
            })
          }
          return createElement('div', { style: Object.assign({}, S.wrap, { padding: '0' }) },
            createElement('div', { style: S.card },
              createElement('div', { style: S.h1 }, '大脑连接状态'),
              createElement('div', { style: { fontSize: 15, fontWeight: 600, marginBottom: 6, color: 'var(--dsw-alias-label-primary)' } }, '尚未连接到大脑服务（Cerebrum API）'),
              createElement('div', { style: S.sub },
                '当前正在本地回环端口探测 /state，尚未收到有效响应（首次启动、宿主未开启或端口未就绪时属正常情况）。'),
              createElement('div', { style: { fontSize: 12, lineHeight: 1.8, color: 'var(--dsw-alias-label-secondary)', marginBottom: 12 } },
                createElement('div', null, '1. 已配置探测端口：' + (probedPorts.length ? probedPorts.join(', ') : '暂无（请确认宿主 webServer 的 /api/xu-core/config 已就绪）')),
                createElement('div', null, '2. 请确认环境变量 XU_CORE_HOME 指向工作区目录，且 $DSH_HOME/cerebrum/config.json 中的 api.port 配置正常。'),
                createElement('div', null, '3. 可在包目录执行只读体检命令排查：node scripts/doctor.mjs --home <数据根> --dsh-home <DSH_HOME> --allow-empty'),
              ),
              createElement('button', {
                type: 'button',
                onClick: retryConnect,
                style: { cursor: 'pointer', fontSize: 12, padding: '5px 14px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)' },
              }, '重新连接'),
            ),
          )
        }
        return createElement('div', { style: chipStyle, title: 'cerebrum 未连接（宿主未启动或端口被占用）' }, createElement(SideIcon, { size: 14 }), ' 未连接')
      }

      var affect = state.affect || {}
      var memory = state.memory || {}
      var neuroChip = state.neuromods || {}
      var nv = function (v, d) {
        return Number(typeof v === 'number' ? v : d).toFixed(2).replace(/^0/, '')
      }
      var chip = createElement(
        'div',
        { style: chipStyle, onClick: function () { setOpen(!open) }, title: '点击展开大脑仪表盘' },
        createElement('span', { style: { display: 'flex', alignItems: 'center' } }, createElement(SideIcon, { size: 14 })),
        createElement('span', null, affect.emotion ? affect.emotion.label : '平静'),
        createElement('span', { style: { color: 'var(--dsw-alias-brand-primary)', fontVariantNumeric: 'tabular-nums', fontSize: 11 } },
          'DA' + nv(neuroChip.da, 0.5) + ' 5H' + nv(neuroChip.ser, 0.55) + ' NE' + nv(neuroChip.ne, 0.35)
          + ' A' + nv(neuroChip.ach, 0.4) + ' OT' + nv(neuroChip.ot, 0.45) + ' E' + nv(neuroChip.end, 0.4)),
      )

      if (!open) return chip

      var startDrag = function (event) {
        if (pinned) return
        if (event.target && event.target.getAttribute && event.target.getAttribute('data-no-drag') === '1') return
        var rect = panelRef.current ? panelRef.current.getBoundingClientRect() : { left: 0, top: 0 }
        dragRef.current = { dx: event.clientX - rect.left, dy: event.clientY - rect.top }
        var latest = null
        var cleanup = function () {
          window.removeEventListener('mousemove', move)
          window.removeEventListener('mouseup', up)
          if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null
        }
        var move = function (ev) {
          latest = { x: Math.max(8, ev.clientX - dragRef.current.dx), y: Math.max(8, ev.clientY - dragRef.current.dy) }
          setPos(latest)
        }
        var up = function () {
          cleanup()
          if (latest) {
            try {
              localStorage.setItem('cerebrum.pos', JSON.stringify(latest))
            } catch (err) {}
          }
        }
        if (dragCleanupRef.current) { try { dragCleanupRef.current() } catch (err) {} }
        dragCleanupRef.current = cleanup
        window.addEventListener('mousemove', move)
        window.addEventListener('mouseup', up)
        event.preventDefault()
      }

      var floating = {
        position: 'fixed',
        bottom: '96px',
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 1000,
        width: 'min(430px, calc(100vw - 32px))',
        maxHeight: '60vh',
        overflowY: 'auto',
      }
      if (pos) {
        floating = {
          position: 'fixed',
          left: pos.x + 'px',
          top: pos.y + 'px',
          zIndex: 1000,
          width: 'min(430px, calc(100vw - 32px))',
          maxHeight: '60vh',
          overflowY: 'auto',
        }
      }
      var pinnedStyle = {
        position: 'static',
        width: '100%',
        maxHeight: '45vh',
        overflowY: 'auto',
      }
      var pageStyle = {
        position: 'static',
        width: '100%',
        maxHeight: 'none',
        overflowY: 'auto',
      }
      var panelStyle = Object.assign({}, isPage ? pageStyle : (pinned ? pinnedStyle : floating), {
        padding: '0',
        borderRadius: '12px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        lineHeight: '1.7',
        boxShadow: '0 8px 32px rgba(0,0,0,.5)',
      })

      var traits = (state.personality && state.personality.traits) || {}
      var neuro = state.neuromods || {}
      var headerStyle = {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '8px 24px',
        borderBottom: '1px solid var(--dsw-alias-border-l2)',
        cursor: pinned ? 'default' : 'move',
        background: 'var(--dsw-alias-bg-layer-2)',
        borderRadius: '12px 12px 0 0',
        userSelect: 'none',
      }
      var btnStyle = { cursor: 'pointer', color: 'var(--dsw-alias-label-secondary)', padding: '0 4px', fontSize: '13px', border: 'none', background: 'none' }

      // 今日健康度小徽章，直接从文件系统读。
      var healthItem = function (label, ok) {
        var color = ok === null || ok === undefined ? 'var(--dsw-alias-label-secondary)' : ok ? '#4ade80' : '#fbbf24'
        var mark = ok === null || ok === undefined ? '…' : ok ? '✓' : '✗'
        return createElement('span', { style: { color: color } }, mark + ' ' + label)
      }
      // 2026-12-12：顶部状态条的灯——5-HT 红灯优先，其次看今日健康度缺项。
      var serNow = Number(neuro.ser)
      var healthBad = health ? (!health.diary || !health.handoverUpdated || !health.snapshot || !health.backup) : false
      var lightRed = serNow < 0.45
      var lightColor = lightRed ? '#f87171' : healthBad ? '#fbbf24' : '#4ade80'
      var lightText = lightRed ? '红灯' : healthBad ? '缺项' : '绿灯平稳'
      // 刷新按钮：重拉整页用到的数据（状态 + 今日健康度 + 最近拍板 + RPE），并给出「刷新中…」反馈。
      // 注意：refreshing 的 useState 必须放在组件顶部 hooks 区（见上），不能放在 early return 之后，否则 React #310。
      var refreshState = function () {
        var qs = sessionId ? '?session=' + encodeURIComponent(sessionId) : ''
        setRefreshing(true)
        var done = function () { if (aliveRef.current) setRefreshing(false) }
        Promise.all([
          get('/state' + qs).then(function (data) { if (data && aliveRef.current) setState(data) }),
          get('/health').then(function (data) { if (data && aliveRef.current) setHealth(data) }),
          get('/decisions?n=30').then(function (data) { if (data && Array.isArray(data.rows) && aliveRef.current) setDecisions(data.rows) }),
          get('/rpe?n=30').then(function (data) { if (data && Array.isArray(data.rows) && aliveRef.current) setRpeRows(data.rows) }),
        ]).then(done, done)
      }
      // 2026-12-12：记忆检索（指针式，纯本地）
      var doSearch = function () {
        var q = String(searchQ || '').trim()
        if (!q) return
        var seq = ++searchSeqRef.current
        setSearching(true)
        get('/search?q=' + encodeURIComponent(q)).then(function (data) {
          if (seq !== searchSeqRef.current || !aliveRef.current) return
          setSearching(false)
          if (data && Array.isArray(data.rows)) setSearchRows(data.rows)
        })
      }
      var dashboardBody = createElement('div', null,
        // 2026-12-13 设计重置：状态条压成一行——情绪（强度）· 距上次记录 · 灯 · 刷新
        createElement('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 12, padding: '0 0 16px', fontSize: 13 } },
          createElement('span', { style: { fontWeight: 600 } },
            (affect.emotion ? affect.emotion.label : '—')
            + ' ' + Number((affect.emotion && affect.emotion.intensity) || 0).toFixed(2)),
          createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11 } },
            (function () {
              var rowsH = Array.isArray(state.affectHistory) ? state.affectHistory : []
              var lastEv = rowsH.length ? rowsH[rowsH.length - 1] : null
              var at = lastEv ? Number(lastEv.at) : 0
              return at > 0 ? '距上次记录 ' + Math.max(0, Math.round((Date.now() - at) / 60000)) + ' 分钟' : ''
            })()),
          createElement('span', { style: { color: lightColor, fontSize: 11 } }, '● ' + lightText),
          createElement('button', {
            type: 'button',
            style: { marginLeft: 'auto', cursor: 'pointer', fontSize: 11, color: 'var(--dsw-alias-label-secondary)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 999, background: 'none', padding: '2px 10px' },
            onClick: refreshState,
          }, refreshing ? '刷新中…' : '刷新'),
        ),
        // 卡 1：我是谁
        createElement('div', { style: S.card },
          createElement('div', { style: S.h1 }, '我是谁'),
          r('人格', createElement('span', null, state.personality ? state.personality.label : '—')),
          r('五因素', createElement('span', null,
            'O ' + (traits.openness ?? '—') + ' · C ' + (traits.conscientiousness ?? '—') + ' · E ' + (traits.extraversion ?? '—')
            + ' · A ' + (traits.agreeableness ?? '—') + ' · N ' + (traits.neuroticism ?? '—'))),
        ),
        // 卡 2：此刻
        createElement('div', { style: S.card },
          createElement('div', { style: S.h1 }, '此刻'),
          r('情绪', createElement('span', null,
            (affect.emotion ? affect.emotion.label : '—') + '（' + ((affect.emotion && affect.emotion.intensity) || 0).toFixed(2) + '）')),
          r('PAD', createElement('span', null,
            bar('P', (affect.valence + 1) / 2),
            bar('A', affect.arousal),
            bar('D', (affect.dominance + 1) / 2)), PAD_HINT),
        ),
        // 并排两列——左六数 / 右今日健康度
        createElement('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(420px, 100%), 1fr))', gap: 24, alignItems: 'start' } },
          createElement('div', { style: S.card },
          createElement('div', { style: S.h1 }, '神经调质'),
          r('DA 多巴胺（奖赏/动机）', createElement('span', null, bar('', neuro.da)), '成功、夸奖会抬它；低了就没劲。'),
          r('5-HT 血清素（稳定/耐心）', createElement('span', null,
            bar('', neuro.ser, { tick: 0.45 }),
            createElement('span', { style: { color: '#f87171', fontSize: 10, marginLeft: 6 } },
              '红线 0.45 · 距 ' + (Number(neuro.ser) - 0.45).toFixed(2))), '稳定情绪、耐得住性子；低了容易急。'),
          r('NE 去甲肾上腺素（警觉/压力）', createElement('span', null, bar('', neuro.ne)), '高了会多复检、会绷着；高了不一定更好。'),
          r('ACh 乙酰胆碱（学习率/注意）', createElement('span', null, bar('', neuro.ach)), '越高学得越快、越记得住刚发生的事。'),
          r('OT 催产素（联结/靠近）', createElement('span', null, bar('', typeof neuro.ot === 'number' ? neuro.ot : 0.45)), '想靠近、想贴着的程度。'),
          r('END 内啡肽（疼后舒缓）', createElement('span', null, bar('', typeof neuro.end === 'number' ? neuro.end : 0.4)), '只影响心境回弹，不改变结论。'),
          ),
          createElement('div', { style: S.card },
            createElement('div', { style: S.h1 }, '今日健康度'),
            createElement('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 12 } },
              healthItem('日记', health ? health.diary : null),
              healthItem('交接单', health ? health.handoverUpdated : null),
              healthItem('情绪快照', health ? health.snapshot : null),
              health ? (health.backup
                ? createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)' } },
                  '备份 ' + String(health.backup.name).slice(-18) + '（' + health.backup.sizeMB + ' MB）')
                : createElement('span', { style: { color: '#fbbf24' } }, '⚠️ 今天还没备份'))
                : null,
              health && typeof health.deferredOpen === 'number'
                ? createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)' } },
                  '待办 ' + health.deferredOpen + ' 条')
                : null,
            ),
          ),
          // 最近拍板（等高 340 + 框内滚动）
          createElement('div', { style: Object.assign({}, S.card, { height: 340, display: 'flex', flexDirection: 'column' }) },
            createElement('div', { style: S.h1 }, '最近拍板'),
            createElement('div', { style: S.sub }, 'decisions.md 最近 30 条（框内滚动）'),
            decisions.length === 0
              ? createElement('div', { style: S.sub }, '还没有记录')
              : createElement('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto' } }, decisions.map(function (d, i) {
                var item = d || {}
                return createElement('div', { key: 'd' + i, style: { padding: '4px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
                  createElement('div', { style: { fontWeight: 600, fontSize: 12 } }, String(item.title || '').replace(/\*\*|__|\x60+|#{1,6}\s*/g, '').replace(/\s+/g, ' ').trim()),
                  createElement('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11, wordBreak: 'break-word' } },
                    String(item.body || '').replace(/\*\*|__|\x60+|#{1,6}\s*/g, '').replace(/\s+/g, ' ').trim().slice(0, 110)))
                })),
          ),
          // RPE 预期落差账本（等高 340 + 框内滚动）
          createElement('div', { style: Object.assign({}, S.card, { height: 340, display: 'flex', flexDirection: 'column' }) },
            createElement('div', { style: S.h1 }, 'RPE 预期落差'),
            createElement('div', { style: S.sub }, '最近 30 次结算：分数 → 实际（正=低估，负=高估）'),
            rpeRows.length === 0
              ? createElement('div', { style: S.sub }, '还没有结算记录')
              : createElement('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto' } }, rpeRows.map(function (r, i) {
                var it = r || {}
                var tone = Number(it.rpe) > 0 ? '#4ade80' : Number(it.rpe) < 0 ? '#f87171' : 'var(--dsw-alias-label-secondary)'
                return createElement('div', { key: 'r' + i, style: { display: 'flex', gap: 8, padding: '3px 0', fontSize: 11, borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
                  createElement('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, it.task || '（无任务名）'),
                  createElement('span', null, String(it.score) + ' → ' + String(it.actual)),
                  createElement('span', { style: { color: tone, fontWeight: 600 } }, (Number(it.rpe) > 0 ? '+' : '') + String(it.rpe)))
                })),
          ),
        ),
        // 记忆检索（指针式返回，不展开原文）
        createElement('div', { style: S.card },
          createElement('div', { style: S.h1 }, '记忆检索'),
          createElement('div', { style: S.sub }, '搜 wiki 与日记；结果给「文件:行号 + 摘要」，不展开原文'),
          createElement('div', { style: { display: 'flex', gap: 8 } },
            createElement('input', {
              value: searchQ,
              placeholder: '关键词，如 0.58 / 备份 / OT',
              onChange: function (e) { setSearchQ(e.target.value) },
              onKeyDown: function (e) { if (e.key === 'Enter') doSearch() },
              style: { flex: 1, minWidth: 0, fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)' },
            }),
            createElement('button', {
              type: 'button',
              onClick: doSearch,
              style: { cursor: 'pointer', fontSize: 12, padding: '4px 12px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2)', background: 'none', color: 'var(--dsw-alias-label-primary)' },
            }, searching ? '搜…' : '搜索'),
          ),
          searchRows.length === 0
            ? null
            : createElement('div', { style: { marginTop: 8 } },
              searchRows.map(function (r, i) {
                return createElement('div', { key: 's' + i, style: { padding: '3px 0', fontSize: 11, borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
                  createElement('div', { style: { color: 'var(--dsw-alias-brand-primary)' } }, r.path + ':' + r.line),
                  createElement('div', { style: { color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-word' } }, r.text))
              })),
        ),
        // 卡 4：记忆与关系
        createElement('div', { style: S.card },
          createElement('div', { style: S.h1 }, '记忆与关系'),
          r('记忆', createElement('span', null,
            (memory.episodes || 0) + ' 情景 · ' + (memory.concepts || 0) + ' 概念 · ' + (memory.permastore || 0) + ' 永久候选')),
          r('技能/意图', createElement('span', null,
            (state.skillCount || 0) + ' 条 · 待办 ' + ((state.intentions && state.intentions.active) || 0))),
          r('关系', createElement('span', null,
            '激素状态 · DA ' + Number(neuro.da || 0).toFixed(2)
            + '　5-HT ' + Number(neuro.ser || 0).toFixed(2)
            + '　NE ' + Number(neuro.ne || 0).toFixed(2)
            + '　ACh ' + Number(neuro.ach || 0).toFixed(2)
            + '　OT ' + Number(typeof neuro.ot === 'number' ? neuro.ot : 0.45).toFixed(2)
            + '　END ' + Number(typeof neuro.end === 'number' ? neuro.end : 0.4).toFixed(2))),
          r('工作记忆', createElement('span', null, (state.workingMemory || []).map(function (s) { return s.summary }).join(' ｜ ').slice(0, 80) || '—')),
        ),
        // 卡 5：今日情绪（每小时一行，来自 memory\logs\mood-hourly.jsonl，不进检索）
        createElement('div', { style: S.card },
          createElement('div', { style: S.h1 }, '今日情绪（每小时）'),
          moodRows.length === 0
            ? createElement('div', { style: S.sub },
              '还没有记录。每小时写一行；DSH 关着的那段就空着，不补、不编。')
            : createElement('div', null,
              moodRows.map(function (row) {
                var hh = String(row.hour).padStart(2, '0') + ':00'
                return createElement('div', { key: row.at || hh, style: S.row },
                  createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, minWidth: 46 } }, hh),
                  createElement('span', { style: { minWidth: 96 } },
                    (row.emotion || '—') + ' ' + Number(row.intensity || 0).toFixed(2)),
                  createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11 } },
                    'DA ' + Number(row.da || 0).toFixed(2)
                    + ' · NE ' + Number(row.ne || 0).toFixed(2)
                    + ' · OT ' + Number(row.ot || 0).toFixed(2)),
                )
              }),
            ),
        ),
        // 卡 6：星云（2200 个情节点 + 概念关联，自动旋转）
        createElement('div', { style: S.card },
          createElement('div', { style: S.h1 }, '星云'),
          nebula
            ? createElement('div', null,
              createElement('div', { style: S.sub },
                (nebula.file || '') + ' · ' + (nebula.nodes || []).length + ' 条情节 · '
                + (nebula.links || []).length + ' 条关联（暖色=正效价 · 蓝=负 · 灰=中性）'),
              createElement(Nebula, { nodes: nebula.nodes, links: nebula.links }),
            )
            : createElement('div', { style: S.sub }, '星云还没加载（host 的 /nebula 要重启后才有）'),
        ),
        createElement('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: '11px', padding: '0 2px' } },
          '数据来自本机 127.0.0.1 只读 API；修改请用 cerebrum_* 工具。'),
      )

      // 2026-12-12：情绪日志视图（只在 isPage 出现）。
      // 三块：最近情绪事件（/state 的 affectHistory）/ 今天逐轮（/emotion/rounds）/ 日趋势（/emotion/daily）。
      // 全部只读本地文件，不调任何模型。
      var today = localDayStr()
      var affectHistory = Array.isArray(state.affectHistory) ? state.affectHistory : []
      var recentEvents = affectHistory.slice(-40).reverse()
      var eventRow = function (ev) {
        var cause = String(ev.cause || '')
        if (cause.length > 40) cause = cause.slice(0, 40) + '…'
        return createElement(
          'div',
          { key: String(ev.at) + '|' + ev.key, style: { padding: '4px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
          createElement('div', { style: S.row },
            createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11, minWidth: 38, fontVariantNumeric: 'tabular-nums' } }, hhmm(ev.at)),
            createElement('span', { style: { minWidth: 72 } }, ev.label || ev.key || '—'),
            bar('', ev.intensity)),
          cause
            ? createElement('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11, paddingLeft: 38, wordBreak: 'break-word' } }, cause)
            : null,
        )
      }
      var roundRow = function (row) {
        // 2026-12-12：补齐六调质（原来只画 DA/5-HT/NE 三根条）——数据一直在，是 UI 少了三根。
        var tag = function (text, color) {
          return createElement('span', { style: { color: color, fontSize: 9, opacity: 0.8 } }, text)
        }
        return createElement(
          'div',
          { key: String(row.ts) + '|' + row.turn, style: { display: 'flex', alignItems: 'center', gap: 5, padding: '2px 0', fontSize: 11, fontVariantNumeric: 'tabular-nums', flexWrap: 'wrap' } },
          createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)', minWidth: 30, textAlign: 'right' } }, '#' + row.turn),
          createElement('span', { style: { minWidth: 76 } }, row.label || '—'),
          tag('DA', '#e0a24e'), miniBar(row.da, '#e0a24e', 'DA'),
          tag('5-HT', '#5b9bd5'), miniBar(row.ser, '#5b9bd5', '5-HT'),
          tag('NE', '#d16666'), miniBar(row.ne, '#d16666', 'NE'),
          tag('ACh', '#8e7cc3'), miniBar(row.ach, '#8e7cc3', 'ACh'),
          tag('OT', '#5fb88a'), miniBar(row.ot, '#5fb88a', 'OT'),
          tag('END', '#c48bd8'), miniBar(row.end, '#c48bd8', 'END'),
          createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)', marginLeft: 4 } }, 'exp ' + Number(row.exp || 0).toFixed(2)),
        )
      }
      var dailyRow = function (doc) {
        var ser = doc.nm && doc.nm.ser ? Number(doc.nm.ser.mean || 0) : 0
        var red = doc.red ? Number(doc.red.flashes || 0) : 0
        var expMed = doc.exp ? Number(doc.exp.median || 0) : 0
        return createElement(
          'div',
          { key: doc.date || doc.file, style: { display: 'flex', gap: 8, padding: '2px 0', fontSize: 11, fontVariantNumeric: 'tabular-nums' } },
          createElement('span', { style: { minWidth: 82 } }, doc.date || String(doc.file || '').replace(/\.json$/, '') || '—'),
          createElement('span', { style: { minWidth: 40, textAlign: 'right' } }, String(doc.turns || 0) + ' 轮'),
          createElement('span', { style: { minWidth: 56, textAlign: 'right' } }, '5-HT ' + ser.toFixed(2)),
          createElement('span', { style: { minWidth: 52, textAlign: 'right' } }, '红灯 ' + red),
          createElement('span', { style: { minWidth: 64, textAlign: 'right' } }, '探索 ' + expMed.toFixed(2)),
        )
      }
      var logBody = createElement('div', null,
        createElement('div', { style: S.card },
          createElement('div', { style: S.h1 }, '最近情绪事件'),
          createElement('div', { style: S.sub }, '来自 /state 的 affectHistory：按时间倒序，最多 40 条；intensity 条看强度。'),
          recentEvents.length === 0
            ? createElement('div', { style: S.sub }, '还没有事件。若面板刚重启、宿主还没回带 affectHistory，下一轮刷新再看。')
            : createElement('div', null, recentEvents.map(eventRow)),
        ),
        createElement('div', { style: S.card },
          createElement('div', { style: S.h1 }, '今天逐轮（' + today + '）'),
          createElement('div', { style: S.sub }, '来自 memory\\logs\\turn-v.log；六色条 = DA/5-HT/NE/ACh/OT/END，exp = 探索值'),
          rounds.length === 0
            ? createElement('div', { style: S.sub }, '今天还没有 15 列的轮记录（旧 8 列行不计）。')
            : createElement('div', null, rounds.map(roundRow)),
        ),
        createElement('div', { style: S.card },
          createElement('div', { style: S.h1 }, '日趋势（最近 14 天）'),
          createElement('div', { style: S.sub }, '5-HT 均 = 血清素日均；红灯 = 当天红灯闪烁次数；探索 = exp 中位数'),
          daily.length === 0
            ? createElement('div', { style: S.sub }, '还没有日快照（memory\\state\\emotion\\ 下没有文件）。')
            : createElement('div', null, daily.map(dailyRow)),
        ),
        createElement('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: '11px', padding: '0 2px' } },
          '数据来自本机 127.0.0.1 只读 API（/emotion/*）；15 秒刷新一次。'),
      )

      // 视图切换只给整页——dock 芯片和弹窗里没地方放。
      var viewBtn = function (key, text) {
        var active = view === key
        return createElement('button', {
          type: 'button',
          'data-no-drag': '1',
          style: active
            ? { cursor: 'pointer', color: 'var(--dsw-alias-brand-primary)', fontWeight: 600, padding: '2px 10px', fontSize: 12, border: '1px solid var(--dsw-alias-brand-primary)', borderRadius: 999, background: 'none' }
            : { cursor: 'pointer', color: 'var(--dsw-alias-label-secondary)', padding: '2px 10px', fontSize: 12, border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 999, background: 'none' },
          onClick: function () { setView(key) },
        }, text)
      }
      var body = createElement('div', { style: { padding: '4px 0' } },
        isPage
          ? createElement('div', { style: { display: 'flex', gap: 6, padding: '2px 12px 10px' } },
            viewBtn('dashboard', '仪表盘'), viewBtn('log', '情绪日志'))
          : null,
        // 2026-12-13：内容左右留白——之前 body 直接贴 panel 边框（wrap 的 padding 在面板外面，管不到这里）
        createElement('div', { style: { padding: '0 24px 24px' } }, view === 'log' ? logBody : dashboardBody),
      )

      var header = createElement('div', { style: headerStyle, onMouseDown: startDrag },
        createElement('span', { style: { fontWeight: 700 } }, '大脑仪表盘'),
        isPage ? null : createElement('span', null,
          createElement('button', { type: 'button', style: btnStyle, title: '隐藏状态芯片（点击浮标恢复）', 'data-no-drag': '1', onClick: hideChip }, '🙈'),
          createElement('button', { type: 'button', style: btnStyle, title: '收起', 'data-no-drag': '1', onClick: function () { setOpen(false) } }, '✕'),
        ))

      var panel = createElement('div', { ref: panelRef, style: panelStyle }, header, body)
      // 2026-12-12：chip 点开 = 从 chip 位置弹出的小状态栏；大面板只留给插件后台页（isPage）
      var mini = open && !isPage
        ? createElement('div', {
          style: {
            position: 'absolute', bottom: '100%', left: '50%', transform: 'translateX(-50%)', marginBottom: 6, width: 300,
            padding: '10px 14px', borderRadius: 12, border: '1px solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
            boxShadow: '0 10px 28px rgba(0,0,0,.45)', fontSize: 12, lineHeight: 1.9, zIndex: 60,
          },
        },
          createElement('div', { style: { display: 'flex', justifyContent: 'space-between' } },
            createElement('span', null, '情绪 ' + (affect.emotion ? affect.emotion.label : '平静') + ' ' + Number((affect.emotion && affect.emotion.intensity) || 0).toFixed(2)),
            createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '记忆 ' + (memory.episodes || 0))),
          createElement('div', { style: { color: 'var(--dsw-alias-label-secondary)' } },
            'PAD ' + Number(affect.valence || 0).toFixed(2) + ' / ' + Number(affect.arousal || 0).toFixed(2) + ' / ' + Number(affect.dominance || 0).toFixed(2)),
          createElement('div', { style: { marginTop: 2 } },
            'DA ' + nv(neuroChip.da, 0.5) + ' 想折腾 · 5H ' + nv(neuroChip.ser, 0.55) + ' 憋得住'),
          createElement('div', null,
            'NE ' + nv(neuroChip.ne, 0.35) + ' 多复检 · A ' + nv(neuroChip.ach, 0.4) + ' 学得快'),
          createElement('div', null,
            'OT ' + nv(neuroChip.ot, 0.45) + ' 想靠近 · E ' + nv(neuroChip.end, 0.4) + ' 缓过来'),
        )
        : null
      if (isPage) {
        // Phase 2 UI: page mode renders flat under the Xu-Core shell — no nested rounded card and no duplicate 大脑仪表盘 header.
        return createElement('div', { style: Object.assign({}, S.wrap, { padding: '0' }) }, body)
      }
      return createElement('div', { style: { position: 'relative', display: 'flex', justifyContent: 'center' } }, chip, mini)
    }

    // ── 星云：把 memory\docs\nebula-*.html 里的 N/L 画成可转的 3D 点云 ──
    // 数据从 host 的 /nebula 来（它读最新的那份 HTML，解析成 nodes/links）。
    // 渲染照抄原 HTML 的投影思路：先绕 y 转、再绕 x 倾斜，正交投影 + 一点透视。
    function Nebula(props) {
      var canvasRef = useRef(null)
      var nodes = props.nodes || []
      var links = props.links || []
      var view = useRef({ ry: 0.4, rx: -0.22, dist: 3, auto: true, drag: null })

      useEffect(
        function () {
          var cv = canvasRef.current
          if (!cv || nodes.length === 0) return undefined
          var ctx = cv.getContext('2d')
          var W = 0
          var H = 0
          var DPR = Math.min(2, window.devicePixelRatio || 1)
          var resize = function () {
            var box = cv.parentElement ? cv.parentElement.getBoundingClientRect() : { width: 640 }
            W = Math.max(200, box.width)
            H = 420
            cv.width = W * DPR
            cv.height = H * DPR
            cv.style.width = W + 'px'
            cv.style.height = H + 'px'
            ctx.setTransform(DPR, 0, 0, DPR, 0, 0)
          }
          resize()
          window.addEventListener('resize', resize)

          // 交互：拖拽转圈 / 滚轮缩放 / 悬停看摘要
          var lastPts = []
          var hover = { i: -1 }
          var onDown = function (event) {
            view.current.drag = { x: event.clientX, y: event.clientY }
            view.current.auto = false
            cv.style.cursor = 'grabbing'
          }
          var resumeTimer = 0
          var onUp = function () {
            view.current.drag = null
            cv.style.cursor = 'grab'
            // 松手 3 秒后自己转回去——不然拖一次就永远停了
            clearTimeout(resumeTimer)
            resumeTimer = setTimeout(function () {
              view.current.auto = true
            }, 3000)
          }
          var onMove = function (event) {
            var v = view.current
            if (v.drag) {
              v.ry += (event.clientX - v.drag.x) * 0.006
              v.rx += (event.clientY - v.drag.y) * 0.005
              v.rx = Math.max(-1.1, Math.min(1.1, v.rx))
              v.drag = { x: event.clientX, y: event.clientY }
              return
            }
            var box = cv.getBoundingClientRect()
            var mx = event.clientX - box.left
            var my = event.clientY - box.top
            hover.i = -1
            if (mx < 0 || my < 0 || mx > W || my > H) return
            var best = 1e9
            for (var i = 0; i < lastPts.length; i += 1) {
              var q = lastPts[i]
              if (!q) continue
              var dd = (q.x - mx) * (q.x - mx) + (q.y - my) * (q.y - my)
              if (dd < best && dd < 260) {
                best = dd
                hover.i = i
              }
            }
          }
          var onWheel = function (event) {
            event.preventDefault()
            view.current.dist = Math.max(1.1, Math.min(7, view.current.dist * (event.deltaY < 0 ? 1.08 : 0.93)))
          }
          cv.style.cursor = 'grab'
          cv.addEventListener('mousedown', onDown)
          window.addEventListener('mouseup', onUp)
          window.addEventListener('mousemove', onMove)
          cv.addEventListener('wheel', onWheel, { passive: false })

          var proj = function (p) {
            var v = view.current
            var cy = Math.cos(v.ry)
            var sy = Math.sin(v.ry)
            var rx = p.x * cy - p.z * sy
            var rz = p.x * sy + p.z * cy
            var cx = Math.cos(v.rx)
            var sx = Math.sin(v.rx)
            var ry2 = p.y * cx - rz * sx
            var rz2 = p.y * sx + rz * cx
            var f = Math.min(W, H) * 0.6 * view.current.dist
            var persp = 1 / (1 + (rz2 + 1.2) * 0.36)
            return {
              x: W / 2 + rx * f * persp * 0.5,
              y: H * 0.52 - ry2 * f * persp * 0.5,
              z: rz2,
              s: persp,
            }
          }

          var colorFor = function (val, alpha) {
            if (val > 0.05) {
              var k = Math.min(1, val / 0.4)
              return 'rgba(255,' + Math.round(190 - 90 * k) + ',' + Math.round(120 - 80 * k) + ',' + alpha + ')'
            }
            if (val < -0.05) {
              var k2 = Math.min(1, -val / 0.4)
              return 'rgba(' + Math.round(120 + 60 * k2) + ',' + Math.round(190 - 60 * k2) + ',255,' + alpha + ')'
            }
            return 'rgba(190,200,215,' + alpha + ')'
          }

          var raf = 0
          var draw = function () {
            raf = requestAnimationFrame(draw)
            if (view.current.auto) view.current.ry += 0.0016
            ctx.clearRect(0, 0, W, H)
            var pts = []
            for (var a = 0; a < nodes.length; a += 1) pts.push(proj(nodes[a]))
            lastPts = pts

            // 边：远的先画（按两端 z 之和排序），一点点二次曲线，压得很淡
            var order = []
            for (var i = 0; i < links.length; i += 1) {
              var e = links[i]
              if (e.a < 0 || e.b < 0 || !pts[e.a] || !pts[e.b]) continue
              order.push({ e: e, z: pts[e.a].z + pts[e.b].z })
            }
            order.sort(function (x, y) {
              return x.z - y.z
            })
            for (var oi = 0; oi < order.length; oi += 1) {
              var o = order[oi]
              var pa = pts[o.e.a]
              var pb = pts[o.e.b]
              var d = (1.3 - (pa.z + pb.z) / 2) * 0.5
              ctx.strokeStyle = o.e.core
                ? 'rgba(255,208,150,' + (0.03 + 0.09 * d).toFixed(3) + ')'
                : 'rgba(140,170,230,' + (0.025 + 0.09 * d).toFixed(3) + ')'
              ctx.lineWidth = o.e.core ? 0.55 : 0.42
              ctx.beginPath()
              ctx.moveTo(pa.x, pa.y)
              ctx.quadraticCurveTo((pa.x + pb.x) / 2, (pa.y + pb.y) / 2 - 10, pb.x, pb.y)
              ctx.stroke()
            }

            // 点：按 z 排序；半径跟「重要度 + 摘要长度」走，不是跟坐标走
            var idx = []
            for (var j = 0; j < nodes.length; j += 1) idx.push(j)
            idx.sort(function (x, y) {
              return pts[x].z - pts[y].z
            })
            for (var k = 0; k < idx.length; k += 1) {
              var n = nodes[idx[k]]
              var p = pts[idx[k]]
              var r = (0.9 + (n.imp || 0) * 2.5 + Math.min(1.6, (n.s || '').length / 60)) * p.s
              var al = Math.min(1, 0.32 + (1.15 - p.z) * 0.42)
              // 外发光
              var gl = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r * 2.2)
              gl.addColorStop(0, colorFor(n.v, 0.9 * al))
              gl.addColorStop(0.35, colorFor(n.v, 0.24 * al))
              gl.addColorStop(1, colorFor(n.v, 0))
              ctx.fillStyle = gl
              ctx.beginPath()
              ctx.arc(p.x, p.y, r * 2.2, 0, 6.2832)
              ctx.fill()
              // 实心
              ctx.fillStyle = colorFor(n.v, al)
              ctx.beginPath()
              ctx.arc(p.x, p.y, r, 0, 6.2832)
              ctx.fill()
              // 「有你」的那批点套金环
              if (n.h) {
                ctx.strokeStyle = 'rgba(255,215,110,' + (0.55 * al).toFixed(3) + ')'
                ctx.lineWidth = 1.15
                ctx.beginPath()
                ctx.arc(p.x, p.y, r + 3.4, 0, 6.2832)
                ctx.stroke()
              }
            }

            // 悬停：白环 + 摘要
            if (hover.i >= 0 && pts[hover.i]) {
              var hn = nodes[hover.i]
              var hp = pts[hover.i]
              ctx.strokeStyle = 'rgba(255,255,255,.85)'
              ctx.lineWidth = 1.1
              ctx.beginPath()
              ctx.arc(hp.x, hp.y, 7, 0, 6.2832)
              ctx.stroke()
              if (hn.s) {
                var label = hn.s.length > 40 ? hn.s.slice(0, 40) + '…' : hn.s
                ctx.font = '12px "Microsoft YaHei","PingFang SC",sans-serif'
                ctx.textAlign = 'left'
                ctx.textBaseline = 'alphabetic'
                var tx = Math.max(6, Math.min(W - 280, hp.x + 10))
                var ty = Math.max(16, hp.y - 10)
                ctx.lineWidth = 3
                ctx.strokeStyle = 'rgba(3,4,10,.85)'
                ctx.strokeText(label, tx, ty)
                ctx.fillStyle = 'rgba(235,240,250,.95)'
                ctx.fillText(label, tx, ty)
              }
            }

            // 中心那颗「我」：呼吸光晕 + 亮点 + 一个字。原版就靠它在中间压住阵脚。
            var t = performance.now() / 1000
            var pulse = 0.9 + 0.1 * Math.sin(t * 1.4)
            var cx = W / 2
            var cy2 = H * 0.52
            var cg = ctx.createRadialGradient(cx, cy2, 0, cx, cy2, 120 * pulse)
            cg.addColorStop(0, 'rgba(255,236,205,.95)')
            cg.addColorStop(0.18, 'rgba(255,206,150,.45)')
            cg.addColorStop(0.55, 'rgba(255,180,120,.12)')
            cg.addColorStop(1, 'rgba(255,180,120,0)')
            ctx.fillStyle = cg
            ctx.beginPath()
            ctx.arc(cx, cy2, 120 * pulse, 0, 6.2832)
            ctx.fill()
            ctx.fillStyle = '#fff6e8'
            ctx.beginPath()
            ctx.arc(cx, cy2, 4.6, 0, 6.2832)
            ctx.fill()
            ctx.fillStyle = 'rgba(255,220,180,.85)'
            ctx.font = '13px "Microsoft YaHei","PingFang SC",sans-serif'
            ctx.textAlign = 'center'
            ctx.textBaseline = 'alphabetic'
            ctx.fillText('我', cx, cy2 - 26)
          }
          draw()
          return function () {
            cancelAnimationFrame(raf)
            clearTimeout(resumeTimer)
            window.removeEventListener('resize', resize)
            window.removeEventListener('mouseup', onUp)
            window.removeEventListener('mousemove', onMove)
            cv.removeEventListener('mousedown', onDown)
            cv.removeEventListener('wheel', onWheel)
          }
        },
        [nodes, links],
      )

      return createElement('canvas', {
        ref: canvasRef,
        style: {
          display: 'block',
          width: '100%',
          height: '420px',
          borderRadius: 6,
          background: '#05070f',
        },
      })
    }

    // 单色线条图标，stroke=currentColor 跟着主题色走。左侧栏、芯片、恢复点共用同一个。
    // 不用 🧠 emoji：它天生彩色，在一排单色插件图标里像贴了张表情包。
    function SideIcon(props) {
      var s = (props && props.size) || 16
      return createElement('svg', {
        viewBox: '0 0 24 24', width: s, height: s, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { display: 'block' },
      },
        createElement('path', { d: 'M3.5 12.5c2.8-4.6 7.4-5.6 11-3.6 1.9 1 3 2.6 3.5 4.2' }),
        createElement('path', { d: 'M3.5 12.5c.9 2.9 3.8 4.9 7.4 4.9 3.3 0 5.6-1.7 6.6-4.3' }),
        createElement('path', { d: 'M18 13.1l3.2-2.6' }),
        createElement('path', { d: 'M18 13.1l3.2 2.6' }),
      )
    }

    // 输入框「思考流光环」（SVG pathLength=100）。
    // 不挂 slot（shell.overlay 可能是背景层，会被 composer 盖住）：直接往 body 挂一个 fixed 覆盖层，
    // 描 [data-composer-seat] 的轮廓。激活条件：输入框聚焦或有内容（DSH 客户端拿不到「思考中」的现成布尔，先这么触发）。
    // 防护：整个安装包 try/catch；找不到座位就静默不动；window.__cerebrumBeam 防重复挂载。
    function installBeam() {
      if (typeof window === 'undefined' || typeof document === 'undefined' || !document.body) return null
      if (window.__cerebrumBeamCtl) return window.__cerebrumBeamCtl
      var THINK = { on: false }
      // 2026-12-13：按 emil-skills 的「animate」标准重做——预定动效交给 CSS（离主线程），
      // 不再用 rAF 帧循环；旋转 linear（匀速运动），淡入 ease-out 320ms。
      if (!document.getElementById('cerebrum-beam-style')) {
        var beamStyle = document.createElement('style')
        beamStyle.id = 'cerebrum-beam-style'
        beamStyle.textContent =
          '@keyframes cerebrum-beam-dash{from{stroke-dashoffset:0}to{stroke-dashoffset:-100}}'
          + '.cerebrum-beam-layer{animation:cerebrum-beam-dash 3.4s linear infinite;'
          + 'transition:opacity 320ms cubic-bezier(0.23,1,0.32,1);opacity:0}'
          + '.cerebrum-beam-layer[data-on="true"]{opacity:var(--beam-on,1)}'
          + '.cerebrum-beam-layer[data-on="false"]{animation-play-state:paused}'
          + '@media (prefers-reduced-motion: reduce){'
          + '.cerebrum-beam-layer{animation:none!important;stroke-dasharray:18 82!important}'
          + '.cerebrum-beam-layer[data-on="true"]{opacity:calc(var(--beam-on,1) * 0.6)}}'
        ;(document.head || document.body).appendChild(beamStyle)
      }
      try {
        var NS = 'http://www.w3.org/2000/svg'
        var host = document.createElement('div')
        host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;overflow:visible'
        var svg = document.createElementNS(NS, 'svg')
        svg.setAttribute('width', '100%')
        svg.setAttribute('height', '100%')
        svg.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;overflow:visible'
        var defs = document.createElementNS(NS, 'defs')
        var grad = document.createElementNS(NS, 'linearGradient')
        grad.setAttribute('id', 'cerebrum-beam-grad')
        grad.setAttribute('x1', '0')
        grad.setAttribute('y1', '0')
        grad.setAttribute('x2', '1')
        grad.setAttribute('y2', '1')
        ;[['0', '#eaf6ff'], ['0.33', '#7ee7ff'], ['0.66', '#4a8bff'], ['1', '#2b3d8f']].forEach(function (pair) {
          var stop = document.createElementNS(NS, 'stop')
          stop.setAttribute('offset', pair[0])
          stop.setAttribute('stop-color', pair[1])
          grad.appendChild(stop)
        })
        defs.appendChild(grad)
        svg.appendChild(defs)
        // 2026-12-13：按 emil-skills「animate」重做——2 层、CSS 关键帧驱动（离主线程）、
        // 旋转 linear 3.4s/圈，淡入 ease-out 320ms；reduced-motion 降级写在 style 里。
        var LAYERS = [
          { dash: '42 58', width: 2.4, blur: 0, on: 0.85 },   // 彗星主弧（一条到底，不分叉）
          { dash: '42 58', width: 13, blur: 9, on: 0.16 },    // 同长柔光
        ]
        var layers = []
        LAYERS.forEach(function (cfg) {
          var p = document.createElementNS(NS, 'path')
          p.setAttribute('fill', 'none')
          p.setAttribute('stroke', 'url(#cerebrum-beam-grad)')
          p.setAttribute('stroke-width', String(cfg.width))
          p.setAttribute('stroke-linecap', 'round')
          p.setAttribute('pathLength', '100')
          p.setAttribute('stroke-dasharray', cfg.dash)
          p.setAttribute('class', 'cerebrum-beam-layer')
          p.setAttribute('data-on', 'false')
          p.style.setProperty('--beam-on', String(cfg.on))
          if (cfg.blur) p.style.filter = 'blur(' + cfg.blur + 'px)'
          svg.appendChild(p)
          layers.push({ el: p, on: cfg.on })
        })
        host.appendChild(svg)
        document.body.appendChild(host)

        var seat = null
        var frameEl = null
        var resizeTimer = 0
        var input = null
        var RO = typeof ResizeObserver === 'function' ? new ResizeObserver(function () { schedule() }) : null

        function findSeat() {
          return document.querySelector('[data-composer-seat]')
            || document.querySelector('[data-conversation-region="composer"]')
            || (document.querySelector('main textarea') ? document.querySelector('main textarea').closest('form') || document.querySelector('main textarea').parentElement : null)
        }
        function findInput(node) {
          if (!node) return null
          return node.querySelector('textarea, [contenteditable="true"], [contenteditable="plaintext-only"], input[type="text"]')
        }
        // 2026-12-13：seat 是整个 composer 区（含上方情绪 chip），真正要框的是「输入框卡片」——
        // 从输入元素往上找祖先：比输入区高出一截（含工具行）、但没高到把 dock 也算进去。
        function findFrame(node) {
          var inp = findInput(node)
          if (!inp) return null
          var ir = inp.getBoundingClientRect()
          var el = inp.parentElement
          for (var depth = 0; depth < 6 && el && el !== document.body; depth += 1) {
            var r = el.getBoundingClientRect()
            if (r.width >= ir.width - 2 && r.height >= ir.height + 20 && r.height <= ir.height + 130) return el
            el = el.parentElement
          }
          return null
        }
        function isActive() {
          if (THINK.on) return true
          if (!input) return false
          var focused = document.activeElement === input
          var typed = ((input.value || '').trim().length > 0)
            || ((input.textContent || '').trim().length > 0)
            || ((input.getAttribute && (input.getAttribute('data-empty') === 'false')))
          return focused || typed
        }
        function setActive(on) {
          // 2026-12-13：CSS 动画接管——只切 data-on，不再起停 rAF。
          for (var li = 0; li < layers.length; li += 1) {
            layers[li].el.setAttribute('data-on', on ? 'true' : 'false')
          }
        }
        function sync() {
          try { setActive(isActive()) } catch (e) { /* ignore */ }
        }
        function onInput() { sync() }
        function bind() {
          var next = findSeat()
          var nextInput = findInput(next)
          if (next === seat && nextInput === input) return
          if (input) {
            input.removeEventListener('focus', onInput)
            input.removeEventListener('blur', onInput)
            input.removeEventListener('input', onInput)
          }
          if (RO) { try { RO.disconnect() } catch (e) {} }
          seat = next
          input = nextInput
          frameEl = findFrame(next)
          if (RO && seat) { try { RO.observe(seat) } catch (e) {} }
          if (input) {
            input.addEventListener('focus', onInput)
            input.addEventListener('blur', onInput)
            input.addEventListener('input', onInput)
          }
          sync()
          schedule()
        }
        function draw() {
          if (!seat) { setActive(false); return }
          var boxEl = frameEl || seat
          var rect = boxEl.getBoundingClientRect()
          var w = rect.width
          var h = rect.height
          if (w < 20 || h < 10) { setActive(false); return }
          var r = parseFloat(getComputedStyle(boxEl).borderRadius) || 20
          // 2026-12-13：pad 正值 = 往卡片内侧缩（之前 -3 写反了：负数会让框外扩，线跑得更远）
          var pad = 3
          var inset = 0.5
          r = Math.max(4, Math.min(r, (w - inset * 2) / 2, (h - inset * 2) / 2))
          var left = rect.left + pad + inset
          var top = rect.top + pad + inset
          var right = rect.left + w - pad - inset
          var bottom = rect.top + h - pad - inset
          var d = 'M ' + (left + r) + ' ' + top
            + ' H ' + (right - r) + ' A ' + r + ' ' + r + ' 0 0 1 ' + right + ' ' + (top + r)
            + ' V ' + (bottom - r) + ' A ' + r + ' ' + r + ' 0 0 1 ' + (right - r) + ' ' + bottom
            + ' H ' + (left + r) + ' A ' + r + ' ' + r + ' 0 0 1 ' + left + ' ' + (bottom - r)
            + ' V ' + (top + r) + ' A ' + r + ' ' + r + ' 0 0 1 ' + (left + r) + ' ' + top + ' Z'
          for (var di = 0; di < layers.length; di += 1) layers[di].el.setAttribute('d', d)
          svg.setAttribute('viewBox', '0 0 ' + window.innerWidth + ' ' + window.innerHeight)
        }
        function schedule() {
          if (resizeTimer) return
          resizeTimer = window.setTimeout(function () { resizeTimer = 0; try { draw() } catch (e) {} }, 120)
        }
        var mo = new MutationObserver(function () { bind() })
        try { mo.observe(document.body, { childList: true, subtree: true }) } catch (e) {}
        window.addEventListener('resize', schedule)
        window.addEventListener('scroll', schedule, true)
        bind()
        var ctl = {
          setThinking: function (on) {
            THINK.on = !!on
            sync()
          },
          dispose: function () {
            try { mo.disconnect() } catch (e2) {}
            try { if (input) { input.removeEventListener('focus', onInput); input.removeEventListener('blur', onInput); input.removeEventListener('input', onInput) } } catch (e2) {}
            try { window.removeEventListener('resize', schedule) } catch (e2) {}
            try { window.removeEventListener('scroll', schedule, true) } catch (e2) {}
            try { if (resizeTimer) window.clearTimeout(resizeTimer) } catch (e2) {}
            try { if (RO) RO.disconnect() } catch (e2) {}
            try { if (host && host.parentNode) host.parentNode.removeChild(host) } catch (e2) {}
            try { var st = document.getElementById('cerebrum-beam-style'); if (st && st.parentNode) st.parentNode.removeChild(st) } catch (e2) {}
            try { input = null; seat = null; frameEl = null } catch (e2) {}
            try { window.__cerebrumBeamCtl = null } catch (e2) {}
          },
        }
        window.__cerebrumBeamCtl = ctl
        return ctl
      } catch (e) {
        /* 光环只是装饰：出错绝不拖累页面 */
        return null
      }
    }

    // 2026-12-13：BeamMount——只作触发器（不渲染东西）。从 slot props 拿 sessionId + sessions 服务，
    // 订阅事件流：最后一条 turn/start 之后没有 turn/end → 「思考中」，亮光环。
    function BeamMount(props) {
      react.useEffect(function () {
        var ctl = installBeam()
        if (!ctl) return undefined
        var source = null
        try {
          var svc = props && props.__ctx && props.__ctx.get && props.__ctx.get('sessions')
          var binding = svc && typeof svc.binding === 'function' ? svc.binding(props.sessionId) : null
          source = binding && binding.eventSource
        } catch (e) {
          source = null
        }
        if (!source || typeof source.subscribe !== 'function') return undefined
        var apply = function () {
          try {
            var snap = source.getSnapshot()
            var entries = (snap && snap.entries) || []
            var thinking = false
            for (var i = entries.length - 1; i >= 0 && i >= entries.length - 200; i -= 1) {
              var t = entries[i] && entries[i].type
              if (t === 'turn/end') break
              if (t === 'turn/start') { thinking = true; break }
            }
            ctl.setThinking(thinking)
          } catch (e2) {
            ctl.setThinking(false)
          }
        }
        var unsub = null
        try { unsub = source.subscribe(apply) } catch (e3) { unsub = null }
        apply()
        return function () {
          if (unsub) { try { unsub() } catch (e4) {} }
          ctl.setThinking(false)
        }
      }, [props && props.sessionId])
      return null
    }

    var inject = ['slots']
    function apply(ctx) {
      // ⓪ 输入框流光环（按「聚焦/有内容」触发）
      // 「思考中」信号先撤了（sessions 事件流没接对——不思考也亮）；现在只按「聚焦/有内容」触发。
      installBeam()
      // ① 输入栏旁边那颗 🧠 芯片（保留）
      ctx.slots.inject('conversation.input.dock', function () {
        return ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'cerebrum',
          order: 20,
          inject: function (sessionId) {
            return { sessionId: sessionId }
          },
        }, BrainChip)
      })
      // ② 左侧插件栏入口
      ctx.slots.inject('sidebar.panellist', function () {
        return ctx.slots.register(
          { name: 'sidebar.panellist', id: 'cerebrum', order: 60, label: function () { return '大脑仪表盘' } },
          SideIcon,
        )
      })
      // ③ 点开后主区域的整页
      ctx.slots.inject('main', function () {
        return ctx.slots.register({ name: 'main', key: 'cerebrum' }, function () {
          return createElement(BrainChip, { variant: 'page' })
        })
      })
    }

    exports.__xu = { Page: function (props) { return createElement(BrainChip, Object.assign({}, props, { variant: 'page' })) }, installBeam: installBeam, ensurePorts: __xuEnsurePorts, ports: __xuPorts, apiBase: __xuApiBase }
    exports.apply = apply
    exports.inject = inject
    return module.exports
    })(require)

    const __xuWake = (function (require) {

    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const API = '/api/dsh-wake/state'
    const API_SET = '/api/dsh-wake/set'
    const API_FREE = '/api/dsh-wake/free'
    // 2026-12-02：挂载会话
    const API_SESSIONS = '/api/dsh-wake/sessions'
    const API_MOUNT = '/api/dsh-wake/mount'

    async function getState() {
      const r = await fetch(API, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return r.json()
    }

    // 自由模式的「立即停止」走这个
    async function postFree(action) {
      const r = await fetch(API_FREE, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ action }),
      })
      const j = await r.json().catch(() => null)
      if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || 'HTTP ' + r.status)
      return j
    }

    async function postSettings(patch) {
      const r = await fetch(API_SET, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(patch),
      })
      const j = await r.json().catch(() => null)
      if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || 'HTTP ' + r.status)
      return j
    }

    // 2026-12-02：列出所有会话 / 保存挂载
    async function getSessions() {
      // 2026-12-02：加 8 秒超时——之前接口卡住会让按钮一直转、看起来像「点了没反应」
      const ac = new AbortController()
      const t = setTimeout(() => ac.abort(), 8000)
      try {
        const r = await fetch(API_SESSIONS, {
          headers: { accept: 'application/json' },
          credentials: 'same-origin',
          signal: ac.signal,
        })
        const j = await r.json().catch(() => null)
        if (!r.ok || !j) throw new Error((j && j.error) || 'HTTP ' + r.status)
        return j
      } catch (e) {
        if (e && e.name === 'AbortError') throw new Error('接口 8 秒没响应（/api/dsh-wake/sessions）')
        throw e
      } finally {
        clearTimeout(t)
      }
    }

    async function postMount(body) {
      const r = await fetch(API_MOUNT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(body || {}),
      })
      const j = await r.json().catch(() => null)
      if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || 'HTTP ' + r.status)
      return j
    }

    // ---- 小样式常量（只用 token）----
    const S = {
      wrap: { padding: '16px 20px', overflowY: 'auto', height: '100%', color: 'var(--dsw-alias-label-primary)', fontSize: 13 },
      h1: { fontSize: 15, fontWeight: 600, margin: '0 0 4px' },
      sub: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, marginBottom: 14 },
      card: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 8,
        padding: '10px 12px',
        marginBottom: 8,
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      row: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      label: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, minWidth: 62 },
      input: {
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 6,
        padding: '0 8px',
        fontSize: 13,
        width: 88,
        height: 30,
        boxSizing: 'border-box',
        outline: 'none',
        fontFamily: 'inherit',
      },
      btn: {
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 6,
        padding: '0 12px',
        height: 30,
        fontSize: 12,
        cursor: 'pointer',
        fontFamily: 'inherit',
      },
      btnOn: {
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-brand-primary)',
        border: '1px solid var(--dsw-alias-brand-primary)',
        borderRadius: 6,
        padding: '0 12px',
        height: 30,
        fontSize: 12,
        cursor: 'pointer',
        fontWeight: 700,
        fontFamily: 'inherit',
      },
      th: { textAlign: 'left', color: 'var(--dsw-alias-label-secondary)', fontWeight: 500, padding: '3px 8px 3px 0', fontSize: 12 },
      td: { padding: '3px 8px 3px 0', fontSize: 12 },
      pill: (on) => ({
        display: 'inline-block',
        padding: '1px 8px',
        borderRadius: 9,
        fontSize: 11,
        marginRight: 6,
        color: on ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        border: on
          ? '1px solid var(--dsw-alias-brand-primary)'
          : '1px solid var(--dsw-alias-border-l2)',
        fontWeight: on ? 600 : 400,
      }),
      tip: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11, marginTop: 6, lineHeight: 1.5 },
    }

    /**
     * 图标（2026-11-28 换）：夜里自己睁开的眼睛，瞳孔是一弯月亮。
     * 之前画的是圆+指针，用 text-secondary 灰太淡，20px 下看不见。
     * 现在：眼睑用 currentColor（自动跟主题、跟选中态），瞳孔用 brand 色。
     */
    /**
     * ISO → 本地「MM-DD HH:mm」。
     * 之前直接切 UTC 字符串，明天 00:30 的闹钟显示成「11-28 16:30」，差了八小时。
     */
    function fmtLocal(iso) {
      if (!iso) return '—'
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return String(iso).slice(5, 16).replace('T', ' ')
      const p = (n) => String(n).padStart(2, '0')
      return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
    }

    function Icon({ size = 20, active }) {
      const lid = active ? 'var(--dsw-alias-brand-primary)' : 'currentColor'
      const pupil = active ? 'var(--dsw-alias-brand-primary)' : 'currentColor'
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          'aria-hidden': true,
          style: { display: 'block' },
        },
        // 上下眼睑：一个杏核
        h('path', {
          d: 'M2.6 12.4C5.4 8.2 8.7 6.1 12 6.1s6.6 2.1 9.4 6.3',
          fill: 'none',
          stroke: lid,
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          opacity: active ? 1 : 0.85,
        }),
        h('path', {
          d: 'M2.6 12.4c2.8 4.2 6.1 6.3 9.4 6.3s6.6-2.1 9.4-6.3',
          fill: 'none',
          stroke: lid,
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          opacity: active ? 1 : 0.85,
        }),
        // 瞳孔：外圆减内圆 = 一弯月牙
        h('path', {
          d:
            'M11.9 8.6a3.8 3.8 0 1 0 0 7.6 3.8 3.8 0 0 0 0-7.6z ' +
            'M13.5 8.9a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7z',
          fill: pupil,
          fillRule: 'evenodd',
          opacity: active ? 1 : 0.8,
        }),
      )
    }

    function Num({ value, onChange, min, max, disabled }) {
      return h('input', {
        style: S.input,
        type: 'number',
        min,
        max,
        value: value ?? '',
        disabled: !!disabled,
        onChange: (e) => onChange(Number(e.target.value)),
      })
    }

    function TimeBox({ value, onChange, disabled }) {
      return h('input', {
        style: S.input,
        type: 'time',
        value: value || '',
        disabled: !!disabled,
        onChange: (e) => onChange(e.target.value),
      })
    }

    function WakePage(props) {
      const [st, setSt] = useState(null)
      const [err, setErr] = useState('')
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      // 挂载会话：会话列表用宿主 store（props.useSessions），
      // 后端只给 liveSessionIds（运行中标记）；不再自己列会话、不扫目录。
      const [showSess, setShowSess] = useState(false)
      const [sessBusy, setSessBusy] = useState(false)
      const [sessMsg, setSessMsg] = useState('')
      const [liveIds, setLiveIds] = useState([])
      // D34/D37: 防抖 / 响应序号 / 卸载守卫（相关 timer 在卸载时统一清掉）
      const saveSeq = useRef(0)
      const saveTimer = useRef(null)
      const pendingSave = useRef(null)
      const msgTimer = useRef(null)
      const aliveRef = useRef(true)

      useEffect(() => {
        aliveRef.current = true
        return () => {
          aliveRef.current = false
          if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null }
          if (msgTimer.current) { clearTimeout(msgTimer.current); msgTimer.current = null }
        }
      }, [])

      // 宿主注入的会话 store。拿不到就空着，不让页面崩。
      const store = typeof props.useSessions === 'function' ? props.useSessions((s) => s) : null
      const workspaces = typeof props.useWorkspaces === 'function' ? props.useWorkspaces((s) => s) : null
      const archived = new Set((workspaces && workspaces.archivedSessionIds) || [])
      const liveSet = new Set(liveIds.map(String))
      const sessions = ((store && store.ids) || [])
        .map((id) => (store && store.byId && store.byId[id]) || null)
        .filter((s) => s && s.id && s.origin !== 'subagent' && !archived.has(s.id))
        .filter((s) => liveSet.has(String(s.id)) || s.running === true)
        .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))

      const reload = useCallback(async () => {
        try {
          setSt(await getState())
          setErr('')
        } catch (e) {
          setErr(String((e && e.message) || e))
        }
      }, [])

      useEffect(() => {
        reload()
        const t = setInterval(reload, 60_000)
        return () => clearInterval(t)
      }, [reload])

      const save = useCallback(
        async (patch) => {
          const seq = ++saveSeq.current
          setBusy(true)
          setMsg('')
          try {
            const j = await postSettings(patch)
            const next = j.state || (await getState())
            if (!aliveRef.current || seq !== saveSeq.current) return
            setSt(next)
            setMsg('已保存')
            if (msgTimer.current) clearTimeout(msgTimer.current)
            msgTimer.current = setTimeout(() => { if (aliveRef.current) setMsg('') }, 1800)
          } catch (e) {
            if (!aliveRef.current || seq !== saveSeq.current) return
            setMsg('保存失败：' + String((e && e.message) || e))
          } finally {
            if (seq === saveSeq.current) setBusy(false)
          }
        },
        [],
      )

      // D34: 输入框 onChange 走防抖——停手 350ms 后只发一次 POST /set；按钮/开关仍走 save 立即保存。
      const saveSoon = useCallback((patch) => {
        pendingSave.current = patch
        if (saveTimer.current) clearTimeout(saveTimer.current)
        saveTimer.current = setTimeout(() => {
          saveTimer.current = null
          const p = pendingSave.current
          pendingSave.current = null
          if (aliveRef.current && p) save(p)
        }, 350)
      }, [save])

      // 只取 liveSessionIds；会话标题/运行中由宿主 store 提供
      const loadSessions = useCallback(async () => {
        setSessBusy(true)
        setSessMsg('')
        try {
          const j = await getSessions()
          setLiveIds(Array.isArray(j.liveSessionIds) ? j.liveSessionIds : [])
          if (!j.ok) setSessMsg('读不到会话：' + (j.error || '未知原因'))
        } catch (e) {
          setSessMsg('读不到会话：' + String((e && e.message) || e))
        } finally {
          setSessBusy(false)
        }
      }, [])

      // 页面打开时先取一次 live 列表（毫秒级；不自动展开）
      useEffect(() => {
        loadSessions().catch(() => {})
      }, [loadSessions])

      const saveMount = useCallback(async (body) => {
        setSessBusy(true)
        setSessMsg('')
        try {
          const j = await postMount(body)
          setSt(await getState())
          setSessMsg(body && body.clear ? '已清除挂载' : '已挂载')
          if (msgTimer.current) clearTimeout(msgTimer.current)
          msgTimer.current = setTimeout(() => { if (aliveRef.current) setSessMsg('') }, 1800)
          return j
        } catch (e) {
          setSessMsg('保存失败：' + String((e && e.message) || e))
        } finally {
          setSessBusy(false)
        }
      }, [])

      if (err) {
        return h('div', { style: S.wrap }, h('div', { style: S.h1 }, '自唤醒'), h('div', { style: S.sub }, '读状态失败：' + err))
      }
      if (!st) {
        return h('div', { style: S.wrap }, h('div', { style: S.h1 }, '自唤醒'), h('div', { style: S.sub }, '加载中…'))
      }

      const ph = st.phase || {}
      const d7 = Array.isArray(st.days7) ? st.days7 : []
      const t30 = st.total30 || {}
      const self = st.settings?.self || {}
      const owner = st.settings?.owner || {}

      // Phase 2 UI: one shared rounded toggle for 总开关 / 常规自动窗口 / 用户指定窗口.
      const toggle = (on, disabled, onClick, name) => h('button', {
        type: 'button', role: 'switch', 'aria-checked': on ? 'true' : 'false', 'aria-label': name || '开关', disabled,
        title: (on ? '点击关闭' : '点击开启') + (name ? ' · ' + name : ''),
        onClick,
        style: { position: 'relative', width: 38, height: 21, borderRadius: 999, padding: 0, flex: '0 0 auto', cursor: disabled ? 'default' : 'pointer', border: '1px solid ' + (on ? 'rgba(52,211,153,.45)' : 'var(--dsw-alias-border-l2)'), background: on ? 'rgba(34,197,94,.28)' : 'rgba(148,163,184,.16)', transition: 'background .15s', opacity: disabled ? 0.6 : 1, verticalAlign: 'middle' },
      }, h('span', { style: { position: 'absolute', top: 2, left: on ? 19 : 2, width: 15, height: 15, borderRadius: 999, background: on ? '#86EFAC' : '#94a3b8', transition: 'left .15s', boxShadow: '0 1px 2px rgba(0,0,0,.35)' } }))

      return h(
        'div',
        { style: S.wrap },

        // 顶部：现在
        // 顶部：总开关
        h('div', { style: S.h1 }, '自唤醒 · 自由模式'),
        h(
          'div',
          { style: { ...S.row, margin: '6px 0 2px' } },
          h('span', { style: { fontSize: 13, fontWeight: 600 } }, '总开关'),
          toggle(!!st.settings?.enabled, busy, () => save({ enabled: !st.settings?.enabled }), '自唤醒总开关'),
          h(
            'span',
            { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
            st.settings?.enabled ? '已启用（仅在允许时段内唤醒）' : '已停用（默认关闭，不消耗模型额度）',
          ),
          !st.canWake?.allowed
            ? h('span', { style: S.pill(true) }, '现在不该醒：' + (st.canWake?.reason || ''))
            : null,
        ),
        // 自由模式：独立卡片，只读。
        // 不做「一键进入」——开启前需确认策略；结束会话前先停止。
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: S.row },
            h('b', null, '自由模式'),
            h(
              'span',
              { style: S.pill(!!st.free?.on) },
              st.free?.on ? '开着 · 第 ' + (st.free.round || 1) + ' 环' : '关着',
            ),
            st.free?.on && st.free.expiresAt
              ? h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                  '到 ' + fmtLocal(st.free.expiresAt))
              : null,
          ),
          st.free?.on
            ? h('div', { style: S.tip },
                (st.free.note ? '字条：' + String(st.free.note).slice(0, 60) : '（没写字条）') +
                  (st.free.sessionId ? ' ｜ 链：' + String(st.free.sessionId).slice(9, 25) + '…' : ''))
            : h('div', { style: S.tip },
                '未运行（默认关闭，避免自动消耗模型额度）。开启前请确认策略；结束会话前请停止。'),
          // 链状态：拿 nextAt 和现在比（客户端算，不动后端）
          st.free?.on
            ? (() => {
                const nx = Date.parse(st.free.nextAt || '')
                const due = Number.isFinite(nx) ? nx : 0
                const late = due ? Date.now() - due : 0
                const dead = due && late > 30 * 60000
                return h('div', { style: S.tip },
                  due
                    ? (dead
                        ? '⚠️ 链断了：本该 ' + fmtLocal(st.free.nextAt) + ' 醒，已经过了 ' +
                          Math.round(late / 60000) + ' 分钟'
                        : '链活着：下一环 ' + fmtLocal(st.free.nextAt))
                    : '链：没有下一环（这一环还没挂钟）')
              })()
            : null,
          // 「立即停止」——Agent 自主退出出口
          st.free?.on
            ? h('div', { style: { ...S.row, marginTop: 6 } },
                h('button', {
                  style: S.btn,
                  disabled: busy,
                  onClick: async () => {
                    setBusy(true)
                    setMsg('')
                    try {
                      const r = await postFree('stop')
                      setMsg('已停在第 ' + (r.round || '?') + ' 环'
                        + (r.cancelled?.length ? '，删了 ' + r.cancelled.length + ' 个链钟' : '')
                        + (r.untouched?.length ? '（没碰 ' + r.untouched.length + ' 个别的钟）' : ''))
                      const s2 = await getState()
                      setSt(s2)
                    } catch (e) {
                      setMsg('停失败：' + e.message)
                    } finally {
                      setBusy(false)
                    }
                  },
                }, '立即停止（Agent 自主退出）'),
                h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                  '只删【自由链】的钟，别的钟不碰'))
            : null,
          // 注入原文：确认用户与 Agent 看到的系统提示注入原文一致。
          h(
            'details',
            { style: { marginTop: 8 } },
            h(
              'summary',
              { style: { cursor: 'pointer', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
              '看注入到系统提示里的原文' + (st.freeText ? '（当前 ' + String(st.freeText).split('\n').length + ' 行）' : '（当前没注入）'),
            ),
            h(
              'pre',
              {
                style: {
                  margin: '6px 0 0',
                  padding: '8px 10px',
                  background: 'var(--dsw-alias-bg-secondary, rgba(127,127,127,.08))',
                  borderRadius: 6,
                  fontSize: 11,
                  lineHeight: 1.5,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  maxHeight: 260,
                  overflowY: 'auto',
                },
              },
              st.freeText || '没在跑自由模式，当前不注入任何内容。',
            ),
          ),
        ),
        // 挂载会话（2026-12-02）：所有定时投递的目标
        (() => {
          const m = st.mount || {}
          const mounted = !!m.sessionId
          const mountedId = String(m.sessionId || '')
          const rows = sessions.slice(0, 80)
          return h(
            'div',
            { style: S.card },
            h(
              'div',
              { style: S.row },
              h('b', null, '挂载会话'),
              h('span', { style: S.pill(mounted) }, mounted ? '已挂载' : '未挂载'),
              mounted
                ? h('code', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, mountedId)
                : null,
            ),
            mounted
              ? h('div', { style: S.tip },
                  '当前挂载：' + (m.label || '（无标题）') + '（' + (mountedId.replace(/^session-/, '') || mountedId).slice(0, 8) + '）')
              : h('div', { style: S.tip },
                  '未挂载：定时任务退化成 new_once / this_session（到点新开会话或回原会话）。选一个会话后，自唤醒、心跳、闹钟都投到它。'),
            h(
              'div',
              { style: { ...S.row, marginTop: 6 } },
              h('button', {
                style: S.btn,
                disabled: sessBusy,
                onClick: () => {
                  // 先切显示（立刻可见），再后台加载——fetch 卡住也不会「点了没反应」
                  const next = !showSess
                  setShowSess(next)
                  if (next && sessions.length === 0) {
                    loadSessions().catch(() => {})
                  }
                },
              }, showSess ? '收起列表' : (sessions.length ? '重新列会话' : '列出所有会话')),
              mounted
                ? h('button', { style: S.btn, disabled: sessBusy, onClick: () => saveMount({ clear: true }) }, '清除挂载')
                : null,
              sessMsg
                ? h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, sessMsg)
                : null,
            ),
            showSess
              ? (sessions.length === 0
                  ? h('div', { style: S.tip }, sessBusy ? '读取中…' : '没有运行中的会话（会话 store 还没加载？）')
                  : h(
                      'div',
                      { style: { marginTop: 8, maxHeight: 320, overflowY: 'auto' } },
                      h(
                        'table',
                        { style: { borderCollapse: 'collapse', width: '100%' } },
                        h(
                          'thead',
                          null,
                          h(
                            'tr',
                            null,
                            h('th', { style: S.th }, '会话'),
                            h('th', { style: S.th }, 'id'),
                            h('th', { style: S.th }, '目录'),
                            h('th', { style: S.th }, ''),
                          ),
                        ),
                        h(
                          'tbody',
                          null,
                          rows.map((s) =>
                            h(
                              'tr',
                              { key: s.id },
                              h(
                                'td',
                                { style: { ...S.td, maxWidth: 220 } },
                                h(
                                  'div',
                                  {
                                    style: {
                                      whiteSpace: 'nowrap',
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      maxWidth: 220,
                                    },
                                  },
                                  s.title || '（无标题）',
                                ),
                                h(
                                  'div',
                                  { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } },
                                  (liveSet.has(String(s.id)) || s.running === true ? 'live · ' : '') +
                                    (s.origin === 'subagent' ? 'subagent · ' : '') +
                                    (s.createdAt ? fmtLocal(s.createdAt) : ''),
                                ),
                              ),
                              h(
                                'td',
                                { style: { ...S.td, fontFamily: 'monospace', fontSize: 11 } },
                                String(s.id).slice(0, 8),
                              ),
                              h(
                                'td',
                                {
                                  style: {
                                    ...S.td,
                                    fontSize: 11,
                                    maxWidth: 200,
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                  },
                                },
                                s.cwd || '—',
                              ),
                              h(
                                'td',
                                { style: S.td },
                                s.id === mountedId
                                  ? h('span', { style: S.pill(true) }, '当前')
                                  : h(
                                      'button',
                                      {
                                        style: S.btn,
                                        disabled: sessBusy,
                                        onClick: () => saveMount({ sessionId: s.id, label: s.title || s.cwd || '' }),
                                      },
                                      '挂到这',
                                    ),
                              ),
                            ),
                          ),
                        ),
                      ),
                      sessions.length > rows.length
                        ? h('div', { style: S.tip }, '只显示最近 ' + rows.length + ' 条（共 ' + sessions.length + ' 条）')
                        : null,
                    ))
              : null,
          )
        })(),
        h('div', { style: S.sub }, st.nowLocal + ' ｜ ' + (ph.why || '')),

        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: S.row },
            h('span', { style: S.pill(!!ph.offPeak) }, ph.offPeak ? '✅ 谷价（半价）' : '⚠️ 高峰（全价）'),
            h('span', { style: S.pill(false) }, '自唤醒 ' + (st.today?.count || 0) + ' 次'),
            st.free?.on
              ? h('span', { style: S.pill(true) }, '自由模式 第 ' + (st.free.round || 1) + ' 环')
              : h('span', { style: { ...S.pill(false), opacity: 0.6 } }, '自由模式 0 环'),
            h('span', { style: S.pill(false) }, (st.today?.minutes || 0) + ' 分钟'),
            st.idleRun > 0 ? h('span', { style: S.pill(st.idleRun >= 3) }, '连续 idle ' + st.idleRun) : null,
          ),
          h(
            'div',
            { style: S.tip },
            '现行 DeepSeek 峰谷：工作日 09:00–12:00、14:00–18:00 是高峰，其余闲时；周末与法定节假日全天闲时。' +
              '（旧政策 00:30–08:30 已作废。）',
          ),
        ),

        // 设置 A：常规自动窗口
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: { ...S.row, marginBottom: 2 } },
            h('b', null, '自唤醒 · 常规自动窗口（仅影响后台定点唤醒，不用于自由模式）'),
          ),
          h(
            'div',
            { style: S.row, marginTop: 8 },
            h('span', { style: S.label }, '启用'),
            toggle(!!self.enabled, busy, () => save({ self: { enabled: !self.enabled } }), '常规自动窗口'),
            h('span', { style: S.label }, '每次间隔'),
            h(Num, { value: self.minGapMin, min: 10, max: 720, disabled: busy, onChange: (v) => saveSoon({ self: { minGapMin: v } }) }),
            h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '分钟'),
            h('span', { style: S.label }, '每天上限'),
            h(Num, { value: self.maxPerDay, min: 0, max: 48, disabled: busy, onChange: (v) => saveSoon({ self: { maxPerDay: v } }) }),
            h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '次'),
          ),
          (st.selfWindows || []).map((w, i) =>
            h(
              'div',
              { key: 'w' + i, style: { ...S.row, marginTop: 8 } },
              h('span', { style: S.label }, '时间窗 ' + (i + 1)),
              h(TimeBox, { value: w.from, disabled: busy, onChange: (v) => { const ws = (self.windows || []).slice(); ws[i] = { ...ws[i], from: v }; saveSoon({ self: { windows: ws } }) } }),
              h('span', { style: { fontSize: 11 } }, '→'),
              h(TimeBox, { value: w.to, disabled: busy, onChange: (v) => { const ws = (self.windows || []).slice(); ws[i] = { ...ws[i], to: v }; saveSoon({ self: { windows: ws } }) } }),
              h('span', { style: S.pill(!!w.nowIn) }, w.nowIn ? '现在在里面' : '现在不在'),
            ),
          ),
          h(
            'div',
            { style: S.row, marginTop: 8 },
            h(
              'button',
              {
                style: S.btn,
                disabled: busy,
                onClick: () => save({ self: { windows: [...(self.windows || []), { from: '18:00', to: '09:00' }] } }),
              },
              '＋ 加一个时间窗',
            ),
            (self.windows || []).length > 1
              ? h(
                  'button',
                  { style: S.btn, disabled: busy, onClick: () => save({ self: { windows: (self.windows || []).slice(0, -1) } }) },
                  '－ 删最后一个',
                )
              : null,
          ),
        ),

        // 设置 B：用户指定窗口
        h(
          'div',
          { style: S.card },
          h('div', { style: S.row }, h('b', null, '自唤醒 · 用户指定窗口')),
          h(
            'div',
            { style: S.row, marginTop: 8 },
            h('span', { style: S.label }, '启用'),
            toggle(!!owner.enabled, busy, () => save({ owner: { enabled: !owner.enabled } }), '用户指定窗口'),
            h('span', { style: S.label }, '从'),
            h(TimeBox, { value: owner.from, disabled: busy, onChange: (v) => saveSoon({ owner: { from: v } }) }),
            h('span', { style: { fontSize: 11 } }, '到'),
            h(TimeBox, { value: owner.to, disabled: busy, onChange: (v) => saveSoon({ owner: { to: v } }) }),
            h('span', { style: S.label }, '次数'),
            h(Num, { value: owner.maxPerDay, min: 0, max: 48, disabled: busy, onChange: (v) => saveSoon({ owner: { maxPerDay: v } }) }),
            st.ownerWindow ? h('span', { style: S.pill(!!st.ownerWindow.nowIn) }, st.ownerWindow.nowIn ? '现在在里面' : '现在不在') : null,
          ),
          h('div', { style: S.tip }, '填了并启用，就以这段为准（比如「我要睡了，到明早 7 点」）；不填就按常规自动窗口执行。'),
        ),

        // 禁用时段（2026-11-28 加：按日期+时段整段掐掉）
        (() => {
          const list = st.settings?.blackouts || []
          const upd = (arr) => save({ blackouts: arr })
          return h(
            'div',
            { style: S.card },
            h('div', { style: S.row }, h('b', null, '自唤醒 · 禁用时段')),
            h(
              'div',
              { style: S.tip },
              '这段时间一次都不醒。日期留空 = 每天都禁这一段；填了日期就只管那一天。',
            ),
            ...list.map((b, i) =>
              h(
                'div',
                { key: 'b' + i, style: { ...S.row, marginTop: 8 } },
                h('input', {
                  style: { ...S.input, width: 136 },
                  type: 'date',
                  value: b.date || '',
                  disabled: busy,
                  onChange: (e) => {
                    const a = list.slice()
                    a[i] = { ...a[i], date: e.target.value }
                    saveSoon({ blackouts: a })
                  },
                }),
                h(TimeBox, {
                  value: b.from,
                  disabled: busy,
                  onChange: (v) => {
                    const a = list.slice()
                    a[i] = { ...a[i], from: v }
                    saveSoon({ blackouts: a })
                  },
                }),
                h('span', { style: { fontSize: 11 } }, '→'),
                h(TimeBox, {
                  value: b.to,
                  disabled: busy,
                  onChange: (v) => {
                    const a = list.slice()
                    a[i] = { ...a[i], to: v }
                    saveSoon({ blackouts: a })
                  },
                }),
                h('input', {
                  style: { ...S.input, width: 116 },
                  type: 'text',
                  placeholder: '备注（可空）',
                  value: b.note || '',
                  disabled: busy,
                  onChange: (e) => {
                    const a = list.slice()
                    a[i] = { ...a[i], note: e.target.value.slice(0, 80) }
                    saveSoon({ blackouts: a })
                  },
                }),
                h(
                  'button',
                  { style: S.btn, disabled: busy, onClick: () => upd(list.filter((_, j) => j !== i)) },
                  '删除',
                ),
              ),
            ),
            h(
              'div',
              { style: { ...S.row, marginTop: 8 } },
              h(
                'button',
                {
                  style: S.btn,
                  disabled: busy,
                  onClick: () => upd([...list, { date: '', from: '00:00', to: '06:00', note: '' }]),
                },
                '＋ 加一条',
              ),
              list.length === 0
                ? h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '现在没有禁用时段')
                : null,
            ),
          )
        })(),

        // 闹钟（2026-11-28 加：关机期间不执行，必须让「该醒没醒」被看见）
        (() => {
          const al = st.alarms || { ok: false, items: [] }
          if (!al.ok) {
            return h(
              'div',
              { style: S.card },
              h('div', { style: S.row }, h('b', null, '闹钟')),
              h('div', { style: S.tip }, '读不到 schedule：' + (al.error || '未知原因')),
            )
          }
          const all = al.items || []
          // 2026-12-01：已结束的不占正位，只报个数
          const items = all.filter((x) => x.status === 'active' || x.overdue)
          const endedCount = all.length - items.length
          const over = items.filter((x) => x.overdue)

          // 2026-12-01：闹钟分类。三类命不一样，混在一张表里看不出轻重：
          //   心跳   —— 长期存在，谁都不该删
          //   自由链 —— 自由模式自己的，结束/换会话就该删
          //   事项   —— 食堂、提醒这类，谁都不许碰
          const kindOf = (t) => {
            const x = String(t || '')
            if (x.includes('【心跳】')) return 'heart'
            if (x.includes('【自由链】')) return 'chain'
            return 'task'
          }
          const GNAME = {
            heart: '💓 心跳 · 长期存在，不随自由模式删',
            chain: '🔁 自由模式链 · 结束/换会话会删',
            task: '📌 事项 · 不归自由模式管',
          }
          const grouped = []
          for (const g of ['heart', 'chain', 'task']) {
            const list = items.filter((x) => kindOf(x.title) === g)
            if (!list.length) continue
            grouped.push({ __group: true, key: 'g-' + g, label: GNAME[g] + ' · ' + list.length + ' 条' })
            for (const x of list) grouped.push(x)
          }
          return h(
            'div',
            { style: S.card },
            h(
              'div',
              { style: S.row },
              h('b', null, '闹钟'),
              h('span', { style: S.pill(false) }, '活跃 ' + (al.activeCount || 0)),
              endedCount
                ? h('span', { style: { ...S.pill(false), opacity: 0.6 } }, '已结束 ' + endedCount + ' 条（隐藏）')
                : null,
              over.length ? h('span', { style: { ...S.pill(false), color: 'var(--dsw-alias-state-warn-primary)' } }, '⚠️ 过期未执行 ' + over.length) : null,
            ),
            items.length === 0
              ? h('div', { style: S.tip }, endedCount ? '没有活跃的钟，' + endedCount + ' 条已结束。' : '当前没有任何定时任务。')
              : h(
                  'table',
                  { style: { borderCollapse: 'collapse', width: '100%', marginTop: 6 } },
                  h(
                    'thead',
                    null,
                    h(
                      'tr',
                      null,
                      h('th', { style: S.th }, '标题'),
                      h('th', { style: S.th }, '状态'),
                      h('th', { style: S.th }, '下次/已过'),
                      h('th', { style: S.th }, '上次投递'),
                    ),
                  ),
                  h(
                    'tbody',
                    null,
                    grouped.map((a) =>
                      a.__group
                        ? h(
                            'tr',
                            { key: a.key },
                            h(
                              'td',
                              { colSpan: 4, style: { ...S.td, fontWeight: 600, paddingTop: 12 } },
                              a.label,
                            ),
                          )
                        : h(
                        'tr',
                        { key: a.id },
                        h(
                          'td',
                          { style: S.td },
                          String(a.title || '').slice(0, 26),
                          a.overdue ? ' ⚠️' : '',
                        ),
                        h('td', { style: S.td }, a.status),
                        h(
                          'td',
                          { style: S.td },
                          a.overdue
                            ? '已过期 ' + (a.overdueMin > 60 ? Math.round(a.overdueMin / 60) + ' 小时' : a.overdueMin + ' 分钟')
                            : fmtLocal(a.scheduledAt),
                        ),
                        h('td', { style: { ...S.td, color: 'var(--dsw-alias-label-secondary)' } }, fmtLocal(a.lastAt)),
                      ),
                    ),
                  ),
                ),
            h(
              'div',
              { style: S.tip },
              'DSH 关着的时候闹钟不会执行；过期的会列在上面。开机后它只补最新的一次，中间那几次就真丢了——' +
                '所以过期数要当回事看。三类钟的命不一样：心跳谁都不许删、自由链结束就该删、事项谁都不许碰。',
            ),
          )
        })(),

        // 最近 7 天
        h(
          'div',
          { style: S.card },
          h('div', { style: { ...S.row, marginBottom: 6 } }, h('b', null, '最近 7 天')),
          h(
            'table',
            { style: { borderCollapse: 'collapse', width: '100%' } },
            h(
              'thead',
              null,
              h('tr', null, h('th', { style: S.th }, '日期'), h('th', { style: S.th }, '次数'), h('th', { style: S.th }, 'idle'), h('th', { style: S.th }, '分钟'), h('th', { style: S.th }, '最近一次')),
            ),
            h(
              'tbody',
              null,
              d7.map((d, i) => {
                const dd = d || {}
                const dayText = String(dd.day || '')
                return h(
                  'tr',
                  { key: 'd7-' + (dayText || i) },
                  h('td', { style: S.td }, dayText.slice(5)),
                  h('td', { style: S.td }, dd.count || ''),
                  h('td', { style: S.td }, dd.idle || ''),
                  h('td', { style: S.td }, dd.minutes || ''),
                  h('td', { style: { ...S.td, color: 'var(--dsw-alias-label-secondary)' } }, String(dd.last || '').slice(0, 22)),
                )
              }),
            ),
          ),
        ),

        // 近三天明细（2026-11-28 加：只读展示，替代「单独推送」）
        h(
          'div',
          { style: S.card },
          h('div', { style: { ...S.row, marginBottom: 6 } }, h('b', null, '近三天（含今天进行中）')),
          ...((Array.isArray(st.recent3) && st.recent3.length
            ? st.recent3.map((d, di) => {
                const dd = d || {}
                const dayText = String(dd.day || '')
                const dayItems = Array.isArray(dd.items) ? dd.items : []
                return h(
                  'div',
                  { key: 'r3-' + (dayText || di), style: { marginBottom: 8 } },
                  h(
                    'div',
                    { style: { fontSize: 12, fontWeight: 600, marginBottom: 2 } },
                    dayText.slice(5) +
                      (dayText && dayText === String(st.nowLocal || '').slice(0, 10) ? '（今天）' : '') +
                      '　' +
                      (dd.count || 0) +
                      ' 次 · ' +
                      (dd.minutes || 0) +
                      ' 分钟',
                  ),
                  dayItems.length === 0
                    ? h('div', { style: { ...S.tip, marginTop: 0 } }, '　这一天没醒过')
                    : dayItems.map((it, i) => {
                        const ii = it || {}
                        return h(
                          'div',
                          { key: 'r3i-' + dayText + '-' + i, style: { ...S.tip, marginTop: 0, color: 'var(--dsw-alias-label-primary)' } },
                          '　' +
                            String(ii.at || '').slice(11, 16) +
                            ' · ' +
                            (ii.idle ? '（idle，什么也没做）' : ii.did || '—') +
                            (ii.minutes ? ' · ' + ii.minutes + ' 分钟' : ''),
                        )
                      }),
                )
              })
            : [h('div', { key: 'r3-empty', style: S.tip }, '最近三天没有记录')])),
          h(
            'div',
            { style: S.tip },
            '这块只**读** `memory\\inner\\wake.jsonl` 的原始行——不总结、不写回、不进检索。' +
              '凝练仍然只有一处：交接单那一块。',
          ),
        ),

        // 30 天
        h(
          'div',
          { style: S.card },
          h('div', { style: S.row }, h('b', null, '30 天留存')),
          h(
            'div',
            { style: S.tip },
            '共 ' + (t30.rows || 0) + ' 条 · 合计 ' + (t30.minutes || 0) + ' 分钟 · 最早 ' + (t30.first ? String(t30.first).slice(0, 10) : '—'),
          ),
          h('div', { style: S.tip }, '超过 30 天的记录会在每次读取状态时自动删除' + (t30.dropped ? '（本次清了 ' + t30.dropped + ' 条）' : '（本次没清）') + '。'),
        ),

        // 今天明细
        st.today && Array.isArray(st.today.items) && st.today.items.length
          ? h(
              'div',
              { style: S.card },
              h('div', { style: { ...S.row, marginBottom: 6 } }, h('b', null, '今天醒过')),
              ...st.today.items.map((it, i) => {
                const ii = it || {}
                return h(
                  'div',
                  { key: 'i' + i, style: { ...S.tip, color: 'var(--dsw-alias-label-primary)' } },
                  String(ii.at || '').slice(11, 16) + ' · ' + (ii.idle ? '（idle）' : ii.did || '—') + (ii.minutes ? ' · ' + ii.minutes + ' 分钟' : ''),
                )
              }),
            )
          : null,

        msg ? h('div', { style: { ...S.tip, color: 'var(--dsw-alias-label-primary)' } }, msg) : null,
      )
    }

    return {
      __xu: { Page: WakePage },
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: 'wake', order: 55, label: () => '自唤醒 · 自由模式' }, Icon),
        )
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'wake' }, (props) => h(WakePage, { ...props })))
      },
    }
    })(require)

    const __xuHealth = (function (require) {

    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')
    const h = react.createElement

    const NS = 'health'
    const API = '/api/dsh-health/status'
    const PANEL_ID = 'health-dashboard'
    const PANEL_ORDER = 52

    const zh = {
      sidebarLabel: '体检',
      title: '系统体检',
      subtitle: '日常检查项：备份、快照、凭据、时钟、延后清单。红色表示需要处理。',
      refresh: '重新检查',
      loading: '检查中…',
      failed: '读不到体检数据：',
      allGreen: '全部正常',
      badUnit: '项严重',
      warnUnit: '项提醒',
      ok: '通过',
      warn: '提醒',
      bad: '严重',
      at: '检查时间',
      unavailable: '接口不可用：宿主没有 webServer，或插件行没启用。',
    }

    const en = {
      sidebarLabel: 'Health',
      title: 'System Health Check',
      subtitle: 'Daily checks: backups, snapshots, credentials, clock, and deferred list. Red indicates issues.',
      refresh: 'Re-check',
      loading: 'Checking…',
      failed: 'Cannot read health data: ',
      allGreen: 'All good',
      badUnit: 'critical',
      warnUnit: 'warnings',
      ok: 'ok',
      warn: 'warn',
      bad: 'critical',
      at: 'Checked at',
      unavailable: 'Endpoint unavailable: the host has no webServer, or this plugin row is disabled.',
    }

    const inject = ['slots', 'locale']

    const COLORS = {
      ok: 'var(--dsw-alias-state-success-primary, #2f9e44)',
      warn: 'var(--dsw-alias-state-warning-primary, #e8a33d)',
      bad: 'var(--dsw-alias-state-error-primary, #d64545)',
    }

    function HealthCard(props) {
      const t = props.t
      const [state, setState] = react.useState({ phase: 'loading', rows: [], bad: 0, warn: 0, at: '', error: '' })
      const [refreshing, setRefreshing] = react.useState(false)
      // D37: 卸载守卫 + 请求序号（只认最后一次 load 的响应）
      const aliveRef = react.useRef(true)
      const seqRef = react.useRef(0)

      react.useEffect(() => {
        aliveRef.current = true
        return () => { aliveRef.current = false }
      }, [])

      const load = react.useCallback((fresh) => {
        const seq = ++seqRef.current
        const force = fresh === true
        if (force) setRefreshing(true)
        setState((s) => ({ ...s, phase: 'loading', error: '' }))
        fetch(force ? API + '?fresh=1' : API, { credentials: 'same-origin' })
          .then((r) => r.text().then((text) => ({ status: r.status, text })))
          .then(({ status, text }) => {
            if (status !== 200) throw new Error(`${status}`)
            const body = JSON.parse(text)
            if (!body || body.ok !== true) throw new Error((body && body.error) || 'unknown')
            return body
          })
          .then((body) => {
            if (!aliveRef.current || seq !== seqRef.current) return
            // D36: 行项里 row.name/row.detail 裸取；非对象行直接丢弃，防止白屏
            const rows = Array.isArray(body.rows) ? body.rows.filter(function (x) { return x && typeof x === 'object' }) : []
            setState({ phase: 'ready', rows, bad: body.bad || 0, warn: body.warn || 0, at: body.at || '', error: '' })
          })
          .catch((error) => {
            if (!aliveRef.current || seq !== seqRef.current) return
            setState({ phase: 'error', rows: [], bad: 0, warn: 0, at: '', error: String((error && error.message) || error) })
          })
          .finally(() => {
            if (aliveRef.current && seq === seqRef.current && force) setRefreshing(false)
          })
      }, [])

      react.useEffect(() => { load() }, [load])

      if (state.phase === 'loading' && !state.rows.length) {
        return h('p', { style: { margin: 0, fontSize: 13, color: 'var(--dsw-alias-label-secondary)' } }, t('loading'))
      }
      if (state.phase === 'error') {
        return h('div', null, [
          h('p', { key: 'err', style: { margin: 0, fontSize: 13, color: COLORS.bad } }, t('failed') + (state.error || t('unavailable'))),
          h('button', {
            key: 'retry',
            type: 'button',
            onClick: load,
            style: { marginTop: 10, height: 32, padding: '0 14px', borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l4)', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', font: 'inherit', fontSize: 13, cursor: 'pointer' },
          }, t('refresh')),
        ])
      }

      const summary = state.bad > 0
        ? `${state.bad} ${t('badUnit')}` + (state.warn > 0 ? ` · ${state.warn} ${t('warnUnit')}` : '')
        : state.warn > 0
          ? `${state.warn} ${t('warnUnit')}`
          : t('allGreen')
      const summaryColor = state.bad > 0 ? COLORS.bad : state.warn > 0 ? COLORS.warn : COLORS.ok

      // Phase 2 UI: group rows by severity — bad & warn on top, ok in a compact 2-column grid.
      const renderRow = (row, i, compact) => h('div', {
        key: row.name + '-' + i,
        style: { display: 'flex', gap: 10, alignItems: 'flex-start', padding: compact ? '7px 0' : '9px 0', borderTop: '0.5px solid var(--dsw-alias-border-l4)' },
      }, [
        h('span', { key: 'dot', style: { flex: '0 0 auto', width: 8, height: 8, marginTop: 6, borderRadius: 4, background: COLORS[row.level] || COLORS.warn } }),
        h('div', { key: 'body', style: { minWidth: 0, flex: 1 } }, [
          h('div', { key: 'name', style: { fontSize: 13, fontWeight: 500, color: 'var(--dsw-alias-label-primary)' } }, row.name),
          h('div', { key: 'detail', style: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-word' } }, row.detail),
        ]),
      ])
      const byLevel = (lv) => state.rows.map((r, i) => ({ r, i })).filter((x) => (x.r.level || 'warn') === lv)
      const badRows = byLevel('bad'), warnRows = byLevel('warn'), okRows = byLevel('ok')
      const pill = (label, n, color) => h('span', { key: label, style: { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '3px 10px', borderRadius: 999, fontSize: 12, fontWeight: 500, color, border: '0.5px solid ' + color, background: 'rgba(148,163,184,.06)' } }, [
        h('span', { key: 'd', style: { width: 6, height: 6, borderRadius: 999, background: color } }),
        h('span', { key: 't' }, label + ' ' + n),
      ])

      const at = state.at ? new Date(state.at) : null
      const atText = at && !Number.isNaN(at.getTime())
        ? `${t('at')} ${at.toLocaleTimeString()}`
        : ''

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } }, [
        h('div', { key: 'head', style: { display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' } }, [
          pill(t('bad'), badRows.length, COLORS.bad),
          pill(t('warn'), warnRows.length, COLORS.warn),
          pill(t('ok') || '正常', okRows.length, COLORS.ok),
          h('span', { key: 'at', style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' } }, atText),
          h('button', {
            key: 'btn',
            type: 'button',
            onClick: function () { load(true) },
            disabled: refreshing,
            style: { marginLeft: 'auto', height: 32, padding: '0 14px', borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l4)', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', font: 'inherit', fontSize: 13, cursor: refreshing ? 'default' : 'pointer', opacity: refreshing ? 0.6 : 1 },
          }, refreshing ? t('loading') : t('refresh')),
        ]),
        badRows.length + warnRows.length > 0 ? h('div', { key: 'issues' }, [
          h('div', { key: 'h', style: { fontSize: 11, fontWeight: 600, letterSpacing: '0.06em', color: 'var(--dsw-alias-label-secondary)', marginBottom: 4 } }, '需要看'),
          badRows.length ? h('div', { key: 'b' }, badRows.map((x, i) => renderRow(x.r, x.i, false))) : null,
          warnRows.length ? h('div', { key: 'w' }, warnRows.map((x, i) => renderRow(x.r, x.i, false))) : null,
        ]) : null,
        okRows.length > 0 ? h('div', { key: 'ok' }, [
          h('div', { key: 'h', style: { fontSize: 11, fontWeight: 600, letterSpacing: '0.06em', color: 'var(--dsw-alias-label-secondary)', margin: '4px 0' } }, (t('ok') || '正常') + '（' + okRows.length + '）'),
          h('div', { key: 'grid', style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', columnGap: 24 } }, okRows.map((x, i) => renderRow(x.r, x.i, true))),
        ]) : null,
      ])
    }

    function HealthIcon(props) {
      const size = Number(props && props.size) || 16
      return h('svg', {
        viewBox: '0 0 16 16', width: size, height: size, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', 'data-dsh-panel-entry': PANEL_ID,
      }, [
        h('path', { key: 'pulse', d: 'M1.5 8h2.5l1.5-4 2.5 8 1.5-4h4.5' }),
      ])
    }

    function HealthPage(props) {
      const t = props.t
      // Phase 2 UI: rendered inside Xu-Core shell — drop the nested padding and duplicate big title.
      return h('div', { style: { color: 'var(--dsw-alias-label-primary)' } }, [
        h('p', { key: 'sub', style: { margin: '0 0 14px', fontSize: 12.5, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' } }, t('subtitle')),
        h(HealthCard, { key: 'card', t }),
      ])
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'health: dictionaries')
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: PANEL_ORDER,
        label: () => t('sidebarLabel'),
      }, HealthIcon)), 'health: sidebar entry')
      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
      }, (props) => h(HealthPage, { ...props, t }))), 'health: main panel')
    }

    exports.__xu = { Page: HealthPage, NS: NS, zh: zh, en: en }
    exports.apply = apply
    exports.inject = inject
    return module.exports
    })(require)

    const __xuShield = (function (require) {

    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')
    const h = react.createElement

    const NS = 'shield'
    const API = '/api/dsh-shield/data'
    const DAYS = 7
    const PANEL_ID = 'shield-dashboard'
    const PANEL_ORDER = 54

    const zh = {
      sidebarLabel: '护甲',
      title: '社交护甲',
      subtitle: '只读视图：外部通道命中记录。识别仅作提示，最终定性由用户与 Agent 共同决定。',
      refresh: '重新读取',
      loading: '读取中…',
      failed: '读不到护甲数据：',
      noData: '接口没给数据，稍后再试。',
      state: '开关',
      enabledOn: '已开启',
      enabledOff: '已关闭',
      stats: '近 {days} 天命中 {hit} 条 ｜ 攻击 {attack} / 注入 {injection} / 套话 {probing} / 支使 {action} ｜ 标错 {mislabel} 条',
      empty: '最近没有记录——这是好事',
      hits: '命中',
      feeling: '气话',
      labelAttack: '攻击',
      labelInjection: '注入',
      labelProbing: '套话',
      labelAction: '支使',
      labelBurst: '连发',
    }

    const en = {
      sidebarLabel: 'Shield',
      title: 'Social Shield',
      subtitle: 'Read-only view of external channel matches. Detection is advisory only.',
      refresh: 'Reload',
      loading: 'Loading…',
      failed: 'Cannot read shield data: ',
      noData: 'No data from the endpoint. Try again later.',
      state: 'Switch',
      enabledOn: 'On',
      enabledOff: 'Off',
      stats: '{days}d: {hit} hits ｜ attack {attack} / injection {injection} / probing {probing} / action {action} ｜ mislabel {mislabel}',
      empty: 'No records lately — that is good.',
      hits: 'hits',
      feeling: 'feeling',
      labelAttack: 'Attack',
      labelInjection: 'Injection',
      labelProbing: 'Probing',
      labelAction: 'Action',
      labelBurst: 'Burst',
    }

    const inject = ['slots', 'locale']

    const COLORS = {
      bg: 'var(--dsw-alias-bg-layer-3)',
      border: 'var(--dsw-alias-border-l4)',
      primary: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      tertiary: 'var(--dsw-alias-label-tertiary)',
      accent: 'var(--dsw-alias-state-success-primary, #2f9e44)',
      warn: 'var(--dsw-alias-state-warning-primary, #e8a33d)',
    }

    const LABEL_KEY = {
      attack: 'labelAttack',
      injection: 'labelInjection',
      probing: 'labelProbing',
      action: 'labelAction',
      burst: 'labelBurst',
    }

    // 极简 markdown 渲染：tactics.md 一份文件，面板直接美观点显示
    function inline(t, colors) {
      return t.split(/(\*\*[^*]+\*\*)/g).map((p, i) =>
        p.startsWith('**') && p.endsWith('**') && p.length > 4
          ? h('strong', { key: i, style: { color: colors.primary } }, p.slice(2, -2))
          : p)
    }

    function renderMd(text, colors) {
      if (!text) return null
      const out = []
      text.split('\n').forEach((line, i) => {
        const t = line.trim()
        if (!t) { out.push(h('div', { key: i, style: { height: 6 } })); return }
        if (t === '---') {
          out.push(h('hr', { key: i, style: { border: 0, borderTop: '1px solid ' + colors.border, margin: '10px 0' } }))
          return
        }
        const mh = t.match(/^(#{1,4})\s+(.*)$/)
        if (mh) {
          out.push(h('div', {
            key: i,
            style: { fontWeight: 700, fontSize: mh[1].length <= 2 ? 14 : 13, color: colors.primary, margin: '10px 0 4px' },
          }, inline(mh[2], colors)))
          return
        }
        if (t.startsWith('|')) {
          out.push(h('div', {
            key: i,
            style: { fontSize: 12, color: colors.secondary, whiteSpace: 'pre-wrap', fontFamily: 'ui-monospace, monospace', lineHeight: 1.5 },
          }, t))
          return
        }
        out.push(h('div', { key: i, style: { fontSize: 12.5, lineHeight: 1.65, color: colors.secondary } }, inline(t, colors)))
      })
      return out
    }

    // Phase 2 UI: renderMd override — adds pipe tables and > blockquotes; plain text unchanged.
    renderMd = function (text, colors) {
      if (!text) return null
      const out = []
      const lines = text.split('\n')
      for (let i = 0; i < lines.length; i++) {
        const t = lines[i].trim()
        if (!t) { out.push(h('div', { key: 'sp' + i, style: { height: 6 } })); continue }
        if (t === '---') { out.push(h('hr', { key: 'hr' + i, style: { border: 0, borderTop: '1px solid ' + colors.border, margin: '10px 0' } })); continue }
        const mh = t.match(/^(#{1,4})\s+(.*)$/)
        if (mh) { out.push(h('div', { key: 'h' + i, style: { fontWeight: 700, fontSize: mh[1].length <= 2 ? 14 : 13, color: colors.primary, margin: '10px 0 4px' } }, inline(mh[2], colors))); continue }
        if (t.startsWith('|')) {
          const rows = []
          while (i < lines.length && lines[i].trim().startsWith('|')) {
            const cells = lines[i].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(function (c) { return c.trim() })
            if (!cells.every(function (c) { return /^:?-{2,}:?$/.test(c) })) rows.push(cells)
            i++
          }
          i--
          if (rows.length) {
            out.push(h('div', { key: 'tbl' + i, style: { overflowX: 'auto', margin: '8px 0 12px' } },
              h('table', { style: { borderCollapse: 'collapse', width: '100%', fontSize: 12, color: colors.secondary } },
                h('tbody', null, rows.map(function (cells, ri) {
                  return h('tr', { key: ri, style: { borderBottom: '1px solid ' + colors.border, background: ri === 0 ? 'rgba(148,163,184,.08)' : 'transparent' } },
                    cells.map(function (c, ci) {
                      return h(ri === 0 ? 'th' : 'td', { key: ci, style: { padding: '6px 8px', textAlign: 'left', fontWeight: ri === 0 ? 600 : 400, color: ri === 0 ? colors.primary : colors.secondary, verticalAlign: 'top', lineHeight: 1.6, whiteSpace: 'normal' } }, inline(c, colors))
                    }))
                })))))
          }
          continue
        }
        if (t.startsWith('>')) {
          out.push(h('div', { key: 'q' + i, style: { borderLeft: '2px solid ' + colors.accent, padding: '2px 0 2px 10px', margin: '4px 0', fontSize: 12.5, lineHeight: 1.65, color: colors.secondary } }, inline(t.replace(/^>\s?/, ''), colors)))
          continue
        }
        out.push(h('div', { key: 'p' + i, style: { fontSize: 12.5, lineHeight: 1.65, color: colors.secondary } }, inline(t, colors)))
      }
      return out
    }

    function fmt(str, vars) {      return String(str).replace(/\{(\w+)\}/g, (m, k) => (vars[k] === undefined || vars[k] === null ? m : String(vars[k])))
    }

    function pad2(n) {
      return n < 10 ? '0' + n : String(n)
    }

    function timeText(at) {
      const d = new Date(at)
      if (!at || Number.isNaN(d.getTime())) return '--:--'
      return pad2(d.getHours()) + ':' + pad2(d.getMinutes())
    }

    function labelText(t, label) {
      const key = LABEL_KEY[label]
      return key ? t(key) : String(label || '—')
    }

    function RowItem(props) {
      const t = props.t
      const r = props.row || {}
      const hits = Array.isArray(r.hits) && r.hits.length ? r.hits.join('、') : ''
      const chip = {
        padding: '1px 7px',
        borderRadius: 999,
        border: '0.5px solid ' + COLORS.border,
        fontSize: 11,
        lineHeight: '16px',
        color: COLORS.secondary,
      }

      return h('div', {
        style: { padding: '10px 0', borderTop: '0.5px solid ' + COLORS.border },
      }, [
        h('div', {
          key: 'head',
          style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' },
        }, [
          h('span', { key: 'time', style: { fontSize: 12, color: COLORS.tertiary, fontVariantNumeric: 'tabular-nums' } }, timeText(r.at)),
          h('span', { key: 'from', style: { fontSize: 13, fontWeight: 600, color: COLORS.primary } }, r.from || '—'),
          r.channel ? h('span', { key: 'ch', style: chip }, String(r.channel)) : null,
          h('span', { key: 'lbl', style: chip }, labelText(t, r.label)),
        ]),
        h('div', {
          key: 'text',
          style: { marginTop: 4, fontSize: 13, lineHeight: '20px', color: COLORS.primary, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
        }, r.text || ''),
        hits ? h('div', { key: 'hits', style: { marginTop: 4, fontSize: 12, color: COLORS.secondary } }, t('hits') + '：' + hits) : null,
        r.feeling ? h('div', { key: 'feel', style: { marginTop: 4, fontSize: 12, color: COLORS.tertiary } }, t('feeling') + '：' + r.feeling) : null,
      ])
    }

    function ShieldCard(props) {
      const t = props.t
      const [state, setState] = react.useState({ phase: 'loading', data: null, error: '', tactics: '', busy: false, notice: '' })
      // D35/D37: 卸载守卫 / load 序号 / toggle 防连点锁
      const aliveRef = react.useRef(true)
      const loadSeqRef = react.useRef(0)
      const busyRef = react.useRef(false)

      react.useEffect(() => {
        aliveRef.current = true
        return () => { aliveRef.current = false }
      }, [])

      const load = react.useCallback(() => {
        const seq = ++loadSeqRef.current
        setState((s) => ({ ...s, phase: 'loading', error: '', notice: '' }))
        // 处置参考表：直接读 tactics.md（一份文件，不重复维护）
        fetch('/api/dsh-shield/tactics', { credentials: 'same-origin' })
          .then((r) => (r.ok ? r.json() : null))
          .then((b) => {
            if (!aliveRef.current || seq !== loadSeqRef.current) return
            if (b && b.ok && b.text) setState((s) => ({ ...s, tactics: b.text }))
          })
          .catch(() => {})
        fetch(API + '?days=' + DAYS, { credentials: 'same-origin' })
          .then((r) => r.text().then((text) => ({ status: r.status, text })))
          .then(({ status, text }) => {
            if (status !== 200) {
              let msg = String(status)
              try { const b = JSON.parse(text); if (b && b.error) msg = b.error } catch { /* 原样 */ }
              throw new Error(msg)
            }
            const body = JSON.parse(text)
            // D35: /data 成功体没有 ok 字段，失败体是 { ok:false, error }；这里判显式失败/非对象
            if (!body || typeof body !== 'object' || Array.isArray(body) || body.ok === false) {
              throw new Error((body && body.error) || 'unexpected response')
            }
            return body
          })
          .then((body) => {
            if (!aliveRef.current || seq !== loadSeqRef.current) return
            setState((s) => ({ ...s, phase: 'ready', data: body, error: '' }))
          })
          .catch((error) => {
            if (!aliveRef.current || seq !== loadSeqRef.current) return
            setState((s) => ({ ...s, phase: 'error', data: null, error: String((error && error.message) || error) }))
          })
      }, [])

      react.useEffect(() => { load() }, [load])

      // 开关：POST 写 flag
      // cur = 当前是否开启；传给接口的是「目标值」= 取反
      const toggle = react.useCallback(() => {
        if (busyRef.current) return
        const cur = !!(state.data && state.data.enabled === true)
        const next = cur ? '0' : '1'   // '1'=开启 '0'=关闭
        busyRef.current = true
        setState((s) => ({ ...s, busy: true, notice: '' }))
        fetch('/api/dsh-shield/toggle?enabled=' + next, {
          method: 'POST', credentials: 'same-origin', cache: 'no-store',
        }).then((r) => r.text().then((text) => ({ status: r.status, ok: r.ok, text })))
          .then(({ status, ok, text }) => {
            let j = null
            try { j = JSON.parse(text) } catch (e) {}
            if (!ok || status < 200 || status >= 300 || !j || j.ok !== true) throw new Error((j && j.error) || ('HTTP ' + status))
            return j
          })
          .then(() => {
            busyRef.current = false
            if (!aliveRef.current) return
            setState((s) => ({ ...s, busy: false }))
            load()
          })
          .catch((err) => {
            busyRef.current = false
            if (!aliveRef.current) return
            setState((s) => ({ ...s, busy: false, notice: '切换失败：' + String((err && err.message) || err) }))
          })
      }, [state.data, load])

      const refreshBtn = h('button', {
        key: 'r', type: 'button', onClick: load,
        style: { marginLeft: 'auto', height: 32, padding: '0 14px', borderRadius: 8, border: '0.5px solid ' + COLORS.border, background: COLORS.bg, color: COLORS.primary, font: 'inherit', fontSize: 13, cursor: 'pointer' },
      }, t('refresh'))

      if (state.phase === 'loading' && !state.data) {
        return h('p', { style: { margin: 0, fontSize: 13, color: COLORS.secondary } }, t('loading'))
      }
      if (state.phase === 'error') {
        return h('div', null, [
          h('p', { key: 'e', style: { margin: 0, fontSize: 13, color: COLORS.warn } }, t('failed') + state.error),
          h('p', { key: 'hint', style: { margin: '6px 0 0', fontSize: 12, color: COLORS.tertiary } }, t('noData')),
          h('button', {
            key: 'r', type: 'button', onClick: load,
            style: { marginTop: 10, height: 32, padding: '0 14px', borderRadius: 8, border: '0.5px solid ' + COLORS.border, background: COLORS.bg, color: COLORS.primary, font: 'inherit', fontSize: 13, cursor: 'pointer' },
          }, t('refresh')),
        ])
      }

      const d = state.data || {}
      const by = d.by || {}
      const on = d.enabled === true
      const rows = Array.isArray(d.rows) ? d.rows : []
      const statsText = fmt(t('stats'), {
        days: d.days === undefined ? DAYS : d.days,
        hit: d.hit === undefined ? 0 : d.hit,
        attack: by.attack === undefined ? 0 : by.attack,
        injection: by.injection === undefined ? 0 : by.injection,
        probing: by.probing === undefined ? 0 : by.probing,
        action: by.action === undefined ? 0 : by.action,
        mislabel: d.mislabel === undefined ? 0 : d.mislabel,
      })

      return h('div', null, [
        h('div', {
          key: 'head',
          style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 12 },
        }, [
          h('span', { key: 'lbl', style: { fontSize: 13, color: COLORS.secondary } }, t('state') + '：'),
          h('button', {
            key: 'v', type: 'button', onClick: toggle,
            disabled: state.busy,
            title: on ? '点一下关闭社交防御' : '点一下开启社交防御',
            style: {
              display: 'inline-flex', alignItems: 'center', gap: 6,
              padding: '5px 14px', borderRadius: 999,
              border: '1px solid ' + (on ? 'rgba(52,211,153,.38)' : COLORS.border),
              background: on ? 'rgba(34,197,94,.14)' : 'transparent',
              color: on ? '#86EFAC' : COLORS.secondary,
              font: 'inherit', fontSize: 13, fontWeight: 600, cursor: state.busy ? 'default' : 'pointer',
              opacity: state.busy ? 0.6 : 1,
              transition: 'background .15s',
            },
          }, [
            h('span', {
              key: 'dot',
              style: { width: 8, height: 8, borderRadius: 999, background: on ? '#86EFAC' : COLORS.tertiary, flex: '0 0 auto' },
            }),
            h('span', { key: 'txt' }, on ? '已开启（点关闭）' : '已关闭（点开启）'),
          ]),
          refreshBtn,
        ]),
        h('div', {
          key: 'stats',
          style: { padding: '12px 14px', borderRadius: 10, border: '0.5px solid ' + COLORS.border, background: COLORS.bg, fontSize: 13, lineHeight: '20px', color: COLORS.primary },
        }, statsText),
        state.notice ? h('p', { key: 'notice', style: { margin: '8px 0 0', fontSize: 12, color: COLORS.warn } }, state.notice) : null,
        rows.length > 0
          ? h('div', { key: 'list', style: { marginTop: 14 } }, rows.map((r, i) => h(RowItem, { key: i, t, row: r })))
          : h('p', { key: 'empty', style: { margin: '18px 0 0', fontSize: 13, color: COLORS.secondary } }, t('empty')),
        // 处置参考：直接渲染 tactics.md（一份文件，不重复维护）
        h('div', {
          key: 'tactics',
          style: { marginTop: 18, paddingTop: 12, borderTop: '1px solid ' + COLORS.border },
        }, [
          h('div', { key: 'hd', style: { fontSize: 13, fontWeight: 600, color: COLORS.primary, marginBottom: 8 } }, '处置参考（威胁等级 → 动作）'),
          h('div', {
            key: 'body',
            style: {
              margin: 0, maxHeight: 460, overflow: 'auto',
              background: COLORS.bg, padding: 12, borderRadius: 8, border: '0.5px solid ' + COLORS.border,
            },
          }, renderMd(state.tactics, COLORS) || h('span', { style: { fontSize: 12, color: COLORS.tertiary } }, '（读不到 tactics.md）')),
        ]),
      ])
    }

    function ShieldIcon(props) {
      const size = Number(props && props.size) || 16
      return h('svg', {
        viewBox: '0 0 16 16', width: size, height: size, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', 'data-dsh-panel-entry': PANEL_ID,
      }, [
        h('path', { key: 's', d: 'M8 1.8 L13.2 3.6 V8.2 C13.2 11.2 10.9 13.4 8 14.4 C5.1 13.4 2.8 11.2 2.8 8.2 V3.6 Z' }),
        h('path', { key: 'c', d: 'M5.8 8.1 L7.3 9.6 L10.4 6.4' }),
      ])
    }

    function ShieldPage(props) {
      const t = props.t
      return h('div', {
        style: { height: '100%', boxSizing: 'border-box', overflow: 'auto', padding: '28px 36px 48px', color: COLORS.primary },
      }, [
        h('h1', { key: 'title', style: { margin: '0 0 6px', fontSize: 20, fontWeight: 600, lineHeight: '28px' } }, t('title')),
        h('p', { key: 'sub', style: { margin: '0 0 18px', fontSize: 13, lineHeight: '20px', color: COLORS.secondary } }, t('subtitle')),
        h(ShieldCard, { key: 'card', t }),
      ])
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'shield: dictionaries')
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: PANEL_ORDER,
        label: () => t('sidebarLabel'),
      }, ShieldIcon)), 'shield: sidebar entry')
      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
      }, (props) => h(ShieldPage, { ...props, t }))), 'shield: main panel')
    }

    exports.__xu = { Page: ShieldPage, NS: NS, zh: zh, en: en }
    exports.apply = apply
    exports.inject = inject
    return module.exports
    })(require)

    // ===== merged shell: one sidebar entry "Xu-Core", five tabs =====
    var XU_TABS = [
      { id: 'overview', label: '总览' },
      { id: 'brain', label: '大脑' },
      { id: 'wake', label: '自唤醒' },
      { id: 'health', label: '体检' },
      { id: 'shield', label: '护甲' },
    ]
    var XU_COL = {
      primary: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      tertiary: 'var(--dsw-alias-label-tertiary)',
      border: 'var(--dsw-alias-border-l4)',
      bg: 'var(--dsw-alias-bg-layer-3)',
      accent: 'var(--dsw-alias-brand-primary)',
      bad: 'var(--dsw-alias-state-error-primary, #d64545)',
    }

    class XuErrorBoundary extends React.Component {
      constructor(props) { super(props); this.state = { error: null } }
      static getDerivedStateFromError(error) { return { error: error } }
      componentDidCatch(error) { try { console.error('[xu-core] tab crashed:', error) } catch (e) {} }
      render() {
        if (this.state.error) {
          return h('div', { style: { padding: 16, borderRadius: 10, border: '0.5px solid ' + XU_COL.border, color: XU_COL.bad, fontSize: 13 } }, '这个页签出错了：' + String((this.state.error && this.state.error.message) || this.state.error))
        }
        return this.props.children
      }
    }

    function XuIcon(props) {
      var size = (props && props.size) || 18
      return h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', 'data-dsh-panel-entry': 'xu-core' }, [
        h('path', { key: 'a', d: 'M4 12a8 8 0 0 1 16 0' }),
        h('path', { key: 'b', d: 'M7 12a5 5 0 0 1 10 0' }),
        h('circle', { key: 'c', cx: 12, cy: 12, r: 1.6, fill: 'currentColor', stroke: 'none' }),
        h('path', { key: 'd', d: 'M12 14v6' }),
      ])
    }

    async function xuJson(url) {
      // D33: 总览的每个请求都带超时，任何一个接口挂起都不会把整页拖成「读取中…」
      try {
        var ctl = typeof AbortController === 'function' ? new AbortController() : null
        var timer = ctl ? setTimeout(function () { try { ctl.abort() } catch (e) {} }, 4000) : null
        try {
          var opts = { credentials: 'same-origin' }
          if (ctl) opts.signal = ctl.signal
          var r = await fetch(url, opts)
          if (!r.ok) return null
          return await r.json()
        } finally {
          if (timer) clearTimeout(timer)
        }
      } catch (e) { return null }
    }

    async function xuCerebrumState() {
      var api = __xuCerebrum.__xu
      var ports = await api.ensurePorts()
      if (!ports || !ports.length) return null
      var token = null
      try { token = localStorage.getItem('cerebrum.token') } catch (e) {}
      for (var i = 0; i < ports.length; i += 1) {
        var ctl = typeof AbortController === 'function' ? new AbortController() : null
        var timer = ctl ? setTimeout(function () { try { ctl.abort() } catch (e) {} }, 4000) : null
        try {
          var init = {}
          if (token) init.headers = { 'x-cerebrum-token': token }
          if (ctl) init.signal = ctl.signal
          var r = await fetch(api.apiBase(ports[i]) + '/state', init)
          if (r.ok) return await r.json()
        } catch (e) {
        } finally {
          if (timer) clearTimeout(timer)
        }
      }
      return null
    }

    function XuOverview(props) {
      var [loading, setLoading] = useState(true)
      var [wake, setWake] = useState(null)
      var [shield, setShield] = useState(null)
      var [cs, setCs] = useState(null)
      var [err, setErr] = useState('')
      var pick = typeof props.onPick === 'function' ? props.onPick : function () {}
      var load = useCallback(function () {
        setLoading(true)
        Promise.all([xuJson('/api/dsh-wake/state'), xuJson('/api/dsh-shield/data?days=7'), xuCerebrumState()]).then(function (arr) {
          setWake(arr[0]); setShield(arr[1]); setCs(arr[2]); setErr(''); setLoading(false)
        }).catch(function (e) { setErr(String((e && e.message) || e)); setLoading(false) })
      }, [])
      useEffect(function () { load() }, [load])
      var cardStyle = { padding: '14px 16px', borderRadius: 12, border: '0.5px solid ' + XU_COL.border, background: XU_COL.bg, minWidth: 200, flex: '1 1 200px', cursor: 'pointer' }
      var cards = []
      var affect = cs && cs.affect ? cs.affect : null
      var emo = affect && affect.emotion ? affect.emotion : null
      var nm = (affect && affect.neuromods) || (cs && cs.neuromods) || null
      var pct = function (v) { return Math.round(Math.max(0, Math.min(1, Number(v) || 0)) * 100) + '%' }
      var padLine = affect ? ((emo ? emo.label : '平静') + ' · P ' + pct((Number(affect.valence) + 1) / 2) + ' · A ' + pct(affect.arousal) + ' · D ' + pct((Number(affect.dominance) + 1) / 2)) : '（没有取到大脑 API）'
      var neuroLine = nm ? ('DA ' + pct(nm.da) + ' · 5-HT ' + pct(nm.ser) + (Number(nm.ser) <= 0.55 ? ' ⚠近红线0.45' : '') + ' · NE ' + pct(nm.ne) + ' · ACh ' + pct(nm.ach) + ' · OT ' + pct(nm.ot) + ' · END ' + pct(nm.end)) : ''
      cards.push(h('div', { key: 'mood', style: cardStyle, onClick: function () { pick('brain') } }, [
        h('div', { key: 'h', style: { fontSize: 12, color: XU_COL.tertiary, marginBottom: 6 } }, '情绪与调质 →'),
        h('div', { key: 'v', style: { fontSize: 15, fontWeight: 600 } }, padLine),
        neuroLine ? h('div', { key: 'n', style: { fontSize: 12, color: XU_COL.secondary, marginTop: 6, lineHeight: '18px' } }, neuroLine) : null,
      ]))
      var mem = cs && cs.memory ? cs.memory : null
      var ruleCount = cs && (cs.skillCount != null ? cs.skillCount : (cs.skills && cs.skills.length))
      cards.push(h('div', { key: 'mem', style: cardStyle, onClick: function () { pick('brain') } }, [
        h('div', { key: 'h', style: { fontSize: 12, color: XU_COL.tertiary, marginBottom: 6 } }, '记忆量 →'),
        h('div', { key: 'v', style: { fontSize: 15, fontWeight: 600 } }, mem ? ((mem.episodes || 0) + ' 情景 · ' + (mem.concepts || 0) + ' 概念 · ' + (mem.permastore || 0) + ' 永久候选' + (ruleCount != null ? ' · ' + ruleCount + ' 规则' : '')) : '—'),
      ]))
      var today = wake && wake.today ? wake.today : null
      var freeOn = Boolean(wake && wake.free && wake.free.on)
      var lastWake = ''
      try {
        if (today && Array.isArray(today.items) && today.items.length) {
          var it = today.items[today.items.length - 1] || {}
          var when = it.at || it.time || it.when || it.startedAt || it.ts
          if (when) lastWake = String(when).replace('T', ' ').slice(5, 16)
        }
        if (!lastWake && wake && Array.isArray(wake.recent3) && wake.recent3.length) {
          var r0 = wake.recent3[wake.recent3.length - 1]
          lastWake = typeof r0 === 'string' ? r0 : String((r0 && (r0.date || r0.day)) || '')
        }
      } catch (e) {}
      cards.push(h('div', { key: 'wake', style: cardStyle, onClick: function () { pick('wake') } }, [
        h('div', { key: 'h', style: { fontSize: 12, color: XU_COL.tertiary, marginBottom: 6 } }, '自唤醒 →'),
        h('div', { key: 'v', style: { fontSize: 15, fontWeight: 600 } }, today ? ('今日 ' + (today.count || 0) + ' 次 · ' + (today.minutes || 0) + ' 分钟 · 自由模式:' + (freeOn ? '开' : '关') + (lastWake ? ' · 上次 ' + lastWake : '')) : '—'),
      ]))
      cards.push(h('div', { key: 'health', style: cardStyle, onClick: function () { pick('health') } }, [
        h('div', { key: 'h', style: { fontSize: 12, color: XU_COL.tertiary, marginBottom: 6 } }, '体检 →'),
        h('div', { key: 'v', style: { fontSize: 15, fontWeight: 600 } }, '不自动查 —— 点这里到「体检」页手动检查'),
      ]))
      var sd = shield ? (shield.data || shield) : null
      cards.push(h('div', { key: 'shield', style: cardStyle, onClick: function () { pick('shield') } }, [
        h('div', { key: 'h', style: { fontSize: 12, color: XU_COL.tertiary, marginBottom: 6 } }, '护甲 →'),
        h('div', { key: 'v', style: { fontSize: 15, fontWeight: 600 } }, sd ? ((sd.enabled === true ? '已开启' : '已关闭') + ' · 近 ' + (sd.days === undefined ? 7 : sd.days) + ' 天命中 ' + (sd.hit || 0)) : '—'),
      ]))
      return h('div', null, [
        h('div', { key: 'bar', style: { display: 'flex', gap: 10, alignItems: 'center', marginBottom: 14 } }, [
          h('span', { key: 's', style: { fontSize: 13, color: XU_COL.secondary } }, loading ? '读取中…' : (err ? '部分读取失败：' + err : '一眼看完（不会自动轮询）')),
          h('button', { key: 'r', type: 'button', onClick: function (e) { if (e && e.stopPropagation) e.stopPropagation(); load() }, style: { marginLeft: 'auto', height: 30, padding: '0 12px', borderRadius: 8, border: '0.5px solid ' + XU_COL.border, background: XU_COL.bg, color: XU_COL.primary, font: 'inherit', fontSize: 12, cursor: 'pointer' } }, '刷新'),
        ]),
        h('div', { key: 'grid', style: { display: 'flex', flexWrap: 'wrap', gap: 12 } }, cards),
        h('p', { key: 'hint', style: { marginTop: 16, fontSize: 12, color: XU_COL.tertiary } }, '点任意一张卡片，打开对应页签。'),
      ])
    }


    // Phase 2 UI: overview override — 2 main bento cards (此刻状态 / 记忆脉搏) + 3 status cards (自唤醒 / 体检 / 护甲).
    XuOverview = function (props) {
      var [loading, setLoading] = useState(true)
      var [wake, setWake] = useState(null)
      var [shield, setShield] = useState(null)
      var [cs, setCs] = useState(null)
      var [err, setErr] = useState('')
      var pick = typeof props.onPick === 'function' ? props.onPick : function () {}
      // D37: 卸载守卫 + 请求序号（只认最后一次 load 的结果）
      var aliveRef = useRef(true)
      var loadSeqRef = useRef(0)
      useEffect(function () {
        aliveRef.current = true
        return function () { aliveRef.current = false }
      }, [])
      var load = useCallback(function () {
        var seq = ++loadSeqRef.current
        setLoading(true)
        Promise.all([xuJson('/api/dsh-wake/state'), xuJson('/api/dsh-shield/data?days=7'), xuCerebrumState()]).then(function (arr) {
          if (!aliveRef.current || seq !== loadSeqRef.current) return
          setWake(arr[0]); setShield(arr[1]); setCs(arr[2]); setErr(''); setLoading(false)
        }).catch(function (e) {
          if (!aliveRef.current || seq !== loadSeqRef.current) return
          setErr(String((e && e.message) || e)); setLoading(false)
        })
      }, [])
      useEffect(function () { load() }, [load])

      var affect = cs && cs.affect ? cs.affect : null
      var emo = affect && affect.emotion ? affect.emotion : null
      var nm = (affect && affect.neuromods) || (cs && cs.neuromods) || null
      var mem = cs && cs.memory ? cs.memory : null
      var ruleCount = cs && (cs.skillCount != null ? cs.skillCount : (cs.skills && cs.skills.length))
      var clamp = function (v) { return Math.max(0, Math.min(1, Number(v) || 0)) }
      var pct = function (v) { return Math.round(clamp(v) * 100) + '%' }
      var thin = function (v, color, tick) {
        var p = clamp(v)
        var danger = tick != null && p <= tick + 0.12
        return h('div', { style: { position: 'relative', height: 5, borderRadius: 999, background: 'rgba(148,163,184,.20)', overflow: 'hidden', flex: '1 1 auto', minWidth: 54, maxWidth: 190 } }, [
          h('div', { key: 'f', style: { position: 'absolute', left: 0, top: 0, bottom: 0, width: (p * 100).toFixed(1) + '%', borderRadius: 999, background: color, opacity: danger ? 0.95 : 0.82 } }),
          tick != null ? h('div', { key: 't', style: { position: 'absolute', top: 0, bottom: 0, left: (tick * 100).toFixed(1) + '%', width: 2, marginLeft: -1, background: '#f87171', opacity: 0.85 } }) : null,
        ])
      }
      var row = function (key, label, v, color, tick) {
        var p = clamp(v)
        var danger = tick != null && p <= tick + 0.12
        return h('div', { key: key, style: { display: 'flex', alignItems: 'center', gap: 8 } }, [
          h('span', { key: 'l', style: { width: 34, fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', flex: '0 0 auto' } }, label),
          thin(v, color, tick),
          h('span', { key: 'v', style: { width: 34, textAlign: 'right', fontSize: 11, fontVariantNumeric: 'tabular-nums', color: danger ? '#f08a7a' : XU_COL.secondary } }, pct(v)),
        ])
      }
      var arrow = h('span', { key: 'arr', style: { marginLeft: 'auto', fontSize: 13, color: XU_COL.tertiary } }, '→')
      var cardHead = function (title) { return h('div', { key: 'hd', style: { display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, color: XU_COL.tertiary } }, [h('span', { key: 't' }, title), arrow]) }
      var mainCard = { padding: '16px 18px', borderRadius: 14, border: '0.5px solid ' + XU_COL.border, background: XU_COL.bg, cursor: 'pointer', flex: '1 1 300px', minWidth: 280, display: 'flex', flexDirection: 'column', gap: 10, boxSizing: 'border-box' }
      var smallCard = { padding: '13px 15px', borderRadius: 12, border: '0.5px solid ' + XU_COL.border, background: XU_COL.bg, cursor: 'pointer', flex: '1 1 210px', minWidth: 190, display: 'flex', flexDirection: 'column', gap: 6, boxSizing: 'border-box' }

      var nowCard
      if (!affect && !nm) {
        nowCard = h('div', { key: 'now', style: mainCard, onClick: function () { pick('brain') } }, [cardHead('此刻状态'), h('div', { key: 'na', style: { fontSize: 13, color: XU_COL.secondary } }, '（没有取到大脑 API）')])
      } else {
        var neuroDefs = [['DA', 'da', '#e0a24e'], ['5-HT', 'ser', '#64b5c9', 0.45], ['NE', 'ne', '#d98b8b'], ['ACh', 'ach', '#a99ad9'], ['OT', 'ot', '#7fc9a4'], ['END', 'end', '#cba3dd']]
        var nmCells = neuroDefs.map(function (d) {
          var raw = nm && typeof nm[d[1]] === 'number' ? nm[d[1]] : 0
          var tick = d[3] != null ? d[3] : null
          var danger = tick != null && clamp(raw) <= tick + 0.12
          return h('div', { key: d[0], style: { display: 'flex', alignItems: 'center', gap: 6 } }, [
            h('span', { key: 'l', style: { width: 32, fontSize: 10.5, color: 'var(--dsw-alias-label-tertiary)', flex: '0 0 auto' } }, d[0]),
            thin(raw, danger ? '#f0a08a' : d[2], tick),
            h('span', { key: 'v', style: { width: 28, textAlign: 'right', fontSize: 10.5, fontVariantNumeric: 'tabular-nums', color: XU_COL.secondary } }, pct(raw)),
          ])
        })
        nowCard = h('div', { key: 'now', style: mainCard, onClick: function () { pick('brain') } }, [
          cardHead('此刻状态'),
          h('div', { key: 'emo', style: { display: 'flex', alignItems: 'baseline', gap: 8 } }, [
            h('span', { key: 'w', style: { fontSize: 22, fontWeight: 650, letterSpacing: 0.3, color: XU_COL.primary } }, emo ? emo.label : '平静'),
            h('span', { key: 'i', style: { fontSize: 11, color: XU_COL.tertiary } }, emo && emo.intensity != null ? ('强度 ' + Number(emo.intensity).toFixed(2)) : ''),
          ]),
          affect ? h('div', { key: 'pad', style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 2 } }, [
            row('p', 'P', (Number(affect.valence) + 1) / 2, '#64b5c9'),
            row('a', 'A', affect.arousal, '#64b5c9'),
            row('d', 'D', (Number(affect.dominance) + 1) / 2, '#64b5c9'),
          ]) : null,
          nm ? h('div', { key: 'nm', style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '7px 14px', marginTop: 4, paddingTop: 10, borderTop: '1px solid ' + XU_COL.border } }, nmCells) : null,
        ])
      }

      var kpiDefs = [['情景', mem ? mem.episodes : null], ['概念', mem ? mem.concepts : null], ['永久候选', mem ? mem.permastore : null], ['规则', ruleCount]]
      var kpi = kpiDefs.map(function (d) {
        return h('div', { key: d[0], style: { padding: '10px 12px', borderRadius: 10, background: 'rgba(148,163,184,.07)', border: '0.5px solid ' + XU_COL.border } }, [
          h('div', { key: 'v', style: { fontSize: 24, fontWeight: 650, letterSpacing: -0.3, fontVariantNumeric: 'tabular-nums', color: XU_COL.primary, lineHeight: '30px' } }, d[1] == null ? '—' : String(d[1])),
          h('div', { key: 'l', style: { fontSize: 11.5, color: XU_COL.tertiary, marginTop: 2 } }, d[0]),
        ])
      })
      var memCard = h('div', { key: 'mem', style: mainCard, onClick: function () { pick('brain') } }, [
        cardHead('记忆脉搏'),
        h('div', { key: 'kpi', style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10, flex: '1 1 auto', alignContent: 'center' } }, kpi),
      ])

      var today = wake && wake.today ? wake.today : null
      var freeOn = Boolean(wake && wake.free && wake.free.on)
      var lastWake = ''
      try {
        if (today && Array.isArray(today.items) && today.items.length) {
          var it = today.items[today.items.length - 1] || {}
          var when = it.at || it.time || it.when || it.startedAt || it.ts
          if (when) lastWake = String(when).replace('T', ' ').slice(5, 16)
        }
      } catch (e) {}
      var sd = shield ? (shield.data || shield) : null
      var statusCard = function (key, title, dotColor, value, onClick) {
        return h('div', { key: key, style: smallCard, onClick: onClick }, [
          h('div', { key: 'hd', style: { display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, color: XU_COL.tertiary } }, [
            h('span', { key: 'dot', style: { width: 6, height: 6, borderRadius: 999, background: dotColor, flex: '0 0 auto' } }),
            h('span', { key: 't' }, title),
            h('span', { key: 'arr', style: { marginLeft: 'auto', fontSize: 13, color: XU_COL.tertiary } }, '→'),
          ]),
          h('div', { key: 'v', style: { fontSize: 13.5, fontWeight: 600, lineHeight: '20px', color: XU_COL.primary } }, value),
        ])
      }
      var wakeDot = wake && wake.settings && wake.settings.enabled === true ? '#5fbf8a' : 'var(--dsw-alias-label-tertiary)'
      var wakeVal = today ? ('今日 ' + (today.count || 0) + ' 次 · ' + (today.minutes || 0) + ' 分钟 · 自由模式' + (freeOn ? '开' : '关') + (lastWake ? ' · 上次 ' + lastWake : '')) : '—'
      var sdOn = sd && sd.enabled === true
      var shieldVal = sd ? ((sdOn ? '已开启' : '已关闭') + ' · 近 ' + (sd.days === undefined ? 7 : sd.days) + ' 天命中 ' + (sd.hit || 0)) : '—'
      var bottom = [
        statusCard('wake', '自唤醒', wakeDot, wakeVal, function () { pick('wake') }),
        statusCard('health', '体检', '#d9a85a', '不自动查 —— 点这里到「体检」页手动检查', function () { pick('health') }),
        statusCard('shield', '护甲', sd ? (sdOn ? '#5fbf8a' : 'var(--dsw-alias-label-tertiary)') : 'var(--dsw-alias-label-tertiary)', shieldVal, function () { pick('shield') }),
      ]

      var isFirstBootOrEmpty = !loading && (!cs || !mem || (mem.episodes || 0) === 0)
      var welcomeBanner = isFirstBootOrEmpty
        ? h('div', {
          key: 'welcome',
          style: {
            marginBottom: 14,
            padding: '12px 16px',
            borderRadius: 12,
            border: '0.5px solid ' + XU_COL.border,
            background: XU_COL.bg,
            fontSize: 12.5,
            lineHeight: 1.65,
            color: XU_COL.secondary,
          },
        }, [
          h('div', { key: 't', style: { fontWeight: 600, color: XU_COL.primary, marginBottom: 4 } },
            !cs ? '欢迎使用 Xu-Core · 首启与连接引导' : '欢迎使用 Xu-Core · 全新空工作区'),
          h('div', { key: 'b' },
            (!cs
              ? '当前尚未检测到运行中的大脑服务（或处于首次初始化阶段）。'
              : '当前为全新空库（0 条情景记忆），将在日常对话中逐步积累情景与概念。')
            + ' 为保护您的模型额度与隐私，「自唤醒」和「社交护甲」均已默认关闭，您可在对应页签按需开启；如需自定义 Agent 人设，可参考 docs/templates/ 在工作区配置 SOUL.md、us.md 与 tone.md。'),
        ])
        : null

      return h('div', null, [
        h('div', { key: 'bar', style: { display: 'flex', gap: 10, alignItems: 'center', marginBottom: 14 } }, [
          h('span', { key: 's', style: { fontSize: 13, color: XU_COL.secondary } }, loading ? '读取中…' : (err ? '部分读取失败：' + err : '一眼看完（不会自动轮询）')),
          h('button', { key: 'r', type: 'button', onClick: function (e) { if (e && e.stopPropagation) e.stopPropagation(); load() }, style: { marginLeft: 'auto', height: 30, padding: '0 12px', borderRadius: 8, border: '0.5px solid ' + XU_COL.border, background: XU_COL.bg, color: XU_COL.primary, font: 'inherit', fontSize: 12, cursor: 'pointer' } }, '刷新'),
        ]),
        welcomeBanner,
        h('div', { key: 'bento', style: { display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'stretch' } }, [nowCard, memCard]),
        h('div', { key: 'row3', style: { display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 12 } }, bottom),
        h('p', { key: 'hint', style: { marginTop: 16, fontSize: 12, color: XU_COL.tertiary } }, '点任意一张卡片，打开对应页签。'),
      ])
    }

    function XuShell(props) {
      var [tab, setTab] = useState('overview')
      // P0-05: 预拉端口但不阻塞渲染——config 挂起/失败时，不依赖它的页签（自唤醒/体检/护甲）照常可用；
      // 总览/大脑各自按需等待 ensurePorts（带超时），不会把整个壳卡死在「准备中…」。
      useEffect(function () {
        __xuCerebrum.__xu.ensurePorts()
      }, [])
      var content = null
      if (tab === 'overview') content = h(XuOverview, Object.assign({}, props, { onPick: setTab }))
      else if (tab === 'brain') content = h(__xuCerebrum.__xu.Page, props)
      else if (tab === 'wake') content = h(__xuWake.__xu.Page, props)
      else if (tab === 'health') content = h(__xuHealth.__xu.Page, Object.assign({}, props, { t: props.xuTHealth }))
      else content = h(__xuShield.__xu.Page, Object.assign({}, props, { t: props.xuTShield }))
      return h('div', { className: 'xu-core-panel', style: { height: '100%', boxSizing: 'border-box', overflow: 'auto', padding: '28px 36px 48px', color: XU_COL.primary } }, [
        h('div', { key: 'head', style: { display: 'flex', alignItems: 'center', gap: 12, marginBottom: 14, minHeight: 30 } }, [
          h('h1', { key: 't', style: { margin: 0, fontSize: 20, fontWeight: 600, lineHeight: '28px' } }, 'Xu-Core'),
          h('span', { key: 's', style: { fontSize: 12, color: XU_COL.tertiary } }, '工作台 · 记忆与系统状态'),
          h('span', { key: 'st', style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11, color: XU_COL.secondary, border: '0.5px solid ' + XU_COL.border, borderRadius: 999, padding: '3px 10px', whiteSpace: 'nowrap' } }, [
            h('span', { key: 'd', style: { width: 6, height: 6, borderRadius: 999, background: '#5fbf8a' } }),
            h('span', { key: 'tx' }, '运行中'),
          ]),
        ]),
        h('div', { key: 'tabs', 'data-xu-tabs': '1', style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 18, borderBottom: '0.5px solid ' + XU_COL.border, paddingBottom: 10 } },
          XU_TABS.map(function (t) {
            var active = t.id === tab
            return h('button', {
              key: t.id, type: 'button', 'data-xu-tab': t.id, onClick: function () { setTab(t.id) },
              style: {
                appearance: 'none', border: '0.5px solid ' + (active ? XU_COL.accent : XU_COL.border),
                background: active ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
                color: active ? XU_COL.primary : XU_COL.secondary,
                borderRadius: 999, padding: '5px 14px', font: 'inherit', fontSize: 13, fontWeight: active ? 600 : 400, cursor: 'pointer',
              },
            }, t.label)
          })
        ),
        h(XuErrorBoundary, { key: tab }, content),
      ])
    }

    function apply(ctx) {
      ctx.effect(function () { return ctx.locale.register('health', { zh: __xuHealth.__xu.zh, en: __xuHealth.__xu.en }) }, 'xu-core:locale:health')
      ctx.effect(function () { return ctx.locale.register('shield', { zh: __xuShield.__xu.zh, en: __xuShield.__xu.en }) }, 'xu-core:locale:shield')
      var tHealth = ctx.locale.bind('health')
      var tShield = ctx.locale.bind('shield')
      // 输入框流光环：挂在 root effect 上，卸载时 dispose（删 DOM / style / 监听器）
      try {
        var ctl = __xuCerebrum.__xu.installBeam()
        if (ctl) ctx.effect(function () { return function () { try { ctl.dispose() } catch (e) {} } }, 'xu-core:beam')
      } catch (e) {}
      ctx.effect(function () { return ctx.slots.inject('sidebar.panellist', function () {
        return ctx.slots.register({ name: 'sidebar.panellist', id: 'xu-core', order: 50, label: function () { return 'Xu-Core' } }, XuIcon)
      }) }, 'xu-core:sidebar')
      ctx.effect(function () { return ctx.slots.inject('main', function () {
        return ctx.slots.register({ name: 'main', key: 'xu-core' }, function (props) {
          return h(XuShell, Object.assign({}, props, { xuTHealth: tHealth, xuTShield: tShield }))
        })
      }) }, 'xu-core:main')
    }

    var inject = ['slots', 'locale']
    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
