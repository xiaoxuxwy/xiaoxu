# 侧耳 · Side Ear · 局限性（LIMITATIONS）

> 每条 = **局限** + **实际表现** + **依据（代码/实测出处）**。
> 代码文件都在本包内（`../sidecar/…`、`../lib/index.js`、`../client.js`）；实测数字来自本机（Windows 11、AMD Ryzen 7 255 8C16T、Radeon 780M 核显、16 GB 内存）。
> 版本：`dsh-our-ear` 0.2.4；sidecar `/health` `0.7.0`。

---

## L1 转写不是逐字稿

- **局限**：SenseVoice int8 的转写会出错（口音、重叠、专名、弱麦）；时间戳是**句级**，来自 token 时间戳合并，不是逐字对齐。
- **依据**：`../sidecar/ear_server.py` `/health` notes：「ASR: SenseVoice int8 via sherpa-onnx; timestamps from token timestamps merged into sentences」；`../sidecar/ear_core.py` 的 `speech` 字段与 `fmtSpeech`。

## L2 说话人是匿名聚类，不是实名

- **局限**：`A/B/C` 是每个媒体文件内部一次全局 average-linkage 的聚类编号，不是跨文件的固定身份，更不是实名/生物识别；短段（<1.5 s 左右）与低置信段标 `U`，界面显示 `[?]`；人数、阈值、重叠会变；换语言/音质敏感。
- **依据**：`../sidecar/ear_core.py` `models_payload()` 的 `speaker` 项 note：「global average-linkage clustering per media; anonymous ids A/B/C; short/low-confidence -> U」；`../sidecar/ear_m1.py` 的 VAD 段 + CAM++ 192 维嵌入 + 聚类实现；红线：不实名。

## L3 事件是 AudioSet 分类，不是精确定位

- **局限**：CED-mini int8 用 AudioSet 527 类**英文标签**，按 2 s 窗 / 1 s 步滑窗出 top-5（平滑），属于 clip 级判断；标签可能叠同义类、置信是模型概率不是事实；不做源分离，语音/音乐/环境声重叠时不可分。
- **依据**：`../sidecar/ear_m1.py`「Events: CED-mini int8 (527 AudioSet classes) via onnxruntime」；`../sidecar/ear_core.py` `models_payload()` 的 `events` 项 note：「onnxruntime direct; numpy kaldi fbank features; 2s/1s windows, smoothed top-5」。

## L4 声学轨是测量，噪声是近似的、没有源分离

- **局限**：`rms_db`、`peak_db`、`f0_hz`（自相关）、`f0_slope`（`up/down/flat`）、`speech_rate`、`pause_before` 是 DSP 测量；`vad_speech_ratio` / `voice_bg_ratio_db` 只是 VAD 近似，**不是**真正的「人声 vs 配乐能量比」（那需要 HTDemucs 类声源分离）；F0 在噪声/音乐上可能为 null。
- **依据**：`../sidecar/ear_server.py` `/health` notes（`approximation`）；`../sidecar/ear_core.py` `models_payload()` note（`approximation`）。

## L5 VAD 只是分段工具

- **局限**：Silero VAD 只决定「像不像语音的连续段」；`threshold` / `min_silence_duration` / `min_speech_duration` / `max_speech_duration` 参数会改变切段；与能量门限的旧段并存。
- **依据**：`../sidecar/ear_m1.py` 的 VAD 常量；`../sidecar/ear_server.py` notes。

## L6 深听 caption 很粗糙，只是线索

- **局限**：MiDashengLM 0.6B Q4 的英文 caption 只抓大意——本机实测 5.59 s 中文 wav（「开饭时间早上 9 点至下午 5 点」）被描述成「time zones / 9:00 AM–5:00 PM」；转写请求答成日期时间（错）。**不能替代 SenseVoice 字轨。**
- **依据**：`../sidecar/ear_llm.py` 顶部说明（模型定位为推断、不是字轨）；本机实测记录（2026-12-31）。

## L7 中文提问弱；中文 prompt 需走 `-f` UTF-8 文件

- **局限**：中文提问实测几乎空答（`（音频）`）；直接命令行 `--prompt` 传中文会被 Windows 代码页搞乱（乱码/答非所问）；sidecar 已把 prompt 走 UTF-8 文件（`-f`），但模型对中文问题的语义能力仍弱。
- **依据**：`../sidecar/ear_llm.py` 的 `_run_llama`（`-f` 传 prompt 文件）；本机实测记录。

## L8 CPU 与 Vulkan 输出不一致，不能互作回归基线

- **局限**：同一段音频、同一 `--temp 0`，CPU 与 Vulkan 生成的文本不同（本机实测 `15:00 PM` vs `5:00 PM`；浮点归约顺序导致 token 分叉）。切换后端会换措辞。Vulkan 峰值内存也更高（2.15 GiB vs 1.44 GiB）。
- **依据**：本机实测记录（`../sidecar/ear_llm.py` 注释/代码：`EAR_LLM_BACKEND=auto|cpu|vulkan`，短命子进程 `-c 4096`）。

## L9 深听必须 `-c 4096`，内存大；长音频未验

- **局限**：不传 `-c` 时默认上下文约 32K → 峰值 5.48 GiB（CPU 实测）；`-c 4096` 才压到 1.44 GiB（CPU）/ 2.15 GiB（Vulkan）。**超过 5.59 s 的长音频（10 s/30 s）未在本机实测**。深听单次超时 120 s；窗口 <0.25 s → `WINDOW_TOO_SHORT`；问题 >4000 字符 → `QUESTION_TOO_LONG`。
- **依据**：`../sidecar/ear_llm.py`（`CTX=4096`、`TIMEOUT_SEC=120`、`MIN_CLIP_SEC=0.25`、`MAX_QUESTION_CHARS=4000`）；本机实测记录。

## L10 内存准入门槛是经验值，且不是 OS 硬限制

- **局限**：
  - `/ask` 的物理内存门槛：可用 ≥3.0 GiB 才走 Vulkan、2.0–3.0 GiB 只走 CPU、<2.0 GiB 拒（`INSUFFICIENT_MEMORY`）；阈值来自本机实测（峰值 2.15/1.44 GiB）留的余量。
  - 「资源限制」是**加载前预算闸门**：`effective_limit_mb = min(max_background_mb, total_phys_mem_mb × max_total_mem_percent%)`，查 `剩余预算 = effective_limit_mb − current_rss_mb` 与预计峰值（/ask：Vulkan ≈2200 MB、CPU ≈1500 MB；/live/start 约 400 MB）比较。**不 cgroup、不杀进程、不阻拦其他程序用内存**；预算/峰值是估算，不是精确测量。
  - 核显共享物理内存：Vulkan 的显存就是同一份内存，不因 GPU 放宽准入。
  - 单位口径：预算字段名与界面写作 MB，代码按 `1024×1024` 字节（即 MiB）折算。
- **依据**：`../sidecar/ear_llm.py`（`VULKAN_MIN_GIB=3.0`、`CPU_MIN_GIB=2.0`）；`../sidecar/ear_core.py` 的 `/limits` 与预算闸门实现；`../sidecar/ear_server.py` `/health` notes（`CPU≈1500MB & Vulkan≈2200MB, /live≈400MB; not an OS hard limit`）。

## L11 实时听只支持中文、只有一种模型

- **局限**：`../sidecar/ear_live.py` 把流式模型路径写死为 `models/hearing/streaming/sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30`（中文单语 `zh-int8`）；用 `OnlineRecognizer.from_transducer`，**没有** ITN/标点后处理管线 → 数字与标点可能缺失/不规范（以实际输出为准）；没有双语/英文流式模型可选。
- **依据**：`../sidecar/ear_live.py` 的 `STREAM_DIR` 与 `from_transducer(...)` 调用；`../sidecar/ear_core.py` `models_payload()` 的 `stream-asr` 项。

## L12 实时听：麦克风真人声未验、只听开始之后、内存态

- **局限**：自动化只验证过系统回环路径（空闲自动停）；**麦克风真人声说话在本机未做过端到端验证**（设备/权限/降噪未知）；只听到点「开始听」之后的声音；不写分析历史档，segments 仅保留最近 90 s；空闲（无新内容且电平 ≤ -50 dB）默认 120 s 自动停（`EAR_LIVE_IDLE_S` 可调）；`elapsed_s` 是相对时间，不对齐媒体时间轴。
- **依据**：`../sidecar/ear_live.py`（`IDLE_SOUND_DB=-50.0`、`DEFAULT_IDLE_S=120.0`）；`../sidecar/ear_core.py` `/health` notes（「segments kept for the latest 90s; idle auto-stop …」）。

## L13 互联网链接：yt-dlp 需自备，真实平台实抓未验

- **局限**：`yt-dlp` **不随包安装**（安装器也不装它）；优先级：`<插件目录>\bin\yt-dlp.exe` → `<插件目录>\..\bin\yt-dlp.exe` → `python -m yt_dlp`。没有 yt-dlp 且 URL 不是直链（mp4/mp3/wav/m4a/webm/flac/ogg/mov/mkv）→ `UNSUPPORTED_URL`/`DOWNLOAD_FAILED`。**YouTube/B站/抖音等真实平台抓取未在本机验证**；有 yt-dlp 时格式上限 `height<=480`、`--no-playlist --no-part`，不存 Cookie、不登录；可能被平台反爬/登录墙挡住；下载缓存按 URL 的 sha1 前 12 位，同 URL 复用。超时 300 s（`EAR_FETCH_TIMEOUT_MS`）。
- **依据**：`../sidecar/ear_fetch.py` 顶部说明与 `_ytdlp_download` / `_direct_download`。

## L14 非逐字时间戳与锚点帧粒度

- **局限**：转写句级时间戳；锚点帧按句 `t0` 抽（无 speech 时抽 `duration/10` 一帧）；`ear_frames(t)` 按秒抽帧，帧是静态 JPEG；播放器 seek 依赖浏览器/文件 Range 支持，音画微偏移未被自动化逐帧校准。
- **依据**：`../sidecar/ear_core.py` 的 `speech` / `anchors` 生成与 `frames_for`；`../lib/index.js` `/api/our-ear/file` Range 透传。

## L15 「复制到对话」只写剪贴板，不能直送会话

- **局限**：「复制当前窗口卡片」和「复制实时字幕」只能写剪贴板，用户要手动粘贴到当前会话；面板只能显示「先复制再粘贴」。DSH 0.4.0-rc.1 的 Client 服务目录没有向当前会话发消息的公开入口，本包不伪造入口。
- **依据**：`../client.js` 的复制逻辑与「先复制，再粘贴到当前会话」文案。

## L16 文件拖放依赖 Electron 桌面；只锁路径、不自动分析

- **局限**：拖放拿路径靠 `window.__DSH_HOST_PATHS__.pathFor(file)` 或 `file.path`（Electron 桌面才有）；浏览器环境拿不到路径 → 红字提示手动粘贴。只接文件拖动（纯文本忽略）；一次只取第一个；扩展名白名单 19 种（`mp3 wav flac m4a aac ogg opus mp4 mkv mov webm avi flv ts m4v mpg mpeg wmv 3gp`）；无扩展名/隐藏文件拒收；只填路径不自动分析、不打断正在跑的任务；总开关关闭时拒收。
- **依据**：`../client.js` 的 `DROP_MEDIA_EXTS`、`handleDropFiles`、`resolveDroppedPath`。

## L17 总开关只管 4 个入口；在途任务不杀；外部关闭不轮询

- **局限**：关闭后 sidecar 只拦 `/analyze` `/ask` `/fetch` `/live/start`（HTTP 200 `PLUGIN_DISABLED`）；只读/监控端点（`/health` `/models` `/media` `/file` `/switch` `/live` `/system` `/pipeline` `/limits`）照常；已在途的 `/analyze`/`/ask` 不杀；正在跑的实时听会被 stop；面板只在挂载/操作时读开关，别的窗口把开关关掉，本窗口要到下一次操作收到 `PLUGIN_DISABLED` 才切关闭态。标题栏 pill 两个页签都可见。
- **依据**：`../sidecar/ear_server.py` 的 `do_POST` 入口拦截（`PLUGIN_DISABLED`）；`../sidecar/ear_switch.py`（`<data>\switch.json`）。

## L18 平台：Windows 优先；中文/空格用户名路径未测

- **局限**：只有 Windows 启动脚本（`start-ear.cmd`）与 Win32 内存统计（`GlobalMemoryStatusEx`/`GetProcessMemoryInfo`）、PowerShell 计数器遥测；macOS/Linux 路径未实现；DSH 更高版本未验证（`engines.dsh = "^0.4.0-rc.1"`，`node >= 20`）。**%USERPROFILE% / 安装路径里含中文或空格（如中文用户名）的情况没有做过端到端实测**——脚本里对路径加了引号、`pip --target` 与 `PYTHONPATH` 也可能受编码/空格影响，用前请先在目标机自测一遍。
- **依据**：`../start-ear.cmd`；`../sidecar/ear_llm.py`（ctypes Win32）；`../sidecar/ear_sysinfo.py`；`../package.json`；`../install.ps1`（路径处理）。

## L19 深听依赖一个单点 fork；llama-cli 需自备

- **局限**：MiDashengLM 0.6B 的 GGUF 必须用 `zhoukezi/llama.cpp` fork 编译的 `llama-cli.exe`（上游 llama.cpp 无该架构；fork 0 star、无 release、最后 push 2026-04-15、MIT）。安装器**不编译、不下载** llama-cli；要自己构建，或把 exe 放到 `<EAR_HOME>\llama\vulkan\llama-cli.exe`、`<EAR_HOME>\llama\cpu\llama-cli.exe`（或设 `EAR_LLAMA_DIR` / `EAR_LLM_BIN`）。缺它：`/ask` 返回 `MODEL_NOT_CONFIGURED`，其余功能正常。
- **依据**：`../sidecar/ear_llm.py`（`_bin_path` / `MODEL_NOT_CONFIGURED`）；`../install.ps1` 头部说明（llama-cli 是可选件、安装器不提供）。

## L20 依赖未锁版本；缓存无容量上限

- **局限**：
  - `requirements.txt` 只列包名（`numpy`、`sherpa-onnx`、`onnxruntime`、`soundcard`），**没有版本号/锁文件**；`pip --upgrade --target pylib` 每次都取满足条件的最新版——上游更新可能改变行为或接口（重装/换机结果可能不同）。
  - `media/` 与 `downloads/` **只增不自动清理**：没有容量上限、没有 TTL/LRU 淘汰，只有实时听的内存 segments 有 90 s 窗口。下载缓存按 URL 哈希复用，长期会堆积。
- **依据**：`requirements.txt` 全文；`../sidecar/ear_fetch.py`（`downloads_dir()` / 按 URL hash 命名的缓存）；`../sidecar/ear_core.py` 的 `MEDIA_DIR` 与 `list_media`（无清理逻辑）。

## L21 多接口并发可能绕过单次预算检查

- **局限**：预算闸门是**加载前**用当时的 `current_rss_mb` 做的一次检查，`remaining = effective_limit_mb − rss` 与预计峰值比较——不是原子预留。`/ask` 是短命子进程（检查通过到子进程真正把内存吃起来之间有时间差），`/live/start` 加载流式 ASR 也是异步过程；**多个 `/ask` 或 `/ask` 与 `/live/start` 并发到达时，可能都通过各自的检查而合计超过 `effective_limit_mb`**。这是「单锁覆盖的能力加载流程之外」的竞态，不是超卖保证，也不代表可以当并发限流用。
- **依据**：`../sidecar/ear_llm.py` 的准入函数（每次调用现测可用内存/预算，非原子）；`../sidecar/ear_live.py` 的 `/live/start` 加载检查；`../sidecar/ear_core.py` 的 `limits_get` / 预算计算。实测未做并发压测——描述为「可能」，不是已复现。

## L22 安全边界（当前实现）与注意

- **局限**：sidecar 只绑回环且要求 `X-Ear-Token`（缺失/错误 401 `UNAUTHORIZED`）；token 每次启动随机生成（`secrets.token_hex(24)`）并明文写到 `<数据目录>\.auth-token`（保护仅依赖本机用户目录的权限/隔离，不是加密存储）；每次重启 token 会变，Host 每次请求前现读该文件（sidecar 尚未重启时旧 token 会 401）。
- sidecar **不发 CORS 头**（`OPTIONS` 204 无 CORS 头），浏览器只能走 DSH 同源代理 `/api/our-ear/*`（Host 侧另有同源校验）；别用网页直接连 18760。
- `/fetch` 的 SSRF 防护：只接受 `http/https`，解析主机全部地址，按明确网段清单拒绝回环/内网/链路本地/未指定/组播/保留地址（`URL_NOT_ALLOWED`）；直链下载重定向目标逐跳校验；**yt-dlp 路径只校验初始 URL**（后续 yt-dlp 自己的重定向/解析不在本包控制内），需要完全受控时用直链。**fake-ip 透明说明**：在 fake-ip 代理环境下，解析到 `198.18.0.0/15` 的地址会放行（代码不用 `ip.is_private` 整包判断，改用明确网段清单），内网隔离交由代理规则负责。
- `/health` 的 notes 不再包含本机路径/数据目录；但 tools/日志里仍可能含源文件路径（分析本来就要读本地文件）。
- **依据**：`../sidecar/ear_server.py`（`write_auth_token` / `_auth_ok` / `do_OPTIONS` / `do_GET` / `do_POST`）；`../lib/index.js`（`readAuthToken` / `X-Ear-Token` 头 / 同源校验）；`../sidecar/ear_fetch.py`（`check_url_allowed` / `_redirect` 校验）。

## L23 数据与隐私：留在本机，但需要自己管

- **局限**：数据都落本机（`<数据目录>` 默认 `<EAR_HOME>\data`，与 Host 的媒体目录统一）；不写 DSH 主记忆库、不进备份；`data\media\<id>\audio16k.wav` 是 16k 单声道分析副本、`downloads\` 是抓取缓存，清理需手动（见 L20）；没有加密存储、没有自动过期清理（除实时听内存态 90 s / 空闲 120 s 自动停外）。实时听默认关，不点「开始听」不开麦/回环；说话人匿名、不克隆，也不提供实名/生物识别；不存 Cookie/不登录。
- **依据**：`../sidecar/ear_paths.py`（`EAR_HOME` 布局与 `data_dir`）；`../sidecar/ear_live.py`（内存态）；`../sidecar/ear_switch.py`、`ear_core.py`（limits/switch 持久化）。

## L24 面板与竞态边界

- **局限**：切窗口/重新分析会清空上一次深听答案（不保留历史语义结果）；`/window` 的 `semantic` 只作历史兼容不写入；深听有请求序号防竞态但推理慢时按钮是禁用态；后台页轮询只在页签可见时运行（切走即停）；遥测条 1 s、流水线 500 ms 轮询有轻量开销；写操作不会阻塞面板交互。
- **依据**：`../client.js`（`askSeq`、轮询 effect）；`../sidecar/ear_core.py` 的 `window` 响应结构。

## L25 数字都是本机实测，不是通用承诺

- **局限**：CPU 1444.6 MiB / 3.21 s、Vulkan 2152.5 MiB / 2.01 s、首跑 7.62 s、`-c 4096`、MiDashengLM 0.6B Q4 两文件 724.80 MiB、离线轻模型约 39.2 MiB、流式 ASR tar 126.49 MiB、pylib 170.4 MB（184.6 s）、安装包 模型 1118.9 MiB + ffmpeg 109.5 MiB、Vulkan 1.4.329 / Radeon 780M / 16 GB 可用 5.2 GiB、Python 3.12.14、sherpa_onnx 2.0.1、onnxruntime 1.24.4 —— 全部来自本机（2026-12-31）。换 CPU/显卡/驱动/系统负载，速度与内存都会变。其中 MiB/GiB 为 1024 进制；pylib 的 170.4 MB 为 pip 摘要输出（十进制 MB）；预算字段名 MB 在代码中按 1024×1024 字节折算（MiB）。
- **依据**：本机探测与实测记录（2026-12-31）。

---

**一句话**：把它当「能回听核实的多轨证据索引 + 一个很弱的 0.6B 语义线索生成器」用，而不是当「靠谱的转写/识人/听歌识曲服务」用。
