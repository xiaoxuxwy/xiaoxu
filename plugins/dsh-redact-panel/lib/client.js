/**
 * dsh-redact-panel — 左栏面板（Client 半）
 *
 * 入口：sidebar.panellist 的 id='redact'（图标），面板：main 的 key='redact'。
 * 数据：GET /api/redact/state；改设置 POST /api/redact/set；批量脱敏 POST /api/redact/batch。
 *
 * 2026-12-01 改版：四个固定目录（1.未脱密 / 2.已脱密 / 3.处理还原后 / 4.映射表），
 * 不再有 vault\r-* 那一套。样式只用主题 token（--dsw-alias-*），纯 h()，不用 JSX。
 */
window.__ModuleLoader__.load({
  id: 'dsh-redact-panel',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const API = '/api/redact/state'
    const API_SET = '/api/redact/set'
    const API_BATCH = '/api/redact/batch'

    const DIR_ORDER = ['pending', 'masked', 'restored', 'maps']
    const DIR_LABEL = {
      pending: '1.未脱密（主扫描）',
      masked: '2.已脱密',
      restored: '3.处理还原后',
      maps: '4.映射表',
    }

    async function getState() {
      const r = await fetch(API, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return r.json()
    }

    async function postJson(url, body) {
      const r = await fetch(url, {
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
        padding: '12px 14px',
        marginBottom: 12,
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
        width: 300,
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
      td: { padding: '3px 8px 3px 0', fontSize: 12, verticalAlign: 'top' },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: 11 },
      pill: (on) => ({
        display: 'inline-block',
        padding: '1px 8px',
        borderRadius: 9,
        fontSize: 11,
        marginRight: 6,
        color: on ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        border: on ? '1px solid var(--dsw-alias-brand-primary)' : '1px solid var(--dsw-alias-border-l2)',
        fontWeight: on ? 600 : 400,
      }),
      barOuter: {
        height: 10,
        borderRadius: 5,
        background: 'var(--dsw-alias-bg-layer-2)',
        border: '1px solid var(--dsw-alias-border-l2)',
        overflow: 'hidden',
        width: 210,
        boxSizing: 'border-box',
      },
      barInner: { height: '100%', background: 'var(--dsw-alias-brand-primary)' },
      progressLabel: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, minWidth: 58 },
      progressNum: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      tip: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11, marginTop: 6, lineHeight: 1.55 },
      cellSub: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11, marginTop: 1 },
    }

    function base(p) {
      const s = String(p || '')
      const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'))
      return i >= 0 ? s.slice(i + 1) : s
    }

    function shortTime(v) {
      const s = String(v || '')
      const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(s)
      return m ? `${m[2]}-${m[3]} ${m[4]}:${m[5]}` : s || '—'
    }

    function sizeText(kb) {
      const n = Number(kb) || 0
      return n >= 1024 ? (n / 1024).toFixed(1) + ' MB' : n + ' KB'
    }

    async function copyText(text) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch {
        /* 落到下面的兜底 */
      }
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(ta)
        return ok
      } catch {
        return false
      }
    }

    /** 盾牌 + 一道遮挡条：脱敏 = 把东西盖住 */
    function Icon({ size = 20, active }) {
      const c = active ? 'var(--dsw-alias-brand-primary)' : 'currentColor'
      return h(
        'svg',
        { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': true, style: { display: 'block' } },
        h('path', {
          d: 'M12 2.7 4.6 5.5v6c0 4.5 3 7.9 7.4 9.5 4.4-1.6 7.4-5 7.4-9.5v-6L12 2.7z',
          fill: 'none',
          stroke: c,
          strokeWidth: 1.7,
          strokeLinejoin: 'round',
          opacity: active ? 1 : 0.85,
        }),
        h('path', {
          d: 'M8.4 10.2h7.2M8.4 13h7.2',
          stroke: c,
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          opacity: active ? 1 : 0.8,
        }),
        h('rect', { x: 7.6, y: 15.1, width: 8.8, height: 2.2, rx: 1.1, fill: c, opacity: active ? 1 : 0.9 }),
      )
    }

    function RedactPage() {
      const [st, setSt] = useState(null)
      const [err, setErr] = useState('')
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const [newDir, setNewDir] = useState('')
      const [newTerm, setNewTerm] = useState('')
      const prevRunning = useRef(false)

      const reload = useCallback(async () => {
        try {
          setSt(await getState())
          setErr('')
        } catch (e) {
          setErr(String((e && e.message) || e))
        }
      }, [])

      const jobRunning = !!(st && st.job && !st.job.finishedAt)

      // 有任务在跑：2 秒一次；平时 60 秒一次
      useEffect(() => {
        const t = setInterval(reload, jobRunning ? 2000 : 60_000)
        return () => clearInterval(t)
      }, [reload, jobRunning])

      // 任务刚结束时再拉一次：让两张表立刻反映新结果
      useEffect(() => {
        if (prevRunning.current && !jobRunning) reload()
        prevRunning.current = jobRunning
      }, [jobRunning, reload])

      useEffect(() => {
        reload()
      }, [reload])

      const flash = useCallback((t) => {
        setMsg(t)
        setTimeout(() => setMsg(''), 3000)
      }, [])

      const save = useCallback(
        async (patch) => {
          setBusy(true)
          setMsg('')
          try {
            const j = await postJson(API_SET, patch)
            setSt(j)
            flash('已保存')
          } catch (e) {
            flash('保存失败：' + String((e && e.message) || e))
          } finally {
            setBusy(false)
          }
        },
        [flash],
      )

      const startBatch = useCallback(async () => {
        setBusy(true)
        setMsg('')
        try {
          const j = await postJson(API_BATCH, {})
          setSt(await getState())
          flash(
            j.note ||
              '开始脱敏：' + (j.job ? j.job.total - j.job.done : 0) + ' 个文件（进度 2 秒刷新一次）',
          )
        } catch (e) {
          flash('启动失败：' + String((e && e.message) || e))
        } finally {
          setBusy(false)
        }
      }, [flash])

      const doCopy = useCallback(
        async (text) => {
          const ok = await copyText(text)
          flash(ok ? '已复制：' + text : '复制失败（浏览器不给剪贴板权限）')
        },
        [flash],
      )

      if (err && !st) {
        return h('div', { style: S.wrap }, h('div', { style: S.h1 }, '脱敏'), h('div', { style: S.sub }, '读状态失败：' + err))
      }
      if (!st) {
        return h('div', { style: S.wrap }, h('div', { style: S.h1 }, '脱敏'), h('div', { style: S.sub }, '加载中…'))
      }

      const dirs = st.dirs || {}
      const dirsExist = st.dirsExist || {}
      const masked = st.masked || []
      const pending = st.pending || []
      const job = st.job || null
      const scanDirs = st.scanDirs || []

      // ---- 进度（文档 / PDF 两条分母分开）----
      const allFiles = []
      for (const g of pending) for (const f of g.files || []) allFiles.push(f)
      const docFiles = allFiles.filter((f) => /\.(docx|xlsx)$/i.test(f.name))
      const pdfFiles = allFiles.filter((f) => /\.pdf$/i.test(f.name))
      const running = !!(job && !job.finishedAt)
      const num = (v) => Number(v) || 0
      const docTotal = running ? num(job.totalDocs) : docFiles.length
      const docDone = running ? num(job.doneDocs) : docFiles.filter((f) => f.masked).length
      const pdfTotal = running ? num(job.totalPdf) : pdfFiles.length
      const pdfDone = running ? num(job.donePdf) : pdfFiles.filter((f) => f.masked).length
      const pctOf = (d, t) => (t > 0 ? Math.min(100, Math.round((d * 100) / t)) : 0)
      const directoryMissing = allFiles.length === 0 && dirsExist.pending === false
      const customTerms = st.customTerms || []
      const termHits = (job && job.termHits) || {}

      const todoCount = pending.reduce((a, g) => a + (g.files || []).filter((f) => !f.masked).length, 0)

      return h(
        'div',
        { style: S.wrap },

        h('div', { style: S.h1 }, '脱敏'),
        h('div', { style: S.sub }, '本地文档脱敏的总开关与扫描清单 · 四个目录可配置，映射表请妥善保留'),

        // 1. 开关
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: S.row },
            h('span', { style: { fontSize: 13, fontWeight: 600 } }, '脱敏开关'),
            h(
              'button',
              { style: st.enabled ? S.btnOn : S.btn, disabled: busy, onClick: () => save({ enabled: !st.enabled }) },
              st.enabled ? '开' : '关',
            ),
            h('span', { style: S.pill(st.enabled) }, st.enabled ? '正常' : '停用中'),
          ),
          h('div', { style: S.tip }, '关了之后 redact.py 所有命令都会拒绝执行（打印提示并 exit 4）。'),
        ),

        // 2. 已脱敏材料（4.映射表 里的 *.json）
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: { ...S.row, marginBottom: 6 } },
            h('b', null, '已脱敏材料'),
            h('span', { style: S.pill(false) }, masked.length + ' 份映射表'),
            dirs.maps ? h('span', { style: { ...S.mono, color: 'var(--dsw-alias-label-secondary)' }, title: dirs.maps }, base(dirs.maps) + '\\') : null,
          ),
          masked.length === 0
            ? h('div', { style: S.tip }, '还没有脱敏过任何文件')
            : h(
                'table',
                { style: { borderCollapse: 'collapse', width: '100%' } },
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    h('th', { style: S.th }, '文件名'),
                    h('th', { style: S.th }, '时间'),
                    h('th', { style: S.th }, '实体数'),
                    h('th', { style: S.th }, '存放位置'),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  masked.map((m) =>
                    h(
                      'tr',
                      { key: m.mapPath },
                      h(
                        'td',
                        { style: S.td },
                        (m.files && m.files[0] && m.files[0].name) || base(m.source) || '—',
                        h('div', { style: S.cellSub }, m.error || '源：' + (base(m.source) || '—')),
                      ),
                      h('td', { style: S.td }, shortTime(m.createdAt)),
                      h('td', { style: S.td }, String(m.entities || 0)),
                      h('td', { style: S.td }, h('span', { style: S.mono, title: m.mapPath }, m.map)),
                    ),
                  ),
                ),
              ),
          h('div', { style: S.tip }, '映射表长期保留，不自动删除；同一份材料再脱一次会另存成 <原名>-2.map.json，不覆盖旧表。'),
        ),

        // 3. 进度条（静态总数 / 有任务时切动态）
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: { ...S.row, marginBottom: 8 } },
            h('b', { style: { marginRight: 4 } }, '脱敏进度'),
            running ? h('span', { style: S.pill(true) }, '正在跑') : null,
          ),
          // 文档处理（.docx / .xlsx）
          h(
            'div',
            { style: S.row },
            h('span', { style: S.progressLabel }, '文档处理'),
            docTotal > 0
              ? h('div', { style: S.barOuter }, h('div', { style: { ...S.barInner, width: pctOf(docDone, docTotal) + '%' } }))
              : null,
            h(
              'span',
              { style: S.progressNum },
              docTotal > 0
                ? docDone + ' / ' + docTotal + '（' + pctOf(docDone, docTotal) + '%）'
                : directoryMissing
                  ? '1.未脱密 目录还没建'
                  : '没有 .docx / .xlsx',
            ),
          ),
          // PDF 处理（.pdf，单独一条分母）
          h(
            'div',
            { style: { ...S.row, marginTop: 6 } },
            h('span', { style: S.progressLabel }, 'PDF 处理'),
            pdfTotal > 0
              ? h('div', { style: S.barOuter }, h('div', { style: { ...S.barInner, width: pctOf(pdfDone, pdfTotal) + '%' } }))
              : null,
            h(
              'span',
              { style: S.progressNum },
              pdfTotal > 0 ? pdfDone + ' / ' + pdfTotal + '（' + pctOf(pdfDone, pdfTotal) + '%）' : '没有 PDF',
            ),
          ),
          running && job.kind === 'pdf' && job.current
            ? h(
                'div',
                { style: { ...S.tip, paddingLeft: 68 } },
                job.page > 0
                  ? '正在 OCR：' + base(job.current) + ' 第 ' + job.page + ' 页 / 共 ' + (job.pages || '?') + ' 页'
                  : '正在渲染：' + base(job.current),
              )
            : running && job.current
              ? h('div', { style: { ...S.tip, paddingLeft: 68 } }, '正在处理：' + base(job.current))
              : null,
          !running && job && job.finishedAt
            ? h(
                'div',
                { style: S.tip },
                '上次批量：' +
                  (num(job.totalDocs) + num(job.totalPdf) > 0
                    ? '文档 ' + num(job.doneDocs) + '/' + num(job.totalDocs) + ' · PDF ' + num(job.donePdf) + '/' + num(job.totalPdf) + ' 成功'
                    : (job.done || 0) + ' / ' + (job.total || 0) + ' 成功') +
                  (job.errors && job.errors.length ? ' · ' + job.errors.length + ' 条错误' : '') +
                  ' · ' +
                  shortTime(job.finishedAt),
              )
            : null,
          h(
            'div',
            { style: S.tip },
            '文档走规则层（身份证 / 手机 / 银行卡）；PDF 先取文字层，取不到才 200dpi 渲染走 OCR（产物是 2.已脱密 里的 .docx）。人名、机构、项目代号靠下面的自定义词。',
          ),
        ),

        // 4. 未脱敏材料（1.未脱密 为主，再加额外扫描目录）
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: { ...S.row, marginBottom: 6 } },
            h('b', null, '未脱敏材料'),
            h('span', { style: S.pill(todoCount > 0) }, todoCount + ' 个待处理'),
            h('span', { style: { flex: 1 } }),
            h(
              'button',
              {
                style: todoCount > 0 && !running && st.enabled ? S.btnOn : S.btn,
                disabled: busy || running || !st.enabled || todoCount === 0,
                title: !st.enabled
                  ? '脱敏开关关着，先打开'
                  : running
                    ? '上一批还在跑'
                    : todoCount === 0
                      ? '没有要处理的文件'
                      : '逐个跑 redact.py mask：产物进 2.已脱密，映射表进 4.映射表',
                onClick: startBatch,
              },
              running ? '正在脱敏…' : '开始脱敏',
            ),
          ),
          pending.length === 0
            ? h('div', { style: S.tip }, '没有扫描结果')
            : pending.map((g) =>
                h(
                  'div',
                  { key: g.dir, style: { marginBottom: 10 } },
                  h(
                    'div',
                    { style: { fontSize: 12, fontWeight: 600, marginBottom: 2 }, title: g.dir },
                    g.dir,
                    g.dir === dirs.pending ? h('span', { style: { ...S.pill(false), marginLeft: 6 } }, '主目录') : null,
                  ),
                  g.error
                    ? h('div', { style: { ...S.tip, marginTop: 0, color: 'var(--dsw-alias-state-warn-primary)' } }, '读不到：' + g.error)
                    : (g.files || []).length === 0
                      ? h('div', { style: { ...S.tip, marginTop: 0 } }, '这个目录里没有 .docx / .xlsx / .pdf / .doc')
                      : h(
                          'table',
                          { style: { borderCollapse: 'collapse', width: '100%' } },
                          h(
                            'thead',
                            null,
                            h(
                              'tr',
                              null,
                              h('th', { style: S.th }, '文件名'),
                              h('th', { style: S.th }, '大小'),
                              h('th', { style: S.th }, '修改时间'),
                              h('th', { style: S.th }, '状态'),
                            ),
                          ),
                          h(
                            'tbody',
                            null,
                            (g.files || []).map((f) =>
                              h(
                                'tr',
                                { key: f.path },
                                h('td', { style: S.td }, f.name),
                                h('td', { style: S.td }, sizeText(f.sizeKB)),
                                h('td', { style: S.td }, shortTime(f.mtime)),
                                h('td', { style: S.td }, h('span', { style: S.pill(!!f.masked) }, f.masked ? '已脱敏·未改动' : '未脱敏')),
                              ),
                            ),
                          ),
                        ),
                ),
              ),
          h('div', { style: S.tip }, '只扫一层，不递归；.docx / .xlsx / .pdf 都能跑，.doc 要先另存成 .docx，列出来只是让你知道有它。'),
          (() => {
            const errs = (job && job.errors) || []
            if (!errs.length) return null
            return h(
              'details',
              { style: { marginTop: 6 } },
              h('summary', { style: { cursor: 'pointer', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '上次批量的错误（' + errs.length + '）'),
              ...errs.slice(0, 5).map((e, i) =>
                h('div', { key: 'err' + i, style: { ...S.tip, color: 'var(--dsw-alias-label-primary)' } }, (e.file ? base(e.file) + '：' : '') + (e.error || '')),
              ),
              errs.length > 5 ? h('div', { style: S.tip }, '…还有 ' + (errs.length - 5) + ' 条') : null,
            )
          })(),
        ),

        // 5. 自定义脱敏词（项目代号 / 内部叫法 / 特定职级；和 --terms 叠加）
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: { ...S.row, marginBottom: 6 } },
            h('b', null, '自定义脱敏词'),
            h('span', { style: S.pill(customTerms.length > 0) }, customTerms.length + ' 个词'),
          ),
          customTerms.length === 0
            ? h(
                'div',
                { style: S.tip },
                '还没有自定义词。项目代号、内部叫法、特定职级这类规则认不出来的，加在这里——和词表走同一套替换逻辑。',
              )
            : h(
                'table',
                { style: { borderCollapse: 'collapse', width: '100%' } },
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    h('th', { style: S.th }, '词'),
                    h('th', { style: S.th }, '这次批量命中'),
                    h('th', { style: S.th }, ''),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  customTerms.map((t) =>
                    h(
                      'tr',
                      { key: t },
                      h('td', { style: S.td }, t),
                      h('td', { style: S.td }, h('span', { style: S.pill((termHits[t] || 0) > 0) }, (termHits[t] || 0) + ' 处')),
                      h(
                        'td',
                        { style: S.td },
                        h(
                          'button',
                          {
                            style: S.btn,
                            disabled: busy,
                            onClick: () => save({ customTerms: customTerms.filter((x) => x !== t) }),
                          },
                          '删除',
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          h(
            'div',
            { style: { ...S.row, marginTop: 8 } },
            h('input', {
              style: S.input,
              type: 'text',
              placeholder: '例：星辰计划 / 内部代号 / P7',
              value: newTerm,
              onChange: (e) => setNewTerm(e.target.value),
              onKeyDown: (e) => {
                if (e.key === 'Enter' && newTerm.trim()) {
                  save({ customTerms: [...customTerms, newTerm.trim()] })
                  setNewTerm('')
                }
              },
            }),
            h(
              'button',
              {
                style: S.btn,
                disabled: busy || !newTerm.trim(),
                onClick: () => {
                  if (!newTerm.trim()) return
                  save({ customTerms: [...customTerms, newTerm.trim()] })
                  setNewTerm('')
                },
              },
              '＋ 添加',
            ),
          ),
          h(
            'div',
            { style: S.tip },
            '和 redact.py 的 --terms 词表叠加（不覆盖）；最多 50 条、单条 ≤40 字。命中数按「上一次批量」统计。',
          ),
        ),

        // 6. 存放位置（四个固定目录 + 额外扫描目录）
        h(
          'div',
          { style: S.card },
          h('div', { style: { ...S.row, marginBottom: 6 } }, h('b', null, '存放位置')),
          ...DIR_ORDER.map((k) =>
            h(
              'div',
              { key: k, style: { ...S.row, marginBottom: 4 } },
              h('span', { style: { ...S.label, minWidth: 104 } }, DIR_LABEL[k]),
              h('span', { style: { ...S.mono, flex: 1, wordBreak: 'break-all' } }, dirs[k] || '—'),
              h('span', { style: S.pill(!!dirsExist[k]) }, dirsExist[k] ? '在' : '还没建'),
              h('button', { style: S.btn, onClick: () => doCopy(dirs[k] || '') }, '复制路径'),
            ),
          ),
          h('div', { style: { ...S.tip, marginTop: 8, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, '额外扫描目录（可选）'),
          scanDirs.length === 0
            ? h('div', { style: S.tip }, '没有额外目录。1.未脱密 是主扫描目录，不用重复加。')
            : scanDirs.map((d, i) =>
                h(
                  'div',
                  { key: d, style: { ...S.row, marginBottom: 4 } },
                  h('span', { style: { ...S.label, minWidth: 104 } }, '额外 ' + (i + 1)),
                  h('span', { style: { ...S.mono, flex: 1, wordBreak: 'break-all' } }, d),
                  h('button', { style: S.btn, onClick: () => doCopy(d) }, '复制路径'),
                  h(
                    'button',
                    {
                      style: S.btn,
                      disabled: busy,
                      onClick: () => save({ scanDirs: scanDirs.filter((x) => x !== d) }),
                    },
                    '删除',
                  ),
                ),
              ),
          h(
            'div',
            { style: { ...S.row, marginTop: 8 } },
            h('input', {
              style: S.input,
              type: 'text',
              placeholder: '额外扫描目录的完整路径',
              value: newDir,
              onChange: (e) => setNewDir(e.target.value),
              onKeyDown: (e) => {
                if (e.key === 'Enter' && newDir.trim()) {
                  save({ scanDirs: [...scanDirs, newDir.trim()] })
                  setNewDir('')
                }
              },
            }),
            h(
              'button',
              {
                style: S.btn,
                disabled: busy || !newDir.trim(),
                onClick: () => {
                  if (!newDir.trim()) return
                  save({ scanDirs: [...scanDirs, newDir.trim()] })
                  setNewDir('')
                },
              },
              '＋ 添加目录',
            ),
          ),
          h('div', { style: S.tip }, '配置写在 ~/.dsh/redact-panel/redact-settings.json，redact.py 启动时读同一份（开关 + 默认输出路径都用它）。'),
        ),

        msg ? h('div', { style: { ...S.tip, color: 'var(--dsw-alias-label-primary)' } }, msg) : null,
      )
    }

    // 「额外目录在不在」面板拿不到（后端只为四个固定目录算 dirsExist），这里不显示假状态
    function isDirLike() {
      return false
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: 'redact', order: 56, label: () => '脱敏' }, Icon),
        )
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'redact' }, () => h(RedactPage, null)))
      },
    }
  },
})
