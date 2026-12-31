/**
 * dsh-our-ear — Client 半（「侧耳」面板）。
 *
 * 挂载：
 *   sidebar.panellist  id='ear'  order=57  → 左侧插件栏入口「侧耳」
 *   main               key='ear'           → 主区域整页面板
 *
 * 数据全部走 Host 同源代理 /api/our-ear/*（lib/index.js 转发到 127.0.0.1:18760 的 sidecar）。
 * 浏览器不直接打 sidecar（跨域不可控）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-our-ear',
  factory: function (require) {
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
      adminRedlineMore: '展开红线详情',
      adminLimitsTitle: '资源限制',
      adminLimitsBgLabel: '后台极限占用（MB）',
      adminLimitsPctLabel: '总运行内存占用比例（%）',
      adminLimitsBgRange: '单位 MB · 范围 256–65536',
      adminLimitsPctRange: '单位 % · 范围 5–90',
      adminLimitsTotal: '物理内存总量',
      adminLimitsRss: '当前 sidecar RSS',
      adminLimitsEffective: '生效上限',
      adminLimitsOfTotal: '占总量',
      adminLimitsRemaining: '当前剩余可用预算',
      adminLimitsEffectiveNote: '上限取「后台极限」和「物理内存 × 比例」里较小的那个',
      adminLimitsUnitNote: '单位 MB / %；只在加载重模型前做预算检查，不会强行结束正在运行的进程。',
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
      adminRedlineMore: 'Show safety details',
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
      adminLimitsUnitNote: 'Units: MB / %. The budget is checked only before loading a heavy model; running processes are never killed.',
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
      '.ear-head{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}',
      '.ear-title{margin:0;font-size:16px;font-weight:600;letter-spacing:.01em}',
      '.ear-badge{border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:2px 9px;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.ear-health{font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '.ear-health[data-on="true"]{color:var(--dsw-alias-state-success-primary)}',
      '.ear-health[data-on="false"]{color:var(--dsw-alias-state-warn-primary)}',
      '.ear-inputrow{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:16px 0 6px}',
      '.ear-input{flex:1;min-width:240px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;color:var(--dsw-alias-label-primary);font-size:12.5px;padding:7px 10px;outline:none;font-family:inherit}',
      '.ear-input:focus{border-color:var(--dsw-alias-brand-primary)}',
      '.ear-input::placeholder{color:var(--dsw-alias-label-secondary)}',
      '.ear-check{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap;cursor:pointer}',
      '.ear-btn{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;color:var(--dsw-alias-label-primary);font-size:12.5px;padding:6px 14px;cursor:pointer;font-family:inherit}',
      '.ear-btn:hover{border-color:var(--dsw-alias-border-l2)}',
      '.ear-btn:disabled{opacity:.55;cursor:default}',
      '.ear-btn-primary{background:var(--dsw-alias-brand-primary);border-color:transparent;color:var(--dsw-alias-bg-base);font-weight:600}',
      '.ear-error{margin:8px 0;color:var(--dsw-alias-state-error-primary);font-size:12.5px;line-height:1.6;white-space:pre-wrap;word-break:break-word}',
      '.ear-hint{font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.ear-summary{margin:14px 0 10px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}',
      '.ear-summaryline{font-size:13px;font-weight:600;line-height:1.6;word-break:break-all}',
      '.ear-summarysub{font-size:11.5px;line-height:1.7;color:var(--dsw-alias-label-secondary);word-break:break-all}',
      '.ear-player{margin:10px 0 16px}',
      '.ear-media{width:100%;max-height:340px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);display:block}',
      '.ear-cols{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:22px;align-items:start}',
      '@media (max-width:960px){.ear-cols{grid-template-columns:minmax(0,1fr)}}',
      '.ear-col{min-width:0;display:flex;flex-direction:column;gap:16px}',
      '.ear-sec{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:12px 14px;background:var(--dsw-alias-bg-layer-1);min-width:0}',
      '.ear-h2{margin:0 0 8px;font-size:12px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-secondary)}',
      '.ear-srowlist{display:flex;flex-direction:column;gap:4px;max-height:340px;overflow:auto;padding-right:2px}',
      '.ear-srow{display:flex;gap:10px;align-items:flex-start;width:100%;text-align:left;background:transparent;border:1px solid transparent;border-radius:8px;padding:6px 8px;cursor:pointer;font-family:inherit;color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:1.55}',
      '.ear-srow:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.ear-srow[data-sel="true"]{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2)}',
      '.ear-ts{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;padding-top:2px}',
      '.ear-stext{flex:1;min-width:0;word-break:break-word}',
      '.ear-spk{flex:none;font-size:10.5px;line-height:1.5;color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:0 6px;white-space:nowrap;margin-top:1px}',
      '.ear-spklist{display:flex;flex-direction:column;gap:4px;max-height:200px;overflow:auto;padding-right:2px}',
      '.ear-spkrow{display:flex;gap:10px;align-items:center;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-primary)}',
      '.ear-evlist{max-height:220px}',
      '.ear-empty{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.7;padding:4px 0}',
      '.ear-anchors{display:flex;flex-wrap:wrap;gap:8px}',
      '.ear-anchor{display:flex;flex-direction:column;gap:3px;padding:3px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:transparent;cursor:pointer;font-family:inherit;color:var(--dsw-alias-label-secondary)}',
      '.ear-anchor:hover{border-color:var(--dsw-alias-brand-primary)}',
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
      '.ear-live-partial{font-size:12.5px;line-height:1.6;color:var(--dsw-alias-brand-primary);white-space:pre-wrap;word-break:break-word;margin:4px 0}',
      '.ear-tabs{display:flex;gap:6px;align-items:center;margin:14px 0 2px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.ear-tab{background:transparent;border:0;border-bottom:2px solid transparent;padding:6px 12px;font-size:13px;color:var(--dsw-alias-label-secondary);cursor:pointer;font-family:inherit}',
      '.ear-tab[data-on="true"]{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:600}',
      '.ear-pane{margin-top:4px}',
      '.ear-admin{display:flex;flex-direction:column;gap:10px;margin-top:12px;min-width:0}',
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
      '.ear-loadfill{height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary);transition:width .3s ease}',
      '.ear-admin-optag{font-size:12px;font-weight:600;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:1px 8px;background:var(--dsw-alias-bg-layer-2);white-space:nowrap}',
      '.ear-pipecard{width:100%;min-width:0}',
      '.ear-pipe-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:6px}',
      '.ear-pipe-head .ear-h2{margin:0;font-size:12.5px}',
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
      '.ear-stagerow[data-state="running"]{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2);box-shadow:inset 3px 0 0 var(--dsw-alias-brand-primary)}',
      '.ear-stagerow[data-state="running"] .ear-stagesym{color:var(--dsw-alias-brand-primary)}',
      '.ear-stagerow[data-state="done"]{border-color:var(--dsw-alias-state-success-primary)}',
      '.ear-stagerow[data-state="done"] .ear-stagesym{color:var(--dsw-alias-state-success-primary)}',
      '.ear-stagerow[data-state="pending"]{color:var(--dsw-alias-label-secondary)}',
      '.ear-stagerow[data-state="skipped"]{border-style:dashed;opacity:.48}',
      '.ear-stagerow[data-state="error"]{border-color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-bg-layer-2)}',
      '.ear-stagerow[data-state="error"] .ear-stagesym{color:var(--dsw-alias-state-error-primary)}',
      '.ear-stagerow[data-gate="true"]{border-style:solid;border-color:var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-bg-layer-2);opacity:1}',
      '.ear-stagerow[data-gate="true"] .ear-stagesym{color:var(--dsw-alias-state-warn-primary)}',
      '.ear-pulse-dot{position:absolute;top:7px;right:7px;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-brand-primary);animation:earPulse 1.6s ease-out infinite;pointer-events:none}',
      '@keyframes earPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.32;transform:scale(1.7)}}',
      '.ear-shimmer{position:absolute;left:0;bottom:0;height:2px;width:42%;background:linear-gradient(90deg,transparent,var(--dsw-alias-brand-primary),transparent);animation:earSlide 1.3s linear infinite;pointer-events:none}',
      '@keyframes earSlide{from{transform:translateX(-100%)}to{transform:translateX(260%)}}',
      '.ear-cost-track{position:absolute;left:0;right:0;bottom:0;height:3px;background:transparent}',
      '.ear-cost-fill{height:100%;background:var(--dsw-alias-state-success-primary);opacity:.72;transition:width .3s ease}',
      '.ear-pipe-wrap{display:block;width:100%;height:22px;flex:none}',
      '.ear-pipe-line{fill:none;stroke:var(--dsw-alias-border-l2);stroke-width:1.5;vector-effect:non-scaling-stroke}',
      '.ear-pipe-line.is-done{stroke:var(--dsw-alias-state-success-primary)}',
      '.ear-pipe-line.is-active{stroke:var(--dsw-alias-brand-primary);stroke-dasharray:6 6;animation:earFlow .9s linear infinite}',
      '@keyframes earFlow{to{stroke-dashoffset:-24}}',
      '@media (prefers-reduced-motion: reduce){.ear-pulse-dot,.ear-shimmer,.ear-pipe-line.is-active{animation:none}}',
      '.ear-admin-last{font-size:12px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border:1px dashed var(--dsw-alias-border-l1);border-radius:8px;padding:6px 8px}',
      '.ear-pipe-lastwrap{margin-top:8px}',
      '.ear-pipe-layers-last{opacity:.72}',
      '.ear-pipe-layers-last .ear-pulse-dot,.ear-pipe-layers-last .ear-shimmer,.ear-pipe-layers-last .ear-pipe-line.is-active{animation:none}',
      '.ear-redline-foot{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap;background:var(--dsw-alias-bg-layer-2);border-left:3px solid var(--dsw-alias-state-warn-primary);border-radius:8px;padding:6px 10px;min-width:0}',
      '.ear-redline-strip{flex:1 1 260px;min-width:0;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);white-space:normal;word-break:break-word}',
      '.ear-redline-more{flex:none;font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '.ear-redline-sum{cursor:pointer;color:var(--dsw-alias-label-secondary);white-space:nowrap;font-size:11.5px}',
      '.ear-redline-sum:hover{color:var(--dsw-alias-label-primary)}',
      '.ear-redline-body{display:flex;flex-direction:column;gap:4px;margin-top:6px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.ear-redline-body .ear-kv{font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}',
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
      '.ear-dropoverlay{position:absolute;left:8px;right:8px;top:8px;bottom:8px;z-index:10;display:flex;align-items:center;justify-content:center;border:2px dashed var(--dsw-alias-brand-primary);border-radius:12px;background:var(--dsw-alias-bg-layer-2);pointer-events:none}',
      '.ear-dropoverlay-txt{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary);letter-spacing:.02em}',
      '.ear-dropnote{font-size:12px;line-height:1.6;color:var(--dsw-alias-state-success-primary);margin:6px 0 2px;word-break:break-all}',
      '.ear-drop-err{margin:6px 0 2px}',
      '.ear-limitscard{display:flex;flex-direction:column;gap:8px}',
      '.ear-limitsgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}',
      '@media (max-width:640px){.ear-limitsgrid{grid-template-columns:minmax(0,1fr)}}',
      '.ear-limitfield{display:flex;flex-direction:column;gap:3px;min-width:0}',
      '.ear-limitlbl{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.ear-limitinput{width:100%;box-sizing:border-box;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;color:var(--dsw-alias-label-primary);font-size:12.5px;padding:6px 9px;outline:none;font-family:inherit;font-variant-numeric:tabular-nums}',
      '.ear-limitinput:focus{border-color:var(--dsw-alias-brand-primary)}',
      '.ear-limitinput:disabled{opacity:.55}',
      '.ear-limitstats{display:flex;flex-direction:column;gap:3px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:7px 10px}',
      '.ear-limitrow{display:flex;justify-content:space-between;align-items:baseline;gap:10px;font-size:12px;line-height:1.6}',
      '.ear-limitrow .ear-kv{color:var(--dsw-alias-label-secondary)}',
      '.ear-limitrow-em{margin-top:2px;padding-top:5px;border-top:1px dashed var(--dsw-alias-border-l1)}',
      '.ear-limitrow-em .ear-kv{color:var(--dsw-alias-label-primary);font-weight:600}',
      '.ear-limitrow-em .ear-limitval{color:var(--dsw-alias-brand-primary);font-weight:700}',
      '.ear-limitval{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;text-align:right;word-break:break-all}',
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
            ? h('div', { key: 'list', className: 'ear-srowlist ear-evlist' }, events.map(function (ev, i) {
              return h('button', {
                key: 'ev' + i, type: 'button', className: 'ear-srow ear-evrow', title: t('eventHint'),
                onClick: function () { onEventClick(ev) },
              }, [
                h('span', { key: 't', className: 'ear-ts' }, fmtClock(ev && ev.t0) + '–' + fmtClock(ev && ev.t1)),
                h('span', { key: 'x', className: 'ear-stext' }, eventTopText(ev)),
              ])
            }))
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
        className: 'ear-wrap', 'data-drop-root': 'true',
        onDragEnter: onWrapDragEnter, onDragOver: onWrapDragOver, onDragLeave: onWrapDragLeave, onDrop: onWrapDrop,
      }, [
        h('style', { key: 'style' }, CSS),
        header,
        tabBar,
        dropLines,
        consolePane,
        tab === 'admin' ? h(AdminPage, {
          key: 'admin-pane', t: t,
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
      sysChildren.push(h('div', { key: 'kpis', className: 'ear-kpi-row', 'data-telemetry': 'true' }, kpiChildren))
      if (!sys && !sysErr) sysChildren.push(h('div', { key: 'wait', className: 'ear-empty' }, t('adminWaiting')))
      var telemetrySection = h('section', { key: 'telemetry', className: 'ear-telemetry', 'aria-label': t('adminSysTitle') }, sysChildren)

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
      var pipeSection = h('section', { key: 'pipe', className: 'ear-sec ear-adminsec ear-pipecard', 'data-pipe-card': 'true' }, [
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
      var limitsChildren = [
        h('h2', { key: 'h', className: 'ear-h2', style: { margin: 0 } }, t('adminLimitsTitle')),
        limitsErr ? h('div', { key: 'lerr', className: 'ear-error', role: 'alert', 'data-limits-error': 'true' }, limitsErr) : null,
        h('div', { key: 'grid', className: 'ear-limitsgrid' }, [
          h('label', { key: 'bg', className: 'ear-limitfield' }, [
            h('span', { key: 'lbl', className: 'ear-limitlbl' }, t('adminLimitsBgLabel')),
            h('input', {
              key: 'in', type: 'number', className: 'ear-limitinput', value: limBg, min: ADMIN_LIMITS_BG_MIN, max: ADMIN_LIMITS_BG_MAX, step: 1,
              disabled: locked || limitsBusy, 'aria-label': t('adminLimitsBgLabel'), 'data-limit-input': 'bg',
              onChange: function (e) { setLimBg(e.target.value); setLimitsNote(null) },
            }),
            h('span', { key: 'range', className: 'ear-hint' }, t('adminLimitsBgRange')),
          ]),
          h('label', { key: 'pct', className: 'ear-limitfield' }, [
            h('span', { key: 'lbl', className: 'ear-limitlbl' }, t('adminLimitsPctLabel')),
            h('input', {
              key: 'in', type: 'number', className: 'ear-limitinput', value: limPct, min: ADMIN_LIMITS_PCT_MIN, max: ADMIN_LIMITS_PCT_MAX, step: 1,
              disabled: locked || limitsBusy, 'aria-label': t('adminLimitsPctLabel'), 'data-limit-input': 'pct',
              onChange: function (e) { setLimPct(e.target.value); setLimitsNote(null) },
            }),
            h('span', { key: 'range', className: 'ear-hint' }, t('adminLimitsPctRange')),
          ]),
        ]),
        h('div', { key: 'stats', className: 'ear-limitstats' }, [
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
          h('span', { key: 'calc', className: 'ear-hint' }, t('adminLimitsEffectiveNote')),
          limModel.note ? h('span', { key: 'note', className: 'ear-hint' }, limModel.note) : null,
        ]),
        h('div', { key: 'unit', className: 'ear-hint' }, t('adminLimitsUnitNote')),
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
        (!limits && !limitsErr) ? h('div', { key: 'wait', className: 'ear-empty' }, t('adminWaiting')) : null,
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
        h('details', { key: 'more', className: 'ear-redline-more' }, [
          h('summary', { key: 'sum', className: 'ear-redline-sum' }, t('adminRedlineMore')),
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

    // ------------------------------------------------------------------ apply
    function apply(ctx) {
      ctx.effect(function () { return ctx.locale.register(NS, { zh: ZH, en: EN }) }, 'our-ear:locale')
      var t = ctx.locale.bind(NS)
      ctx.effect(function () {
        return ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register({
            name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER,
            label: function () { return t('panelTitle') },
          }, EarIcon)
        })
      }, 'our-ear:sidebar')
      ctx.effect(function () {
        return ctx.slots.inject('main', function () {
          return ctx.slots.register({ name: 'main', key: PANEL_ID }, function () {
            return h(EarPage, { t: t })
          })
        })
      }, 'our-ear:main')
    }

    return {
      inject: ['slots', 'locale'],
      apply: apply,
      // 离线测试钩子（DSH 只读取 inject / apply；与 dsh-xu-core 的 __xu 导出一致）
      __test: {
        speakerTag: speakerTag, eventTop: eventTop, eventTopText: eventTopText, askFailureText: askFailureText,
        fetchFailureText: fetchFailureText, liveFailureText: liveFailureText, liveSegmentsText: liveSegmentsText,
        adminLevelClass: adminLevelClass, adminStageSymbol: adminStageSymbol, adminOpLabel: adminOpLabel,
        adminSystemModel: adminSystemModel, adminPctText: adminPctText, adminNum: adminNum,
        adminLayerIndex: adminLayerIndex, adminPipelineLayers: adminPipelineLayers,
        adminPipelineView: adminPipelineView, adminPipeOp: adminPipeOp,
        adminMaxStageMs: adminMaxStageMs, adminStageCostPct: adminStageCostPct,
        adminPipeLinkState: adminPipeLinkState, adminPipePaths: adminPipePaths,
        adminIsGateBlock: adminIsGateBlock, switchPill: SwitchPill,
        readSwitchValue: readSwitchValue,
        adminLimitsValidate: adminLimitsValidate, adminLimitsEffective: adminLimitsEffective, adminLimitsModel: adminLimitsModel,
        fetchJson: fetchJson,
        isDropMediaName: isDropMediaName, dropHasFiles: dropHasFiles, dropLooksLikeFiles: dropLooksLikeFiles,
        resolveDroppedPath: resolveDroppedPath, handleDropFiles: handleDropFiles,
        buildCard: buildCard, DEFAULT_ASK_QUESTION: DEFAULT_ASK_QUESTION, zh: ZH, en: EN,
      },
    }
  },
})
