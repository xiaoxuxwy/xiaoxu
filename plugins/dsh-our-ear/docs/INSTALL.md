# 侧耳 · Side Ear · 安装说明书（给其他 agent / 新机器）

> 适用：`dsh-our-ear` 0.2.4；sidecar `/health` version `0.7.0`。
> 读者：另一个 DSH agent（照着做就能装完、验证完）。每步先给命令，再给期望。
> 文中 `<插件目录>` 指 `dsh-our-ear` 包目录（解压出的 `package\` 目录，或 DSH profile 里安装后的包目录）。

---

## 0. 一句话流程

```
装插件（plugin_manager / 市场 / npm / .tgz 本地解压）
  → 跑 install.ps1（依赖装进 <EAR_HOME>\pylib、下 ffmpeg、按清单下模型并校验）
  → 跑 start-ear.cmd（起 sidecar，127.0.0.1:18760，token 写入 <data>\.auth-token）
  → 验证：带 token 的 /health → /models → /limits → 面板 → 第一次 ear_analyze
```

---

## 1. 前置条件（装之前先确认）

| 项 | 要求 | 说明 |
|---|---|---|
| 操作系统 | **Windows 10/11 x64** | `start-ear.cmd`、Win32 内存统计、PowerShell 计数器遥测都走 Windows；macOS/Linux 未支持；含中文/空格的用户名路径未实测 |
| DSH | **0.4.x**（`engines.dsh = "^0.4.0-rc.1"`） | 更高版本未验证 |
| Python | **3.x x64**（实测 3.12.14） | 需要 pip；依赖装进 `<EAR_HOME>\pylib`（不建 venv）。更老版本未验证 |
| Node | 不用单独装（DSH 自带 Node ≥ 20） | `engines.node = ">=20"`；插件没有构建步骤 |
| 磁盘 | 建议预留 **2–3 GB** | 实测安装量：**模型 1118.9 MiB + ffmpeg 109.5 MiB + pylib 170.4 MB**；可选 llama-cli 自备（约 91 MiB） |
| 网络 | `github.com`、`huggingface.co`（备 `hf-mirror.com`）、npm registry、`www.gyan.dev`（ffmpeg） | 国内直连 HuggingFace / GitHub / gyan.dev 可能慢或超时，见 §6 |
| 可选 | `yt-dlp`（抓站点链接）、Vulkan 驱动 + `C:\Windows\System32\vulkan-1.dll`（深听 GPU） | 没有也能用：链接抓取可走直链；深听走 CPU 或不可用（其余功能不受影响） |

> 参考硬件（实测数字来源，不是要求）：AMD Ryzen 7 255 8C16T、Radeon 780M 核显、16 GB 内存、Vulkan 1.4.329、Python 3.12.14、sherpa_onnx 2.0.1、onnxruntime 1.24.4。

---

## 2. 一步步安装

### 第 1 步：装插件

**都走 DSH 的 `plugin_manager` 或插件市场，不要用 shell 复现安装**（出处：DSH 自带 `dsh-doc` 的 `references/host-plugin.md`「Install, enable, and observe」）。

**A. 本地包目录（绝对路径）**

```
plugin_manager({
  action: "install_bundle",
  target: "<包目录的绝对路径>"        // 例：D:\dsh-plugins\our-ear\package
})
```

**B. `.tgz` 本地解压 / 离线装法**

```powershell
# 例：已经下载或 npm pack 得到的 dsh-our-ear-0.2.4.tgz
$tgz = 'C:\Downloads\dsh-our-ear-0.2.4.tgz'
tar -xzf $tgz -C 'C:\Downloads\dsh-our-ear'      # 解出 package\ 目录（Win10 1803+ 自带 tar.exe）
```

然后二选一（都只需**绝对路径**）：

```
# 方式 B1：把解压后的 package 目录交给 plugin_manager（本地目录 spec）
plugin_manager({
  action: "install_bundle",
  target: "C:\\Downloads\\dsh-our-ear\\package"
})

# 方式 B2：直接把 .tgz 的绝对路径交给 plugin_manager（被识别为本地 tarball spec）
plugin_manager({
  action: "install_bundle",
  target: "C:\\Downloads\\dsh-our-ear-0.2.4.tgz"
})
```

- 依据：DSH `@deepseek-ai/dsh-plugin-manager` 的 `src/install-spec.ts`——本地路径必须是**绝对路径**（相对路径被拒）；`.tgz` / `.tar.gz` 结尾走 tarball；`file:` / `link:` + 绝对路径同样接受。
- 本包没有 npm `dependencies`，pnpm 安装这一个本地包不需要访问 npm registry。但 `install.ps1` 仍要下载 Python 依赖（`pylib`）、ffmpeg、模型：完全离线时应先在能联网的机器上跑完 §2 第 2 步，再把整个 `<EAR_HOME>` 目录拷到目标机并设置 `EAR_HOME` 指向它。
- 解压出来的 `package\` 目录里就有 `install.ps1` / `start-ear.cmd` / `sidecar\`——下面说的 `$plugin` 可以就是它（哪怕还没装进 DSH profile，也能先把 sidecar 环境装好跑起来）。

**C. npm 包名（npm 发布后）**

```
plugin_manager({
  action: "install_bundle",
  target: "dsh-our-ear"
})
```

> 截至 2026-12-31 本文写作时 `dsh-our-ear` 尚未发布到 npm。发布后 target 用包名或 `dsh-our-ear@<version>`，实际版本以 npm registry 为准。

**D. 插件市场（上架后）**

DSH → 插件设置 → 发现 / 市场（`dshmarket` 插件，侧栏「插件 → 发现」），搜 `dsh-our-ear` 点安装。市场条目的安装最终走 npm。

**装完的规矩（dsh-doc 要点）**

- 若 `install_bundle` 返回 `pendingBuilds`：**等用户明确批准**后才能传 `approvedBuilds`；不要自己批准。
- 返回 `already-installed` 不会重载；要让它重新组合用 `plugin_manager({ action: "set_plugin", ... enabled: true })` 或 `set_bundle`（列表里拿准标识符），或者新开会话。
- 核对：`plugin_manager({ action: "list_bundles" })` 里能看到 `dsh-our-ear`；新会话里能调用 `ear_models_status` 等 11 个工具；左侧插件栏出现「侧耳」。
- **插件不会自动拉起 sidecar**：先完成第 2、3 步。

### 第 2 步：跑安装器 `install.ps1`（依赖 + ffmpeg + 模型）

先确定插件目录 `$plugin`：本地目录 / `.tgz` 解压后就是 `package\` 目录；npm / 市场装的用 `plugin_manager list_bundles` 给出的包位置（一般在 DSH profile 的 `node_modules\dsh-our-ear`，以本机为准）。

```powershell
$plugin = '<插件目录>'

# 先空跑看计划（只打印，不写盘）
powershell -NoProfile -ExecutionPolicy Bypass -File "$plugin\install.ps1" -DryRun

# 正式安装
powershell -NoProfile -ExecutionPolicy Bypass -File "$plugin\install.ps1" -Models all
```

参数：

| 参数 | 默认 | 作用 |
|---|---|---|
| `-Home <EAR_HOME>` | `%USERPROFILE%\.dsh\our-ear` | 安装根目录（models / bin / llama / data / pylib） |
| `-Models core\|all\|none` | `all` | `all` = 能下的都下（离线核心 + 按需深听 GGUF + 流式 ASR）；`core` = 只装离线核心模型（SenseVoice 字轨 + VAD + 说话人 + 事件标签）；`none` = 不下载模型 |
| `-SkipDeps` | 关 | 跳过 Python 依赖安装（不建 pylib、不跑 pip；模型与 ffmpeg 步骤不受影响） |
| `-DryRun` | 关 | 只打印计划，不下载、不装依赖、不写盘 |

脚本做的事：

1. 找 Python（`EAR_PYTHON` → DSH runtime python → `py -3` → `python`）→ 把 Python 依赖装进 `<EAR_HOME>\pylib`（**不建 venv**）：
   `python -m pip install --disable-pip-version-check --only-binary=:all: --upgrade --target <EAR_HOME>\pylib --timeout 60 --retries 2 -r requirements.txt`
   （`numpy`、`onnxruntime`、`sherpa-onnx`、`soundcard` 实时听可选）。**实测 184.6 s 装好，170.4 MB；`PYTHONPATH` 指向 `<EAR_HOME>\pylib` 后 import 全过**。失败会给可读原因，不崩。
2. 下载 `ffmpeg.exe` / `ffprobe.exe` 到 `<EAR_HOME>\bin`（PATH 已有则跳过或提示）。清单来源：**www.gyan.dev** 固定版本包 `ffmpeg-9.0.2-essentials_build.zip`（109.5 MiB，sha256 记在 `models.manifest.json` 的 `ffmpeg` 节）。
   - **国内网络提示**：没有代理时访问 `www.gyan.dev` 可能很慢或超时。可先配好代理再重跑 `install.ps1`；或者自行准备 ffmpeg（放进 `<EAR_HOME>\bin\ffmpeg.exe` 与 `ffprobe.exe`，或已在 PATH，或用 `EAR_FFMPEG` / `EAR_FFPROBE` 指向），然后重跑 `install.ps1`。
3. 按 `models.manifest.json`（url / size_bytes / sha256 / target）下载模型到 `<EAR_HOME>\models\...`，**sha256 校验不过不落地**。实测安装量：模型 **1118.9 MiB** + ffmpeg **109.5 MiB**，与清单一致。清单分组：`core`（离线核心）、`m2`（按需深听）、`m3`（流式 ASR）。
4. 打印完成摘要：哪些 `ready`、哪些 `missing`（**`llama-cli` 是可选件，安装器不管**）。

- 幂等：已存在且 sha 对就跳过，可反复跑。
- 模型布局：`<EAR_HOME>\models\{sensevoice, hearing\vad, hearing\speaker, hearing\events\ced-mini, hearing\midasheng, hearing\streaming\...}`。
- **国内网络：HuggingFace / GitHub 下载超时**：模型的 URL 写死在 `models.manifest.json`（HuggingFace 与 GitHub 两处），脚本不内置镜像切换。直连慢或超时，可任选其一：① 在已配代理的终端里设置 `HTTP_PROXY` / `HTTPS_PROXY` 环境变量（`curl.exe` 与 `pip` 会读取）后重跑 `install.ps1`；② 按清单 URL 手动下载（HuggingFace 可把域名换成 `hf-mirror.com` 下同一路径文件），按 `target` 放到 `<EAR_HOME>\models\<target>`（压缩包解压到 `target` 目录），重跑 `install.ps1`——大小与 sha256 对就跳过；③ `pip` 失败同样配代理重跑，或设 `PIP_INDEX_URL` 指向可用的 PyPI 镜像。脚本可反复重跑，已完整的条目自动跳过。

### 第 3 步：启动 sidecar

```cmd
"<插件目录>\start-ear.cmd"
```

或等价地手动起（先跑完上一步；依赖已在 `<EAR_HOME>\pylib`，手动起时 PYTHONPATH 要自己设）：

```powershell
$plugin = '<插件目录>'
$env:EAR_HOME = "$env:USERPROFILE\.dsh\our-ear"
$env:PYTHONPATH = "$env:EAR_HOME\pylib"
& python -X utf8 "$plugin\sidecar\ear_server.py" --port 18760
```

- `start-ear.cmd` 找 Python（实际脚本）：`EAR_PYTHON` → DSH runtime python → `py -3` → `python`；全找不到给可读报错。**启动时若 `<EAR_HOME>\pylib` 存在，会自动把它加进 `PYTHONPATH`**（不需要 venv）。
- 端口默认 **18760**，`EAR_PORT` 可覆盖；**只绑 `127.0.0.1`**。脚本先探测端口：已监听就打印 `already listening` 并退出 0（不重复起）。
- **每次启动生成一个新的访问 token**（`secrets.token_hex(24)`），写到 `<数据目录>\.auth-token`（覆盖旧文件）；日志在 `<数据目录>\sidecar.log`。
- 脚本以最小化窗口后台运行；重启机器/关掉窗口后要重新跑。
- 环境变量若要让 **Host 侧**（`EAR_PORT`、`EAR_MEDIA_DIR`、`EAR_ANALYZE_TIMEOUT_MS`、`EAR_ASK_TIMEOUT_MS`、`EAR_FETCH_TIMEOUT_MS`）也生效：设在用户/系统环境变量里并重启 DSH。只给 sidecar 用的话，在同一命令行窗口里 `set` 后再跑即可。

### 第 4 步：验证清单

**4.0 关于 token**：sidecar 只接受本机带 `X-Ear-Token` 头的请求（所有 GET/POST，包括 `/health`）；没带或不对 → HTTP 401 `{ok:false, code:"UNAUTHORIZED", error:"missing or invalid X-Ear-Token"}`。sidecar **不发 CORS 通配头**；浏览器只走 DSH 同源代理 `/api/our-ear/*`（Host 每次请求前现读 `<数据目录>\.auth-token` 并自动加头）。

**4.1 `/health`**（PowerShell 5）：

```powershell
$data = "$env:USERPROFILE\.dsh\our-ear\data"   # 若设了 EAR_HOME / EAR_DATA_DIR 换成实际路径
$tok = (Get-Content "$data\.auth-token" -Raw).Trim()
Invoke-RestMethod http://127.0.0.1:18760/health -Headers @{ 'X-Ear-Token' = $tok } | ConvertTo-Json -Depth 4
```

期望：

```json
{ "ok": true, "version": "0.7.0", "notes": ["…"] }
```

- `ok` 必须为 `true`；`version` 为 `0.7.0`。`notes` 列各能力与安全说明（**不再包含本机路径 / 数据目录**）。

**4.2 `/models`**

```powershell
(Invoke-RestMethod http://127.0.0.1:18760/models -Headers @{ 'X-Ear-Token' = $tok }).models | Format-Table id,state,backend -AutoSize
```

期望：`ok: true` + 7 条 `models`：

| id | state（装好后） | backend 要点 |
|---|---|---|
| `dsp` | ready | numpy (CPU) |
| `asr` | ready | sherpa-onnx (CPU, SenseVoice int8) |
| `vad` | ready | sherpa-onnx VoiceActivityDetector (CPU, silero_vad_v5) |
| `speaker` | ready | sherpa-onnx SpeakerEmbeddingExtractor (CPU, CAM++ 192-dim) |
| `events` | ready | onnxruntime (CPU, CED-mini int8, 527 classes) |
| `audio-llm` | ready 或 missing/未配置 | MiDashengLM 0.6B（可选件，见 §7） |
| `stream-asr` | ready 或 missing | sherpa-onnx streaming zipformer zh-int8（实时听用） |

- 状态是 `missing` 时看该条 `note`，里面写了缺哪个文件/目录；重跑 `install.ps1 -Models all`。
- `audio-llm` 缺了不影响除 `ear_ask` 外的功能（`/ask` 返回 `MODEL_NOT_CONFIGURED`）。

**4.3 `/limits`**

```powershell
Invoke-RestMethod http://127.0.0.1:18760/limits -Headers @{ 'X-Ear-Token' = $tok } | ConvertTo-Json
```

期望：`ok: true`、`max_background_mb: 4096`、`max_total_mem_percent: 50`、`total_mem_mb`、`effective_limit_mb`（= min(4096, total × 50%)）、`current_rss_mb`、`note`。取不到的值按约定是 `null` + `note`，不虚构。

**4.4 面板**

DSH 左侧插件栏「侧耳」→ 顶部显示「sidecar 已连接 v0.7.0」；「分析台」页有输入框 / 实时听区 / 分析结果区；「后台设置」页有 **4 格遥测条（CPU / GPU / 内存 / 硬盘）→ 分层流水线 → 资源限制卡 → 红线脚条**。资源限制卡有「后台极限占用（MB）」「总运行内存占用比例（%）」两个输入 + 保存 + 生效上限显示；总开关关闭时仍可查看。

**4.5 第一次分析（Agent 工具调用；Host 自动带 token，不用手动传）**

```
ear_models_status({})
```

期望文本：每个模型一行 `· <id> — <state> · <backend>（<note>）`。

```
ear_analyze({ "src": "C:\\path\\to\\your-audio-or-video.wav" })
```

期望文本（形状，数字随文件）：

```
已分析：your-audio-or-video.wav
id：m-YYYYMMDD-HHMMSS-xxxx
video/audio · 时长 mm:ss.s · 语音 N 句 · 锚点帧 M 张 · fps …
前 3 句转写：
  [A] [00:00.5–00:02.1] …   （无说话人时是 [?]）
notes：…
接着看：ear_window(id="…", t0=…, t1=…)；ear_frames(id=…, t=…)
```

- 失败的常见文本是中文可读提示（如「侧耳 sidecar 未启动：…」）——回到第 3 步。
- 继续验证：`ear_window(id, t0, t1)` 拿窗口；`ear_frames(id, t)` 对视频拿锚点帧绝对路径；`ear_ask(id, t0, t1, question)` 走深听（可选件）；`ear_recent({limit:10})` 列最近分析。

---

## 3. 环境变量表

> 按实际代码整理（`sidecar/ear_paths.py`、`lib/index.js`、`install.ps1`、`start-ear.cmd`）。

| 变量 | 默认 | 读取方 | 作用 |
|---|---|---|---|
| `EAR_HOME` | `%USERPROFILE%\.dsh\our-ear` | sidecar、`install.ps1`、`start-ear.cmd` | 安装根：`models/`、`bin/`、`llama/`、`data/`、`pylib/` |
| `EAR_MODELS_DIR` | `<EAR_HOME>\models` | sidecar | 模型根目录（覆盖 `models` 子路径） |
| `EAR_DATA_DIR` | `<EAR_HOME>\data`（旧布局 fallback：`<pkg>\data`） | sidecar + Host | `media/`、`downloads/`、`tmp/`、`switch.json`、`limits.json`、`.auth-token`、`sidecar.log` |
| `EAR_FFMPEG` | 无（PATH / 旧布局 `tools\bin`） | sidecar | `ffmpeg.exe` 路径 |
| `EAR_FFPROBE` | 无（PATH / 旧布局 `tools\bin`） | sidecar | `ffprobe.exe` 路径 |
| `EAR_LLAMA_DIR` | `<EAR_HOME>\llama` | sidecar | `llama-cli.exe` 根（下面分 `vulkan/`、`cpu/`） |
| `EAR_PYTHON` | 无 | `start-ear.cmd`、`install.ps1` | 指定 Python 解释器 |
| `EAR_SITE` | 无 | sidecar | 额外 `site-packages` 目录（旧布局用；存在才加入 `sys.path`） |
| `EAR_AUDIO_SITE` | 无 | sidecar | `soundcard` 的额外 `site-packages` 目录（旧布局用；存在才加入） |
| `PYTHONPATH` | `start-ear.cmd` 自动加入 `<EAR_HOME>\pylib`（若存在） | sidecar | Python 依赖搜索路径（依赖装在 `pylib`，不建 venv；手动起 sidecar 时要自己设） |
| `EAR_PORT` | `18760` | Host + sidecar | 回环端口（只绑 `127.0.0.1`） |
| `EAR_LLM_BACKEND` | `auto` | sidecar | `auto` \| `cpu` \| `vulkan`（深听后端） |
| `EAR_LLM_BIN` | 无 | sidecar | 直接指定 `llama-cli.exe` 路径（覆盖后端选择） |
| `EAR_LIVE_IDLE_S` | `120` | sidecar | 实时听空闲多少秒自动停 |
| `EAR_MEDIA_DIR` | `<data>\media` | Host | 可选覆盖：Host 拼帧绝对路径的根；默认与 sidecar 同一个数据目录 |
| `EAR_ANALYZE_TIMEOUT_MS` | `300000` | Host | `/analyze` 超时 |
| `EAR_ASK_TIMEOUT_MS` | `120000` | Host | `/ask` 超时 |
| `EAR_FETCH_TIMEOUT_MS` | `300000` | Host | `/fetch` 超时 |

---

## 4. 数据位置

```
<EAR_HOME>（默认 %USERPROFILE%\.dsh\our-ear）
├─ models\
│   ├─ sensevoice\sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17\{model.int8.onnx, tokens.txt}
│   └─ hearing\
│       ├─ vad\silero_vad_v5.onnx
│       ├─ speaker\3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx
│       ├─ events\ced-mini\{model.int8.onnx, class_labels_indices.csv}
│       ├─ midasheng\{backbone-Q4_K_M.gguf, mmproj-f32.gguf}
│       └─ streaming\sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30\...
├─ bin\ffmpeg.exe ffprobe.exe
├─ llama\{vulkan,cpu}\llama-cli.exe      （可选件，自备后放这里）
├─ pylib\                                 （Python 依赖包：install.ps1 --target 装这里；start-ear.cmd 自动加 PYTHONPATH）
└─ data\
    ├─ media\<id>\{meta.json, audio16k.wav, timeline.json, frames\f_<t>.jpg}
    ├─ downloads\<sha1(url)[:12]>.<ext>
    ├─ tmp\                     （推理临时文件，如切窗 wav / prompt 文件）
    ├─ switch.json     （总开关状态）
    ├─ limits.json     （资源限制）
    ├─ .auth-token     （sidecar 每次启动重写；Host 每次请求现读它加 X-Ear-Token 头）
    └─ sidecar.log
```

- 默认根：`%USERPROFILE%\.dsh\our-ear`（即 `EAR_HOME`）。
- **旧布局 fallback**：包目录向上能找到旧根的 `models/` 或 `tools/our-ear/data` 时沿用旧根（例如整个仓库目录带 models 的布局）；旧布局下模型、`tools\bin\ffmpeg.exe`、`tools\llama-midasheng` 等继续可用，**不需要为了兼容改环境变量**。
- **媒体目录统一**：Host 与 sidecar 默认用同一个数据目录——Host 的帧路径根是 `<数据目录>\media`（可用 `EAR_MEDIA_DIR` 单独覆盖；两边必须指向同一处，token 与数据才能对上）。
- 数据全部留在本机；不写 DSH 主记忆库；`data/` 不进备份。
- 清数据：停 sidecar 后删对应 `data/media/<id>` 或 `data/downloads/...`；整删 `data/` 会清掉开关/限额/历史与 token（先确认）。**`media/` 与 `downloads/` 不会自动清理，没有容量上限。**
- 隐私：默认关麦、不实名、不克隆、不存 Cookie；`.auth-token` 是本地鉴权凭据，不要外传/提交到仓库。

---

## 5. 升级 / 卸载

**升级**

1. 重新装插件：`plugin_manager({ action: "install_bundle", target: "dsh-our-ear" })`（或新的 `.tgz` / 目录绝对路径；`already-installed` 时用 `set_plugin(enabled:true)` 触发重新组合或新开会话）。
2. 重跑 `install.ps1`（幂等，只补缺的/变了 sha 的；依赖装进 `<EAR_HOME>\pylib`，不建 venv）。
3. **重启 sidecar**：`start-ear.cmd` 在端口已监听时会直接返回（不会替换旧进程）→ 先结束旧的 `ear_server.py` 进程，再跑 `start-ear.cmd`（**重启后会生成新的 `.auth-token`，Host 下次请求自动读到新 token**）；或改 `EAR_PORT` 起新的并同步给 Host。重新验证 `/health` 的 `version`。
4. 面板/工具验一遍 §2 第 4 步。

**卸载**

1. `plugin_manager({ action: "remove_bundle", target: "<list_bundles 里的标识符>" })`。
2. 停 sidecar（结束运行 `ear_server.py` 的 python 进程）。
3. 要清干净：删 `<EAR_HOME>`（模型 + 数据，**不可恢复，先与你确认**）。只删插件留数据也可以。

---

## 6. 常见错误与处理

| 现象 | 原因 | 处理 |
|---|---|---|
| 工具/面板提示「sidecar 未启动」（连不上 127.0.0.1:18760） | sidecar 没起，或端口不一致 | 跑 `start-ear.cmd`；看 `<data>\sidecar.log`；确认 Host 与 sidecar 的 `EAR_PORT` 相同 |
| sidecar 返回 `401 UNAUTHORIZED`（`missing or invalid X-Ear-Token`） | 没带 token / token 过期（每次启动换新）/ Host 与 sidecar 数据目录不一致 | 重启 sidecar 生成新 `<data>\.auth-token`；手动 curl/Invoke-RestMethod 时带 `-Headers @{ 'X-Ear-Token' = $tok }`；确认 Host 与 sidecar 用同一个 `EAR_HOME` / `EAR_DATA_DIR` |
| `cannot bind 127.0.0.1:18760` / 端口占用 | 已有 sidecar 或其它程序占端口 | 先带 token 请求 `/health` 看是不是已在跑；换 `EAR_PORT`（两边都要设）或停占用进程 |
| 找不到 python / 脚本报缺解释器 | 新机没装 Python | 装 Python 3.x x64 后重跑 `install.ps1`；或设 `EAR_PYTHON` 指向 python.exe |
| 旧版安装器用 venv 自带 pip 卡住 | venv 的 pip（25.0.1）在 Windows 上会卡死 | **现在不需要 venv**：安装器改用 `pip install --target <EAR_HOME>\pylib`；重跑 `install.ps1` 即可 |
| `pip install … --target pylib` 失败 | 网络/轮子不匹配/磁盘不足 | 看脚本输出；网络可达后重跑；确认 Python 是 x64 且版本有对应 wheel |
| 安装器停在下载 ffmpeg / **www.gyan.dev 超时** | 国内网络无代理访问 gyan.dev 慢/被断 | 配代理后重跑；或自行准备 `ffmpeg.exe` / `ffprobe.exe` 放到 `<EAR_HOME>\bin`（或 PATH / `EAR_FFMPEG` / `EAR_FFPROBE`）再重跑 |
| `/models` 里 `asr`/`vad`/`speaker`/`events` 是 `missing` | 模型没下或路径不对 | 重跑 `install.ps1 -Models all`；看 `/models` 每条的 `note` 里缺的文件名；检查 `<EAR_HOME>\models\...` |
| `audio-llm` 缺 / `/ask` 返回 `MODEL_NOT_CONFIGURED` | 深听是可选件：缺 llama-cli 或 GGUF | 其余功能正常；要深听按 §7 自备 llama-cli 与模型 |
| `/ask` 返回 `INSUFFICIENT_MEMORY` | 可用物理内存低于下限（CPU < 2.0 GiB 拒；Vulkan 要 ≥ 3.0 GiB，2.0–3.0 GiB 只走 CPU） | 关别的程序腾内存再试；这不是预算限额，是物理内存门槛 |
| `/ask` 或 `/live/start` 返回 `BUDGET_EXCEEDED` | 超出「资源限制」预算（后台设置 → 资源限制） | 在那张卡里调大「后台极限占用」或「总运行内存比例」并保存；或 `POST /api/our-ear/limits` |
| GPU/Vulkan 不可用，或 `EAR_LLM_BACKEND=vulkan` 失败 | 无 Vulkan 驱动/无 Vulkan 版 llama-cli | 自动回退 CPU（或设 `EAR_LLM_BACKEND=cpu` 强制）；CPU 能跑 |
| 实时听报 `AUDIO_DEVICE_UNAVAILABLE` / `STREAM_ASR_MODEL_MISSING` | 无录音设备/权限，或流式模型没装 | 换设备/检查声音设置；`install.ps1 -Models all` 装 `streaming` 模型 |
| 抓链接报 `UNSUPPORTED_URL` / `DOWNLOAD_FAILED` | 非 http(s)；yt-dlp 未装且 URL 不是直链；或平台拦截 | 装 yt-dlp（放 `<插件目录>\bin\yt-dlp.exe`、PATH、或 `pip install yt-dlp`）；或换直链；不存 Cookie、不登录 |
| 抓链接报 `URL_NOT_ALLOWED`（「不允许本机或内网地址」） | 目标是本机/内网地址（或主机名解析到回环/私有/链路本地地址），被 SSRF 防护拒绝 | 用公网地址；本机媒体请直接用本地路径分析 |
| `PLUGIN_DISABLED` | 插件总开关被关了 | 标题栏最右 pill 打开；或 `POST /switch {"enabled": true}` |
| `/api/our-ear/*` 返回 403 `cross-origin rejected` | 非本机同源请求 | 正常保护；从面板或 DSH 页面调用。sidecar 不发 CORS 头，别从其它站点/网页直连 18760 |
| 面板打开了但没内容 | 还没分析/没选窗口 | 先分析（输入路径或拖文件）或点时间轴里一行/一个锚点帧 |
| 装了插件但当前会话看不到工具 | DSH 未重新组合 / 旧会话 | 新开会话；或 `set_plugin(enabled: true)` 重新组合 |

---

## 7. 可选件

### 7.1 按需深听：llama-cli（自备；安装器不负责）

- 需要：MiDashengLM 0.6B GGUF（`backbone-Q4_K_M.gguf` 378.65 MiB + `mmproj-f32.gguf` 346.15 MiB；`install.ps1 -Models all` 会下）+ **专用 fork 编译的 `llama-cli.exe`**（`zhoukezi/llama.cpp`；上游 llama.cpp 不含该架构）。
- 放置：`<EAR_HOME>\llama\vulkan\llama-cli.exe` 与 `<EAR_HOME>\llama\cpu\llama-cli.exe`（或设 `EAR_LLAMA_DIR` / `EAR_LLM_BIN`）。
- 缺了它：`/ask` 返回 `MODEL_NOT_CONFIGURED`，其余功能照常。
- 构建需自备 C/C++ 工具链（cmake、MinGW 或 MSVC、Vulkan 头文件——仅 Vulkan 版需要）与本机实测参数 **`-c 4096`**（sidecar 已内置）。实测二进制大小：CPU 版 15.6 MiB、Vulkan 版 75.6 MiB（静态链接，运行时只需系统 `vulkan-1.dll`）。

### 7.2 yt-dlp（抓站点链接时可选用）

- 位置优先级（现有代码）：`<插件目录>\bin\yt-dlp.exe` → `<插件目录>\..\bin\yt-dlp.exe` → `python -m yt_dlp`（pip 装了就有）。
- 有它：`/fetch` 用 `yt-dlp -f "bv*[height<=480]+ba/b[height<=480]/b" --no-playlist --no-part` 下载（480p 上限，不传 cookie/登录）；没有它就只支持直链（mp4/mp3/wav/m4a/webm/flac/ogg/mov/mkv）。

### 7.3 Vulkan（深听 GPU 可选）

- 系统有 `vulkan-1.dll` + 显卡驱动就能跑 Vulkan 版 `llama-cli.exe`（静态链接后端，不需要 SDK/工具链运行时）。没有就 CPU。

---

## 8. 本文件命令与说法的核实出处

| 内容 | 出处 |
|---|---|
| `plugin_manager install_bundle`、`list_bundles`/`set_plugin`/`set_bundle`/`remove_bundle`、`approvedBuilds` 须用户批准、`already-installed` 不重载、HMR 重新组合 | DSH 自带文档 `dsh-doc` → `references/host-plugin.md`「Install, enable, and observe」 |
| 本地 spec 必须是绝对路径；`.tgz`/`.tar.gz` 走 tarball；`file:`/`link:` 允许 | DSH `@deepseek-ai/dsh-plugin-manager` 的 `src/install-spec.ts`（`parseInstallSpec`） |
| 本包无 npm `dependencies`（本地 tarball 安装不需要 npm registry） | `package.json` |
| 市场入口（`dshmarket`，侧栏「插件 → 发现」）、npm 发布与市场条目走 npm | DSH 自带市场插件 `@deepseek-ai/dsh-plugin-market` 与 `dsh-client-ui-plugin-market` |
| `install.ps1` 参数/步骤、`-Models` 分组、`pylib` 安装方式、`start-ear.cmd` 的 pylib/PYTHONPATH 行为、`EAR_HOME` 布局与解析优先级 | 实际落盘的 `install.ps1`、`start-ear.cmd`、`sidecar/ear_paths.py`、`models.manifest.json`、`requirements.txt` |
| `/health`（0.7.0、notes 不含本机路径）、`/models`、`/limits` 默认值（4096 / 50 / 256–65536 / 5–90）与生效公式、`/live`、`/switch`、`/file`、`/fetch`、`/ask` 的请求/响应形状与错误码 | `sidecar/ear_server.py`、`ear_core.py`、`ear_llm.py`、`ear_live.py`、`ear_fetch.py`、`lib/index.js` |
| `X-Ear-Token` 鉴权（启动生成 `secrets.token_hex(24)` → `<data>\.auth-token`；缺失/错误 401 `UNAUTHORIZED`；`hmac.compare_digest`）、无 CORS 头 | `sidecar/ear_server.py` 的 `write_auth_token` / `_auth_ok` / `do_OPTIONS`；Host 侧重读 token：`lib/index.js` 的 `dataRoot()` / `readToken()` / `X-Ear-Token` 头 |
| `/fetch` 拒绝本机/内网地址（`URL_NOT_ALLOWED`）、重定向逐跳校验 | `sidecar/ear_fetch.py` 的 `check_url_allowed`（`socket.getaddrinfo` + `ipaddress` 判断 loopback/private/link-local/unspecified） |
| 默认媒体目录 = Host 与 sidecar 同一 data dir（`EAR_MEDIA_DIR` 可单独覆盖） | `lib/index.js` 的 `dataRoot()` / `mediaRoot()`；`sidecar/ear_paths.py` 的 `data_dir()` |
| 7 个模型 id 与状态 | `sidecar/ear_core.py` 的 `models_payload()` |
| 超时默认值（300s / 120s / 300s）、`EAR_LIVE_IDLE_S` | `lib/index.js`、`sidecar/ear_live.py` |
| 实测数字：pylib 184.6 s / 170.4 MB；模型 1118.9 MiB + ffmpeg 109.5 MiB | 本机实测（2026-12-31，Windows 11、Ryzen 7 255、Radeon 780M、16 GB 内存、Python 3.12.14） |
| `engines.dsh = ^0.4.0-rc.1`、`node >= 20`、版本 0.2.4 | `package.json` |
