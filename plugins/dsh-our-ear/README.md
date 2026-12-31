# 侧耳 · Side Ear · dsh-our-ear

DSH 插件：给音频和视频装一只**能回听、能追问、带时间戳**的耳朵。本地音视频 → 转写、声学实测、匿名说话人、声音事件、锚点帧 → 一张「声音分析卡」；Agent 用 11 个 `ear_*` 工具细看，用户在 Web 面板里边播边听边问。

> 平台：Windows 10/11 x64 · DSH 0.4.x · Python 3.x x64 · 本地 sidecar `127.0.0.1:18760`（只绑回环）
> 安装 → **[docs/INSTALL.md](docs/INSTALL.md)**（完整步骤：装插件 → 跑 `install.ps1` → 起 `start-ear.cmd` → 验证）
> 能力明细 → [docs/CAPABILITIES.md](docs/CAPABILITIES.md) ｜ 局限逐条+依据 → [docs/LIMITATIONS.md](docs/LIMITATIONS.md)
> 给 Agent 的说明书 → **[docs/AGENT-GUIDE.md](docs/AGENT-GUIDE.md)**

---

## 截图

| 分析台：边播边看、按句定位、窗口卡片 | 处理中：四层流水线（实时分层） |
|---|---|
| ![分析台已出结果](docs/screenshots/01-analysis-result.png) | ![处理中流水线](docs/screenshots/02-pipeline-processing.png) |
| **完成态：L1→L4 全完成、耗时分段** | **资源限制：中文说明 + 剩余可用预算高亮** |
| ![完成态流水线](docs/screenshots/03-pipeline-done.png) | ![资源限制卡](docs/screenshots/04-resource-limits.png) |

> 截图已脱敏（左侧私人栏与浏览器以外的内容全部裁掉）；演示素材为公开测试音视频。

## 它解决什么问题（卖点）

- **不用先替 Agent 听一遍**：把录音/视频交给本机插件，自动得到带时间戳的转写、声学实测、匿名说话人、声音事件与锚点帧，Agent 能直接定位到「第 12 秒那句」。
- **能追问，不只是转写**：对关键几秒 `ear_ask` 按需深听（本机小模型），用完即走；`ear_frames` 抽关键帧一起看。
- **音频不出本机**：除主动抓公网链接外，所有解析都在本机 sidecar（127.0.0.1，只绑回环；X-Ear-Token 鉴权、无 CORS）；不存 Cookie、不登录、不写 DSH 主记忆。
- **证据卡而不是黑盒**：把「测量」（声学实测）与「判断」（模型推断/事件标签）分开标注；深听结果注明不可当字轨。
- **可控**：面板一键总开关、加载前预算闸门（内存上限/比例）、实时听默认关、SSRF 防护。

## 作用机制（它怎么工作）

1. **本地 sidecar**：`127.0.0.1:18760`（`sidecar/ear_server.py`）提供 HTTP JSON 接口；Host 插件（11 个 `ear_*` 工具 + `/api/our-ear/*` 同源代理）与 Web 面板共用它。每个请求都要 `X-Ear-Token`（token 每次启动写 `<data>\.auth-token`）。
2. **分层分析流水线**：L1 探测+解码（ffprobe/ffmpeg）→ L2 六轨（Silero VAD / SenseVoice ASR / numpy 声学 DSP / CAM++ 匿名聚类 / CED-mini 事件 / ffmpeg 锚点帧）→ L3 按需深听（MiDashengLM 0.6B Q4 经短命 `llama-cli` 子进程，Vulkan 优先 CPU 回退，进程退出即释放）→ L4 融合 `timeline.json`。
3. **实时听**：streaming zipformer 中文流式 ASR（sherpa-onnx），系统回环/麦克风，仅在面板点「开始听」后开启；内存保留最近 90s、空闲 120s 自动停。
4. **入口**：本地音视频（`ear_analyze`）、公网链接（`ear_fetch` → yt-dlp 或直链下载）、实时（面板）、按需深听（`ear_ask`）。

## 功能上限（它做不到什么）

- **转写/时间戳**：可能出错；时间戳是 token 时间戳合并成句的句级近似，不是逐字对齐。
- **声音事件**：AudioSet 527 类英文标签，2s 窗/1s 步平滑的 clip 级判断，不是精确时间定位；无源分离。
- **说话人**：匿名聚类 A/B/C（不是实名、不是生物识别），重叠说话会混。
- **深听 `ear_ask`**：0.6B 小模型粗描述；英文只抓大意、中文提问弱；不可当字轨，不写主记忆。
- **实时听**：只支持中文单语；只听开始之后、最近 90s 内存、120s 空闲自动停、不入历史；麦克风真人声未验。
- **链接**：yt-dlp 需自备（480p 近似上限）；真实平台实抓未验；只校验初始 URL；`/fetch` 拒绝回环/内网（fake-ip 198.18.0.0/15 由代理负责）。
- **预算**：加载前检查，不是 OS 硬限制（不 cgroup、不杀进程）；并发可绕过单次检查。
- **平台**：Windows 10/11 x64 + DSH 0.4.x + Python 3.x x64；macOS/Linux 不支持；中文/空格用户名路径未端到端实测。
- **缓存无上限**（media/downloads 不自清）、依赖未锁版本、`llama-cli` 需自备。

> 逐条依据与实测见 [docs/LIMITATIONS.md](docs/LIMITATIONS.md)。

## 给 Agent 的说明书

给使用者的 Agent 的接入说明在 **[docs/AGENT-GUIDE.md](docs/AGENT-GUIDE.md)**：11 个 `ear_*` 工具速查、推荐工作流、错误码怎么办、功能上限与红线。

---

## 它能做什么

### 1. 离线分析：本地音频 / 视频（`ear_analyze`，核心）

输入一个本地文件（ffmpeg 能解的音频/视频都行），同步得到：

| 轨道 | 内容 | 怎么来 |
|---|---|---|
| 字轨 | 每句带 `t0–t1`、文本、语言、置信；带说话人标签 `[A]`/`[?]` | SenseVoice int8（sherpa-onnx，CPU），token 时间戳合并成句 |
| 声学实测 | `rms_db`、`peak_db`、`f0_hz`、`f0_slope`、`speech_rate`、`pause_before`，以及 VAD 段的 `vad_speech_ratio`/`voice_bg_ratio_db`（近似） | numpy DSP + VAD（Silero v5），不是模型判断 |
| 说话人轨 | 匿名 `A/B/C`；短段/低置信 → `U`（界面显示 `[?]`） | CAM++ 192 维嵌入 + 每媒体一次全局 average-linkage 聚类 |
| 事件轨 | 每条 `t0–t1` + top-5 标签与置信%（AudioSet 527 类英文标签） | CED-mini int8（onnxruntime，CPU）；2s 窗/1s 步 + 平滑 |
| 锚点帧 | 视频按句 t0 抽帧（JPEG），按需用 `ear_frames` 再抽 | ffmpeg |
| 融合 | `timeline.json`（统一秒为单位）、`meta.json`、`audio16k.wav`、`frames\` | sidecar（`ear_core.py`） |

产物是**证据卡**：模型给的是「判断」（带 conf），DSP 给的是「测量」，两类在时间轴和窗口卡片里分开显示。

### 2. 按需深听：`ear_ask`

- 对某个时间窗问一句（默认 `Describe this audio in detail.`），sidecar 切出 `[t0, t1]` 片段，**短命子进程**跑 `llama-cli.exe` + MiDashengLM 0.6B Q4（`-c 4096`），进程退出即释放。
- 后端：`auto` 时 ≥3.0 GiB 可用物理内存优先 Vulkan，2.0–3.0 GiB 只用 CPU，<2.0 GiB 拒绝（`INSUFFICIENT_MEMORY`）；Vulkan 失败自动回退 CPU；`EAR_LLM_BACKEND=cpu|vulkan` 可强制。
- 结果标注 `backend`、模型、耗时与免责声明：**模型推断、可能不准、不可当字轨**；不写入 `timeline.semantic`、不写主记忆。
- 本机实测（5.59 s 中文 wav）：CPU 中位 3.21 s / 进程峰值 RSS 1444.6 MiB；Vulkan 中位 2.01 s / 2152.5 MiB；首跑 Vulkan 7.62 s。英文 caption 只抓大意，中文提问弱（见 [LIMITATIONS](docs/LIMITATIONS.md)）。

### 3. 实时听

- 来源：**系统回环（默认）或麦克风**；**默认关，只有点「开始听」才开**（面板不会自动开麦/回环）。
- 流式中文 ASR：streaming zipformer `zh-int8`（sherpa-onnx `OnlineRecognizer.from_transducer`）；显示已听秒数、电平 dB、在途文本、滚动句子。
- 只听到**开始之后**的声音；只在内存保存（segments 保留最近 90s）；空闲（无新内容且电平低）`EAR_LIVE_IDLE_S`（默认 120s）自动停；**不入历史档**（不写分析记录）。
- 「复制实时字幕」复制最近 60s 字幕（`[mm:ss.s–mm:ss.s] 文本`）→ 粘贴到会话（当前 Client 无直送入口）。
- 离开面板 / 卸载 / 关总开关时自动 `POST /live/stop`。

### 4. 互联网链接：`ear_fetch`

- 输入 `http://`/`https://` 视频/音频链接 → 下载到 `<data>\downloads\<sha1(url)[:12]>.<ext>` → 走与本地相同的分析管线（结果带 `source_url`）。
- 下载器：有 `yt-dlp` 就用（格式 `bv*[height<=480]+ba/b[height<=480]/b`，`--no-playlist --no-part`）；yt-dlp 不可用/失败且 URL 是直链（mp4/mp3/wav/m4a/webm/flac/ogg/mov/mkv）则直接 HTTP 下载。**不存 Cookie、不登录**。同 URL 命中缓存复用。
- **SSRF 防护**：只接受 `http/https`；解析主机的全部地址，按明确网段清单判断，任一是回环 / 内网 / 链路本地 / 未指定地址就拒绝 → `URL_NOT_ALLOWED`（「不允许本机或内网地址」）；直链下载的重定向目标也会逐一校验。在 fake-ip 代理环境下，解析到 `198.18.0.0/15` 的地址会放行，内网隔离交由代理规则负责。
- 超时 300s（`EAR_FETCH_TIMEOUT_MS`）；失败按 `DOWNLOAD_FAILED`/`DOWNLOAD_TIMEOUT`/`ANALYZE_FAILED`/`INVALID_URL`/`UNSUPPORTED_URL`/`URL_NOT_ALLOWED` 给中文原因。

### 5. 后台观测

- **主面板两个页签**：「分析台」｜「后台设置」（切走时分析台隐藏不卸载，结果/播放进度保留；后台页切走即卸载轮询）。
- **顶部 4 格遥测条**（1s 轮询 `/system`）：CPU 负载/核数、GPU 负载/适配器、内存已用/总量/%、硬盘各卷容量 + 磁盘 IO%；阈值 >85% 红 / 60–85% 黄 / <60% 绿；取不到的显示「不可用（原因）」不当作 0。
- **分层流水线**（500ms 轮询 `/pipeline`，客户端按 op 分层）：`analyze`/`fetch` = 第一层采集解码（`download`→`probe`→`decode`）→ 第二层六轨并行（`vad/asr/dsp/speaker/events/anchors`）→ 第三层按需深度语义（`gate/cut/llm/parse`，无任务时虚线休眠「按需待命 · 不常驻」）→ 第四层融合（`merge`）；`ask` 只显示第三层；`live` 两层（`capture` → `stream-asr`）。节点状态：● running / ✓ done（含 ms 与占比微条）/ ○ pending / ✕ error / – skipped / gate 内存拦截=琥珀盾牌「内存余量不足，已安全降级轻轨」；层间 SVG 连线（分叉/汇流）带流光。
- 空闲显示「当前没有处理任务」，有上一次则灰显保留其分层图。进度是**阶段级估算** `(done + 0.5×running)/total`，不是数据量级精确进度。
- **红线脚条**（始终清晰）：默认关麦不自动开 · 匿名说话人零克隆 · 原始时间轴不直写主记忆 + 展开详情。

### 6. 总开关

- 标题栏最右 pill toggle（两个页签共用，全页唯一）：已启用 / 已停用 / 读取中… / 处理中…；状态持久化在 `<data>\switch.json`（缺省开启）。
- 关闭态：分析台与后台流水线主画布降灰锁定，分析/开始听/深听入口禁用；若实时听在跑，关前先停并保留最后一段字幕；**遥测条与红线脚条保持清晰**；pipeline 轮询暂停保留快照，重开恢复；遥测继续。
- sidecar 关闭态拦截 `/analyze` `/ask` `/fetch` `/live/start` → `HTTP 200 {ok:false, code:"PLUGIN_DISABLED"}`（**在途任务不杀**，实时听被 stop）；只读/监控端点照常；打开即恢复。

### 7. 拖放文件锁定本地路径

- 把音视频文件拖到面板任意页签（分析台/后台设置都接）：显示虚线遮罩「松开即锁定文件路径」→ 松开后**只把本地路径填进输入框并切回分析台**，小字「已锁定路径：<文件名>」，**不自动开始分析、不打断正在进行的分析与实时听**。
- 只接文件拖动（纯文本忽略）；只取第一个（多文件提示「一次只接一个，已取第一个」）；扩展名白名单 19 种：`mp3 wav flac m4a aac ogg opus mp4 mkv mov webm avi flv ts m4v mpg mpeg wmv 3gp`；非音视频给红字提示；拿不到本地路径（无 `__DSH_HOST_PATHS__` 且无 `file.path`）提示手动粘贴；总开关关闭时拒收并提示。

### 8. 资源限制（开关与预算）

- **统一预算**：`effective_limit_mb = min(max_background_mb, 物理内存总量 × max_total_mem_percent%)`。
  - `max_background_mb`（后台极限占用，MB）：默认 **4096**，范围 256–65536；
  - `max_total_mem_percent`（总运行内存占用比例，%）：默认 **50**，范围 5–90。
- **生效方式**：**加载前预算闸门**，不是操作系统硬限制（不 cgroup、不杀进程）。`/ask` 加载 LLM 前与 `/live/start` 加载流式 ASR 前现测 sidecar RSS：`剩余预算 = effective_limit_mb − current_rss_mb`；不够预计峰值就拒绝并给 `BUDGET_EXCEEDED`（中文提示「超出你设置的内存预算…后台设置→资源限制 可调」）；和原有物理内存准入（≥3.0 GiB Vulkan / 2.0–3.0 GiB CPU / <2.0 GiB 拒）**两条同时生效、取严**。预计峰值（/ask：Vulkan ≈2200 MB、CPU ≈1500 MB；/live/start 约 400 MB）由实测校准。
- **入口**：sidecar `GET /limits`、`POST /limits {max_background_mb, max_total_mem_percent}`（校验范围，非法 400；持久化 `<data>\limits.json`，立即生效）；Host 代理 `GET/POST /api/our-ear/limits`；面板「后台设置」页的**资源限制卡**：两个数字输入 + 保存 + 显示物理内存总量、当前 sidecar RSS、生效上限（MB / 占总量%）；总开关关闭时仍可查看。
- 核显共享物理内存 → 不因 GPU 放宽准入。并发请求可能绕过单次预算检查——见 [LIMITATIONS](docs/LIMITATIONS.md)。
- **单位口径**：本节及界面里的 MB 字段（`max_background_mb`、预计峰值等）在代码中按 `1024×1024` 字节折算，即 MiB；字段名保留 `mb` 与界面 MB 写法。

### 9. 面板：播放器、时间轴、窗口卡片

- 分析台：路径/链接输入框 + 「分析」（URL 自动走 `/fetch`）、可选「深度分析」、摘要（文件名/类型/时长/句数/锚点数/fps/notes/id）。
- 播放器：视频 `<video>` / 音频 `<audio>`，src 走同源代理 `/api/our-ear/file?id=…&name=source`（透传 Range，可 seek）。
- 时间轴：转写段（`[A]`/`[?]` + 时间 + 文本，点击 seek+切窗口）、说话人列表、事件列表（标签+置信%，点击 seek+载入该事件窗口）、锚点帧缩略图、声学简表（行可点）。
- 当前窗口卡片：**物理实测**（语音/声学/锚点帧）与**模型推断**（语义深听按钮「深听这 10 秒」+ 自定义问题输入框；说话人/事件）分区显示；空态是灰卡。
- 「复制当前窗口卡片」拼成紧凑中文文本进剪贴板（深听成功时含问题、答案、backend/耗时与免责声明）；「复制到对话」**只写入剪贴板、不直送会话**——DSH 0.4.0-rc.1 的 Client 服务没有向当前会话发消息的公开入口，卡片下方写明「先复制，再粘贴到当前会话」。
- 文案中英双语（`--dsw-alias-*` 主题令牌，跟随深浅色）。

### 10. 给 Agent 的 11 个工具

`ear_analyze`、`ear_window`、`ear_frames`、`ear_ask`、`ear_fetch`、`ear_recent`、`ear_live_status`、`ear_system_status`、`ear_pipeline_status`、`ear_models_status`、`ear_release` —— 参数/返回/错误码见 [docs/CAPABILITIES.md](docs/CAPABILITIES.md)。工具永不抛错：连不上、超时、4xx/5xx 一律转中文可读文本 `{ok:false, text}`。

---

## 安装（三步，详见 [docs/INSTALL.md](docs/INSTALL.md)）

```text
1. 装插件：plugin_manager install_bundle（本地目录 / .tgz 绝对路径；或 npm 发布后 target=dsh-our-ear；或市场）
2. 跑安装器：powershell -NoProfile -ExecutionPolicy Bypass -File "<插件目录>\install.ps1" -Models all
   （-DryRun 空跑看计划；-Home 改 EAR_HOME；-Models core|all|none；-SkipDeps）
   依赖装进 <EAR_HOME>\pylib（不建 venv）；start-ear.cmd 启动时若 pylib 存在，会自动把它加进 PYTHONPATH
3. 起 sidecar："<插件目录>\start-ear.cmd"（默认 127.0.0.1:18760，EAR_PORT 可覆盖）
   验证：带 token 的 GET /health（ok + version 0.7.0）、GET /models（7 个模型 ready/missing）、GET /limits、
        面板、ear_analyze 示例
```

默认安装根 `<EAR_HOME>` = `%USERPROFILE%\.dsh\our-ear`（`models/`、`bin/`、`llama/`、`data/`、`pylib/`）；旧布局（包目录向上找到 `models/`）自动 fallback。默认媒体目录与 sidecar 的数据目录一致（`<data>\media`）。Python 依赖由 `install.ps1` 装进 `<EAR_HOME>\pylib`（**不需要 venv**），`start-ear.cmd` 自动把它加进 `PYTHONPATH`。

**安全**：sidecar 只接受带 `X-Ear-Token` 的本机请求（token 每次启动生成，写入 `<data>\.auth-token`）；sidecar 不发 CORS 头，浏览器只走 DSH 同源代理 `/api/our-ear/*`；`/fetch` 拒绝本机/内网地址；`/health` 不返回本机路径。

---

## 本机实测数字（仅作量级参考）

| 项 | 值 |
|---|---|
| 本机 | Windows 11、AMD Ryzen 7 255（8C16T）、Radeon 780M 核显、16 GB 内存（探测时可用 5.2 GiB）、Python 3.12.14、sherpa_onnx 2.0.1、onnxruntime 1.24.4（DML EP 存在，sherpa 走 CPU） |
| 离线轻模型（VAD + CAM++ + CED-mini int8） | **~39.2 MiB** 下载 |
| MiDashengLM 0.6B Q4 | backbone 378.65 MiB + mmproj-f32 346.15 MiB = **724.80 MiB** |
| 按需深听实测（5.59 s zh.wav，`-c 4096`） | CPU 中位 3.21 s / 峰值 RSS 1444.6 MiB；Vulkan 中位 2.01 s / 2152.5 MiB；首跑 Vulkan 7.62 s；不带 `-c` 默认 ctx 会飙到 5.48 GiB |
| 流式 ASR 模型 | `zh-int8-2025-06-30` tar 126.49 MiB |
| llama-cli 二进制 | CPU 15.6 MiB、Vulkan 75.6 MiB（静态链接，Vulkan 版只需系统 `vulkan-1.dll`） |
| Python 依赖安装（numpy / onnxruntime / sherpa-onnx / soundcard） | 装进 `<EAR_HOME>\pylib`：**184.6 s / 170.4 MB**；PYTHONPATH 指向后 import 全过（不建 venv） |
| 安装包量（`install.ps1 -Models all`） | 模型 **1118.9 MiB** + ffmpeg **109.5 MiB**，与 `models.manifest.json` 一致 |

**这些数字来自上面这一台机器；换机器、换驱动、换模型版本都会变，以实际为准。**

> 单位口径：模型 / 二进制 / RSS / 内存为 MiB、GiB（1024 进制；模型值与 `models.manifest.json` 的 `size_bytes` 按 1024×1024 换算一致）；`pylib` 的 170.4 MB 是 pip 摘要输出的十进制 MB。

---

## 局限性（完整逐条+依据见 [docs/LIMITATIONS.md](docs/LIMITATIONS.md)）

- **模型精度有限**：SenseVoice 转写可能出错；时间戳来自 token 时间戳合并成句（**句级粒度，不是逐字对齐**）；事件是 AudioSet 527 类**英文标签**的 clip 级判断（2s 窗/1s 步、平滑 top-5），不是精确时间定位；声学是测量但受压缩/混音影响；未做源分离，「人声/配乐能量比」只是 VAD 近似。
- **说话人是匿名聚类**：`A/B/C` 是每媒体全局 average-linkage 聚类的编号（CAM++ 192 维嵌入），短段/低置信段标 `U`→`[?]`；**不是实名、不是生物识别**；阈值/人数敏感，多人重叠会混。
- **深听（MiDashengLM 0.6B Q4）是粗描述，只是线索**：本机实测英文 caption 只抓到大意（把「开饭时间 9:00–17:00」说成 time zones）、**中文提问近乎空答**、转写请求答错；CPU 与 Vulkan 文本不一致（温度 0 也不保证一致）；必须 `-c 4096`；**结果不可当字轨**，不写入 `timeline.semantic`、不写主记忆。单次超时 120s，窗口 <0.25s 报 `WINDOW_TOO_SHORT`，问题 >4000 字报 `QUESTION_TOO_LONG`。
- **实时听**：只支持**中文单语**流式模型（zh-int8）；流式输出通常没有数字规范化与标点（以实际输出为准）；**麦克风真人声未验**（只验证过回环路径与空闲自动停）；只听到开始之后，内存保存最近 90s，空闲 120s 自动停，不入历史档。
- **互联网链接**：yt-dlp **不随包安装**（需自备，放 `<插件>\bin` 或 PATH 或 pip）；没有它只支持直链；**真实平台实抓（YouTube/B站/抖音等）未验**；不存 Cookie、不登录；480p 近似上限（yt-dlp 格式表达式）；可能受平台反爬/版权限制。**本机/内网地址被 SSRF 防护拒绝**（不能抓 localhost 或局域网里的媒体）。
- **Windows 优先**：`start-ear.cmd`、Win32 内存统计、PowerShell 计数器遥测都是 Windows 路径；macOS/Linux 未支持；DSH 更高版本未验证。**含中文或空格的 Windows 用户名 / 路径未做端到端实测**。
- **llama-cli 需自备**：安装器不下载/不编译 llama-cli；MiDashengLM 必须用 `zhoukezi/llama.cpp` fork 编译的二进制（上游 llama.cpp 不含该架构；fork 0 star、无预编译 release，属单点依赖）。缺它时 `/ask` 返回 `MODEL_NOT_CONFIGURED`，其余功能正常。
- **预算不是 OS 硬限制**：「资源限制」是加载前预算检查（不 cgroup、不杀进程）；预算和预计峰值是按实测校准的估算，不是精确测量；其他进程照用内存；物理内存门槛（3.0/2.0 GiB）与预算闸门两条取严；**多接口并发时可能各自通过检查而绕过单次预算**。
- **依赖未锁版本**：`requirements.txt` 只列包名（numpy / sherpa-onnx / onnxruntime / soundcard），不含版本约束，上游更新可能改变行为。
- **缓存无容量上限**：`media/` 与 `downloads/` 只增不自动清理，需要手动或定期清。
- **模型/内存/耗时数字来自本机实测**，不是通用承诺；DirectML/其他 GPU、跨后端结果一致性均未承诺。
- **「复制到对话」不能直送会话**：只写剪贴板 + 手动粘贴（DSH 0.4.0-rc.1 无 Client 侧发消息入口）。
- **拖放**只在 Electron 桌面（`window.__DSH_HOST_PATHS__.pathFor` 或 `file.path`）拿得到路径；浏览器环境拿不到路径会提示手动粘贴。

---

## 隐私与红线

- 实时听**默认关**，不点「开始听」不开麦克风/回环；离开面板自动停。
- 说话人**匿名**（A/B/C）；不实名认声、不克隆、不生成人声。
- 不存 Cookie、不登录；数据全在本机 `<EAR_HOME>`；不直接写 DSH 主记忆库；听结论要能回到原声回听验证。
- sidecar 只认本机回环 + `X-Ear-Token`；不发 CORS 头；`/fetch` 拒绝本机/内网地址；`/health` 不返回本机路径。
- 后台设置页底部红线脚条常显这三条；总开关关闭也不降灰。

---

## 文档

| 文件 | 内容 |
|---|---|
| [docs/INSTALL.md](docs/INSTALL.md) | **给其他 agent 的安装说明书**：前置条件、装插件（plugin_manager / 市场 / npm / .tgz 本地解压）、install.ps1、start-ear.cmd、带 token 的验证清单、环境变量、数据位置、升级/卸载、常见错误、可选件 |
| [docs/CAPABILITIES.md](docs/CAPABILITIES.md) | 能力表：11 个 Host 工具、17 条同源代理路由、19 个 sidecar 端点、面板功能、错误码、安全行为 |
| [docs/LIMITATIONS.md](docs/LIMITATIONS.md) | 局限逐条 + 依据/出处 |
| [docs/AGENT-GUIDE.md](docs/AGENT-GUIDE.md) | **给 Agent 的说明书**：11 个工具速查、推荐流程、错误处理、红线、功能上限 |

## 包结构

```
dsh-our-ear\
├─ package.json        dsh-our-ear（exports / dsh.bundle / engines）
├─ cordis.patch.yml    bundle patch（id=our-ear）
├─ lib\index.js        Host：11 个 ear_* 工具 + 17 条 /api/our-ear/* 同源代理
├─ client.js           Client：侧栏面板 + 主视图（分析台 / 后台设置）
├─ locale\zh.json / en.json   meta（title/description）
├─ icon.svg            原创图标
├─ sidecar\*.py        sidecar：ear_server / ear_core / ear_m1 / ear_llm / ear_live / ear_fetch / ear_pipeline / ear_sysinfo / ear_switch / ear_paths / ear_limits
├─ start-ear.cmd       启动 sidecar（自动加 pylib 到 PYTHONPATH）
├─ install.ps1         安装器（依赖 → pylib、ffmpeg、模型）
├─ requirements.txt    Python 依赖
├─ models.manifest.json 模型清单（URL / 大小 / sha256 / 目标路径）
├─ README.md           本文件
├─ screenshots.json    市场截图清单（docs/screenshots 下 4 张）
└─ docs\               INSTALL.md / CAPABILITIES.md / LIMITATIONS.md / AGENT-GUIDE.md / screenshots\
```

许可：MIT（`package.json`）。
