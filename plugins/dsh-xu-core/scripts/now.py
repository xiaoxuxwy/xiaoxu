# -*- coding: utf-8 -*-
r"""now — 唯一的“现在几点”来源

为什么要有它：防止模型主观推算时间产生偏差，立下「取，不推」的规范。
这个脚本把“取”固定成一个入口：任何脚本、笔记、日志的时间戳一律从这里来。

用法：
  python -X utf8 scripts\now.py              # 2026-11-16 01:55:03 +0800
  python -X utf8 scripts\now.py --date       # 2026-11-16
  python -X utf8 scripts\now.py --time       # 01:55
  python -X utf8 scripts\now.py --json       # {"iso": "...", "date": "...", "time": "...", "tz": "+0800", "epoch": ...}
  python -X utf8 scripts\now.py --check FILE # 用文件 mtime 和现在比，报“未来文件/过旧文件”
"""
import json
import os
import sys
import time
from datetime import datetime

# Windows GBK 终端/管道下直接运行（无 -X utf8 / PYTHONUTF8）也不因 Emoji 抛 UnicodeEncodeError。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def tz_offset(dt):
    off = dt.utcoffset()
    if off is None:
        return "+0000"
    total = int(off.total_seconds())
    sign = "+" if total >= 0 else "-"
    total = abs(total)
    return "%s%02d%02d" % (sign, total // 3600, (total % 3600) // 60)


def payload():
    now = datetime.now().astimezone()
    return {
        "iso": now.strftime("%Y-%m-%d %H:%M:%S"),
        "date": now.strftime("%Y-%m-%d"),
        "time": now.strftime("%H:%M"),
        "tz": tz_offset(now),
        "weekday": "一二三四五六日"[now.weekday()],
        "epoch": int(time.time()),
    }


def check_file(path):
    p = payload()
    if not os.path.exists(path):
        print("文件不存在：%s" % path)
        return 2
    mt = datetime.fromtimestamp(os.path.getmtime(path)).astimezone()
    delta = (datetime.now().astimezone() - mt).total_seconds()
    print("现在      %s %s" % (p["iso"], p["tz"]))
    print("文件 mtime %s" % mt.strftime("%Y-%m-%d %H:%M:%S"))
    print("相差      %.1f 秒（%.1f 分钟）" % (delta, delta / 60))
    if delta < -300:
        print("⚠️ 这个文件的时间在“未来”——时钟漂移或时间写错了")
        return 1
    return 0


def main():
    args = sys.argv[1:]
    p = payload()
    if "--json" in args:
        print(json.dumps(p, ensure_ascii=False))
    elif "--date" in args:
        print(p["date"])
    elif "--time" in args:
        print(p["time"])
    elif "--check" in args:
        i = args.index("--check")
        if i + 1 >= len(args):
            print("用法：--check <文件路径>")
            return 2
        return check_file(args[i + 1])
    else:
        print("%s %s" % (p["iso"], p["tz"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
