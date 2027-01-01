# -*- coding: utf-8 -*-
"""本地 VLM 内存体检 / 预检（观听·见微）。

用途：在跑 deep_look（本地 Qwen3-VL）之前，看系统可用内存是否达到 vlm_client 的门槛，
列出当前最占内存的进程（含常见的开机自启应用），不够时给出可执行建议；
达标且传 --run-e2e 时直接跑 P4 E2E（真实 VLM 推理），跑完回读结果。

用法：
  py -X utf8 mem_preflight.py                 # 只体检
  py -X utf8 mem_preflight.py --json          # JSON 输出
  py -X utf8 mem_preflight.py --run-e2e       # 达标才跑 tmp\\p4_e2e.py
  py -X utf8 mem_preflight.py --wait-until-ok --max-wait 600   # 轮询等待达标
退出码：0 = 达标（或 E2E 成功）；2 = 可用内存不足；3 = E2E 失败；1 = 其它错误。
"""
import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import sense_paths  # noqa: E402

ROOT = Path(sense_paths.tmp_root())   # 统一临时根：SENSE_TMP_DIR > workspace\tmp > <包根>\tmp > 系统临时目录
E2E = ROOT / "p4_e2e.py"
E2E_RESULT = ROOT / "p4_e2e_result.json"

# 常见的开机自启 / 常驻应用名（仅用于提示，不影响判定）
STARTUP_LIKE = {
    "steam": "Steam", "onedrive": "OneDrive", "doubao": "doubao",
    "ccxprocess": "Adobe CCXProcess", "googleupdater": "GoogleUpdater",
    "gemini": "Gemini", "workbuddy": "WorkBuddy",
    "sideloadlydaemon": "Sideloadly Daemon", "aweSun".lower(): "AweSun",
    "msedge": "Edge（后台）", "qq": "QQ", "qqnt": "QQ",
    "douyin": "抖音", "360": "360", "msedgewebview2": "Edge WebView2",
}

# 阶段用：从 vlm_client 读门槛，不复制常量
sys.path.insert(0, str(HERE))
FALLBACK_MIN_AVAIL_GIB = 6.0  # 仅 vlm_client 导入失败时的兜底，与默认门槛一致
try:
    import vlm_client  # type: ignore

    def _gate():
        return vlm_client.memory_gate()
except Exception as exc:  # pragma: no cover - 只在极端情况下走这里
    vlm_client = None

    def _gate():
        import ctypes
        from ctypes import wintypes

        class MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [
                ("dwLength", wintypes.DWORD), ("dwMemoryLoad", wintypes.DWORD),
                ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        st = MEMORYSTATUSEX()
        st.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
            avail = st.ullAvailPhys / 1024 ** 3
            return avail >= FALLBACK_MIN_AVAIL_GIB, round(avail, 2), FALLBACK_MIN_AVAIL_GIB
        return False, None, FALLBACK_MIN_AVAIL_GIB


def _psutil_or_none():
    try:
        import psutil  # type: ignore
        return psutil
    except Exception:
        return None


def _vm_info():
    ps = _psutil_or_none()
    if ps is not None:
        vm = ps.virtual_memory()
        swap = ps.swap_memory()
        return {
            "available_gib": round(vm.available / 1024 ** 3, 2),
            "total_gib": round(vm.total / 1024 ** 3, 2),
            "used_gib": round((vm.total - vm.available) / 1024 ** 3, 2),
            "percent": vm.percent,
            "swap_used_gib": round((swap.used or 0) / 1024 ** 3, 2),
            "swap_total_gib": round((swap.total or 0) / 1024 ** 3, 2),
        }
    import ctypes
    from ctypes import wintypes

    class MEMORYSTATUSEX(ctypes.Structure):
        _fields_ = [
            ("dwLength", wintypes.DWORD), ("dwMemoryLoad", wintypes.DWORD),
            ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
            ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
            ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
            ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
        ]

    st = MEMORYSTATUSEX()
    st.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
    ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st))
    return {
        "available_gib": round(st.ullAvailPhys / 1024 ** 3, 2),
        "total_gib": round(st.ullTotalPhys / 1024 ** 3, 2),
        "used_gib": round((st.ullTotalPhys - st.ullAvailPhys) / 1024 ** 3, 2),
        "percent": st.dwMemoryLoad,
    }


def _top_procs(n=10):
    ps = _psutil_or_none()
    if ps is None:
        return []
    out = []
    for p in ps.process_iter(["pid", "name", "memory_info"]):
        try:
            rss = p.info["memory_info"].rss if p.info["memory_info"] else 0
        except Exception:
            rss = 0
        if rss <= 0:
            continue
        out.append({"pid": p.info["pid"], "name": p.info["name"] or "?", "mb": int(rss / 1024 ** 2)})
    out.sort(key=lambda x: -x["mb"])
    return out[:n]


def _startup_like(procs):
    hits = []
    for p in procs:
        key = (p["name"] or "").lower()
        label = STARTUP_LIKE.get(key)
        if label:
            hits.append({"name": p["name"], "pid": p["pid"], "mb": p["mb"], "label": label})
    return hits


def collect():
    ok, avail, need = _gate()
    vm = _vm_info()
    procs = _top_procs(10)
    return {
        "gate_ok": bool(ok),
        "available_gib": None if avail is None else round(avail, 2),
        "min_available_gib": need,
        "vm": vm,
        "top": procs,
        "startup_like": _startup_like(procs),
        "e2e_script_exists": E2E.is_file(),
        "e2e_script": str(E2E),
    }


def report(info):
    gate_ok = info["gate_ok"]
    avail = info["available_gib"]
    need = info["min_available_gib"]
    tight = bool(gate_ok and avail is not None and need is not None and need <= avail < need + 1.0)
    if tight:
        verdict = "达标，可以跑（紧内存档：运行时强制单帧、-c 2048 --image-max-tokens 512）"
    elif gate_ok:
        verdict = "达标，可以跑"
    else:
        verdict = "不足，先别启动 VLM"
    print("== 本地 VLM 内存体检 ==")
    print("可用 %.2f GiB / 合计 %.2f GiB（已用 %s GiB，%s%%）| 门槛 ≥ %.1f GiB | 判定：%s"
          % (info["available_gib"] if info["available_gib"] is not None else -1,
             info["vm"].get("total_gib", -1), info["vm"].get("used_gib", "?"),
             info["vm"].get("percent", "?"), info["min_available_gib"],
             verdict))
    if info["top"]:
        print("-- 当前最占内存的进程（MB） --")
        for p in info["top"]:
            print("  %6d  %-26s pid=%s" % (p["mb"], p["name"], p["pid"]))
    if info["startup_like"]:
        print("-- 其中属常见常驻/自启应用（可考虑关闭，自己判断） --")
        for p in info["startup_like"]:
            print("  %6d  %s (%s) pid=%s" % (p["mb"], p["label"], p["name"], p["pid"]))
    if not info["gate_ok"]:
        print("-- 建议 --")
        print("  1) 关掉不需要的常驻/自启应用（如 Steam、doubao、Gemini、WorkBuddy、OneDrive、Edge 后台等）再试；")
        print("  2) 或者重启电脑后、在它们加载前立刻重跑本脚本；")
        print("  3) 本地 VLM 实测峰值 RSS 约 4.2–4.5 GiB；门槛由 vlm_client.min_available_gib() 决定"
              "（默认 6.0 GiB，可用 SENSE_VLM_MIN_AVAIL_GIB 覆盖），低于门槛不启动 llama-cli；"
              "可用内存处于 [门槛, 门槛+1.0) GiB 的紧内存档时会降档为单帧 + -c 2048 --image-max-tokens 512。")
        print("  4) 本脚本本身不起任何常驻进程；p4_e2e 会起一个临时 sidecar（<100 MB 物理），跑完即停。")
    return 0 if info["gate_ok"] else 2


def run_e2e():
    if not E2E.is_file():
        print("找不到 E2E 脚本：%s" % E2E)
        return 3
    cmd = [sys.executable, "-X", "utf8", str(E2E)]
    print("-- 运行真实 VLM E2E：%s --" % E2E)
    t0 = time.time()
    r = subprocess.run(cmd, cwd=str(ROOT))
    print("-- E2E 进程退出码 %s，耗时 %.1fs --" % (r.returncode, time.time() - t0))
    res = {}
    if E2E_RESULT.is_file():
        try:
            res = json.loads(E2E_RESULT.read_text(encoding="utf-8"))
        except Exception as exc:
            print("读结果文件失败：%s" % exc)
    ok = bool(res.get("ok"))
    dl = res.get("deep_look") if isinstance(res.get("deep_look"), dict) else {}
    print("结果：ok=%s elapsed=%ss available_gib_before=%s" % (
        ok, res.get("deep_look_elapsed_s"), res.get("available_gib_before")))
    if dl:
        for k in ("ok", "error", "code", "message"):
            if k in dl:
                print("deep_look.%s: %s" % (k, str(dl[k])[:300]))
        ans = dl.get("answer") or dl.get("text") or dl.get("content")
        if ans:
            print("deep_look 回答（节选）：%s" % str(ans)[:500])
    print("result_file: %s" % E2E_RESULT)
    return 0 if (r.returncode == 0 and ok) else 3


def main(argv=None):
    ap = argparse.ArgumentParser(description="本地 VLM 内存体检 / 预检")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--run-e2e", action="store_true", help="达标后跑 tmp/p4_e2e.py")
    ap.add_argument("--wait-until-ok", action="store_true", help="轮询直到达标（或超时）")
    ap.add_argument("--max-wait", type=float, default=600.0, help="等待上限秒（默认 600）")
    ap.add_argument("--interval", type=float, default=5.0)
    args = ap.parse_args(argv)
    deadline = time.time() + max(0.0, args.max_wait)
    while True:
        info = collect()
        if args.json:
            print(json.dumps(info, ensure_ascii=False, indent=2))
        else:
            report(info)
        if info["gate_ok"] or not args.wait_until_ok or time.time() >= deadline:
            break
        print("……未达标，%.0fs 后再查" % args.interval)
        time.sleep(args.interval)
    if not info["gate_ok"]:
        return 2
    if args.run_e2e:
        return run_e2e()
    return 0


if __name__ == "__main__":
    sys.exit(main())
