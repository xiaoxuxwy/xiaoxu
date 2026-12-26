// dsh-vpn-exit-guard · Client half
// 左侧插件栏入口「VPN 守卫」+ 一整页后台设置：开关、巡逻间隔、立即体检、重新上岗、日志。
window.__ModuleLoader__.load({
  id: 'dsh-vpn-exit-guard',
  factory: function (require) {
    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef

    var API = '/api/dsh-vpn-exit-guard'
    var REGIONS = [['HK', '香港'], ['US', '美国'], ['TW', '台湾'], ['JP', '日本']]

    var CSS = `
.vg-wrap{box-sizing:border-box;height:100%;overflow:auto;padding:24px 32px;color:var(--dsw-alias-label-primary);font-size:13px;font-variant-numeric:tabular-nums}
.vg-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.vg-title{margin:0;font-size:16px;font-weight:600}
.vg-badge{border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:2px 10px;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.vg-sub{font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.6}
.vg-card{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:16px 18px;margin-top:14px;max-width:780px}
.vg-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:8px 0}
.vg-label{min-width:86px;font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.vg-switch{appearance:none;width:40px;height:22px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:transparent;position:relative;cursor:pointer;padding:0;flex:none}
.vg-switch::after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-label-secondary);transition:left .15s}
.vg-switch[aria-checked="true"]{border-color:var(--dsw-alias-brand-primary)}
.vg-switch[aria-checked="true"]::after{left:20px;background:var(--dsw-alias-brand-primary)}
.vg-switch[disabled]{opacity:.5;cursor:default}
.vg-num{width:72px;background:transparent;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:5px 8px;color:inherit;font-size:13px;font-family:inherit;outline:none}
.vg-num:focus{border-color:var(--dsw-alias-brand-primary)}
.vg-text{flex:1;min-width:150px;max-width:280px;background:transparent;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:5px 8px;color:inherit;font-size:12.5px;font-family:inherit;outline:none}
.vg-text:focus{border-color:var(--dsw-alias-brand-primary)}
.vg-select{background:transparent;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:5px 8px;color:var(--dsw-alias-label-primary);font-size:12.5px;font-family:inherit;outline:none;max-width:280px}
.vg-select:focus{border-color:var(--dsw-alias-brand-primary)}
.vg-btn{background:transparent;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;color:var(--dsw-alias-label-primary);font-size:12px;padding:5px 14px;cursor:pointer;font-family:inherit}
.vg-btn:hover{border-color:var(--dsw-alias-brand-primary)}
.vg-btn[disabled]{opacity:.5;cursor:default}
.vg-btn.vg-primary{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.vg-msg{font-size:12px;margin-top:8px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;line-height:1.6}
.vg-kv{display:grid;grid-template-columns:104px minmax(0,1fr);gap:5px 12px;font-size:12px;margin-top:10px}
.vg-k{color:var(--dsw-alias-label-secondary)}
.vg-v{word-break:break-all;line-height:1.55}
.vg-logs{background:rgba(127,127,127,.07);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:10px 12px;font-family:ui-monospace,Consolas,monospace;font-size:11.5px;line-height:1.6;white-space:pre-wrap;max-height:260px;overflow:auto;margin-top:8px}
.vg-hint{font-size:12px;line-height:1.7;color:var(--dsw-alias-label-secondary);margin:8px 0 0}
.vg-err{font-size:12px;color:var(--dsw-alias-brand-primary);margin-top:8px}
`

    function Icon(props) {
      var s = (props && props.size) || 16
      return h('svg', {
        viewBox: '0 0 24 24', width: s, height: s, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', style: { display: 'block' },
      },
        h('path', { d: 'M12 2.8 19.2 5.6v5.9c0 4.3-2.9 7.7-7.2 9.7-4.3-2-7.2-5.4-7.2-9.7V5.6L12 2.8z' }),
        h('path', { d: 'M8.3 12.1 11 14.8l4.8-5.2' }),
      )
    }

    function statusOf(st) {
      if (!st) return { text: '读取中…', emoji: '⏳' }
      if (st.status === 'tripped') return { text: '已触发断网 · 待重新上岗', emoji: '🚫' }
      if (st.enabled) return { text: '守卫中 · 每 ' + st.intervalMinutes + ' 分钟', emoji: '🛡️' }
      return { text: '已停用', emoji: '⏸️' }
    }

    function GuardPage() {
      var [data, setData] = useState(null)
      var [err, setErr] = useState('')
      var [busy, setBusy] = useState(false)
      var [msg, setMsg] = useState('')
      var [intervalInput, setIntervalInput] = useState('30')
      var dirtyRef = useRef(false)
      var [wifiInput, setWifiInput] = useState('@The_Mixc')
      var wifiDirtyRef = useRef(false)
      var prefsInitRef = useRef(false)
      var [regionSel, setRegionSel] = useState('HK')
      var [nodeSel, setNodeSel] = useState('')
      var [exactIpInput, setExactIpInput] = useState('')
      var exactDirtyRef = useRef(false)

      var absorb = function (j) {
        if (j && j.ok) {
          setData(j)
          setErr('')
          if (!dirtyRef.current) setIntervalInput(String(j.state.intervalMinutes))
          if (!wifiDirtyRef.current) setWifiInput(String(j.state.ssid || ''))
          if (!exactDirtyRef.current) setExactIpInput(String(j.state.exactIp || ''))
          if (!prefsInitRef.current) {
            prefsInitRef.current = true
            setRegionSel(j.state.region || 'HK')
            var avail0 = j.available && j.available.clash
            var nodes0 = (avail0 && avail0.ok && avail0.nodes && avail0.nodes[j.state.region]) || []
            setNodeSel(j.state.node && nodes0.indexOf(j.state.node) >= 0 ? j.state.node : (nodes0[0] || ''))
          }
          return true
        }
        setErr((j && j.error) || '接口返回错误')
        return false
      }

      var load = function (silent) {
        fetch(API, { headers: { accept: 'application/json' } })
          .then(function (r) { return r.json().catch(function () { return null }) })
          .then(function (j) {
            if (!absorb(j) && !silent) setErr(function (e) { return e || '读取失败' })
          })
          .catch(function (e) { if (!silent) setErr('读取失败：' + (e && e.message || e)) })
      }

      useEffect(function () {
        load(false)
        var t = setInterval(function () { load(true) }, 10000)
        return function () { clearInterval(t) }
      }, [])

      var post = function (path, body) {
        setBusy(true)
        setMsg('')
        return fetch(API + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body || {}),
        })
          .then(function (r) {
            return r.json().catch(function () { return null }).then(function (j) {
              if (j && j.ok) { absorb(j); return j }
              setMsg('操作失败：' + ((j && j.error) || ('HTTP ' + r.status + ' · 接口没有返回 ok')))
              return null
            })
          })
          .catch(function (e) { setMsg('操作失败：' + (e && e.message || e)); return null })
          .finally(function () { setBusy(false) })
      }

      var st = data && data.state
      var status = statusOf(st)

      var onToggle = function () {
        if (!st || busy) return
        var next = !st.enabled
        post('/settings', { enabled: next }).then(function (j) {
          if (j) setMsg(next ? '守卫已启用，每 ' + j.state.intervalMinutes + ' 分钟检查一次。' : '守卫已停用。')
        })
      }

      var onSaveInterval = function () {
        if (busy) return
        var n = Number(intervalInput)
        if (!Number.isInteger(n) || n < 1 || n > 1440) {
          setMsg('间隔要写 1 到 1440 之间的整数（分钟）。')
          return
        }
        post('/settings', { intervalMinutes: n }).then(function (j) {
          if (j) {
            dirtyRef.current = false
            setIntervalInput(String(j.state.intervalMinutes))
            setMsg('间隔已保存：每 ' + j.state.intervalMinutes + ' 分钟巡逻一次。')
          }
        })
      }

      var onProbe = function () {
        if (busy) return
        post('/check', {}).then(function (j) {
          if (!j) return
          var p = j.state.lastProbe
          if (!p) return
          if (p.skipped) setMsg('现在不在 ' + (j.state.ssid || '所选 Wi-Fi') + '，跳过体检。')
          else if (p.ok) setMsg('体检通过：' + p.facts.join(' '))
          else setMsg('体检未通过：' + p.reasons.join('，'))
        })
      }

      var onRearm = function () {
        if (busy) return
        post('/rearm', {}).then(function (j) {
          if (j) setMsg('已重新上岗：每 ' + j.state.intervalMinutes + ' 分钟检查一次。')
        })
      }

      var onSaveWifi = function () {
        if (busy) return
        var s = String(wifiInput || '').trim()
        if (!s) { setMsg('Wi-Fi 名称不能空着。'); return }
        post('/settings', { ssid: s }).then(function (j) {
          if (j) {
            wifiDirtyRef.current = false
            setWifiInput(String(j.state.ssid))
            setMsg('盯的 Wi-Fi 已保存：' + j.state.ssid + '（当前连着：' + ((j.available && j.available.currentSsid) || '无') + '）')
          }
        })
      }

      var onSwitchNode = function (nodeName) {
        if (busy) return
        if (!nodeName) { setMsg('这个地区下面没有可选节点。'); return }
        post('/switch-node', { region: regionSel, node: nodeName }).then(function (j) {
          if (!j) return
          setRegionSel(j.state.region)
          setNodeSel(j.state.node || '')
          var lp = j.state.lastProbe
          setMsg('已切到「' + nodeName + '」：守卫现在要求出口 ' + j.state.region + (lp && lp.facts ? '，实测 ' + lp.facts.join(' ') : '') + '。')
        })
      }

      var onModeChange = function (e) {
        if (busy) return
        var m = e.target.value
        post('/settings', { mode: m }).then(function (j) {
          if (j) setMsg('守卫方式已改为：' + (m === 'node' ? '详细节点守卫（必须是所选节点）' : '地区守卫（在该地区内即可）') + '。')
        })
      }

      var onSaveExactIp = function () {
        if (busy) return
        var ip = String(exactIpInput || '').trim()
        post('/settings', { exactIp: ip }).then(function (j) {
          if (j) {
            exactDirtyRef.current = false
            setExactIpInput(String(j.state.exactIp || ''))
            setMsg(j.state.exactIp ? '精确出口 IP 已保存：' + j.state.exactIp + '。不论哪种方式都会要求出口 IP 完全相同。' : '已清空精确出口 IP（只按地区/节点判）。')
          }
        })
      }

      var onDetect = function () {
        if (busy) return
        post('/detect', {}).then(function (j) {
          if (!j) return
          var c = j.available && j.available.clash
          if (c && c.ok) setMsg('侦测到 VPN 节点接口：' + (c.provider || '') + '（组：' + c.group + '）')
          else {
            var vp = j.available && j.available.vpn
            var who = vp && vp.clients && vp.clients.length ? vp.clients.join(' + ') : ''
            var px = vp && vp.proxy ? ' · 代理 ' + vp.proxy.host + ':' + vp.proxy.port : ''
            setMsg('没侦测到节点接口：' + ((c && c.error) || '未知') + '。' +
              (who ? '检测到 ' + who + ' 在跑' + px + '，但没有节点 API，只能按出口做地区/精确 IP 守卫。' : '地区/精确 IP 守卫仍可用。'))
          }
        })
      }

      if (!data) {
        return h('div', { className: 'vg-wrap' },
          h('style', null, CSS),
          h('div', { className: 'vg-head' }, h('h1', { className: 'vg-title' }, 'VPN 守卫')),
          err ? h('div', { className: 'vg-err' }, err) : h('div', { className: 'vg-sub', style: { marginTop: '12px' } }, '读取中…'),
        )
      }

      var kv = function (k, v) {
        return [h('div', { key: k + '-k', className: 'vg-k' }, k), h('div', { key: k + '-v', className: 'vg-v' }, v)]
      }
      var avail = data.available || {}
      var clash = avail.clash || { ok: false, error: '加载中' }
      var vpnSignals = avail.vpn || {}
      var genericVpn = ''
      if (vpnSignals.clients && vpnSignals.clients.length) genericVpn += vpnSignals.clients.join(' + ')
      if (vpnSignals.proxy && vpnSignals.proxy.host) genericVpn += (genericVpn ? ' · ' : '') + '代理 ' + vpnSignals.proxy.host + ':' + vpnSignals.proxy.port
      if (vpnSignals.tun) genericVpn += (genericVpn ? ' · ' : '') + 'TUN 在线'
      var installedList = avail.installed || []
      var installedText = installedList.map(function (x) { return x.name + (x.version ? ' ' + x.version : '') + (x.running ? '（运行中）' : '（没在跑）') }).join('、')
      var nodesByRegion = (clash.ok && clash.nodes) || {}
      var regionNodes = nodesByRegion[regionSel] || []
      var effNode = regionNodes.indexOf(nodeSel) >= 0 ? nodeSel : (regionNodes[0] || '')
      var regionLabel = function (code) {
        for (var i = 0; i < REGIONS.length; i++) if (REGIONS[i][0] === code) return REGIONS[i][1]
        return code
      }
      var rows = [
        kv('盯的 Wi-Fi', st.ssid || '—'),
        kv('守卫方式', st.mode === 'node' ? '详细节点守卫（锁定所选节点）' : '地区守卫（在该地区内即可）'),
        kv('出口要求', (st.region || 'HK') + '（' + regionLabel(st.region) + '）'),
        kv('精确 IP', st.exactIp || '不限'),
        kv('VPN 当前节点', clash.ok ? (clash.now + '（组：' + clash.group + '）') : ('读不到节点接口：' + (clash.error || ''))),
        kv('上次检查', st.lastCheck || '—'),
        kv('上次结果', st.lastResult || '—'),
        kv('上次成功', st.lastOk || '—'),
        kv('下次检查', st.nextCheckAt || (st.enabled && st.status === 'armed' ? '…' : '—')),
      ]
      if (st.status === 'tripped') {
        rows.push(kv('断网触发', st.trippedAt || '—'))
        rows.push(kv('触发原因', st.tripReason || '—'))
      }
      var p = st.lastProbe
      if (p) {
        rows.push(kv('上次体检', p.at || '—'))
        rows.push(kv('体检结果', p.skipped ? '不在 ' + (st.ssid || '') + '，跳过' : (p.ok ? p.facts.join(' ') : p.reasons.join('，'))))
      }

      return h('div', { className: 'vg-wrap' },
        h('style', null, CSS),
        h('div', { className: 'vg-head' },
          h('h1', { className: 'vg-title' }, 'VPN 守卫'),
          h('span', { className: 'vg-badge' }, status.emoji + ' ' + status.text),
        ),
        h('div', { className: 'vg-sub', style: { marginTop: '6px' } },
          '只盯 Wi-Fi「' + (st.ssid || '') + '」；' + (st.mode === 'node' ? '详细节点守卫：必须是所选节点' : '地区守卫：在该地区内即可') +
          '；出口要求 ' + (st.region || 'HK') + '（' + regionLabel(st.region) + '）' + (st.exactIp ? ' + 精确 IP ' + st.exactIp : '') + '。'),
        h('div', { className: 'vg-card' },
          h('div', { className: 'vg-row' },
            h('span', { className: 'vg-label' }, '启用守卫'),
            h('button', {
              type: 'button', className: 'vg-switch', role: 'switch',
              'aria-checked': st.enabled ? 'true' : 'false', 'aria-label': '启用守卫',
              disabled: busy, onClick: onToggle,
            }),
            h('span', { className: 'vg-sub' }, st.enabled ? '已启用' : '已停用'),
          ),
          h('div', { className: 'vg-row' },
            h('span', { className: 'vg-label' }, '巡逻间隔'),
            h('input', {
              type: 'number', className: 'vg-num', min: 1, max: 1440, step: 1,
              value: intervalInput, 'aria-label': '巡逻间隔（分钟）',
              onChange: function (e) { dirtyRef.current = true; setIntervalInput(e.target.value) },
              onKeyDown: function (e) { if (e.key === 'Enter') onSaveInterval() },
            }),
            h('span', { className: 'vg-sub' }, '分钟'),
            h('button', { type: 'button', className: 'vg-btn', disabled: busy, onClick: onSaveInterval }, '保存间隔'),
            h('span', { className: 'vg-sub' }, '1–1440 分钟'),
          ),
          h('p', { className: 'vg-hint' },
            '守卫每轮检查：VPN 软件/代理端口/TUN 是否在线、出口属地是否符合要求（' +
            (st.mode === 'node' ? '必须是所选节点 + 地区一致' : '地区内即可') + (st.exactIp ? ' + 出口 IP 必须是 ' + st.exactIp : '') + '）。' +
            '同一轮连试 3 次（间隔 12 秒）都失败 → 断开「' + (st.ssid || '') +
            '」并停下；触发后等你重连再点「重新上岗」。'),
        ),
        h('div', { className: 'vg-card' },
          h('div', { className: 'vg-row' },
            h('span', { className: 'vg-label' }, '盯哪个 Wi-Fi'),
            h('input', {
              type: 'text', className: 'vg-text', list: 'vg-wifi-list', value: wifiInput,
              'aria-label': '盯哪个 Wi-Fi', placeholder: 'Wi-Fi 名称',
              onChange: function (e) { wifiDirtyRef.current = true; setWifiInput(e.target.value) },
              onKeyDown: function (e) { if (e.key === 'Enter') onSaveWifi() },
            }),
            h('button', { type: 'button', className: 'vg-btn', disabled: busy, onClick: onSaveWifi }, '保存 Wi-Fi'),
            h('datalist', { id: 'vg-wifi-list' },
              (avail.wifi || []).map(function (w) { return h('option', { key: w, value: w }) }),
            ),
          ),
          h('div', { className: 'vg-sub' },
            '当前连着：' + (avail.currentSsid || '（没有连 Wi-Fi）') + '。能从已保存的和扫得到的 Wi-Fi 里选，也可以手填。'),
          h('div', { className: 'vg-row', style: { marginTop: '14px' } },
            h('span', { className: 'vg-label' }, '守卫方式'),
            h('select', {
              className: 'vg-select', 'aria-label': '守卫方式', value: st.mode || 'region', disabled: busy,
              onChange: onModeChange,
            },
              h('option', { value: 'region' }, '地区守卫（在该地区内即可）'),
              h('option', { value: 'node' }, '详细节点守卫（锁定所选节点）'),
            ),
            h('button', { type: 'button', className: 'vg-btn', disabled: busy, onClick: onDetect }, '重新侦测 VPN'),
          ),
          h('div', { className: 'vg-row' },
            h('span', { className: 'vg-label' }, '出口节点'),
            h('select', {
              className: 'vg-select', 'aria-label': '出口地区', value: regionSel, disabled: busy || !clash.ok,
              onChange: function (e) { setRegionSel(e.target.value); setNodeSel('') },
            }, REGIONS.map(function (p) { return h('option', { key: p[0], value: p[0] }, p[1] + '（' + p[0] + '）') })),
            h('select', {
              key: 'vg-nodes-' + regionSel,
              className: 'vg-select', 'aria-label': '具体节点', value: effNode, disabled: busy || !clash.ok || !regionNodes.length,
              onChange: function (e) { setNodeSel(e.target.value) },
            }, regionNodes.map(function (n) { return h('option', { key: n, value: n }, n) })),
            h('button', { type: 'button', className: 'vg-btn', disabled: busy || !clash.ok || !effNode, onClick: function () { onSwitchNode(effNode) } }, '切换节点'),
          ),
          clash.ok
            ? h('div', { className: 'vg-sub' },
                '接口：' + (clash.provider || '') + ' · 组「' + clash.group + '」当前节点：' + clash.now +
                '。切换后实测出口属地，一致才成功（不一致自动切回）；旧的精确 IP 若与新节点不符会被清空。' +
                (st.mode === 'node' ? ' 详细节点守卫：当前选中节点必须等于上面选的节点，被软件换掉也会算不合格。' : ' 地区守卫：只要出口在该地区内即可，不管具体哪个节点。'))
            : h('div', { className: 'vg-err' },
                'VPN 节点接口：' + (clash.error || '未知') + '。' +
                (genericVpn ? '检测到：' + genericVpn + '。' : '') +
                '地区守卫和精确出口 IP 仍可用（会走它的代理查出口）；但无法列出/切换节点' +
                (st.mode === 'node' ? '，详细节点守卫也没法核对——请改回地区守卫。' : '。')),
          h('div', { className: 'vg-sub' },
            '本机已安装的 VPN：' + (installedText || '没在卸载列表里认出 VPN 软件')),
          h('div', { className: 'vg-row' },
            h('span', { className: 'vg-label' }, '精确出口 IP'),
            h('input', {
              type: 'text', className: 'vg-text', value: exactIpInput, 'aria-label': '精确出口 IP', placeholder: '留空 = 不限 IP',
              onChange: function (e) { exactDirtyRef.current = true; setExactIpInput(e.target.value) },
              onKeyDown: function (e) { if (e.key === 'Enter') onSaveExactIp() },
            }),
            h('button', { type: 'button', className: 'vg-btn', disabled: busy, onClick: onSaveExactIp }, '保存 IP'),
          ),
          h('div', { className: 'vg-sub' },
            '填了「精确出口 IP」后，不论哪种守卫方式，都还要求实测出口 IP 与它完全相同（IPv4 或 IPv6，留空清掉）。'),
        ),
        h('div', { className: 'vg-card' },
          h('div', { className: 'vg-row' },
            h('button', { type: 'button', className: 'vg-btn', disabled: busy, onClick: onProbe }, '立即体检（只看，不断网）'),
            st.status === 'tripped'
              ? h('button', { type: 'button', className: 'vg-btn vg-primary', disabled: busy, onClick: onRearm }, '重新上岗')
              : null,
            busy ? h('span', { className: 'vg-sub' }, '处理中…') : null,
          ),
          msg ? h('div', { className: 'vg-msg' }, msg) : null,
          err ? h('div', { className: 'vg-err' }, err) : null,
          h('div', { className: 'vg-kv' }, rows),
        ),
        h('div', { className: 'vg-card' },
          h('div', { className: 'vg-label' }, '近期日志'),
          h('pre', { className: 'vg-logs' }, (data.logs && data.logs.length) ? data.logs.join('\n') : '（暂无日志）'),
        ),
      )
    }

    function apply(ctx) {
      ctx.slots.inject('sidebar.panellist', function () {
        return ctx.slots.register(
          { name: 'sidebar.panellist', id: 'vpn-guard', order: 62, label: function () { return 'VPN 守卫' } },
          Icon,
        )
      })
      ctx.slots.inject('main', function () {
        return ctx.slots.register({ name: 'main', key: 'vpn-guard' }, GuardPage)
      })
    }

    return { inject: ['slots'], apply: apply }
  },
})
