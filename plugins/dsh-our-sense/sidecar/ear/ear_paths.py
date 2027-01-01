# -*- coding: utf-8 -*-
r"""ear_paths.py - "侧耳" M6 统一路径来源 (ear-sidecar)

布局（EAR_HOME 默认 %USERPROFILE%\\.dsh\\our-ear；env EAR_HOME 覆盖）:
  EAR_HOME/models/...            模型（EAR_MODELS_DIR 覆盖）
    sensevoice/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/{model.int8.onnx,tokens.txt}
    hearing/vad/silero_vad_v5.onnx
    hearing/speaker/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx
    hearing/events/ced-mini/{model.int8.onnx,class_labels_indices.csv}
    hearing/midasheng/{backbone-Q4_K_M.gguf,mmproj-f32.gguf}
    hearing/streaming/sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30/{encoder.int8.onnx,decoder.onnx,joiner.int8.onnx,tokens.txt}
  EAR_HOME/bin/ffmpeg.exe|ffprobe.exe        （EAR_FFMPEG / EAR_FFPROBE 覆盖；否则 PATH 查找）
  EAR_HOME/llama/{vulkan,cpu}/llama-cli.exe  （EAR_LLAMA_DIR 覆盖）
  EAR_HOME/data/                            （EAR_DATA_DIR 覆盖：media/ downloads/ switch.json limits.json sidecar.log）
  EAR_HOME/venv/                            （install.ps1 建的 Python venv；start-ear.cmd 找它）

解析优先级（每类资源独立）: 显式 env（EAR_*） -> EAR_HOME 显式指定 -> 旧布局 fallback -> 默认 EAR_HOME。
旧布局 fallback：本文件所在包的上三级（sidecar -> our-ear -> tools -> 旧根）下存在 models\ 或
tools\our-ear\data 就用旧根，此时：
  models = <旧根>\models, data = <旧根>\tools\our-ear\data, ffmpeg/ffprobe = <旧根>\tools\bin\*,
  llama = <旧根>\tools\llama-midasheng\build-{vulkan,cpu}\bin\llama-cli.exe,
  site-clean = <旧根>\tools\asr\site-clean, soundcard = <旧根>\tools\audio
所有函数运行时读取 env（不缓存），模块导入后改 env 立即生效。
"""
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
# 旧根：ear -> sidecar -> our-sense -> tools -> 工作区根
_LEGACY_ROOT = os.path.abspath(os.path.join(HERE, "..", "..", "..", ".."))
# 兼容旧位置：ear_paths.py 曾在 <pkg>/sidecar/ 下一级（sidecar -> our-ear -> tools）
_LEGACY_ROOT_SHALLOW = os.path.abspath(os.path.join(HERE, "..", "..", ".."))

SENSEVOICE_SUBDIR = os.path.join("sensevoice", "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17")
STREAMING_SUBDIR = os.path.join("hearing", "streaming", "sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30")
SPEAKER_FILE = "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"


def _env(name):
    v = os.environ.get(name)
    if v is None:
        return None
    v = v.strip()
    return v if v else None


def _norm(p):
    return os.path.normpath(os.path.abspath(p))


def _user_home():
    return os.environ.get("USERPROFILE") or os.path.expanduser("~")


def _explicit_home():
    return _env("EAR_HOME")


def ear_home():
    """EAR_HOME 或默认 %USERPROFILE%\\.dsh\\our-ear（总是返回路径）。"""
    h = _explicit_home()
    if h:
        return _norm(h)
    return os.path.join(_user_home(), ".dsh", "our-ear")


def legacy_root():
    """旧布局探测：本包上三级的旧根下存在 models\\ 或 tools\\our-ear\\data 就返回旧根，否则 None。"""
    for root in (_LEGACY_ROOT, _LEGACY_ROOT_SHALLOW):
        if os.path.isdir(os.path.join(root, "models")) or os.path.isdir(os.path.join(root, "tools", "our-ear", "data")):
            return root
    return None


def _unified_models_dir():
    """统一模型根 env（OUR_SENSE_MODELS_DIR）；未设返回 None。"""
    v = _env("OUR_SENSE_MODELS_DIR")
    return _norm(v) if v else None


def models_dir():
    v = _env("EAR_MODELS_DIR")
    if v:
        return _norm(v)
    if _explicit_home():
        return os.path.join(ear_home(), "models")
    um = _unified_models_dir()
    if um:
        return um
    lr = legacy_root()
    if lr:
        return os.path.join(lr, "models")
    return os.path.join(ear_home(), "models")


def hearing_dir():
    return os.path.join(models_dir(), "hearing")


def data_dir():
    v = _env("EAR_DATA_DIR")
    if v:
        return _norm(v)
    if _explicit_home():
        return os.path.join(ear_home(), "data")
    lr = legacy_root()
    if lr:
        return os.path.join(lr, "tools", "our-ear", "data")
    return os.path.join(ear_home(), "data")


def _bin_file(name, env_name):
    v = _env(env_name)
    if v:
        return _norm(v)
    if _explicit_home():
        # 显式 EAR_HOME：先看 <ear_home>\bin\<name>；不在则 PATH（shutil.which）；还没有则返回该默认路径
        p = os.path.join(ear_home(), "bin", name)
        if os.path.isfile(p):
            return p
        w = shutil.which(name)
        if w:
            return _norm(w)
        return p
    lr = legacy_root()
    if lr:
        p = os.path.join(lr, "tools", "bin", name)
        if os.path.isfile(p):
            return p
    p2 = os.path.join(ear_home(), "bin", name)
    if os.path.isfile(p2):
        return p2
    w = shutil.which(name)
    if w:
        return _norm(w)
    return p2


def ffmpeg():
    return _bin_file("ffmpeg.exe", "EAR_FFMPEG")


def ffprobe():
    return _bin_file("ffprobe.exe", "EAR_FFPROBE")


def llama_dir():
    """llama 根目录：env EAR_LLAMA_DIR -> <EAR_HOME>/llama -> <旧根>/tools/llama-midasheng -> 默认。"""
    v = _env("EAR_LLAMA_DIR")
    if v:
        return _norm(v)
    if _explicit_home():
        return os.path.join(ear_home(), "llama")
    lr = legacy_root()
    if lr:
        return os.path.join(lr, "tools", "llama-midasheng")
    um = _unified_models_dir()
    if um:
        return os.path.join(um, "llama")
    return os.path.join(ear_home(), "llama")


def llama_bins():
    """-> {"vulkan": path, "cpu": path}
    旧布局：<旧根>/tools/llama-midasheng/build-{vulkan,cpu}/bin/llama-cli.exe；
    新布局（EAR_LLAMA_DIR / EAR_HOME / 默认）：<llama_dir>/{vulkan,cpu}/llama-cli.exe。"""
    v = _env("EAR_LLAMA_DIR")
    if v:
        d = _norm(v)
        return {"vulkan": os.path.join(d, "vulkan", "llama-cli.exe"),
                "cpu": os.path.join(d, "cpu", "llama-cli.exe")}
    um = None if _explicit_home() else _unified_models_dir()
    if um and legacy_root() is None:
        d = os.path.join(um, "llama")
        return {"vulkan": os.path.join(d, "vulkan", "llama-cli.exe"),
                "cpu": os.path.join(d, "cpu", "llama-cli.exe")}
    if _explicit_home() or legacy_root() is None:
        d = ear_home() if _explicit_home() else os.path.join(_user_home(), ".dsh", "our-ear")
        d = os.path.join(d, "llama")
        return {"vulkan": os.path.join(d, "vulkan", "llama-cli.exe"),
                "cpu": os.path.join(d, "cpu", "llama-cli.exe")}
    lr = legacy_root()
    base = os.path.join(lr, "tools", "llama-midasheng")
    return {"vulkan": os.path.join(base, "build-vulkan", "bin", "llama-cli.exe"),
            "cpu": os.path.join(base, "build-cpu", "bin", "llama-cli.exe")}


def site_dir():
    """旧布局 tools\\asr\\site-clean（或 env EAR_SITE）；存在才返回路径，否则 None（直接 import sherpa_onnx）。"""
    v = _env("EAR_SITE")
    if v:
        d = _norm(v)
        return d if os.path.isdir(d) else None
    lr = legacy_root()
    if lr:
        p = os.path.join(lr, "tools", "asr", "site-clean")
        if os.path.isdir(p):
            return p
    return None


def audio_site():
    """旧布局 tools\\audio（soundcard）；存在才返回，否则 None（直接用 pip 装的 soundcard）。"""
    v = _env("EAR_AUDIO_SITE")
    if v:
        d = _norm(v)
        return d if os.path.isdir(d) else None
    lr = legacy_root()
    if lr:
        p = os.path.join(lr, "tools", "audio")
        if os.path.isdir(p):
            return p
    return None


# ---------------- 模型具体文件 ----------------
def sensevoice_dir():
    return os.path.join(models_dir(), SENSEVOICE_SUBDIR)


def sensevoice_model():
    return os.path.join(sensevoice_dir(), "model.int8.onnx")


def sensevoice_tokens():
    return os.path.join(sensevoice_dir(), "tokens.txt")


def vad_model():
    return os.path.join(hearing_dir(), "vad", "silero_vad_v5.onnx")


def speaker_model():
    return os.path.join(hearing_dir(), "speaker", SPEAKER_FILE)


def ced_model():
    return os.path.join(hearing_dir(), "events", "ced-mini", "model.int8.onnx")


def ced_labels():
    return os.path.join(hearing_dir(), "events", "ced-mini", "class_labels_indices.csv")


def midasheng_dir():
    return os.path.join(hearing_dir(), "midasheng")


def midasheng_backbone():
    return os.path.join(midasheng_dir(), "backbone-Q4_K_M.gguf")


def midasheng_mmproj():
    return os.path.join(midasheng_dir(), "mmproj-f32.gguf")


def streaming_dir():
    return os.path.join(models_dir(), STREAMING_SUBDIR)


def streaming_files():
    d = streaming_dir()
    return {
        "encoder": os.path.join(d, "encoder.int8.onnx"),
        "decoder": os.path.join(d, "decoder.onnx"),
        "joiner": os.path.join(d, "joiner.int8.onnx"),
        "tokens": os.path.join(d, "tokens.txt"),
    }


def downloads_dir():
    return os.path.join(data_dir(), "downloads")


def tmp_dir():
    return os.path.join(data_dir(), "tmp")


def switch_file():
    return os.path.join(data_dir(), "switch.json")


def limits_file():
    return os.path.join(data_dir(), "limits.json")


def describe():
    """调试/回信用：当前解析结果摘要。"""
    return {
        "ear_home": ear_home(),
        "legacy_root": legacy_root(),
        "models_dir": models_dir(),
        "data_dir": data_dir(),
        "ffmpeg": ffmpeg(),
        "ffprobe": ffprobe(),
        "llama_bins": llama_bins(),
        "site_dir": site_dir(),
        "audio_site": audio_site(),
    }


if __name__ == "__main__":
    import json
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    print(json.dumps(describe(), ensure_ascii=False, indent=1))
