# 侧耳 · Side Ear · 能力表（CAPABILITIES）

> 适用：`dsh-our-ear` 0.2.4；sidecar `/health` version `0.7.0`。
> 每项对应当前代码（`lib/index.js`、`client.js`、`sidecar/*.py`）。
> 局限与依据另见 [LIMITATIONS.md](LIMITATIONS.md)。

---

## 0. 总览

| 层 | 数量 | 说明 |
|---|---|---|
| Agent 工具（Host 注册 `ear_*`） | **11** | `ear_analyze`、`ear_window`、`ear_frames`、`ear_ask`、`ear_fetch`、`ear_recent`、`ear_live_status`、`ear_system_status`、`ear_pipeline_status`、`ear_models_status`、`ear_release` |
| Web 同源代理路由 `/api/our-ear/*` | **17** | 全部经 Host → sidecar `127.0.0.1:18760`；`/file` 流式透传 Range |
| sidecar HTTP 端点 | **19** 个（方法×路径） | GET 9 + POST 10（含 `/limits` GET/POST） |
| Web 面板 | 2 页签 | 分析台 ｜ 后台设置（遥测 / 流水线 / 资源限制 / 红线脚条）；标题栏总开关 pill；文件拖放 |
| 本地模型 | 7 个模型 id | dsp、asr、vad、speaker、events、audio-llm、stream-asr |

**安全模型（当前实现）**：sidecar 只绑 `127.0.0.1`，且**所有 GET/POST 请求都要带 `X-Ear-Token` 头**——token 每次启动时随机生成（`secrets.token_hex(24)`），写到 `<数据目录>\.auth-token`（覆盖旧文件）；缺失或不对 → `HTTP 401 {ok:false, code:"UNAUTHORIZED", error:"missing or invalid X-Ear-Token"}`。sidecar **不发 CORS 头**（`OPTIONS` 返回 204、无需鉴权、无 CORS 头）；浏览器只走 DSH 同源代理 `/api/our-ear/*`，由 Host 在每次请求前现读同一个 `.auth-token` 并带上头。`/health` 的 notes 不再返回本机路径。`/fetch` 拒绝本机/内网地址（SSRF 防护，见 §3）。

---

## 1. Host 工具（11 个）

所有工具返回统一 `{ ok: boolean, text: string }`；失败一律转中文可读文本，不抛错。连接：`http://127.0.0.1:<EAR_PORT 或 18760>`（Host 自动带 `X-Ear-Token`）。

| 工具 | 参数 | 超时 | 上游 | 返回要点 |
|---|---|---|---|---|
| `ear_analyze` | `src`（非空字符串，本地绝对路径）、`deep?`（bool，透传） | 300s（`EAR_ANALYZE_TIMEOUT_MS`） | `POST /analyze {src, deep}` | `已分析：<源文件名>`、`id：m-YYYYMMDD-HHMMSS-xxxx`、`video/audio · 时长 · 语音 N 句 · 锚点帧 M 张 · fps`、前 3 句（带 `[A]`/`[?]`）、notes、下一步提示。关闭态 → `PLUGIN_DISABLED` 中文提示 |
| `ear_window` | `id`、`t0`、`t1`（秒，`t1 ≥ t0`） | 30s | `POST /window {id, t0, t1}` | 窗口内语音（`[A]`/`[?]` + lang/conf）、声学实测（RMS/峰值/F0/斜率/语速/前停顿）、锚点帧、说话人分段、事件（标签+置信%）；无数据 →「未检测到说话人/事件」；`semantic` 不在窗口里返回 |
| `ear_frames` | `id`、`t`（秒）、`k?`（1–6，默认 1） | 120s | `POST /frames {id, t, k}` | 每个帧的 `t` + JPEG 的**本地绝对路径**（`<数据目录>/media/<id>/<file>`；`EAR_MEDIA_DIR` 可覆盖根；路径限制在该媒体目录内，防穿越）；空 →「没有抽到帧」；纯音频会失败（400） |
| `ear_ask` | `id`、`t0`、`t1`、`question`（非空） | 120s（`EAR_ASK_TIMEOUT_MS`） | `POST /ask {id, t0, t1, question}` | 成功：`语义回答（窗口 mm:ss.s–mm:ss.s）：` + answer + `backend：… · 模型：midasheng-0.6b-q4 · 耗时：…s` + 免责声明（模型推断、不可当字轨）；失败按 `code` 映射中文（见 §6） |
| `ear_fetch` | `url`（须 `http(s)://` 开头） | 300s（`EAR_FETCH_TIMEOUT_MS`） | `POST /fetch {url}` | 同 `ear_analyze` 摘要 + `来源链接：<url>`；失败按 `DOWNLOAD_FAILED`/`DOWNLOAD_TIMEOUT`/`ANALYZE_FAILED`/`INVALID_URL`/`UNSUPPORTED_URL`/`URL_NOT_ALLOWED`/`TIMEOUT` 给中文 |
| `ear_recent` | `limit?`（1–50，默认 10） | **10s** | `GET /media` | 最近分析过的媒体列表：时间、id、文件名、类型、时长 |
| `ear_live_status` | 无 | 15s | `GET /live`（**只读，不启动/不停止**） | 是否在听、来源（系统回环/麦克风）、已持续秒数、电平 dB、在途文本（partial）、最近 3 句（共 N 段）；未开始 →「实时听：未开始」 |
| `ear_system_status` | 无 | 5s | `GET /system`（服务端 1s 缓存） | CPU 负载%/核数/来源、GPU 负载%/适配器或不可用、内存已用/总量/百分比、各卷容量（used/total GB + %）、磁盘 IO%；取不到的字段标「不可用（原因）」 |
| `ear_pipeline_status` | 无 | 5s | `GET /pipeline` | 进行中/空闲 + 上一次：操作中文名（分析/语义深听/抓取链接/实时听）、媒体 id/名、已耗时、阶段级进度%、阶段列表（✓ ● ○ ✕ – + label + 模型 + ms + detail） |
| `ear_models_status` | 无 | 15s | `GET /models` | 每个模型一行 `· <id> — <state> · <backend>（<note>）`（7 个 id：dsp/asr/vad/speaker/events/audio-llm/stream-asr） |
| `ear_release` | `model?`（字符串，可省略） | 30s | `POST /release` | 当前实现为无害空操作，返回 `已释放：…` / `没有可释放的模型`（`released: []`）；真正释放靠 `/ask` 的短命子进程退出 / 实时听 stop |

> 关闭总开关时：`ear_analyze`/`ear_ask`/`ear_fetch` 收到 `PLUGIN_DISABLED` 并给中文提示；只读工具照常。Host 连 sidecar 遇到 401（token 尚未生成/已过期）会给「需要鉴权（UNAUTHORIZED）：请重启 sidecar（运行 start-ear.cmd）以生成或刷新 .auth-token 后再试」的中文提示。

---

## 2. 同源代理路由（Host 侧 `/api/our-ear/*`，共 17 条）

浏览器面板不直接打 18760，统一走同源路由（Host 转发给 sidecar，并自动加 `X-Ear-Token` 头；token 每次请求前现读 `<数据目录>\.auth-token`）。

| 路由 | 方法 | 上游 | 超时 |
|---|---|---|---|
| `/api/our-ear/health` | GET | `GET /health` | 5s |
| `/api/our-ear/models` | GET | `GET /models` | 15s |
| `/api/our-ear/media` | GET | `GET /media` | 15s |
| `/api/our-ear/live` | GET | `GET /live`（面板 1s 轮询） | 15s |
| `/api/our-ear/live/start` | POST | `POST /live/start`（body `{source:"mic"\|"loopback"}`） | 30s |
| `/api/our-ear/live/stop` | POST | `POST /live/stop`（body `{}`；幂等） | 30s |
| `/api/our-ear/fetch` | POST | `POST /fetch`（body `{url}`） | `EAR_FETCH_TIMEOUT_MS`（300s） |
| `/api/our-ear/system` | GET | `GET /system`（后台设置页 1s 轮询） | 5s |
| `/api/our-ear/pipeline` | GET | `GET /pipeline`（后台设置页 500ms 轮询） | 5s |
| `/api/our-ear/analyze` | POST | `POST /analyze` | `EAR_ANALYZE_TIMEOUT_MS`（300s） |
| `/api/our-ear/window` | POST | `POST /window` | 30s |
| `/api/our-ear/frames` | POST | `POST /frames` | 120s |
| `/api/our-ear/ask` | POST | `POST /ask` | `EAR_ASK_TIMEOUT_MS`（120s） |
| `/api/our-ear/release` | POST | `POST /release` | 30s |
| `/api/our-ear/file` | GET / HEAD | `GET /file`（流式，透传 `Range`/`If-Range`，206/416 原样；query 白名单 `id`/`name`/`t`） | 透传 |
| `/api/our-ear/switch` | GET / POST | `GET /switch` / `POST /switch`（body `{enabled}`；Host 也发 `on` 兼容） | 5s；其它方法 405 |
| `/api/our-ear/limits` | GET / POST | `GET /limits` / `POST /limits`（body `{max_background_mb, max_total_mem_percent}`） | 5s |

**同源校验**（Host 侧自带一份规则）：Host 头必须是 loopback 字面量（`127.0.0.1:<port>` / `localhost:<port>` / `[::1]:<port>`）且带端口；`Origin` 存在时必须与 Host 同 host 或 Desktop 的 `dsh-app://app`；POST 无 `Origin` 时只放行带 Desktop 私有会话 cookie 的请求，否则 403。状态透传：sidecar 2xx → 200；4xx/5xx → 同状态码 + 原 JSON；sidecar `200 + {ok:false}` 原样 200 透传；超时 → 504；连不上 → 502。

---

## 3. sidecar HTTP 端点（`127.0.0.1:18760`，19 个方法×路径）

**鉴权**：所有 GET/POST 都要带 `X-Ear-Token`，值与 `<数据目录>\.auth-token` 内容一致；否则 `HTTP 401 {"ok":false,"code":"UNAUTHORIZED","error":"missing or invalid X-Ear-Token"}`。`OPTIONS` 返回 204（无 CORS 头、无需鉴权）。**sidecar 不发 CORS 头**（没有 `Access-Control-Allow-Origin`），所以浏览器只能走 Host 同源代理。

错误形状：HTTP 4xx/5xx → `{"ok":false,"error":"…"}`；业务失败 → HTTP 200 `{"ok":false,"code":"…","error":"…"}`。

### GET

| 路径 | 返回要点 |
|---|---|
| `/health` | `{ok:true, version:"0.7.0", notes:[…]}`；**notes 不包含本机路径 / 数据目录** |
| `/models` | `{ok:true, models:[{id, state, backend, note}…]}`（7 个 id，见 §1；`state`: `ready`/`missing`/LLM 未配置态） |
| `/media` | `{ok:true, items:[{id, source_name, kind, duration, created}…]}`（最近分析列表） |
| `/file?id=&name=source\|audio16k.wav\|frame&t=秒` | 二进制流；支持 `Range`（206）/ `416`；`name=frame` 用 `t` 定位 `frames\f_<t>.jpg`；只允许该媒体目录/登记源（防路径穿越） |
| `/switch` | `{ok:true, enabled:bool}`（缺文件/损坏 → 默认 true） |
| `/live` | 实时听状态：`active`、`source`、`elapsed_s`、`level_db`、`partial`、`segments`（最近 90s）、`duration_s` 等 |
| `/system` | 系统开销快照：CPU / GPU / 内存 / 卷 / 磁盘 IO；服务端 1s 缓存，取不到的字段 `null` + `note` |
| `/pipeline` | 阶段级进度：`active`、`op`、`media_id`、`src`、`elapsed_s`、`percent`（`(done+0.5×running)/total`）、`stages:[{key,label,state,elapsed_ms,model,detail,…}]`、上一次快照 |
| `/limits` | `{ok:true, max_background_mb, max_total_mem_percent, total_mem_mb, effective_limit_mb, current_rss_mb, note}`；`effective_limit_mb = min(max_background_mb, total_mem_mb × max_total_mem_percent%)`；取不到 → `null` + `note` |

### POST

| 路径 | 请求体 | 返回要点 |
|---|---|---|
| `/analyze` | `{src, deep?}` | `{ok:true, id, media, timeline, frames}`（同步；ffmpeg 失败 500、无文件 400）；关闭态 → 200 `PLUGIN_DISABLED` |
| `/window` | `{id, t0, t1}` | `{ok:true, id, window:{t0,t1}, speech[], acoustics[], anchors[], speakers[], events[], semantic[]}`（按区间过滤；`semantic` 始终为空/历史兼容） |
| `/frames` | `{id, t, k?}` | `{ok:true, frames:[{t, file}]}`（`k` 1–10 由 sidecar 处理；Host 工具限制 1–6；纯音频 400、越界 400） |
| `/ask` | `{id, t0, t1, question}` | 成功：`{ok:true, answer, backend:"vulkan"\|"cpu", model:"midasheng-0.6b-q4", elapsed_s, disclaimer, …}`；失败：`{ok:false, code, error}`（见 §6）；关闭态 → 200 `PLUGIN_DISABLED` |
| `/fetch` | `{url}` | 成功同 `/analyze` 响应 + `source_url`；失败 `{ok:false, code, error}`（含 `URL_NOT_ALLOWED`）；关闭态 → 200 `PLUGIN_DISABLED` |
| `/release` | 可空 | `{ok:true, released:[]}`（当前为无害空操作） |
| `/live/start` | `{source:"mic"\|"loopback"}` | 成功 `{ok:true, source, sample_rate, idle_stop_s}`；`LIVE_ALREADY_RUNNING`、`AUDIO_DEVICE_UNAVAILABLE`、`STREAM_ASR_MODEL_MISSING`、`MODEL_LOAD_FAILED`、`BUDGET_EXCEEDED` 等；关闭态 → 200 `PLUGIN_DISABLED` |
| `/live/stop` | `{}` 或空 | `{ok:true, …}`（幂等） |
| `/switch` | `{enabled: bool}`（Host 兼容 `on`） | `{ok:true, enabled:bool}`；非法 → `{ok:false, error}` |
| `/limits` | `{max_background_mb, max_total_mem_percent}` | 校验范围（256–65536 / 5–90），非法 400；保存到 `<数据目录>\limits.json`，返回同 GET；立即生效 |

**`/fetch` 的 SSRF 防护**（`ear_fetch.py`）：只接受 `http`/`https`；用 `socket.getaddrinfo` 解析主机名，按明确网段清单判断，任一地址属于回环 / 内网 / 链路本地 / 未指定 / 组播 / 保留地址 → `{ok:false, code:"URL_NOT_ALLOWED", error:"不允许本机或内网地址（URL_NOT_ALLOWED）"}`。初始 URL 在 yt-dlp 与直链两条路上都校验；直链下载的**重定向目标逐跳再校验**；解析失败本身不在此拦截（后续下载会失败）。用域名/IP 变体（十进制、0x、点分、IPv4-mapped IPv6）解析后都走同一检查。**fake-ip 透明说明**：在 fake-ip 代理环境下，解析到 `198.18.0.0/15` 的地址会放行（代码用明确网段清单而非 `ip.is_private` 整包判断），内网隔离交由代理规则负责。

---

## 4. 面板功能（Client 半）

| 区域 | 功能 |
|---|---|
| 标题区 | 标题、徽章「本地 · 只读分析」、sidecar 状态（已连接 v… / 未启动提示）、**总开关 pill**（已启用/已停用/读取中…/处理中…，两个页签共用） |
| 页签 | 「分析台」｜「后台设置」；切换不丢分析台状态（隐藏不卸载）；后台页切走即卸载并停两个轮询 |
| 分析台·输入 | 本地路径或 `http(s)://` 链接输入框 + 「分析」（URL 自动走 `/fetch`）+ 「深度分析」勾选；Enter 触发 |
| 分析台·摘要 | 文件名、音频/视频、时长、句数、锚点数、fps、notes、id、`来源链接`（有则显示） |
| 分析台·播放器 | `<video>`/`<audio>`，src=`/api/our-ear/file?id=…&name=source`，Range 透传可 seek |
| 分析台·时间轴 | 转写段（`[A]`/`[?]` + 时间 + 文本，点击 seek+切窗口）、说话人列表、事件列表（标签+置信%，点击 seek+载入该事件窗口）、锚点帧缩略图、声学简表（行可点） |
| 分析台·窗口卡片 | **物理实测**（语音/声学/锚点帧）与**模型推断**（语义：自定义问题 + 「深听这 10 秒」按钮；说话人/事件）分区；空态灰卡；切窗口/重新分析清空上次深听 |
| 分析台·复制 | 「复制当前窗口卡片」（紧凑中文文本 → 剪贴板；含深听时带问题/答案/backend/耗时/免责声明）；「复制到对话」**= 只写入剪贴板（无直送）**，需手动粘贴到当前会话 |
| 分析台·实时听 | 来源下拉（loopback 默认 / mic）+「开始听」/「停」；1s 轮询显示状态、已听秒数、电平 dB、滚动句子、在途文本；空闲自动停后保留最后一段；「复制实时字幕」（最近 60s）；**挂载时不自动开** |
| 后台设置·遥测条 | 4 格：CPU、GPU、内存、硬盘（卷容量 + 磁盘 IO）；1s 轮询 `/system`；>85 红 / 60–85 黄 / <60 绿 / null 灰；总开关关闭也继续 |
| 后台设置·流水线 | 分层（analyze/fetch 4 层、ask 只第三层、live 2 层、未知 stages 进「其它」层）；6 态节点（running/done/pending/skipped/error/gate 拦截）；层间 SVG 连线；500ms 轮询 `/pipeline`；空闲保留上一次灰显；总开关关闭时暂停轮询保留快照 |
| 后台设置·资源限制 | 两个数字输入（后台极限占用 MB 默认 4096，字段名 MB 实际按 1024×1024 字节即 MiB 折算；总运行内存占用比例 % 默认 50）+ 保存/恢复默认（可选）；显示物理内存总量、当前 sidecar RSS、生效上限 = min(...)；GET/POST `/api/our-ear/limits`；失败红字；总开关关闭仍可查看 |
| 后台设置·红线脚条 | 单行要点 + `<details>` 三条红线详情；始终清晰不降灰 |
| 全局 | 文件拖放：只接文件、19 扩展名白名单、一次一个、只填路径不自动分析、拿不到路径提示手贴、总开关关闭拒收；中英双语；`--dsw-alias-*` 令牌 |

---

## 5. 数据与产物

```
<数据目录 = EAR_DATA_DIR 或 <EAR_HOME>\data>\（旧布局 fallback：<pkg>\data）
  media\<id>\meta.json      {id, src, source_path, created, kind, duration, fps, audio_offset, has_video, …}
  media\<id>\audio16k.wav   分析用 16k 单声道
  media\<id>\timeline.json  多轨结果（下）
  media\<id>\frames\f_<t>.jpg
  downloads\<sha1(url)[:12]>.<ext>   抓取缓存（同 URL 复用）
  tmp\                      推理临时文件（切窗 wav / prompt 文件）
  switch.json               {"enabled": true|false}
  limits.json               {max_background_mb, max_total_mem_percent}
  .auth-token               sidecar 每次启动重写的访问 token（Host 每次请求现读）
  sidecar.log
```

默认媒体目录：**Host 与 sidecar 共用同一个数据目录**——Host 的 `mediaRoot()` 默认是 `<数据目录>\media`（`EAR_MEDIA_DIR` 仅作显式覆盖）。数据目录解析顺序（sidecar 与 Host 一致）：`EAR_DATA_DIR` → 显式 `EAR_HOME` 时的 `<EAR_HOME>\data` → 旧布局 fallback → 默认 `<用户目录>\.dsh\our-ear\data`。

`timeline.json` 字段：`media`、`speech[{t0,t1,text,lang,conf,speaker}]`、`speakers[{t0,t1,id}]`、`events[{t0,t1,top:[[label,score],…]}]`、`acoustics[{t0,t1,rms_db,peak_db,f0_hz,f0_slope,speech_rate,pause_before, vad_speech_ratio?, voice_bg_ratio_db?}]`、`anchors[{t,file}]`、`semantic[]`（不写）、`notes[]`、`vad_segments?`（如有）。时间单位秒，媒体时间（含 audio_offset）。

---

## 6. 错误码速查

| code | 含义 | 出现于 |
|---|---|---|
| `UNAUTHORIZED` | 缺少或错误的 `X-Ear-Token`（HTTP 401） | 所有 sidecar GET/POST 端点 |
| `URL_NOT_ALLOWED` | `/fetch` 目标解析到本机/内网/保留地址（SSRF 防护） | `/fetch`（HTTP 200 业务失败） |
| `INSUFFICIENT_MEMORY` | 可用物理内存低于准入（CPU <2.0 GiB 拒；Vulkan 需 ≥3.0 GiB） | `/ask` |
| `BUDGET_EXCEEDED` | 剩余预算（`effective_limit_mb − current_rss_mb`）低于预计峰值 | `/ask`、`/live/start` |
| `MODEL_NOT_CONFIGURED` | 模型文件或 llama-cli 缺失 | `/ask`、`/live/start` |
| `MODEL_LOAD_FAILED` | 模型加载失败 | `/ask`（及 `/live/start`） |
| `LLM_FAILED` | llama-cli 执行失败 | `/ask` |
| `TIMEOUT` | 推理超时 | `/ask` |
| `WINDOW_TOO_SHORT` | 截取后窗口 < 0.25s | `/ask` |
| `QUESTION_TOO_LONG` | 问题 > 4000 字符 | `/ask` |
| `AUDIO_CUT_FAILED` | ffmpeg 切窗失败/超时 | `/ask` |
| `MEDIA_NOT_FOUND` | 媒体 id 不存在 | `/ask` 等 |
| `MEMORY_PROBE_FAILED` | 读可用物理内存失败 | `/ask` |
| `BACKEND_UNAVAILABLE` / `INFERENCE_FAILED` | 后端不可用 / 推理失败 | `/ask` |
| `PLUGIN_DISABLED` | 总开关关闭，入口被拦（HTTP 200） | `/analyze`、`/ask`、`/fetch`、`/live/start` |
| `LIVE_ALREADY_RUNNING` | 已有实时听在跑（面板接管显示） | `/live/start` |
| `AUDIO_DEVICE_UNAVAILABLE`、`DEVICE_UNAVAILABLE`、`AUDIO_DEVICE_ERROR` | 录音设备不可用/异常 | `/live/start` |
| `STREAM_ASR_MODEL_MISSING` | 流式模型缺失 | `/live/start` |
| `DOWNLOAD_FAILED`、`DOWNLOAD_TIMEOUT`、`UNSUPPORTED_URL` | 下载失败/超时/不支持 | `/fetch` |
| `ANALYZE_FAILED` | 下载成功但分析失败 | `/fetch` |
| `INVALID_URL` | 非 http(s) 链接 | `/fetch`（Host 校验） |

（通用 HTTP 错误：400 参数/请求体不合法；404 路径或媒体不存在；405 方法不允许；413 body 过大；500 内部错误；416 Range 不可满足。）

---

## 7. 环境变量（速查；完整说明见 [INSTALL.md](INSTALL.md) §3）

`EAR_HOME`、`EAR_MODELS_DIR`、`EAR_DATA_DIR`、`EAR_FFMPEG`、`EAR_FFPROBE`、`EAR_LLAMA_DIR`、`EAR_PYTHON`、`EAR_SITE`、`EAR_AUDIO_SITE`、`PYTHONPATH`、`EAR_PORT`、`EAR_MEDIA_DIR`、`EAR_ANALYZE_TIMEOUT_MS`、`EAR_ASK_TIMEOUT_MS`、`EAR_FETCH_TIMEOUT_MS`、`EAR_LLM_BACKEND`、`EAR_LLM_BIN`、`EAR_LIVE_IDLE_S`。

Python 依赖方式：`install.ps1` 跑 `python -m pip install --disable-pip-version-check --only-binary=:all: --upgrade --target <EAR_HOME>\pylib --timeout 60 --retries 2 -r requirements.txt`（**不建 venv**；本机实测 184.6 s / 170.4 MB）；`start-ear.cmd` 启动时若 `<EAR_HOME>\pylib` 存在会自动把它加进 `PYTHONPATH`；手动起 sidecar 时要自己设 `PYTHONPATH=<EAR_HOME>\pylib`。

---

## 8. 用它做什么、别用它做什么

- **适合**：本地音视频的粗略分轨索引（字/声学/说话人/事件/锚点帧）、按时间戳回到原声验证、让主模型拿到可回听的证据卡、实时观察系统回环字幕、对某 10 秒窗口要一条「大概是什么声音」的模型描述。
- **不适合**：当转写逐字稿做法律/合规用途；实名认人（说话人只匿名聚类）；把 MiDashengLM 的中文问答或 caption 当事实；把事件标签当精确时间定位；把「资源限制」当操作系统级内存保护；在没有 yt-dlp 时抓任意站点视频；抓本机/内网流（会被 SSRF 防护拒绝）。
- 逐条理由与依据 → [LIMITATIONS.md](LIMITATIONS.md)。
