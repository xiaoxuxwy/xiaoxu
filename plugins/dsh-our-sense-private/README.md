# 观听·见微 · 可选私有扩展（dsh-our-sense-private）

> **本地运行、不自动外发；本扩展的数据不进公开包（dsh-our-sense）。**
> 人脸档案室（自建人脸库认人）+ `facial_cues` 面部可见外观线索（**不判断真实情绪**）+ 实时观听窗（本机摄像头 127.0.0.1:18780、双闸清理、回看、实时线索）。
> 与公开包 `dsh-our-sense` 同时安装；两者数据分舱，公开包不依赖本扩展。

- 版本：0.1.0 · 许可：MIT
- 状态：完整可用的可选私有扩展（不再是早期骨架）；**摄像头默认关闭，只能由面板手动开启**，启动时不会自动打开摄像头，也不从磁盘恢复「上次开着」的状态。
- 包根：`<安装目录>`

## 目录

| 路径 | 说明 |
|---|---|
| `package.json` · `cordis.patch.yml` · `icon.svg` · `locale/zh.json` · `locale/en.json` | 插件骨架（bundle patch 挂 `id: our-sense-private`） |
| `lib/index.js` | Host 半：6 个 DSH 工具、`/faces*` 与 `/camera/*` 同源代理、camera_server 生命周期（探测 18780，不在才起；只结束自己起的进程） |
| `client.js` | 面板/UI：人脸档案室与实时观听窗（摄像头开关、暂存双闸、回看、实时线索） |
| `face_lib/` · `face_cli.py` | 人脸库模块（YuNet 检测 + SFace embedding + gallery）与 CLI |
| `face_cue/` · `cue_cli.py` | 面部可见外观线索模块（FER+ ONNX）与 CLI |
| `camera/camera_server.py` | 本机摄像头后端（127.0.0.1:18780，HTTP 服务；也可 `python -m camera`） |
| `live/` | 实时观听引擎：视觉（人脸/物体/线索）、声音（麦克风 + 事后转写/事件）、身份匹配 |
| `our_sense_private_paths.py` | 可移植路径解析（统一模型根、公开包位置；纯 stdlib，单一来源） |
| `models.manifest.json` | 私有模型清单（face / face_cue 共 3 条：YuNet、SFace、FER+；`models_root_env: OUR_SENSE_MODELS_DIR`） |
| `LICENSE` | MIT 许可（与 `package.json` 的 `"license": "MIT"` 一致） |
| `requirements.txt` | Python 依赖（numpy / opencv-python / onnxruntime / sherpa-onnx / soundcard） |
| `data/` | 运行时数据（人脸库 `data/faces/`、摄像头 `data/camera/` 的录像/清单/脱敏日志、token）；默认在包根下，按 `.gitignore`/打包规则不进 npm 包 |
| `test/` | 自测（Node + Python，全部用临时目录与临时端口） |
| `p0/` | 早期 VLM 实验草稿（runs json、testimg 等）；**不打包、运行时不 import** |

## 工具（6 个）

| 工具 | 参数 | 返回 |
|---|---|---|
| `face_library_add` | `name`；`images`（单路径或数组，可目录）；`dir`（可选）；`all?` | 简洁文本：已入库 / 新增数 / 跳过原因 / 耗时 |
| `face_library_list` | 无 | 文本：人数、每人 `person_id / name / 张脸数`；空库显示 0 人 |
| `face_library_name` | `to`；`name?` 或 `person_id?` | 文本：旧名 → 新名 |
| `face_library_delete` | `name?` / `person_id?` | 文本：删除了哪些人（含库图目录） |
| `face_library_match` | `image`；`match_t?` `uncertain_t?` `top_k?` | **JSON 文本**：`state` ∈ matched / uncertain / unknown / no_face，带 score、det_score、faces、阈值 |
| `facial_cues` | `image`；`all?`；保留 `media_id/t0/t1` | **JSON 文本**：`{state, faces:[{bbox, det_score, geometry, cue:{label, raw_scores, state, reason, evidence_kind, ...}}], disclaimer, model:{name, license, ...}, timings_ms}` |

### 调用实现（node → CLI）

`lib/index.js` 每次调用用一个短命子进程，经 `cmd.exe /d /s /c`（`windowsVerbatimArguments`，参数手工加引号）执行：

```
<python> -X utf8 <包根>/face_cli.py <enroll|list|rename|delete|match> ...
<python> -X utf8 <包根>/cue_cli.py <image> [--all]
```

- `<python>` 解析顺序（`lib/index.js` 的 `pythonLauncher()`，每次现读 env）：
  1. `OUR_SENSE_PRIVATE_PY`（显式覆盖；路径或命令名）
  2. 旧布局 `<workspace>\tools\py.cmd`（`<workspace>` = 包根上两级；存在时使用——本机旧布局默认行为不变）
  3. `PATH` 上的 `python` / `python3`（跳过 WindowsApps 商店占位符）
  4. DSH 运行时 python：`DSH_PYTHON`、随 DSH 的 `python.exe`、`%USERPROFILE%\.dsh\dsh-runtimes\*\dependencies\python\python.exe`
  5. 兜底 `python`（交给系统 PATH）
- 摄像头子进程优先直接起 `python.exe`（不经 cmd，避免弹控制台窗口）：`OUR_SENSE_PRIVATE_PYTHON` → `OUR_SENSE_PRIVATE_PY`（须为 `.exe`）→ DSH 运行时 python → PATH `python.exe`；找不到才回退 `pythonLauncher()` 走 cmd。
- 为什么走 `cmd.exe /d /s /c`：Node 在 Windows 不能 `shell:false` 直接 spawn `.cmd`；实测 `spawn(py.cmd, args, {shell:true})` 会把含空格的中文路径拆坏。手工引号 + verbatim 后，中文名/中文空格路径/缺文件 exit 2 全通。
- CLI 输出都是 JSON：成功在 stdout；错误在 stderr `{"ok": false, "error": ...}`，exit 2（`enroll` 全部无脸 exit 1 但 stdout 仍是 JSON，node 侧转成 `入库失败：…` 文本）。
- 超时：默认 25,000 ms、上限 30,000 ms（env `OUR_SENSE_PRIVATE_TIMEOUT_MS` 可调，范围 1000–30000）；超时用 `taskkill /T /F` 清进程树。
- 不打印、不记录图片内容；输出只有路径、bbox、分数与标签。
- 名字/改名/删除拒绝含 `% ! "` 的控制字符（cmd 展开风险）；路径拒绝 `% ! "`。

## 实时观听窗（摄像头）

- 后端 `camera/camera_server.py` 只监听 `127.0.0.1:<OUR_SENSE_CAM_PORT|18780>`；Host 侧只在真实 DSH 里探测端口，没在监听才起一个同源代理用的 HTTP 服务（`OUR_SENSE_PRIVATE_CAM_AUTOSTART=1` 可在 mock 场景显式打开）；dispose 只结束自己起的进程树，别人起的 18780 不碰。
- **默认关闭**：服务启动不打开摄像头、不恢复上次状态；只有面板（holder `panel` 或 `panel:*`）能 `POST /open`，没有面向 Agent 的「开摄像头」工具；lease 心跳 15s、TTL 45s，过期 watchdog 强制停采并释放设备；`POST /panic` 全停。令牌在 `<数据根>/.cam-token`，从不打印/记录。
- 暂存双闸清理：未收藏帧按时间闸（默认 24h，`OUR_SENSE_CAM_STASH_TTL_S`）与数量闸（默认 100 帧，`OUR_SENSE_CAM_BUFFER`）自动清理；`pin` 收藏的帧不被自动清理也不被「清空暂存」删除；清空暂存不碰录像与收藏。
- 回看录像：摄像头开着时默认把采集帧按段录成带默认麦克风音轨的 mp4（默认 60s/段 `OUR_SENSE_CAM_SEG_S`，滚动保留最近 ≤ 3600s `OUR_SENSE_CAM_MAX_TOTAL_S`；`OUR_SENSE_CAM_RECORD=0` 可关）；数据在 `<数据根>/recordings/<rec_id>/`，每段登记到公开数据根 `media/<mid>/`（`OUR_SENSE_PUBLIC_DATA` 可指目录）。
- 音频只走默认麦克风（soundcard，不是 loopback）；麦克风不可用时 warning 并退化为无音轨视频，不中断采集。
- 实时线索：`live/` 引擎复用公开包的 `sidecar/ear`（声音）与 `p0/objects`（物体检测/跟踪），结合人脸档案室与 `face_cue`；模型缺失时对应能力降级并记 warning（`OUR_SENSE_CAM_LIVE=0` 可关实时识别）。

- Host 代理路由 `/api/our-sense-private/*`（`/faces*`、`/camera/*`）以 `kind:'prefix'` 经 `webServer.register` 挂载，显式声明 `auth:'required'`（与宿主默认一致），走 DSH Connection 的 `webserver/authorize` 准入（Host/Origin 来源检查与凭据验证）；插件自身再做 loopback Host + 同源 Origin 校验，不发送任何 CORS 头。`X-Cam-Token` 只由插件从 `<数据根>/camera/.cam-token` 现读并注入本机 `127.0.0.1:18780` 上游，不经浏览器传递。

## 数据与模型路径（可移植）

统一规则写在 `our_sense_private_paths.py`：

- **统一模型根 `OUR_SENSE_MODELS_DIR`**（优先）：指向存放全部模型的总目录，结构：
  - `vision/face/`：`face_detection_yunet_2023mar.onnx`（MIT，232,589 B）、`face_recognition_sface_2021dec.onnx`（Apache-2.0，38,696,353 B）
  - `vision/face_cue/`：`emotion-ferplus-8.onnx`（FER+，MIT，35,040,571 B，sha256 `a2a2ba6a335a3b29c21acb6272f962bd3d47f84952aaffa03b60986e04efa61c`）
  - `vision/objects/`：`yolox_nano.onnx` 等（物体检测，随公开包）
  - `hearing/`、`sensevoice/`：侧耳（公开包）声音模型
- **模型解析顺序**（每类独立）：具体 env（`FACE_MODEL_DIR` / `FACE_CUE_MODEL_DIR` / `EAR_MODELS_DIR`）→ `OUR_SENSE_MODELS_DIR/<相对路径>` → 旧布局 `<workspace>/models/<相对路径>`（`<workspace>` = 包根上两级，存在时）→ 本包根 `<包根>/models/<相对路径>`。
- **公开包位置**（提供 `sidecar/ear` 与 `p0/objects`）：`OUR_SENSE_PUBLIC_DIR` → 同级目录 `our-sense/` → 同级目录 `dsh-our-sense/` → 旧布局 `<workspace>/tools/our-sense`。
- **数据目录**（具体 env 最优先，默认都在本包根 `data/` 下，不进公开包）：
  - 人脸库：`FACE_DATA_DIR`，默认 `<包根>/data/faces`（`gallery.json` + `<person_id>/*.jpg`）
  - 摄像头：`OUR_SENSE_PRIVATE_DATA`，默认 `<包根>/data/camera`（录像、records、`.cam-token`）
  - 公开数据根（回看段登记目标）：`OUR_SENSE_PUBLIC_DATA` → `SENSE_DATA_DIR`（与公开包一致）→ `<公开包>/data`
- ffmpeg/ffprobe：`SENSE_FFMPEG` / `SENSE_FFPROBE`（或 `FFMPEG` / `FFPROBE`）→ 旧布局 `<workspace>/tools/bin/*.exe`（存在时）→ `PATH`。
- 声音侧兼容补 env（只在未设置时）：`EAR_MODELS_DIR`（跟随统一模型根）、`EAR_SITE`（旧布局 `tools/asr/site-clean`）、`EAR_AUDIO_SITE`（旧布局 `tools/audio`）、`EAR_FFMPEG` / `EAR_FFPROBE`（旧布局 `tools/bin`）；新布局未设这些时由公开包 `ear_paths` 自己按 `EAR_*` / `EAR_HOME` 解析。
- 其他 env：`OUR_SENSE_CAM_PORT`（默认 18780）、`OUR_SENSE_CAM_TOKEN_FILE`（测试/隔离用）、`OUR_SENSE_PRIVATE_PYTHON`、`OUR_SENSE_PRIVATE_CAM_AUTOSTART`、`OUR_SENSE_CAM_LIVE`、`OUR_SENSE_CAM_BUFFER`、`OUR_SENSE_CAM_STASH_TTL_S`、`OUR_SENSE_CAM_RECORD`、`OUR_SENSE_CAM_SEG_S`、`OUR_SENSE_CAM_MAX_TOTAL_S`、`OUR_SENSE_PUBLIC_DIR`。

## facial_cue 输出口径（摘要）

- 字段叫 `facial_cue`（输出里是 `cue`）；标签只剩可见外观。
- 8 类 FER+ 分数只作 `evidence_kind: "model_inference"` 的线索，`raw_scores` 原样保留；文案固定「外观线索…不判断真实情绪」。
- 映射：happiness→`smile`、surprise→`surprise`、neutral→`neutral`；其余情绪类 → `label/state = unclear`（不输出心理状态词）。
- 状态：`clear`（top1 ≥ 0.75 且 margin ≥ 0.25）/ `weak`（top1 ≥ 0.55 且 margin ≥ 0.15）/ `unclear`（否则）。
- 拒识门（**默认值，未校准**）：人脸宽 < 64 px → `unclear (face_too_small)`；det_score < 0.70 → `unclear (low_det_score)`；侧头代理值 > 0.40 → `head_turn_away / weak`；> 0.60 → `unclear (large_yaw_proxy)`；landmark 不可用 → `unclear`。拒识时不跑 FER，`raw_scores={}`。
- `all=false`（默认）只取主脸；`all=true` 每张图取所有检出人脸。
- `media_id + t0/t1` 视频时间窗**未接入**，给了会返回明确错误文本，不产结果。

## 安装与依赖

- 随公开包 `dsh-our-sense` 一起发布/安装（两个独立包：`dsh-our-sense` 公开底座 + `dsh-our-sense-private` 可选私有扩展；本扩展不修改公开包，两者数据默认分舱）。
- Python 依赖见 `requirements.txt`：`numpy`、`opencv-python`、`onnxruntime`、`sherpa-onnx`、`soundcard`。安装方式按你的 DSH 环境选择 venv 或 `pip install -r requirements.txt`。
- 模型权重不入 npm 包（`models.manifest.json` 只放清单，3 条 face / face_cue 模型）：把模型放到 `OUR_SENSE_MODELS_DIR` 指向的目录（结构见上），或按具体 env 指目录；下载/校验用公开包的 `scripts/fetch_models.py --models-root <dir> --package private`（或 `--manifest <本包 models.manifest.json 路径> --package private`）。本机旧布局（`<workspace>\models`、`tools\py.cmd`、`tools\our-sense`、`tools\bin`）不设 env 也照旧可用。
- 新环境需要 `ffmpeg` / `ffprobe` 可用（env 指定或 PATH 上有）。

## 自测

在私有包根目录（`<安装目录>`）下跑；Node 用你环境里的 `node`，Python 用 `python -X utf8`（本机旧布局可用 `<workspace>\tools\py.cmd -X utf8`）：

```powershell
node --check lib\index.js
node --check client.js

node test\test_plugin.mjs
node test\test_proxy.mjs
node test\test_client_logic.mjs
node test\test_camera_replay.mjs
node test\test_live_wire.mjs

python -X utf8 test\test_camera.py -v
python -X utf8 test\test_camera_replay.py -v
python -X utf8 test\test_live_wire.py -v
python -X utf8 test\test_live_engine.py -v
```

- 测试自己创建临时目录（含中文+空格路径），把 `FACE_DATA_DIR` / `OUR_SENSE_PRIVATE_DATA` / `OUR_SENSE_PUBLIC_DATA` 指到临时库，用临时端口起隔离的 camera 服务（不碰真实 18780），结束后删除；最后断言正式库 `gallery.json` 未被改动。
- 不传任何参数给真实 camera_server；测试需要起服务时用临时端口 + 临时数据目录。

## 自用声明（隐私）

- 全本地：不联网、不上传、不自动外发；人脸库、录像、日志只写在本机数据目录。
- 结果是线索，仅供本机自用参考：不作身份核实、心理状态判断、真伪鉴定或任何非法用途。
- `p0/` 实验草稿与测试产物不随包发布；正式库数据默认不打包。
