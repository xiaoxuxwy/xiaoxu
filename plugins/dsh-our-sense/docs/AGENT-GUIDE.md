# 观听·见微（dsh-our-sense）安装说明书 · 给其他 AI agent

> 文档日期：2027-01-02
>
> 公开包：`dsh-our-sense` **0.3.1**（MIT，24 个 Host 工具 = `sense_*` 13 + `ear_*` 11）· 私有扩展（可选）：`dsh-our-sense-private` **0.1.0**（MIT，6 个工具，本版未改）
> DSH 要求：`engines.node >= 20`，`engines.dsh ^0.4.0-rc.1`
> 状态：**已发布（2027-01-02）**：npm `dsh-our-sense@0.3.1` + GitHub Release v0.3.1。第 4 节分「发布后（官方入口）」与「本地目录」两条路写。
> 本文对应 **0.3.1 终版 r7** 包（npm pack 口径：公开 47 文件 / 私有 29 文件，0 个 pyc；整包 81 文件 / 1,352,018 B / sha256 `12618bf170610f33c6c99a81417687540b3942e25bba3152508ef17e097878b7`；公开 tgz sha256 `91b7d8782622ca13e49e41bb3a22ff8c759f22a9134dc2d9595e69d2854dd376`）。以包内 `README-先读我.md` 与 `README.md` 为准；`0.2.0` 时代的阻塞项（`files` 缺 `p0/`、`requirements.txt` 缺失、模型无来源、私有 `UNLICENSED`、文案 19 vs 22 工具、`vision_proto` 硬编码 ffmpeg）均已修掉，**不再适用**。

---

## 0. 给 agent 的规矩（先读）

- 安装插件会改 profile（影响该 profile 的所有会话）。这需要用户授权，并在 `danger-full-access` 权限或逐次审批下执行；没有权限就停下来让用户决定，**不要手改** profile 的 `package.json` / `cordis.patch.yml`。
- 走官方入口：agent 用 `plugin_manager` 工具的 `install_bundle`；人用 Web 侧栏 **Plugins** → **Add plugin**（本地目录）或 **Discover**（已配置的市场索引）。
- 本机已有一个正在跑的实例时，**先探测端口、确认归属，不要杀进程、不要重启服务**。
- 0.3.1 公开包（0.3.0 起）已把侧耳内嵌进同一个 sidecar（18770），**不要另外安装第一代 `dsh-our-ear`（18760）**；第一代已进入维护，不再加功能。
- 文档里的 `<Python>`、`<仓库根>`、`<包根>`、`<私有包根>`、`<data>`、`<模型根>`、`<DSH 数据目录>` 都是占位符，按目标机实际路径替换。
- 本文只描述公开能力与可选私有扩展的安装；不代替用户许可、不代替隐私授权。

---

## 1. 你会得到什么

| 组件 | 包名 · 版本 | 提供的界面 | 监听 |
|---|---|---|---|
| 公开插件 | `dsh-our-sense` 0.3.1 | 4 个页签：观听分析台 · 见微推理台 · 侧耳 · 流水线与设置 | 本地 sidecar `127.0.0.1:18770` |
| 私有扩展（可选） | `dsh-our-sense-private` 0.1.0 | 追加 2 个页签：人脸档案室 · 实时观听窗（合计 6 个） | 摄像头服务 `127.0.0.1:18780` |

**工具数（以 `lib/index.js` 注册为准）**

- 公开 **24 个**：`sense_*` 13 + `ear_*` 11。
  - `sense_*` 13：`sense_analyze` / `sense_window` / `sense_relations` / `sense_judge` / `sense_deep_look` / `sense_models_status` / `sense_release` / `sense_micro_probe` / `sense_outline` / `sense_search` / `sense_objects` / **`sense_highlights`（新）** / **`sense_live_notes`（新）**。
  - `ear_*` 11：`ear_analyze` / `ear_ask` / `ear_fetch` / `ear_frames` / `ear_live_status` / `ear_models_status` / `ear_pipeline_status` / `ear_recent` / `ear_release` / `ear_system_status` / `ear_window`。
- 私有 **6 个**：`face_library_add` / `face_library_list` / `face_library_name` / `face_library_delete` / `face_library_match` / `facial_cues`。

**数据目录（默认）**

| 数据 | 默认位置 | env 覆盖 |
|---|---|---|
| 公开数据根 `<data>` | `<包根>/data` | `SENSE_DATA_DIR` |
| 鉴权 token | `<data>/.auth-token`（首启生成，0600） | 随 `<data>` |
| 公开时间轴/关键帧 | `<data>/media/<id>/sense_timeline.json`、`keyframes/` | 随 `<data>` |
| 分层产物 | `<data>/media/<id>/`：`manifest.json`（L0）· `index.json`（L1）· `timeline/audio|visual/*.json`（L2，300s 分片）· `tracks/objects.json`（L2.5）· `relations.json` + `judgments/<judgment_id>.json`（L4） | 随 `<data>` |
| 0.3.0 新增数据 | `<data>/library_index.json`（全库检索索引，含 `skipped_media`）· `<data>/media/<id>/highlights.json` · `subtitles.srt` / `subtitles.vtt` / `minutes.md`（实时停止自动落盘）· 判断卡 JSON 的独立字段 `vlm_review` | 随 `<data>` |
| 内嵌侧耳数据 | `<data>/ear` | `EAR_DATA_DIR` |
| 启动日志 | `<data>/logs/sidecar-boot.log` | 随 `<data>` |
| 重模型锁 | `<data>/locks/heavy_model.lock` | 随 `<data>` |
| 模型 | 见第 6 节 | `OUR_SENSE_MODELS_DIR` 等 |
| 人脸库 | `<私有包根>/data/faces/gallery.json` + `<person_id>/*.jpg` | `FACE_DATA_DIR` |
| 摄像头数据/录像 | `<私有包根>/data/camera` | `OUR_SENSE_PRIVATE_DATA` |

**边界**：只绑 `127.0.0.1`；公开 sidecar 请求带 `X-Sense-Token`（Host 从 `<data>/.auth-token` 现读注入，不经浏览器传递）；Host 代理路由 `/api/our-sense/*`、`/api/our-ear/*` 显式 `auth:'required'`；不发 CORS；只有媒体文件、关键帧与实时 SSE 三个只读端点允许 `?token=`（浏览器原生标签带不了自定义头，只在本机回环前提下使用）。公开版不含人脸/私有代码。离线判断卡是规则产出（`reviewed_by_agent=false`、`confidence ≤ medium`）；`deep_look` 是模型推断（`evidence_kind:"model_inference"`、`confidence:"low"`）只描述可见内容；VLM 复核是显式触发的二段意见（独立字段 `vlm_review`，仍 `low`，不覆盖原卡、不等于已核准）；跨库检索是关键词 + 时间窗的词面匹配（**不是语义检索**）；高光分数是启发式相对分（**不是质量结论**）；实时纪要是规则抽取（**不是生成式总结**）；无障碍字幕是本地辅助工具。

---

## 2. 前置条件

| 项 | 要求 | 说明 |
|---|---|---|
| OS | **Windows**（已实测） | 代码用到 `cmd.exe`、`taskkill`、`.exe`、Windows 内存 API；Linux/macOS 未验证 |
| DSH | 支持 `dsh.bundle.patch` 的版本，`^0.4.0-rc.1`（engines） | 装包走 `plugin_manager`；需要 pnpm 在 `PATH` 或由 DSH launcher 提供 |
| Node | `>= 20` | 实测目标机 v24 可用 |
| pnpm | 有（给 `install_bundle` 用） | 由 DSH launcher 提供时可没有独立安装 |
| Python | 实测 3.12.x；下限未验证 | 需要 pip；建议直接用 DSH runtime 自带的 python.exe |
| ffmpeg / ffprobe | 必需（`ffmpeg.exe` / `ffprobe.exe`） | 见第 6 节；可用 `SENSE_FFMPEG` / `SENSE_FFPROBE` 指定 |
| GPU | 可选 | ONNXRuntime DML 默认开（`SENSE_DML=0` 关）；VLM 用 `llama-cli`（Vulkan 或 CPU 构建） |
| 磁盘 | 模型约 4.1 GB（推荐清单，权重不随包）；素材、关键帧、录像与运行缓存另需空间，建议 ≥ 10 GB 空闲 | 见第 6 节 |
| 内存 | VLM 深看/复核需可用 ≥ **6.0 GiB**（源码 `DEFAULT_MIN_AVAIL_GIB = 6.0`）；6.0–7.0 GiB 为紧档（强制单帧、`-c 2048 --image-max-tokens 512`）；< 6.0 返回 `ERR_MEMORY_LOW` | 推理峰值 RSS 实测 4.2–4.5 GiB；6 GiB 档实测未做 |

0.3.0 新能力的资源口径：跨库检索 / 高光 / 纪要都是纯规则、不跑模型；VLM 复核与 `deep_look` 共用同一道内存门、重模型锁与侧耳忙检；无障碍字幕是前端行为。

---

## 3. 安装前检查清单（PowerShell）

```powershell
node --version                    # 期望 v20 或更高
pnpm --version                    # 有版本号（或确认 DSH launcher 自带 pnpm）
python --version                  # 3.12.x 已实测；其他版本未验证
python -m pip --version           # 有 pip
ffmpeg -version                   # 能输出版本
ffprobe -version
# DSH 版本：在你自己的 DSH 环境里查（engines 要求 ^0.4.0-rc.1）

# 端口占用：期望 False；若为 True，说明已有实例，先确认归属，别乱杀
Test-NetConnection 127.0.0.1 -Port 18770
Test-NetConnection 127.0.0.1 -Port 18780

# 磁盘
Get-PSDrive C,D -ErrorAction SilentlyContinue | Select-Object Name,@{n='FreeGB';e={[math]::Round($_.Free/1GB,1)}}
```

可先检查是否已有同名环境变量（有则会被后续步骤用到）：
`SENSE_PORT`、`SENSE_DATA_DIR`、`SENSE_PYTHON`、`DSH_PYTHON`、`SENSE_FFMPEG`、`SENSE_FFPROBE`、`OUR_SENSE_MODELS_DIR`、`EAR_MODELS_DIR`、`EAR_HOME`、`EAR_DATA_DIR`、`SENSE_VLM_DIR`、`SENSE_LLAMA_CLI`、`FACE_DATA_DIR`、`FACE_MODEL_DIR`、`FACE_CUE_MODEL_DIR`。

---

## 4. 第一步：拿到插件包并安装

### 4.1 发布后（官方入口）

**A. agent 用 `plugin_manager`**

```
plugin_manager:
  action: install_bundle
  target: <以下其一>
    - 本地目录绝对路径（解压后的 dsh-our-sense-0.3.1 目录）
    - npm 注册表包名（写法为「包名@版本」）：公开包 dsh-our-sense，版本 0.3.1（注册表安装按 saveExact 精确版本保存）
    - tarball 路径 / URL
    - git 地址（git 保存为完整 40 位 commit 才可更新）
```

- 私有扩展同理，`target` 换成本地目录 / `dsh-our-sense-private` 0.1.0 / 对应 tarball 或 git 地址。
- `install_bundle` 会自己完成依赖写入与 bundle 选择；**不要手写 profile**。
- 0.3.1 已发布到 npm / GitHub；market（Discover）是否收录以市场 PR 合并为准（未合并前别在 Discover 里找）。
- 必须读返回的 `application`：
  - `applied`：已生效；
  - `restart-required`：需要重启 DSH（无 HMR 的 profile 会这样返回）；
  - `already-installed`：已装且未变，不会再重载；
  - `failed` / 待确认：按报错处理，别硬说成功。
- 改动了 profile 包依赖，**需要用户授权**；权限不足就让用户自己执行或重新授权，不要绕开。

**B. 人用 Web 界面**

侧栏 **Plugins** → **Add plugin** 选本地包目录；或 **Discover** 选已发布的市场条目。装完在那页确认该行是启用状态、没有报错。

**C. 卸载（同在官方入口）**

`plugin_manager` `action: remove_bundle`（或 Web Plugins 页的 Remove）。CLI 也有 `dsh plugin --profile <name> remove <package>`；其它 `dsh plugin` 子命令名以本机 `dsh plugin --help` 为准。

### 4.2 本地目录方式（离线也可用）

1. 解压终版 zip，会得到两个目录：公开包 `dsh-our-sense-0.3.1/` 与私有扩展 `dsh-our-sense-private-0.1.0/`（另有 `README-先读我.md` 与两份真实 `npm pack` 的 `.tgz`）。
2. 把公开包目录的绝对路径交给官方入口（`install_bundle` 的 `target`；Web 用 **Add plugin** 选目录）。私有扩展若要装，同样交给官方入口。
3. 新装的 bundle 在支持 HMR 的 profile 上会自动激活；返回 `restart-required` 时必须重启 DSH。**私有扩展的页签若没出现：先刷新页面，仍不出现再重启 DSH。**
4. 两个包是独立 bundle，没有跨包依赖；**只装公开包也能用**，不装私有扩展不影响公开功能。
5. **0.3.1 是整包升级**：不要只替换 `sidecar/sense_server.py`。0.3.1 相对 0.3.0 改了 `sidecar/judge_review.py`、`sidecar/vlm_client.py`、`sidecar/micro_probe.py`、`sidecar/sense_server.py`、`lib/index.js`、`client.js`、`cordis.patch.yml`、`package.json`、`README.md`；务必整目录替换为 0.3.1，并先删旧目录的 `__pycache__` 残留。0.3.1 没有新增模型。

---

## 5. 第二步：装 Python 依赖

### 5.1 依赖清单（`requirements.txt` / `requirements-optional.txt` 已随包）

| 库 | 必需性 | 用途 |
|---|---|---|
| `numpy` | 必需 | objects / micro_probe / live_engine / 视觉原型 |
| `opencv-python`（`cv2`） | 必需 | objects、micro_probe、live_engine、私有 人脸/摄像头 |
| `onnxruntime` | 必需 | ear（VAD/说话人/事件）、objects、sense_server 预载；Windows 可用 `onnxruntime-directml` 替换以启用 DirectML（缺 DML 自动回退 CPU） |
| `sherpa-onnx` | 必需（离线转写/流式） | ear_core / ear_m1 / ear_live |
| `rapidocr-onnxruntime` | 必需（OCR） | vision_proto 的 OCR |
| `Pillow`（`PIL`） | 必需 | live_engine 截图/图像 |
| `scenedetect` | 必需（镜头切分） | vision_proto |
| `psutil` | 必需（源码会用到；缺时有 Windows ctypes 回退） | vlm_client / heavy_lock / mem_preflight / sense_server |
| `soundcard`（可选） | 可选 | 实时听 / 摄像头麦克风；缺了只影响实时与麦克风 |
| `yt-dlp`（可选） | 可选 | `ear_fetch` 链接抓取；缺了直连媒体 URL 仍可下载 |

### 5.2 命令（在目标机用与 sidecar 相同的解释器）

```powershell
<Python> -X utf8 -m pip install -r <包根>\requirements.txt
# 实时听/麦克风/链接抓取按需：
<Python> -X utf8 -m pip install -r <包根>\requirements-optional.txt
```

- 用 DSH runtime 自带的 `python.exe` 最稳（与插件自动拉起 sidecar 时选用的解释器一致）；装了依赖却换了另一个 Python，照样 import 失败。
- 不建 venv 是旧经验（第一代安装器记录：venv 自带旧 pip 在 Windows 卡死），不是硬性要求。

### 5.3 验证（与 sidecar 用同一个解释器）

```powershell
<Python> -X utf8 -c "import numpy, cv2, onnxruntime, sherpa_onnx, rapidocr_onnxruntime, PIL, scenedetect, psutil; print('deps ok')"
```

期望：`deps ok`。任一 `ModuleNotFoundError` 就补装。

---

## 6. 第三步：ffmpeg 与模型就位

### 6.1 ffmpeg / ffprobe

| 使用方 | 查找顺序 |
|---|---|
| `sense_server.py`（波形、预览转码） | `SENSE_FFMPEG` / `SENSE_FFPROBE` → `PATH` → `<仓库根>/tools/bin`（旧布局）→ `<包根>/bin` |
| `p0/vision/vision_proto.py`（镜头、关键帧、OCR、对齐） | `_resolve_bin("ffmpeg", "SENSE_FFMPEG")` / `_resolve_bin("ffprobe", "SENSE_FFPROBE")` 同一顺序（**不再硬编码**） |
| 内嵌耳（`ear_paths.py`） | `EAR_FFMPEG` / `EAR_FFPROBE` → 旧布局 `<仓库根>/tools/bin` → `<EAR_HOME>/bin` → `PATH` |
| 私有摄像头服务 | `SENSE_FFMPEG` / `FFMPEG`（`SENSE_FFPROBE` / `FFPROBE` 同理）→ `<仓库根>/tools/bin` → `PATH` |

第一代可复用的固定版本：ffmpeg 9.0.2-essentials，`https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.0.2-essentials_build.zip`（sha256 `60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba`，取其中 `ffmpeg.exe` / `ffprobe.exe`）。

### 6.2 模型清单与获取

- 模型权重**不随包分发**；`models.manifest.json`（公开包内，含私有 face/face_cue 条目，按 `package` 字段区分）列出每项的目录、文件名、大小、URL 与 sha256（18 条 models + `runtimes`）。
- 下载校验：`<Python> -X utf8 <包根>\scripts\fetch_models.py --models-root <模型根>`；`--verify-only` 只校验不下载；`--only id1,id2` 只取指定条目；`--force` 才覆盖已有文件。
- 模型根解析：`OUR_SENSE_MODELS_DIR` 优先；未设时依次是「`<包根>` 上两级的 `workspace/models`（旧布局，存在时）」→「`<包根>\models`」。各具体变量仍最优先：`SENSE_VLM_DIR` / `SENSE_VLM_MODEL` / `SENSE_VLM_MMPROJ` / `SENSE_LLAMA_CLI` / `SENSE_OBJECTS_DIR` / `EAR_MODELS_DIR` / `EAR_LLAMA_DIR` / `EAR_HOME` / `EAR_DATA_DIR` 等。
- 许可以 `models.manifest.json` 的 `license` / `THIRD_PARTY_NOTICES.md` 为准；模型由用户自行确认并遵守许可。

| 模型（文件） | 用途 | 清单体积 | 目录（相对 `<模型根>`） | 必需性 |
|---|---|---|---|---|
| `Qwen3-VL-2B-Instruct-Q4_K_M.gguf` + `mmproj-F16.gguf` | 本地 VLM 深看 / VLM 复核 | 1107.4 + 819.4 MB | `vision/vlm/Qwen3-VL-2B-Instruct/` | 可选增强；`SENSE_VLM_DIR` / `SENSE_VLM_MODEL` / `SENSE_VLM_MMPROJ` |
| `yolox_nano.onnx` | 通用物体轨迹（COCO-80，默认 2 fps 采样） | 3.66 MB | `vision/objects/` | 可选增强，默认开；`SENSE_OBJECTS_DIR`；缺/失败 `objects_status=error`，时间轴仍产出 |
| `model.int8.onnx` + `tokens.txt` | SenseVoice 转写 | 239.2 + 0.32 MB | `sensevoice/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/` | 必需 |
| `silero_vad_v5.onnx` | VAD | 2.31 MB | `hearing/vad/` | 必需 |
| `3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx` | 说话人聚类 | 28.3 MB | `hearing/speaker/` | 必需 |
| `model.int8.onnx` + `class_labels_indices.csv` | 声音事件（CED-mini） | 10.45 + 0.015 MB | `hearing/events/ced-mini/` | 必需 |
| streaming zipformer 4 文件（encoder/decoder/joiner int8 + tokens） | 流式中文 ASR | 161.1 + 5.2 + 1.0 + 0.02 MB | `hearing/streaming/sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30/` | 按需（实时听） |
| midasheng `backbone-Q4_K_M.gguf` + `mmproj-f32.gguf` | 深听（ear_ask） | 397.0 + 363.0 MB | `hearing/midasheng/` | 按需；二进制 `EAR_LLM_BIN` |
| `face_detection_yunet_2023mar.onnx` + `face_recognition_sface_2021dec.onnx` | 人脸检测/比对（私有） | 0.23 + 38.7 MB | `vision/face/` | 私有可选；`FACE_MODEL_DIR` |
| `emotion-ferplus-8.onnx` | 面部可见外观线索（私有 FER+，不判断真实情绪） | 35.0 MB | `vision/face_cue/` | 私有可选；`FACE_CUE_MODEL_DIR` |

**llama-cli（运行时，不是模型）**

- 不随包、`models.manifest.json` 的 `runtimes` 只有 GitHub release 页面地址，**官方 release 压缩包哈希未核**（`source_verified:false`；清单里的 size/sha 仅记录某台机器的本地构建产物，不是官方校验值）。
- 查找顺序：`SENSE_LLAMA_CLI` → 旧布局 `<仓库根>/tools/llama-midasheng/build-vulkan/bin/llama-cli.exe` → `<模型根>/llama/{vulkan,cpu}/llama-cli.exe` 或 `<模型根>/llama/llama-cli.exe` → `PATH`。
- 可手动从 `https://github.com/ggml-org/llama.cpp/releases` 取 Windows 构建（Vulkan 或 CPU）解压到上述目录，或直接用 `SENSE_LLAMA_CLI` 指过去。

**说明**

- 模型目录放好后，可读 `GET /models` 的 `missing` 列表核对 VLM 三项；真实模型状态以 `/models` 返回为准。
- 非本插件模型，不要装：`<仓库根>/models/rerank`、`<仓库根>/models/bge-small-zh-v1.5`；`<仓库根>/tools/mandob` 是另一模块，本插件源码未引用。
- 0.3.1 没有新增模型；VLM 复核复用同一套 Qwen3-VL 与 llama-cli。

---

## 7. 第四步：启动与首启

### 7.1 谁拉起 sidecar

- **`lib/index.js` 的 `apply()` 会自动拉起**：在真实 DSH 上下文（`ctx.get('webServer')` 命中）下调用 `ensureSidecarServer()`；先探 `127.0.0.1:<SENSE_PORT>`，已在监听就不动，不在才 spawn 一次。
- 选哪个 Python：`SENSE_PYTHON` → `DSH_PYTHON` → DSH 运行时自带 python（`dsh-runtimes`，先 `dsh-primary-runtime`）→ `PATH` 上的 python。找不到会记一条警告到 `<data>/logs/sidecar-boot.log`，不会阻塞 DSH。
- 子进程：`python -X utf8 <包根>\sidecar\sense_server.py --port <port>`，`detached` + `windowsHide`，输出追加到启动日志。
- **独立常驻**：热重载 / DSH 重启不会结束它；下次插件加载靠端口探测复用已在监听的实例。
- 测试/离线时可设 `OUR_SENSE_AUTOSTART=1` 强制启用自动拉起。

### 7.2 手动启动（调试用）

```powershell
<Python> -X utf8 <包根>\sidecar\sense_server.py --port 18770 --data-dir <data>
```

端口优先级：`--port` > `SENSE_PORT` > `18770`；数据优先级：`--data-dir` > `SENSE_DATA_DIR` > `<包根>/data`。手动起的与插件必须用**同一个 `<data>`**，否则插件读的 token 对不上 → 401。

### 7.3 首启产物

- 生成 `<data>/.auth-token`（随机，权限 0600），之后沿用。
- 创建 `<data>/ear`（内嵌侧耳数据）；若 `<data>/ear` 为空且旧 `<仓库根>/tools/our-ear/data` 存在，会一次性 `copytree` 复制过去（只复制、不删旧目录）。旧 18760 端口与 `X-Ear-Token` 不再使用。
- `<data>/logs/sidecar-boot.log`、`media/`、`tmp/` 等用到时创建。
- 0.3.0：`<data>/library_index.json` 于首次跨库检索时生成；`highlights.json`、`subtitles.*`、`minutes.md` 在各资源生成/停止实时时落盘；旧素材的 L1 `index.json` 在 outline/search/objects 或跨库检索时惰性补建。

### 7.4 私有摄像头服务

- `dsh-our-sense-private` 的 `lib/index.js` 在真实 DSH 下自动起 `camera_server.py`（`OUR_SENSE_PRIVATE_CAM_AUTOSTART=1` 可强制）；**只起 HTTP 服务，不打开摄像头**；dispose 只结束自己起的进程树。
- 默认端口 18780，默认数据 `<私有包根>/data/camera`，首启写 `.cam-token`。

---

## 8. 第五步：验证

> 命令用 token 头；**不要把 token 打印到聊天、日志或文档里**。

```powershell
$tok = (Get-Content "<data>\.auth-token" -Raw).Trim()
$h = @{ 'X-Sense-Token' = $tok }

# 1) 无 token：期望 401
try { (Invoke-WebRequest 'http://127.0.0.1:18770/health' -UseBasicParsing).StatusCode } catch { $_.Exception.Response.StatusCode.value__ }

# 2) 带 token
(Invoke-WebRequest 'http://127.0.0.1:18770/health' -Headers $h -UseBasicParsing).Content
(Invoke-WebRequest 'http://127.0.0.1:18770/api/sense/system' -Headers $h -UseBasicParsing).Content
(Invoke-WebRequest 'http://127.0.0.1:18770/models' -Headers $h -UseBasicParsing).Content
```

**预期输出**

| 检查 | 预期 |
|---|---|
| `GET /health` 无 token | `401`（空体） |
| `GET /health` 带 `X-Sense-Token` | `{"ok": true, "name": "dsh-our-sense", "version": "0.3.1"}` |
| `GET /api/sense/system` | `200`；`{"ok":true,"ts":…,"cpu":{…},"memory":{…},"gpu":{…},"disk":{…}…}`；首次触发可能 `warming:true`（后台预热 1 秒后重试） |
| `GET /models`（注意是 `/models`，不是 `/api/sense/models`） | `{"ok":true,"models":[…vlm…],"ear":{"ok":true,…},"heavy_lock":{…},"vlm_runtime":{"model_available":…,"min_available_gib":6.0,"available_gib":…,"memory_ok":…,"inference_running":…,"timeout_s":180,"max_frames":4,"max_tokens":384,"can_run":…,"blocked_by":[…]}}` |

**0.3.0 / 0.3.1 新端点速查**（sidecar 路由都在 18770，鉴权同其他端点）

| 能力 | 端点 |
|---|---|
| 跨库检索 | `POST /api/sense/search`（`scope:"all"`）、`GET /api/sense/library`、`GET /api/sense/library/search?q=&tracks=&limit=` |
| VLM 复核判断卡 | `POST /api/sense/judge/review`（兼容别名 `/api/sense/judge_review`） |
| 高光与剪辑点 | `POST /api/sense/highlights`、`GET /api/sense/media/<id>/highlights/export?format=edl\|srt\|md` |
| 实时字幕 / 纪要 | `GET /api/sense/live?since_seq=N`、`GET /api/sense/live/stream`（SSE，可 `?token=`）、`GET /api/sense/live/minutes`、`POST /api/sense/live/export`（srt/vtt/md）、`POST /api/sense/live/stop`（停机自动落盘 `subtitles.srt` / `subtitles.vtt` / `minutes.md`） |
| 抽取式纪要（落盘素材） | `POST /api/sense/notes` |
| 工具总开关（Host 本地，不经 sidecar） | `GET /api/our-sense/api/tools-switch` 读状态；`POST` 同源带 `{"enabled": true\|false}` 切换（写 `<data>/tools-switch.json`，关 = 24 个工具从注册表摘除） |
| 原有常用 | `GET /api/sense/media`、`GET /api/sense/timeline/<id>`、`POST /api/sense/analyze`、`POST /api/sense/window`、`POST /api/sense/relations`、`POST /api/sense/judge`、`POST /api/sense/deep_look`、`POST /api/sense/micro_probe`、`GET /api/sense/outline/<id>`、`GET /api/sense/search/<id>`、`GET /api/sense/objects/<id>`、`GET /api/sense/config` 等 |

**插件侧验证**

- 工具注册：在 DSH 里确认 **24 个**公开工具可见（`sense_*` 13 + `ear_*` 11）。私有扩展装好后应有 6 个私有工具。
- 离线自检（mock，不依赖真实 18770；**`test/` 目录只随源码与终版 zip，不随 npm pack**，npm 安装的包没有 test 可跑）：

```powershell
node <包根>\test\test_plugin.mjs        # 期望：24 tools registered, …
node <包根>\test\test_client_logic.mjs   # UI 逻辑断言（含 0.3.0 / r6 断言）
node <包根>\test\test_client_proxy.mjs   # 同源代理 mock（85 checks）
node <包根>\test\test_bootfix.mjs        # 自动拉起检查
node --check <包根>\client.js
```

- 面板：刷新 Web 后，侧栏「观听·见微」入口有公开 4 个页签：**观听分析台 · 见微推理台 · 侧耳 · 流水线与设置**；装了私有扩展再追加 **人脸档案室 · 实时观听窗**（合计 6 个）。
- 0.3.1 界面自检点：顶栏「全停」「界面冻结」旁有「工具：开 / 关」胶囊（`data-tools-switch`）；点一下变「工具：关」，下一轮模型步起工具表里 `sense_*`/`ear_*` 消失，面板与 sidecar 照常；再点一下回来。
- 0.3.0 界面自检点（无真人合成素材上即可看）：分析台时间轴右上 4 个入口（「分析工具区」默认收起，展开后 4 页签：候选高光 / 抽取式纪要 / 画面简述稿 / 显微探针）；生成候选高光后出现 6px 琥珀细轨；推理台左右 600px 等高、判断卡顶部 VLM 复核条（本机内存不足时按钮置灰并提示「本机可用 X.XX GiB / 需 ≥ 6.0 GiB」）、claims 默认前 4 条 +「展开全部（N 条）」；`Alt+A` 开关无障碍字幕（四档字号 24/32/40/48）；实时模式跑起来后出现双栏「大字滚动字幕流 + 实时分节纪要」（会话结束即收起）。

**私有扩展检查**

```powershell
$ct = (Get-Content "<私有包根>\data\camera\.cam-token" -Raw).Trim()
(Invoke-WebRequest 'http://127.0.0.1:18780/health' -Headers @{'X-Cam-Token'=$ct} -UseBasicParsing).Content
# 期望：{"ok": true, "name": "our-sense-private-camera", "version": "0.1.0"}

(Invoke-WebRequest 'http://127.0.0.1:18780/status' -Headers @{'X-Cam-Token'=$ct} -UseBasicParsing).Content
# 关键字段：running:false, camera_open:false（默认关闭）；lease.ttl_s:45.0, heartbeat_s:15.0；buffer.capacity:100, ttl_s:86400.0
```

- 代理路径（Host 同源转发）：公开 `/api/our-sense/*` 与 `/api/our-ear/*` → `127.0.0.1:18770`；私有 `/api/our-sense-private/*` → 本地面板/摄像头。

---

## 9. 可选的私有扩展（人脸库与摄像头）

> 公开包不含任何私有代码；不装它，公开功能完整可用。0.3.1 没有改动私有扩展，仍是 0.1.0。

### 9.1 定位与现状

- 版本 0.1.0；`package.json` 为 **MIT**（不再 `private:true` / `UNLICENSED`）；自述「本地运行、不自动外发；本扩展的数据不进公开包（dsh-our-sense）」。`files` 已含 `camera/*.py`、`live/*.py`、`face_lib`、`face_cue`、`requirements.txt`、`models.manifest.json`、`LICENSE`、`our_sense_private_paths.py`，npm pack 口径 29 文件。
- 已作为可选包公开（npm `dsh-our-sense-private@0.1.0`）；口径固定为**可选扩展、默认关闭、需用户本人授权、仅本机**，不得暗示默认开启或默认具备人脸/表情能力。
- 它包含：`face_lib`（YuNet 检测 + SFace embedding + gallery）、`face_cue`（FER+ 面部可见外观线索，不判断真实情绪）、`camera/camera_server.py`（实时观听窗后端）、`live/`（实时引擎：人脸/物体/线索）。

### 9.2 依赖与模型

- Python：`cv2`、`numpy`、`onnxruntime`、`sherpa-onnx`；`soundcard`（摄像头麦克风 / 实时听，可选）。见私有包 `requirements.txt`。
- 调用方式：`lib/index.js` 每次短命子进程跑 `face_cli.py` / `cue_cli.py`。Python 解析顺序：`OUR_SENSE_PRIVATE_PY` → 旧布局 `<仓库根>\tools\py.cmd`（存在时）→ `PATH` 上的 `python` / `python3` → DSH 运行时 python → 兜底 `python`；摄像头子进程优先直接起 `python.exe`（`OUR_SENSE_PRIVATE_PYTHON` 可指定，须为 `.exe`）。超时默认 25s、上限 30s（`OUR_SENSE_PRIVATE_TIMEOUT_MS`，1000–30000）。
- 模型：统一模型根 `OUR_SENSE_MODELS_DIR`；face 用 `FACE_MODEL_DIR`、face_cue 用 `FACE_CUE_MODEL_DIR`；清单与下载见公开包 `models.manifest.json` 的 private 条目（YuNet、SFace、FER+；FER+ 的 `MODEL_SOURCE` 指向 `https://github.com/onnx/models/tree/main/validated/vision/body_analysis/emotion_ferplus`）。

### 9.3 摄像头：默认关闭、租约、数据

- **默认关闭**：服务启动不开摄像头、不从磁盘恢复「上次开着」；没有面向 agent 的 `camera_open` 工具，**只有面板（holder `"panel"` 或 `"panel:*"`）能 `POST /open`**。
- **租约**：心跳 15 秒、TTL 45 秒；看门狗每秒检查，租约过期强制停止采集并释放设备。
- **全停**：`POST /panic` 停止采集、释放设备、清空环形缓冲与会话状态。
- **录像**：摄像头开着时默认分段录成带麦克风音轨的 mp4（默认 60 秒一段，滚动保留最近 ≤ 3600 秒），`OUR_SENSE_CAM_RECORD=0` 关闭；录像落在私有数据目录，同时把每段登记到公开 `<data>/media/<mid>/`（`OUR_SENSE_PUBLIC_DATA` 可指定公开数据根）。
- 暂存帧：默认最多 100 帧、24 小时自动清理（`OUR_SENSE_CAM_BUFFER`、`OUR_SENSE_CAM_STASH_TTL_S`）；`pin` 收藏的帧不被自动清理，也不被「清空暂存」删除。
- 其它 env：`OUR_SENSE_CAM_PORT`（18780）、`OUR_SENSE_PRIVATE_DATA`、`OUR_SENSE_CAM_SEG_S`、`OUR_SENSE_CAM_MAX_TOTAL_S`、`OUR_SENSE_CAM_LIVE`。

### 9.4 隐私与合规（必须告知用户）

- 人脸库、面部线索、摄像头录像**只存本机、不上传**；但本机任何能读这些目录的人都能看到。
- 人脸库/录像属个人信息，采集与使用前应取得本人同意并遵守当地法规；**不得用于身份核实、心理状态判断、真伪鉴定或任何非法用途**。
- 录像默认开启（只要用户手动开摄像头）；不需要录像就在启动环境里设 `OUR_SENSE_CAM_RECORD=0`，或用 `POST /panic` / 关窗停采。

---

## 10. 故障排查表

| 现象 | 原因 | 处理 |
|---|---|---|
| 工具返回 `ERR_SENSE_OFFLINE` | sidecar 未起 / 端口不对 / 找不到 Python | 看 `Test-NetConnection 127.0.0.1 18770`；看 `<data>/logs/sidecar-boot.log`；设 `SENSE_PYTHON`；手动起 `sense_server.py`；确认 `SENSE_PORT` 插件与 sidecar 一致 |
| 端口被占 | 已有实例/别的程序 | 先确认归属，**别杀未知进程**；换 `SENSE_PORT`（同时影响插件与 sidecar）；或在官方入口重启/清理自己的实例 |
| `401` / `ERR_SENSE_AUTH` | 插件与 sidecar 的 `SENSE_DATA_DIR` 不一致，或 `.auth-token` 不可读 | 统一 `SENSE_DATA_DIR`；确认 `<data>/.auth-token` 存在可读；插件每次请求都现读 token，改完重试即可（sidecar 若已删 token 需重启它来重新生成） |
| `ERR_MEMORY_LOW` | 可用内存 < 6.0 GiB | 关掉占内存的程序重试；6.0–7.0 GiB 走紧档（强制单帧、`-c 2048 --image-max-tokens 512`）；不足 6.0 不会启动 llama-cli。VLM 复核与深看共用此门 |
| `ERR_VLM_UNAVAILABLE` | 模型或 `llama-cli` 缺失 | 看 `GET /models` 的 `missing`；核对 `SENSE_VLM_DIR` / `SENSE_LLAMA_CLI` |
| `ERR_VLM_TIMEOUT` | 超过 `SENSE_VLM_TIMEOUT_S`（默认 180s） | 缩短窗口、单帧重试；检查机器负载 |
| `ERR_VLM_RUN_FAILED` / `ERR_VLM_INFERENCE` / `ERR_VLM_EMPTY_ANSWER` | llama-cli 退出码非 0 / stdout 带 `Error:` / 答案被清洗为空 | 看响应里的错误文本；减帧、减少问题长度；确认模型文件完整 |
| `ERR_HEAVY_LOCK_BUSY` | 别的进程持有 `heavy_model.lock` | 等持有者结束；`POST /release` 只释放本进程持有或清理过期/僵尸锁，**绝不释放别的进程的活锁** |
| `ERR_EAR_BUSY` | 侧耳正在跑任务，或查不到侧耳状态（保守判忙） | 等侧耳空闲；确认内嵌耳在线（`/models` 里 `ear.ok`） |
| `ERR_NO_VIDEO_TRACK` | `sense_analyze` 只收有视频轨的文件 | 纯音频用 `ear_analyze` |
| `ERR_ANALYZE_ENGINE_UNAVAILABLE` | 视觉引擎加载失败 | 确认包内 `p0\vision\vision_proto.py` 存在（0.3.0 打包已含）、`numpy/cv2/scenedetect/rapidocr_onnxruntime` 可导入、ffmpeg 路径可解析 |
| 视觉分析慢/超时 | 大文件 | 调 `SENSE_ANALYZE_TIMEOUT_MS`（默认 120000）或用 `async:true` 异步 analyze |
| `sense_micro_probe` 报 `ERR_AUDIO_DECODE` | 0.3.1 起 `track_project` 无音轨会降级（视觉照常、audio/align 标不可用）；只有纯音频 `audio_envelope` 模式或 ffmpeg 缺失/解码错误仍报此错 | `track_project` 直接跑；纯音频模式换带音轨素材或加静音轨 |
| 显微探针 `ERR_WINDOW_TOO_LONG` / `ERR_BAD_RANGE` / `ERR_NEED_TWO_SEEDS` | 窗口 >15s / 空窗负窗 / 静态画面自动角点退化 | 窗口 ≤15 秒；显式给两个 `seed_points`；静态素材只作几何演示、别当运动证据 |
| 跨库检索缺素材 | 该素材未分析、坏时间轴被跳过 | 看返回的 `skipped_media`；确认 `<data>/media/<id>/` 有完整时间轴；旧素材首次查会惰性补 L1 |
| 高光没结果 | 素材过短或信号全平 | 换有声音变化/镜头切分的素材；`score` 是相对本片基线的启发式分，不是质量结论 |
| VLM 复核条按钮置灰 | 可用内存 < 6.0 GiB | 看条上写的「本机可用 X.XX GiB / 需 ≥ 6.0 GiB」；释放内存后再点；或直接用 `review_with_vlm:true` 看错误码 |
| 实时双栏没出现 | 只有实时会话运行中才渲染 | 确认「流水线与设置」已切到实时模式并点了开始；file 源播完即收起；实时需 `soundcard` |
| 私有扩展页签没出现 | client 未重载 / 未启用 | 先刷新页面；再重启 DSH；确认私有 bundle 已启用、没有加载报错；两个页签 label 是「人脸档案室」「实时观听窗」 |
| 摄像头 `409 ERR_CAMERA_CLOSED` / 租约过期 | 45s TTL 过期或未续租（心跳 15s） | 在面板重新开；确认心跳在发；结束后 `POST /panic` |
| 摄像头 `503 ERR_CAMERA_OFFLINE` | 18780 没起或端口不对 | 看是否自动拉起（`OUR_SENSE_PRIVATE_CAM_AUTOSTART=1` 可强制）；手动跑 `camera_server.py` |
| 人脸/线索工具报找不到 python 或 CLI | 没配 Python 启动器，或超时 | 设 `OUR_SENSE_PRIVATE_PY`；或 `OUR_SENSE_PRIVATE_PYTHON`；调 `OUR_SENSE_PRIVATE_TIMEOUT_MS` |
| `ear_fetch` 下载失败 | 没有 `yt-dlp` 且不是直链 | `pip install yt-dlp`，或只给直链（mp4/mp3/wav/…） |
| 装了包但工具没出来 | DSH 没重载 / `application` 不是 applied | 看 `install_bundle` 返回的 `application`；`restart-required` 就重启 DSH；新开会话验证 |
| 换台机器整体报缺包/缺模型 | 不在旧的 `<仓库根>/tools/our-sense` 布局 | 设 `OUR_SENSE_MODELS_DIR` + `SENSE_FFMPEG` / `SENSE_FFPROBE`（VLM 再设 `SENSE_LLAMA_CLI` 或放好 llama-cli） |

---

## 11. 卸载与数据处置

1. **先停服务**：公开 sidecar 与摄像头服务是独立常驻进程（`detached`），不随 DSH 退出自动结束；停用插件不会自动杀它们。先确认命令行含 `sense_server.py` / `camera_server.py` 再结束对应 `python.exe`，或在面板里调 `POST /api/sense/panic`（公开）与 `POST /panic`（摄像头，仅停采集）。
2. **卸插件**：`plugin_manager` `remove_bundle`（或 Web Plugins 页 Remove）；会取消选择并卸载包。
3. **数据处置（手动、先确认再删）**：
   - 公开数据：`<data>`（含 `.auth-token`、`config.json`、`media/`、`ear/`、`logs/`、`locks/`、`tmp/`、`cache/`、`library_index.json`）。
   - 公开媒体目录内：`sense_timeline.json`、`keyframes/`、`manifest.json`、`index.json`、`timeline/`、`tracks/`、`relations.json`、`judgments/*.json`（含 `vlm_review`）、`highlights.json`、`subtitles.srt`、`subtitles.vtt`、`minutes.md`、`micro_probe/`、`bench.json`、`source.json`。
   - 私有数据：`<私有包根>/data/faces`（`gallery.json` 与库图）、`<私有包根>/data/camera`（`.cam-token`、录像 `recordings/` 与 `index.json`）、以及它登记到公开 `<data>/media/` 的录像段。
   - 模型目录：只删确认属于本插件的目录（`models/vision/vlm`、`models/vision/objects`、`models/vision/face`、`models/vision/face_cue`、`models/sensevoice`、`models/hearing`、`models/llama`）；**不要删 `rerank`、`bge-small-zh-v1.5`、共享的 `tools/llama-midasheng`**。
4. 解除 `SENSE_DATA_DIR`、`SENSE_PORT`、`EAR_*`、`FACE_*`、`OUR_SENSE_*` 等自定义环境变量，避免影响下次安装。

---

## 12. 版本变更、已验证与未验证项

### 12.0 0.3.0 → 0.3.1 变更摘要（2027-01-02）

- **工具总开关**：面板顶栏「工具：开 / 关」胶囊（在「全停」「界面冻结」旁）；关 = 逐个调 `ctx.tools.register` 返回的 disposer，把 24 个工具从 DSH 工具表摘除（下一轮模型步起不可见），面板与 sidecar 照常；状态落 `<data>/tools-switch.json`（缺省开、原子写、容忍 BOM）；Host 本地路由 `GET/POST /api/our-sense/api/tools-switch`（同源校验，不经 sidecar）。
- **VLM 复核判断卡修复**：prompt 带 claim 模态标签（`[audio]` / `[visual]`）+ 纯音频主张一律 `visual_insufficient` 的规则；确定性守卫强制非视觉主张不足 + 固定依据；多条卡缺失逐条行按不足兜底（不再复制整体结论 / answer）；清洗 answer 回显残片；`frame_t` 校正到实际输入帧最近帧（音频条 null）；`degraded` 透传；逐条输出预算 `max_out`（`min(1536, max(384, 160+90*n))`）+ `ctx` 按预算放大；整体 `verdict` 由逐条汇总（不足 > 冲突 > 一致）。
- **`micro_probe` 无音轨降级**：无音轨素材 `track_project` 不再整体报 `ERR_AUDIO_DECODE`——视觉 track/projection 照常，`audio` 标 `ok:false / available:false / error / reason`，`align` 不可用；纯音频模式仍报错。
- **文档口径**：紧档 6.64 GiB 已实机验证、6.0–6.2 GiB 极限边缘未测；工具描述「面板尚未接入」「≥7 GiB」已更正；cordis 注释更新。
- **未变**：模型、依赖清单、私有扩展 0.1.0。

### 12.1 0.2.0 → 0.3.0 变更摘要

- **工具 22 → 24**：新增 `sense_highlights`（高光与剪辑点）与 `sense_live_notes`（抽取式实时/落盘纪要）；`sense_search` 扩出跨素材库检索（`scope:"all"` / `id:"*"` / `ids` / `per_media_limit` / `max_chars`）；`sense_judge` 扩出显式 VLM 复核（`judgment_id` / `review_with_vlm` / `max_frames`）。
- **新 sidecar 模块**：`library_index.py`、`judge_review.py`、`highlights.py`、`live_minutes.py`（精确后缀白名单收录，不混入 pyc）。
- **新数据**：`library_index.json`、`highlights.json`、`subtitles.srt` / `.vtt` / `minutes.md`、判断卡 JSON 的 `vlm_review` 独立字段。
- **新界面**：分析工具区改为唯一可折叠 4 切页抽屉（默认收起）；候选高光 6px 琥珀细轨与剪辑点；全库检索分组 + `<mark>` 淡翡翠绿关键词高亮；推理台 600px 等高、VLM 复核条前置、claims 默认前 4 条可展开；无障碍字幕 `Alt+A` 四档字号与画面变化简述稿；实时双栏（大字滚动字幕流 + 抽取式分节纪要）。
- **r6 修复（相对 r5）**：推理台 600px 限高下 `.sense-claims-scroll` 被 flex 压成仅标题行、卡片底注与 claims 重叠——`.sense-claims-scroll` 改 `flex:0 0 auto`，`.sense-reason-grid > .sense-card > .sense-stack` 加 `flex:0 0 auto`；`test_client_logic.mjs` 增两条防回归断言。只改 `client.js` 两处 CSS 与测试，Python 未改。
- **未变**：模型、依赖清单、私有扩展 0.1.0 的代码与 6 个工具。

### 12.2 已验证（2027-01-02，0.3.1 r7）

- 打包完整性：公开 47 文件 / 私有 29 文件（`npm pack` 口径，compileall 前后一致，0 个 pyc）；整包 81 文件、`1,352,018` B、`zipfile.testzip() == None`、sha256 `12618bf170610f33c6c99a81417687540b3942e25bba3152508ef17e097878b7`；公开 tgz sha256 `91b7d8782622ca13e49e41bb3a22ff8c759f22a9134dc2d9595e69d2854dd376`（私有 tgz 与 0.3.0 相同）。
- 测试：Python 全量全过（test_judge_review 50 / test_sense 124 / test_micro_probe 24 / 其余同 0.3.0 r6 计 424 基数）；Node 5 个测试全过（test_plugin 24 工具 / test_tools_switch / test_client_logic / test_client_proxy 85 / test_bootfix）；JS `node --check` 过。
- 工具总开关真机：用户 02:32 亲手点面板「工具：关」→ `tools-switch.json` 被 Host 写入 `{"enabled": false, "updated_at": …}` → `Tool.listTools` 里 `sense_*/ear_*` 24→0，sidecar `/health` 仍正常；写回 true + 重载 → 24 个工具回来。
- 真机 VLM 复核：03:37 旧版 tight 档（28.57s，暴露音频主张被判一致、截断兜底残片等问题）→ 修复后 03:46 normal 档（16.25s，`verdict: visual_insufficient`，7 条音频 `visual_insufficient` + 1 条视觉 `visual_consistent` + frame_t 5.333，answer 无回显/(truncated)，原卡字段未动，heavy_lock free，无 llama-cli 残留）。
- 真机 `micro_probe` 无音轨（临时数据根端到端）：`http=200 ok=True`，视觉 180 有效帧 / 90 点，`audio ok=False available=False error=ERR_AUDIO_DECODE`，`align lag_ms=None reliable=False`，`projection.png` 可取；有音轨正常路径不回归。

### 12.2b 已验证（2027-01-02，0.3.0 r6，历史）



- 打包完整性：公开 47 文件 / 私有 29 文件（`npm pack` 口径，compileall 前后一致，0 个 pyc）；整包 81 条目、`1,342,144` B、`zipfile.testzip() == None`、sha256 与清单一致；包内无个人路径、无禁用夹具。
- 测试：Python 11 个测试文件 **424 项**全过（test_sense 124 / ear_merged 5 / live 32 / live_seq 4 / live_minutes 32 / library 35 / highlights 31 / judge_review 45 / schema_gate 68 / judge_runtime 26 / live_notes 22）；Node 4 个测试全过（test_plugin 24 工具、test_client_proxy 85、test_bootfix、test_client_logic 含 0.3.0 与 r6 断言）；5 个 JS 文件 `node --check` 过。
- 鉴权：公开 2 处（`our-sense:route`、`our-sense:ear-route`）与私有 1 处（`our-sense-private:route`）`webServer.register` 均显式 `auth:'required'`。
- 真机（无真人合成素材、Windows、既有依赖与模型）：24 工具可见；分析台工具区默认收起、候选高光 n=1（综合 100、6px 细轨、选中态、剪辑点置信 0.45）；全库检索「时间」total 7 / scanned 25，默认不含摘要、按素材分组、关键词高亮；推理台事件 21 / 候选关系 110 / `schema_gate ✓`、VLM 复核条（可用 2.6–3.9 GiB / 需 ≥ 6.0 GiB，按钮置灰）、claims 默认前 4 +「展开全部（8 条）」、左右 600px 等高；无障碍 40px 三行完整；实时轻型 file 源真跑（10.8s 自然结束、双栏运行中可见、抽取式纪要 1 条）；显微探针合成运动片显式双种子两轨迹、几何投影；人脸档案室（本地私有 1 人 1 档、封面占位无真人照）与实时观听窗默认关闭态。

### 12.3 未验证 / 已知限制

1. **干净机器 / 新 profile 安装未复测**；0.2.0 → 0.3.0 / 0.3.0 → 0.3.1 的覆盖升级未单独走查；0.3.0 的 npm / tarball / git 已回抓验证，0.3.1 发布后同流程回抓（详见交接）。
2. **平台**：仅 Windows 实测；Linux/macOS 未验证。
3. **VLM 复核真机成功态已跑**（0.3.1 修复后 03:46，normal 档；03:37 旧版 tight 档也拿到 ok 但输出质量问题已修）。**紧档 6.64 GiB 实测已做**（2026-12-31 23:02，deep_look）；6.0–6.2 GiB 极限边缘未测。复核 `max_frames` 只约束重点帧提示与 `frames_used`；tight 档 1 帧；0.3.1 起复核逐条输出按预算放大 ctx。
4. **无障碍未走查**：读屏软件（Windows Storyteller）与纯键盘全流程未验证；48px 超大字幕在 `max-height:48%; overflow-y:auto` 的字幕条里会被裁成约两行、需要滚动（这是防撑爆布局的滚动容器，按稳定优先保持现状）。
5. **实时**：前端未接 SSE（后端有 SSE；前端用 `since_seq` 增量 + 全量回退）；实时双栏行内声音事件徽章仍沿用旧取数；真实麦克风 / 摄像头 live 端到端未跑（只跑 file 源）；双栏只在 `mode==='realtime' && liveActive` 时渲染，会话结束即收起。
6. **`sense_micro_probe` 无音轨素材**：0.3.1 起 `track_project` 降级——视觉照常、`audio/align` 标不可用；纯音频 `audio_envelope` 模式仍报 `ERR_AUDIO_DECODE`。静态画面自动种子投影退化为单点，仅作几何演示、不作运动证据。
7. **导出**：EDL 对非整数 fps 按标称帧率取整（NON-DROP）；高光分数是启发式相对分，需人工复核。
8. **llama-cli 官方 release 哈希未核**：清单 `runtimes` 的 `source_verified:false`，本机哈希只记录本地构建产物。
9. **私有扩展**：代码与 0.1.0 相同、本版未改；是否随包公开上架未定，口径为可选、默认关闭、需本人授权、仅本机；面部线索是 `model_inference` 外观标签，不判断真实情绪。
10. **无遗留的 0.2.0 阻塞项**：旧的 `files` 缺 `p0/`、私有缺 `camera/ live/`、缺 `requirements.txt`、模型无来源、19 vs 22 工具文案、`vision_proto` 硬编码 ffmpeg、私有 `UNLICENSED` 均已在 0.2.0 r2 修掉；若见到旧描述，以本版与包内 `README.md` / `README-先读我.md` 为准。
11. **其它模块**：`<仓库根>/tools/mandob` 与 `models/rerank`、`models/bge-small-zh-v1.5` 属别的模块，本插件不用、不用装。
