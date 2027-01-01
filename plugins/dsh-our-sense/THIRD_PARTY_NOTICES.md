# 第三方组件与模型声明 · 观听·见微（dsh-our-sense）

> 更新：2027-01-01 19:46 · 适用：公开包 `dsh-our-sense` 0.2.0。
> **口径（2027-01-01 确定）：本包只做「推荐」。** 本包**不包含**任何模型权重与运行时二进制；`models.manifest.json` 与 `README.md` 只**推荐**需要/可选的模型、参考来源与放置位置（`scripts/fetch_models.py` 是便捷脚本，用不用、下不下由用户决定）。**用不用、用哪个来源、放哪里、许可怎么理解与遵守，全由使用者自行决定并负责；我们不审核、不背书、不做分发承诺，本标准也不构成法律意见。** 下文许可信息只是抄录的已知情况，仅供参考，以来源仓/LICENSE 为准。

## 1. 本包自有代码

公开包代码以 **MIT** 发布，见包根 `LICENSE`（Copyright (c) 2027 观听·见微 contributors）。私有扩展同。

## 2. 模型（不随包；由用户自备，放哪见 `models.manifest.json`）

| 文件 | 用途 | 已知许可信息 | 来源 |
|---|---|---|---|
| `Qwen3-VL-2B-Instruct-Q4_K_M.gguf`、`mmproj-F16.gguf` | 本地 VLM「按需深看」（可选） | Apache-2.0（模型本体）；量化仓 `unsloth/Qwen3-VL-2B-Instruct-GGUF` | HF 该仓 |
| `yolox_nano.onnx` | 通用物体检测/轨迹 | Apache-2.0 | `Megvii-BaseDetection/YOLOX` release `0.1.1rc0` |
| SenseVoice `model.int8.onnx` + `tokens.txt` | 语音转写 | 转换仓未声明许可；上游代码 MIT | `csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17` |
| `silero_vad_v5.onnx` | VAD | MIT | `k2-fsa/sherpa-onnx` release |
| `3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx` | 说话人聚类 | Apache-2.0 | 3D-Speaker / CAM++ |
| CED-mini `model.int8.onnx` + `class_labels_indices.csv` | 声音事件标签 | 转换仓未声明许可；上游 `RicherMans/CED` 代码为 GPL-3.0 | `k2-fsa/sherpa-onnx-ced-mini-audio-tagging-2024-04-19` |
| streaming zipformer 4 文件（encoder/decoder/joiner/tokens） | 流式中文 ASR（按需） | 转换仓未声明许可 | `sherpa-onnx` 官方归档；由 `yuekai/icefall-asr-multi-zh-hans-zipformer-large` 转换 |
| `backbone-Q4_K_M.gguf`、`mmproj-f32.gguf`（midasheng） | 深听（按需） | Apache-2.0 | `mispeech/midashenglm-0.6b-gguf` |
| 私有：`face_detection_yunet_2023mar.onnx` / `face_recognition_sface_2021dec.onnx` / `emotion-ferplus-8.onnx` | 人脸检测 / 识别嵌入 / 外观线索 | MIT / Apache-2.0 / MIT | OpenCV Zoo / ONNX Model Zoo |

上表中「未声明许可」的几组（SenseVoice 权重、CED-mini 权重、streaming zipformer 权重）：**需要这些模型的人自行去来源确认并遵守对应许可**；不需要就不配、不影响基本使用（核心链路见 `models.manifest.json` 的 `required` 字段）。

## 3. 运行时二进制（不随包；用户自备）

| 组件 | 说明 |
|---|---|
| `llama-cli.exe`（llama.cpp） | 代码为 MIT。不随包、不自动下载：用 `ggml-org/llama.cpp` releases 的 Windows 构建解压到 `<workspace>/tools/llama-midasheng/`，或用 `SENSE_LLAMA_CLI` 指到自备文件（自编译也行）。清单 `runtimes` 里的 size/sha256 只是本机本地构建的记录，不是官方 release 的校验值；按 `SENSE_LLAMA_CLI` 指过去即可用。 |
| `ffmpeg.exe` / `ffprobe.exe` | 用户自备（PATH 或 `SENSE_FFMPEG` / `SENSE_FFPROBE`），许可见所选构建。 |
| Python 解释器 | 用户自备（Windows 推荐 DSH 自带 python）。 |

## 4. Python 依赖库（pip 安装；见 `requirements.txt` / `requirements-optional.txt`）

`numpy`(BSD-3-Clause)、`opencv-python`(Apache-2.0)、`onnxruntime`(MIT)、`sherpa-onnx`(Apache-2.0)、`rapidocr-onnxruntime`(Apache-2.0)、`Pillow`(MIT-CMU)、`scenedetect`(BSD-3-Clause)、`psutil`(BSD-3-Clause)；可选：`soundcard`(BSD-3-Clause)、`yt-dlp`(Unlicense)。信息来自各包元数据/上游声明，遇版本差异以所装版本自带许可为准。

## 5. 怎么用这份文件

- 它只告诉你「可能要装什么、原始信息是什么」。**装不装、用哪个来源、许可怎么理解，由使用者自己决定并负责**；上游声明若有出入，以来源仓的 LICENSE 为准。
- 模型清单（URL / sha256 / 需要的 models 目录 / env）见 `models.manifest.json`。
