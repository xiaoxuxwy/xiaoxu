# 侧耳 · 给 Agent 的说明书（AGENT-GUIDE）

> 适用：`dsh-our-ear` 0.2.4 ｜ sidecar `/health` version `0.7.0`。
> 面向：安装并使用本插件的用户的 AI Agent。用户本人的安装步骤见 [INSTALL.md](INSTALL.md)，逐条能力见 [CAPABILITIES.md](CAPABILITIES.md)，局限见 [LIMITATIONS.md](LIMITATIONS.md)。

## 1. 这是什么、什么时候用它

侧耳给 Agent 装上「听」本地音视频的能力：先看（或听）转写与时间戳，再按窗口细看、抽帧、对某几秒追问。

- 用户给你**本地音频/视频路径**，或让你分析一个**音视频链接**；
- 用户问「这段录音/视频里说了什么、什么时候说的、有没有人声之外的声音」；
- 你在一个视频里需要**定位到某几秒**、看**画面帧**、或请本机小模型**粗描述**某段声音；
- 用户要了解分析进度、模型状态或机器内存/GPU/磁盘状态。

**不适合**：需要逐字级语音转写、实名识别说话人、高精度声纹/情绪判断、专业声学时频分析、或跨平台（macOS/Linux）的场景——见第 6 节。

## 2. 前提与运行机制（一行版）

- 插件由 **Host 工具**（11 个 `ear_*`）与 **Web 面板**组成；二者都经同一个本机 **sidecar**（`127.0.0.1:18760`，只绑回环）干活。
- sidecar 需要**用户先手动启动**（`<插件目录>\start-ear.cmd` 或安装脚本产出的等价命令）；插件不会自己拉起它。连不上时工具会返回中文提示，不会抛异常。
- 鉴权：sidecar 每个请求都要 `X-Ear-Token`（每次启动生成，写在 `<数据目录>\.auth-token`）；Host 自动带，**浏览器不走直连**（无 CORS 头），只走 DSH 同源代理 `/api/our-ear/*`。
- 数据在本机 `<EAR_HOME>`（默认 `%USERPROFILE%\.dsh\our-ear`）；分析产物在 `<data>\media\<id>\`，下载缓存在 `<data>\downloads\`。
- 流水线：L1 探测/解码 → L2 六条轻轨（VAD / 语音转写 / 声学 DSP / 匿名说话人聚类 / 声音事件 / 锚点帧）→ L3 按需深听（短命子进程，平时休眠）→ L4 融合成 `timeline.json`。

## 3. 工具速查（11 个）

| 工具 | 用途 | 关键参数与超时 |
|---|---|---|
| `ear_analyze` | 分析本地音频/视频，返回媒体 `id` + 摘要（前 3 句、notes）；后续细看都靠这个 `id` | `src`：本地绝对路径；`deep?`（透传标记，默认 false）。超时 300s |
| `ear_window` | 看某个时间窗口：转写句、声学实测、锚点帧、说话人分段、事件 | `id`、`t0`、`t1`（秒，`t1 ≥ t0`）。超时 30s |
| `ear_frames` | 从某媒体再抽帧，返回 JPEG 的**本地绝对路径**（之后用你的看图工具读取） | `id`、`t`（秒）、`k`（1–6，默认 1）。超时 120s |
| `ear_ask` | 对 `[t0,t1]` 做语义深听（本机 MiDashengLM 0.6B Q4，按需加载） | `id`、`t0`、`t1`、`question`（留空用默认英文问题）。超时 120s；窗口 <0.25s 或问题 >4000 字会被拒 |
| `ear_fetch` | 抓一个 `http(s)://` 音视频链接→下载→走与 `ear_analyze` 相同的分析 | `url`。超时 300s；不存 Cookie、不登录；本机/内网地址拒绝 |
| `ear_recent` | 最近分析过的媒体列表（时间、id、文件名、类型、时长） | `limit?`（1–50，默认 10）。超时 10s |
| `ear_live_status` | **只读**查看实时听状态：是否在听、来源、已持续秒数、电平、在途文本、最近 3 句 | 无参。超时 15s |
| `ear_system_status` | 本机开销快照：CPU、GPU、内存、硬盘各卷与磁盘 IO | 无参。超时 5s |
| `ear_pipeline_status` | 当前/上一次处理阶段状态与阶段级进度% | 无参。超时 5s |
| `ear_models_status` | 7 个模型（dsp/asr/vad/speaker/events/audio-llm/stream-asr）的 state/backend/note | 无参。超时 15s |
| `ear_release` | 兼容接口（当前实现为无害空操作）；真正释放靠 `ear_ask` 子进程退出 / 实时听停止 | `model?`（可省略）。超时 30s |

完整的参数、返回文案、错误码表见 [CAPABILITIES.md](CAPABILITIES.md)。

## 4. 推荐工作流

**A. 本地音视频：先总览，再定位，最后才深听**

1. `ear_analyze(src="D:\\media\\meeting.mp4")` → 拿到 `id`（形如 `m-YYYYMMDD-HHMMSS-xxxx`）和摘要。
2. 需要细节时：`ear_window(id, t0, t1)` 看该窗口的句子与声学/事件/说话人。
3. 需要看画面：`ear_frames(id, t, 2)`，用你的图像查看工具打开返回的本地路径。
4. 只对关键几秒：`ear_ask(id, t0, t1, "这里的人在说什么？有没有背景音乐？")`。
   **`ear_ask` 的回答是模型推断（可能不准），不可当字轨、不要写成事实结论**；回答用户时标注「语义推断」。

**B. 音视频链接**

- 直接 `ear_fetch(url="https://…")`；返回摘要里带 `来源链接`。若内容需要详细定位，再用返回的 `id` 调 `ear_window` / `ear_ask`。
- 链接被拒（`URL_NOT_ALLOWED`）：这是本机/内网 SSRF 防护，转告用户，不要尝试绕过。

**C. 长时间分析**

- 不要并发重复跑同一个 `ear_analyze`；需要看进度就 `ear_pipeline_status`。
- 报 `BUDGET_EXCEEDED`：说明用户设置的加载前预算不够（**不是 OS 硬限制**）；让用户到面板「后台设置 → 资源限制」调高，或等当前任务/重任务结束后再试。
- 报 `INSUFFICIENT_MEMORY` 或降级到 CPU：物理内存不够跑 Vulkan（≥3.0 GiB 可用才走 Vulkan；2.0–3.0 GiB 只能 CPU；<2.0 GiB 拒绝）。

**D. 实时听**

- 实时听只能由**用户在面板点「开始听」**开启（默认关，不点不开麦/回环）；Agent 没有启动/停止它的工具，`ear_live_status` **只读**。
- 用户开启后可读状态（是否在听、来源、电平、在途文本、最近 3 句）；实时听只保留最近 90s 在内存，120s 无内容空闲自动停，不入历史档。

## 5. 错误怎么读、怎么办

| 现象 / 错误 | 含义 | 该怎么做 |
|---|---|---|
| 「sidecar 未启动」/ 连不上 | sidecar 没有在跑 | 告诉用户运行 `<插件目录>\start-ear.cmd`（或按 INSTALL 检查安装） |
| `UNAUTHORIZED` / 401 | token 没对上（sidecar 重启后 token 会换） | 让用户重启 sidecar 后再试，不要自己猜 token |
| `PLUGIN_DISABLED` | 用户关了总开关 | 告诉用户到面板打开总开关 |
| `BUDGET_EXCEEDED` | 加载前预算不足（深听/实时听） | 让用户在「后台设置 → 资源限制」调整或稍后重试 |
| `INSUFFICIENT_MEMORY` / 降级 CPU | 物理内存不足 | 关掉占内存的程序；或接受更慢的 CPU 深听 |
| `MODEL_NOT_CONFIGURED` | 模型文件或 `llama-cli` 缺失 | 让用户跑 `install.ps1 -Models all`（或 `core`）并自备 `llama-cli`（见 INSTALL） |
| `URL_NOT_ALLOWED` | `/fetch` 拒绝了本机/内网地址（SSRF 防护） | 如实转告用户；不要绕过，换用户可访问的公网直链 |
| `DOWNLOAD_FAILED` / `DOWNLOAD_TIMEOUT` | 链接下载失败/超时 | 核对链接可达性、是否需要代理、是否支持 yt-dlp |
| `WINDOW_TOO_SHORT` / `QUESTION_TOO_LONG` | 深听窗口 <0.25s / 问题 >4000 字 | 扩大窗口或缩短问题 |
| `MODEL_LOAD_FAILED` / `AUDIO_DEVICE_UNAVAILABLE` | 实时听模型/音频设备问题 | 让用户在面板重试或检查声卡/模型安装 |
| `TIMEOUT` | 工具侧等待超时 | 对 `ear_ask` 缩短窗口/重试；对 `ear_analyze` 可看 `ear_pipeline_status` 是否仍在跑 |

工具返回的文本本身就是中文可读提示（`{ok:false, text}`），不会抛异常；把可读原因转告用户，不要编造分析结果。

## 6. 功能上限（别承诺做不到的事）

- **转写**：SenseVoice int8，可能出错；时间戳由 token 时间戳合并成句，是**句级近似**（约 ±40–60ms 量级），不是逐字对齐。
- **声音事件**：AudioSet 527 类**英文标签**，2s 窗 / 1s 步平滑后的 clip 级判断，不是精确时间定位；未做源分离。
- **说话人**：匿名聚类 `A/B/C`（短段/低置信为 `[?]`），**不是实名、不是生物识别**；重叠说话会混。
- **深听 `ear_ask`**：MiDashengLM 0.6B Q4 的粗描述；英文 caption 只抓大意，中文提问弱；不同后端文本可能不一致。**属模型推断，不可当字轨**，不写 `timeline.semantic`、不写主记忆。
- **实时听**：只支持**中文单语**流式模型（zh-int8）；只听到**开始之后**的声音；默认关；最近 90s 在内存，空闲 120s 自动停，不入历史档；面板测过回环，**麦克风真人声未验**。
- **链接抓取**：`yt-dlp` 需自备（不随包）；480p 近似上限；YouTube/B站/抖音等真实平台实抓未验；不存 Cookie、不登录；只校验初始 URL（yt-dlp 跳转后的地址不逐跳校验，文档已写明）。
- **预算**：是**加载前**预算检查（不 cgroup、不杀进程）；多个 `/ask` 或 `/ask` 与 `/live/start` 并发可各自通过检查而超过 `effective_limit_mb`；预算/预计峰值是估算，不是精确测量。
- **平台**：Windows 10/11 x64、DSH 0.4.x、Python 3.x x64；macOS/Linux 未支持；含中文/空格用户名路径未做端到端实测。
- **缓存**：`media/`、`downloads/` 不自动清理（无容量上限）；`requirements.txt` 未锁版本。
- **会话直送**：面板「复制到对话」只写剪贴板，不直接发到当前 DSH 会话。

完整逐条依据见 [LIMITATIONS.md](LIMITATIONS.md)。

## 7. 红线（给 Agent 的行为约束）

- 不改用户的 `switch` / `limits` / 路径配置 / token；要调总开关或资源限制，让用户在面板操作。
- 不擅自开麦/回环：实时听只能由用户点「开始听」。
- 不外发本地媒体、转写、锚点帧、路径或凭据；不替用户决定外发。
- 不伪造或编造分析结果；`ear_ask` 结论必须标注模型推断、不可当字轨。
- 不把本机/内网地址当链接让 `/fetch` 去抓；被 `URL_NOT_ALLOWED` 拒绝就如实说。
- 用户关总开关（`PLUGIN_DISABLED`）时停止重试并告知用户。

## 8. 装好后的自检

1. `ear_models_status`：看 7 个模型各自 ready / missing（离线核心：dsp、asr、vad、speaker、events；按需：audio-llm、stream-asr）。
2. `ear_pipeline_status`：空闲时应 `active=false`；`ear_system_status`、`ear_recent` 能返回即 Host→sidecar 通道正常。
3. 面板左侧出现「侧耳」，顶部显示 `sidecar 已连接 v0.7.0`；「分析台」「后台设置」两个页签可切换。

安装/起服务步骤详见 [INSTALL.md](INSTALL.md)。
