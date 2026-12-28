# -*- coding: utf-8 -*-
r"""health_check — 自动化的体检（2026-11-16 加）

为什么要有：自动化最怕的不是坏，是**坏了不报错**。
今晚就遇到一次：情节捕获停了 4 小时，界面一切正常，只是不记事。

查七样（都能自动查，不需要问人）：
  1 快照        memory\snapshots 里最新一份多久了（应 ≤2 小时）
  2 备份        backup 里最新 zip 多大、是不是今天
  3 镜像目录    可选环境变量 XU_MIRROR_DIR 指向的镜像目录
  4 情节写入    episodes.jsonl 多久没变了（>12 小时 = 捕获可能停了）
  5 检索索引    search.html 是否比最新 wiki 页旧
  6 服务告警    memory\logs\service-warn.log 有没有新条目
  7 磁盘        备份目录大小 + 剩余空间

用法：
  python -X utf8 scripts\health_check.py            # 全量，打印报告
  python -X utf8 scripts\health_check.py --quick    # 一行摘要（给 startup 用）
退出码：0 全好 / 1 有提醒 / 2 有严重项
"""
import glob
import io
import json
import os
import re
import shutil
import sys
import time

# Windows GBK 终端/管道下直接运行（无 -X utf8 / PYTHONUTF8）也不因 Emoji 抛 UnicodeEncodeError。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def _default_root():
    v = os.environ.get("XU_CORE_HOME", "").strip()
    if v:
        return v
    dh = os.environ.get("DSH_HOME", "").strip() or os.path.join(os.path.expanduser("~"), ".dsh")
    # 2026-12-28 修：与 lib/shared/paths.js defaultWorkspaceRoot() 同规则——若
    # $DSH_HOME/cerebrum/config.json 的 dataDir 指向 <root>/memory/cerebrum/<store>，
    # 回推 <root>。没有这一步时面板查的是空的 xu-core-workspace（全绿假象）。
    try:
        cfg = os.path.join(dh, "cerebrum", "config.json")
        if os.path.isfile(cfg):
            with io.open(cfg, encoding="utf-8") as fh:
                j = json.load(fh)
            raw = (j.get("dataDir") or "").strip() if isinstance(j, dict) else ""
            if raw:
                _p = os.path.abspath(raw)
                m = re.match(r"^(.*)[\\/]memory[\\/]cerebrum[\\/][^\\/]+[\\/]?$", _p, re.I)
                if m and m.group(1):
                    cand = os.path.abspath(m.group(1))
                    if os.path.isdir(cand):
                        return cand
    except Exception:
        pass
    return os.path.join(dh, "xu-core-workspace")


ROOT = _default_root()
SCRIPTS = os.path.dirname(os.path.abspath(__file__))
USER = os.path.expanduser("~")
DSH_HOME = os.environ.get("DSH_HOME", "").strip() or os.path.join(USER, ".dsh")
MIRROR_DIR = os.environ.get("XU_MIRROR_DIR", "").strip()

GREEN, YELLOW, RED, END = "\033[92m", "\033[93m", "\033[91m", "\033[0m"
if os.name == "nt":
    os.system("")

HOUR = 3600
DAY = 24 * HOUR


def age(path):
    try:
        return time.time() - os.path.getmtime(path)
    except OSError:
        return None


def newest(pattern):
    files = glob.glob(pattern, recursive=True)
    if not files:
        return None
    return max(files, key=os.path.getmtime)


def _store_state():
    """显式 XU 根下的 store 解析（与 cerebrum/config.js 同规则）；未设 XU_CORE_HOME 返回 None。

    XU_CORE_HOME / XU_CORE_STORE 都先 strip（与 ROOT 的 _default_root 一致）。
    多 store 且未指定 XU_CORE_STORE 时 conflict=True（不得静默当成空库）。
    """
    xu = (os.environ.get("XU_CORE_HOME") or "").strip()
    if not xu:
        return None
    base = os.path.join(xu, "memory", "cerebrum")
    store = (os.environ.get("XU_CORE_STORE") or "").strip()
    names = []
    if not store:
        try:
            names = sorted(d for d in os.listdir(base) if os.path.isfile(os.path.join(base, d, "episodes.jsonl")))
        except Exception:
            names = []
    return {
        "base": base,
        "store": store if store else (names[0] if len(names) == 1 else ""),
        "names": names,
        "conflict": (not store and len(names) > 1),
    }


def eps_glob():
    """episodes.jsonl 在哪：读 $DSH_HOME/cerebrum/config.json 的 dataDir。

    XU_CORE_HOME 显式时**只认 XU 根**——
    <XU>/memory/cerebrum/<XU_CORE_STORE 或唯一含 episodes.jsonl 的目录>/episodes.jsonl；
    根下找不到就返回 <XU>/memory/cerebrum/_missing-key/episodes.jsonl（不存在），
    绝不回退去读 DSH_HOME/cerebrum/config.json。不设 XU 时保留原逻辑。
    """
    # Phase 1b: when XU_CORE_HOME is explicit, the store lives under ROOT (same rule as cerebrum/config.js).
    st = _store_state()
    if st is not None:
        base = st["base"]
        if st["store"]:
            return os.path.join(base, st["store"], "episodes.jsonl")
        # Phase 2.5: explicit XU_CORE_HOME with no recognizable store (or multiple stores → conflict)
        # → never look at DSH_HOME config.json.
        return os.path.join(base, "_missing-key", "episodes.jsonl")
    cfg = os.path.join(DSH_HOME, "cerebrum", "config.json")
    try:
        with io.open(cfg, encoding="utf-8-sig") as f:
            dd = json.load(f).get("dataDir") or ""
        if dd:
            return os.path.join(dd, "episodes.jsonl")
    except Exception:
        pass
    # 2026-11-28 修自递归：原来这里是 return eps_glob() —— 钥匙一丢就无限递归，
    # RecursionError 把整份体检（12 项）拖死，而 startup 每开工都调它。
    # 返回一个必然不存在的路径，让 newest() 找不到 → 体检如实报红。
    return os.path.join(DSH_HOME, "cerebrum", "_missing-key", "episodes.jsonl")


def human(sec):
    if sec is None:
        return "无"
    if sec < HOUR:
        return "%d 分钟前" % max(1, sec // 60)
    if sec < DAY:
        return "%.1f 小时前" % (sec / HOUR)
    return "%.1f 天前" % (sec / DAY)


def check():
    rows = []  # (level, name, detail)  level: ok|warn|bad

    # 1 快照
    snap = newest(os.path.join(ROOT, "memory", "snapshots", "**", "*.zip"))
    if not snap:
        # Phase 2: only real snapshot zips; snapshot.log / other files must not count as a fresh snapshot.
        snap = newest(os.path.join(ROOT, "memory", "snapshots", "snapshot-*.zip"))
    a = age(snap) if snap else None
    if a is None:
        rows.append(("ok", "每小时快照", "尚未初始化（暂无快照文件，按需开启 hoursnap 或运行 snapshot_memory.py）"))
    elif a > 3 * HOUR:
        # 2026-11-16 修：电脑/会话闲着的时候快照本来就不跑，不算故障。
        # 判据：如果最新快照之后，工作区里几乎没有东西被改动过，那就是“闲着”，不是“坏了”。
        _newest_ws = newest(os.path.join(ROOT, "memory", "wiki", "**", "*.md"))
        _ws_a = age(_newest_ws) if _newest_ws else None
        _ws_eps = newest(eps_glob())
        _eps_a = age(_ws_eps) if _ws_eps else None
        _idle = min([x for x in (_ws_a, _eps_a) if x is not None], default=None)
        if _idle is not None and _idle >= a - 0.5 * HOUR:
            rows.append(("ok", "每小时快照", "最新一份 %s（此后没有写入，属于闲着不是故障）" % human(a)))
        else:
            rows.append(("warn", "每小时快照", "最新一份 %s（应该 ≤2 小时）" % human(a)))
    else:
        rows.append(("ok", "每小时快照", "最新一份 %s" % human(a)))

    # 2 备份
    bz = newest(os.path.join(ROOT, "backup", "dsh-backup-*.zip"))
    a = age(bz) if bz else None
    if a is None:
        rows.append(("ok", "本地备份", "尚未初始化（暂无 dsh-backup-*.zip，可选未配置）"))
    else:
        mb = os.path.getsize(bz) / 1024 / 1024
        lvl = "ok" if a < 2 * DAY else "warn"
        rows.append((lvl, "本地备份", "%s（%.1f MB，%s）" % (os.path.basename(bz), mb, human(a))))

    # 3 镜像目录（仅在设置环境变量 XU_MIRROR_DIR 时检查）
    if not MIRROR_DIR:
        rows.append(("ok", "镜像目录", "未配置镜像盘(XU_MIRROR_DIR)，已跳过"))
    else:
        ez = newest(os.path.join(MIRROR_DIR, "*.zip")) if os.path.isdir(MIRROR_DIR) else None
        a = age(ez) if ez else None
        d_newest = newest(os.path.join(ROOT, "backup", "dsh-backup-*.zip"))
        lag_h = None
        if ez and d_newest:
            lag_h = (os.path.getmtime(d_newest) - os.path.getmtime(ez)) / 3600
        if a is None:
            rows.append(("warn", "镜像目录", "未找到 *.zip（XU_MIRROR_DIR=%s）" % MIRROR_DIR))
        elif lag_h is not None and lag_h > 6:
            rows.append(("warn", "镜像目录", "比本地备份落后 %.1f 小时（需要手动同步一次）" % lag_h))
        elif a > 2 * DAY:
            rows.append(("warn", "镜像目录", "最新一份 %s" % human(a)))
        else:
            rows.append(("ok", "镜像目录", "%s（%s）" % (os.path.basename(ez), human(a))))

    # 4 情节写入（2026-11-16 加强：不只看多久没写，还要看“期间有没有在聊”）
    eps = newest(eps_glob())
    a = age(eps) if eps else None
    st = _store_state()
    if st is not None and st["conflict"]:
        rows.append(("bad", "情节写入",
                     "多 store 冲突：%s 下 %d 个 store 都含 episodes.jsonl（%s）——请设 XU_CORE_STORE 指定一个"
                     % (st["base"], len(st["names"]), "、".join(st["names"]))))
    elif a is None:
        rows.append(("ok", "情节写入", "尚未初始化（暂无 episodes.jsonl）"))
    elif os.path.getsize(eps) == 0:
        rows.append(("ok", "情节写入", "尚未初始化（episodes.jsonl 为 0 字节，首次对话后写入）"))
    else:
        # 最近一次会话活动（宿主的 session 文件）
        sess = newest(os.path.join(DSH_HOME, "sessions", "**", "session.v4.jsonl.zstd"))
        s_age = age(sess) if sess else None
        # 2026-11-17：用 turn-v.log 当“捕获活着”的直接证据（每轮写，不用等段落结算）
        tv = os.path.join(ROOT, "memory", "logs", "turn-v.log")
        tv_age = age(tv) if os.path.exists(tv) else None
        gap = None if s_age is None else a - s_age
        if a > 12 * HOUR:
            rows.append(("bad", "情节写入", "%.1f 小时没更新——捕获可能停了" % (a / HOUR)))
        elif tv_age is not None and tv_age < 15 * 60 and a > HOUR:
            # 每轮日志在动 → 捕获活着，只是还没到段落边界（刚睡醒/刚开工时最常见）
            rows.append(("ok", "情节写入",
                         "最后情节 %s，但逐轮日志 %.0f 分钟前还在写——捕获活着，等段落结算" % (human(a), tv_age / 60)))
        elif gap is not None and gap > 3 * HOUR:
            rows.append(("bad", "情节写入",
                         "对话在跑但情节 %.1f 小时没写（差 %.1f 小时）——捕获可能停了" % (a / HOUR, gap / HOUR)))
        else:
            extra = "" if gap is None else "（比最近会话活动旧 %.1f 小时）" % (gap / HOUR)
            rows.append(("ok", "情节写入", "最后写入 %s%s" % (human(a), extra)))

    # 4b 定时备份的日志（deferred / fail 要能看见）
    blog = os.path.join(ROOT, "memory", "logs", "backup.log")
    if os.path.exists(blog):
        try:
            last = open(blog, encoding="utf-8").read().strip().split("\n")[-1]
        except Exception:
            last = ""
        if "fail" in last or "deferred" in last or "wait" in last:
            rows.append(("warn", "定时备份", last[:70]))
        else:
            rows.append(("ok", "定时备份", last[:70]))
    else:
        rows.append(("ok", "定时备份", "还没有定时日志（排程未启用或没跑过）"))

    # 4c 时钟：文件时间不能跑到“未来”，系统时间要和文件对得上
    try:
        import importlib.util as _iu
        _spec = _iu.spec_from_file_location("nowmod", os.path.join(SCRIPTS, "now.py"))
        _now = _iu.module_from_spec(_spec); _spec.loader.exec_module(_now)
        _p = _now.payload()
        # 拿最近写入的一批文件，看有没有“未来文件”
        _recent = []
        for _pat in [os.path.join(ROOT, "memory", "wiki", "**", "*.md"),
                     os.path.join(ROOT, "diary", "**", "*.md"),
                     eps_glob()]:
            for _f in glob.glob(_pat, recursive=True):
                try:
                    _recent.append((_f, os.path.getmtime(_f)))
                except OSError:
                    pass
        _future = [f for f, m in _recent if m > time.time() + 300]
        if _future:
            rows.append(("bad", "时钟", "%d 个文件的时间在未来（例：%s）" % (len(_future), os.path.basename(_future[0]))))
        else:
            rows.append(("ok", "时钟", "%s %s，文件时间一致" % (_p["iso"], _p["tz"])))
    except Exception as _e:
        rows.append(("warn", "时钟", "检查失败：%s" % _e))

    # 5 检索索引
    idx = os.path.join(ROOT, "memory", "search.html")
    wiki_newest = newest(os.path.join(ROOT, "memory", "wiki", "**", "*.md"))
    if not os.path.exists(idx):
        rows.append(("ok", "检索索引", "可选未配置（尚未生成 search.html）"))
    elif wiki_newest and os.path.getmtime(wiki_newest) > os.path.getmtime(idx):
        rows.append(("warn", "检索索引", "比 %s 旧，需要重建" % os.path.basename(wiki_newest)))
    else:
        rows.append(("ok", "检索索引", "是最新的"))

    # 6 服务告警
    warn = os.path.join(ROOT, "memory", "logs", "service-warn.log")
    if os.path.exists(warn):
        a = age(warn)
        size = os.path.getsize(warn)
        lvl = "warn" if a and a < 3 * DAY else "ok"
        rows.append((lvl, "服务告警", "有记录（%d 字节，最后一次 %s）" % (size, human(a))))
    else:
        rows.append(("ok", "服务告警", "没有告警记录"))

    # 7 磁盘
    try:
        total, used, free = shutil.disk_usage(os.path.splitdrive(ROOT)[0] + "\\")
        free_gb = free / 1024 ** 3
        lvl = "warn" if free_gb < 5 else "ok"
        rows.append((lvl, "磁盘", "%.0f GB 可用" % free_gb))
    except Exception as e:  # noqa
        rows.append(("warn", "磁盘", "读不到：%s" % e))

    # 8 延后清单逾期（2026-11-25 加）
    # 为什么：说「延后」必须有人催，否则等于没说。睡眠会整理，这里给数。
    # 2026-12-20 D07：口径统一到 tools\deferred.py 的 parse_plan（一处解析，不各写一份）：
    # 相对说法/月-日简写能解析；解析不了又不像条件句的不再静默豁免（回退按加入日期算）。
    try:
        import datetime
        _tdir = SCRIPTS
        if _tdir not in sys.path:
            sys.path.insert(0, _tdir)
        import deferred as _deferred
        pending = os.path.join(ROOT, "memory", "pending", "deferred.md")
        if not os.path.isfile(pending):
            rows.append(("ok", "延后清单", "还没有条目"))
        else:
            today = datetime.date.today()
            items = _deferred.load_items()
            total = len(items)
            overdue = []
            n_cond = 0
            for _idx, created, what, why, when in items:
                kind, _target = _deferred.parse_plan(when, created, today=today)
                if kind == "conditional":
                    n_cond += 1
                days_old = _deferred.overdue_days(created, when, today=today)
                if days_old is not None and days_old >= 3:
                    overdue.append((days_old, what))
            if not total:
                rows.append(("ok", "延后清单", "没有未完成条目"))
            elif overdue:
                worst = max(overdue)
                cond_note = ("；另 %d 条条件型不计" % n_cond) if n_cond else ""
                rows.append(("warn", "延后清单",
                             "%d 条未完成、%d 条逾期≥3天（最久 %d 天：%s%s）"
                             % (total, len(overdue), worst[0], worst[1][:40], cond_note)))
            else:
                rows.append(("ok", "延后清单", "%d 条未完成，都没有逾期" % total))
    except Exception as e:  # noqa
        rows.append(("warn", "延后清单", "读不了：%s" % e))

    # 8b 冲突候选（2026-12-10 加）：收工对账的 conflict 候选，人工判，挂着就提醒。
    try:
        _p, _d = set(), set()
        _fl = os.path.join(ROOT, "memory", "logs", "failure-candidates.jsonl")
        if os.path.isfile(_fl):
            for _ln in open(_fl, encoding="utf-8", errors="ignore"):
                _ln = _ln.strip()
                if not _ln:
                    continue
                try:
                    _r = json.loads(_ln)
                except Exception:
                    continue
                if _r.get("kind") == "conflict":
                    _p.add(_r.get("key"))
                elif _r.get("kind") == "conflict-resolved":
                    _d.add(_r.get("key"))
        _left = _p - _d
        rows.append(("warn" if _left else "ok", "冲突候选",
                     ("%d 条待处理（人工判）" % len(_left)) if _left else "没有待处理"))
    except Exception as e:  # noqa
        rows.append(("warn", "冲突候选", "检查失败：%s" % e))

    # 8c 定时任务健康
    # 只读 storage：tables.tasks 每条有 status(顶层) / record.title / record.kind。
    try:
        _sch = os.path.join(DSH_HOME, "storages", "schedule.json")
        if not os.path.isfile(_sch):
            rows.append(("ok", "定时任务", "尚未初始化（未找到 schedule.json）"))
        else:
            _sj = json.load(io.open(_sch, encoding="utf-8-sig"))
            _tasks = ((_sj.get("tables") or {}).get("tasks") or {})
            _active = []
            for _k, _v in _tasks.items():
                if not isinstance(_v, dict):
                    continue
                if str(_v.get("status") or "").lower() == "active":
                    _rec = _v.get("record") or {}
                    _active.append(str(_rec.get("title") or _k))
            if not _active:
                rows.append(("ok", "定时任务", "暂无活跃定时任务（共 %d 条，可选未配置）" % len(_tasks)))
            else:
                rows.append(("ok", "定时任务", "%d 条活跃定时任务" % len(_active)))
    except Exception as e:  # noqa
        rows.append(("warn", "定时任务", "读不了 schedule.json（%s）" % str(e)[:40]))

    # 9 文档引用失效
    try:
        import re
        _ext = r"\.(?:py|mjs|cmd|ps1)"
        # scripts\ 前面若还是路径分隔符（memory\scripts\...、XiaohongshuSkills\scripts\...、
        # GATE/scripts/...），那是子目录里的脚本，不是根级/包内 scripts，别误报成缺失引用。
        pat = re.compile(
            r"(?<![\w\\/])tools[\\/]([A-Za-z0-9_\-\.]+" + _ext + r")"
            r"|(?<![\w\-\\/])scripts[\\/]([A-Za-z0-9_\-\.]+" + _ext + r")"
        )
        docs = [os.path.join(ROOT, "AGENTS.md"), os.path.join(ROOT, "README-FIRST.md")]
        wiki_dir = os.path.join(ROOT, "memory", "wiki")
        for dirpath, _dirnames, filenames in os.walk(wiki_dir):
            for fn in filenames:
                if fn.endswith(".md"):
                    docs.append(os.path.join(dirpath, fn))
        missing = {}
        scanned = 0
        refs = set()
        miss_words = ("不存在", "没有", "缺失", "跑不通", "已改", "早就", "疑似")
        for doc in docs:
            if not os.path.isfile(doc):
                continue
            scanned += 1
            try:
                with open(doc, encoding="utf-8", errors="ignore") as f:
                    text = f.read()
            except OSError:
                continue
            for line in text.splitlines():
                for seg in re.split(r"[。；;！？!?]", line):
                    if any(w in seg for w in miss_words):
                        continue
                    for m in pat.finditer(seg):
                        name = m.group(1) or m.group(2)
                        if "xxx" in name.lower():
                            continue
                        refs.add(name)
                        if not (os.path.isfile(os.path.join(ROOT, "tools", name))
                                or os.path.isfile(os.path.join(SCRIPTS, name))):
                            missing.setdefault(name, []).append(os.path.relpath(doc, ROOT))
        if scanned == 0:
            rows.append(("ok", "文档引用", "尚未初始化（暂无文档可扫）"))
        elif not missing:
            rows.append(("ok", "文档引用",
                         "扫了 %d 个文档，引用的 %d 个不同脚本都能找到（tools\\ 或 SCRIPTS）" % (scanned, len(refs))))
        else:
            sample = "、".join(sorted(missing)[:3])
            rows.append(("warn", "文档引用",
                         "%d 个引用指向不存在的脚本（如 %s）" % (len(missing), sample)))
    except Exception as e:  # noqa
        rows.append(("warn", "文档引用", "查不了：%s" % e))

    # 10 凭据文件（只检查 $DSH_HOME/.credentials.yaml 及可选 XU_EXTRA_CREDENTIALS）
    try:
        import zipfile
        cred_dir = DSH_HOME
        extra_raw = os.environ.get("XU_EXTRA_CREDENTIALS", "").strip()
        extra = [x.strip() for x in extra_raw.split(",") if x.strip()] if extra_raw else []
        need = [".credentials.yaml"] + [x for x in extra if x != ".credentials.yaml"]
        miss = [n for n in need if not os.path.isfile(os.path.join(cred_dir, n))]
        if miss == [".credentials.yaml"] and not extra:
            rows.append(("ok", "凭据文件", "尚未初始化（未找到 .credentials.yaml，首次运行或未登录属正常）"))
        elif miss:
            rows.append(("warn", "凭据文件", "缺 %d 个：%s" % (len(miss), "、".join(miss))))
        else:
            zip_names = {".credentials.yaml": "credentials.yaml"}
            bz_cred = newest(os.path.join(ROOT, "backup", "dsh-backup-*.zip"))
            if not bz_cred:
                rows.append(("ok", "凭据文件", "%d 个都在（暂无本地备份 zip 可验）" % len(need)))
            else:
                try:
                    with zipfile.ZipFile(bz_cred) as _zf:
                        _names = set(_zf.namelist())
                    _miss_zip = [n for n in need if zip_names.get(n, n) not in _names]
                    if _miss_zip:
                        rows.append(("warn", "凭据文件",
                                     "%d 个都在，但最新包 %s 里缺 %d 个：%s"
                                     % (len(need), os.path.basename(bz_cred), len(_miss_zip), "、".join(_miss_zip))))
                    else:
                        rows.append(("ok", "凭据文件",
                                     "%d 个都在，最新备份 %s 的包内也都有（已核 namelist）"
                                     % (len(need), os.path.basename(bz_cred))))
                except Exception as _e:
                    rows.append(("warn", "凭据文件",
                                 "%d 个都在，但读不了最新备份包验证是否进备份（%s）" % (len(need), str(_e)[:40])))
    except Exception as e:  # noqa
        rows.append(("warn", "凭据文件", "查不了：%s" % e))

    # ---- 自由模式流程体检（2026-12-01 加）----
    # 为什么加：今天定的「开工查残留 / 收工第 0 步停 / 换会话先退租」全在文档里，
    # 只靠我记性执行。实测过一次代价：闹钟到点会自己造会话跑一轮（120→121，53 KB）。
    # 这里只查三件能机器判的，判不了的不装。
    try:
        fpath = os.path.join(ROOT, "memory", "inner", "free-mode.json")
        if os.path.exists(fpath):
            try:
                st = json.load(io.open(fpath, encoding="utf-8"))
            except Exception as e:
                rows.append(("bad", "自由模式", "状态文件读不了（%s）——注入会静默失效，删掉重来" % str(e)[:40]))
            else:
                # 2026-12-20：v2 写 expiresAt（ISO）；兼容旧 v1 的 expires（毫秒数字/IPC 串）
                exp_raw = st.get("expiresAt") if st.get("expiresAt") is not None else st.get("expires")
                exp = str(exp_raw or "")
                over = False
                try:
                    from datetime import datetime as _dt
                    if isinstance(exp_raw, (int, float)) or (exp.isdigit() and len(exp) >= 12):
                        t = _dt.fromtimestamp(float(exp_raw) / 1000.0).astimezone()
                    else:
                        t = _dt.fromisoformat(exp.replace("Z", "+00:00"))
                    over = t < _dt.now(t.astimezone().tzinfo)
                except Exception:
                    pass
                if over:
                    rows.append(("warn", "自由模式",
                                 "文件还在但**已过期**（%s）——上次没停干净，跑 free_mode stop" % exp[:16]))
                else:
                    rows.append(("warn", "自由模式",
                                 "**正开着**：第 %s 环（到 %s）——收工/换会话前先停" % (
                                     st.get("round", "?"), exp[:16])))
        else:
            rows.append(("ok", "自由模式", "没在跑（无残留）"))
    except Exception as e:
        rows.append(("warn", "自由模式", "查不了（%s）" % str(e)[:60]))

    # 流程文档一致性（可选工作流，仅在用户自行配置相关文档时校验）
    try:
        _agp = os.path.join(ROOT, "AGENTS.md")
        _has_ag = os.path.isfile(_agp)
        if not _has_ag:
            rows.append(("ok", "流程文档", "可选未配置（未检测到 AGENTS.md，已跳过）"))
        else:
            ag = io.open(_agp, encoding="utf-8").read()
            if "RULES.md" in ag or "AI-GUIDE.md" in ag or len(ag.strip()) > 0:
                rows.append(("ok", "流程文档", "已检测到 AGENTS.md（%d 字符）" % len(ag)))
            else:
                rows.append(("warn", "流程文档", "AGENTS.md 为空"))
    except Exception as e:
        rows.append(("warn", "流程文档", "查不了（%s）" % str(e)[:60]))

    # 情绪观测管线：turn-v.log 最新一行还是 15 列吗
    try:
        tv = os.path.join(ROOT, "memory", "logs", "turn-v.log")
        if not os.path.exists(tv):
            rows.append(("ok", "情绪观测", "尚未初始化（暂无 turn-v.log）"))
        else:
            with io.open(tv, encoding="utf-8") as f:
                lines = [ln.rstrip("\n") for ln in f if ln.strip()]
            last = lines[-1] if lines else ""
            cols = (last.count("\t") + 1) if last else 0
            if cols == 0:
                rows.append(("ok", "情绪观测", "尚未写入记录（turn-v.log 为空）"))
            elif cols < 15:
                rows.append(("warn", "情绪观测", "最新一行只有 %d 列（应为 15）——六调质/探索列可能断了" % cols))
            else:
                rows.append(("ok", "情绪观测", "turn-v.log 最新一行 %d 列（六调质 + 探索都在）" % cols))
    except Exception as e:
        rows.append(("warn", "情绪观测", "查不了（%s）" % str(e)[:60]))

    # 长期目标（可选）
    try:
        lt = os.path.join(ROOT, "memory", "wiki", "pages", "longterm.md")
        if not os.path.exists(lt):
            rows.append(("ok", "长期目标", "可选未配置（暂无 longterm.md）"))
        else:
            a2 = age(lt)
            if a2 is None:
                rows.append(("warn", "长期目标", "读不到长期目标页的时间"))
            elif a2 > 30 * DAY:
                rows.append(("warn", "长期目标", "已经 %.0f 天没回看了（长期目标页较久未更新）" % (a2 / DAY)))
            else:
                rows.append(("ok", "长期目标", "%.0f 天前回看过" % (a2 / DAY)))
    except Exception as e:
        rows.append(("warn", "长期目标", "查不了（%s）" % str(e)[:60]))

    # 换会话会丢的那一行：文件在、但交接单没写指针
    try:
        fpath = os.path.join(ROOT, "memory", "inner", "free-mode.json")
        hv = os.path.join(ROOT, "memory", "wiki", "pages", "handover.md")
        if os.path.exists(fpath) and os.path.exists(hv):
            h = io.open(hv, encoding="utf-8").read()
            if "自由模式" not in h:
                rows.append(("warn", "交接单指针",
                             "自由模式开着，但交接单没写那一行——换会话后可能不知道有这回事"))
    except Exception:
        pass

    # 僵尸规则（播放 ≤5 次 且 30 天未使用）
    try:
        from collections import Counter
        rp = os.path.join(ROOT, "memory", "logs", "rule-play.jsonl")
        if not os.path.isfile(rp):
            rows.append(("ok", "僵尸规则", "尚未初始化（暂无 rule-play.jsonl）"))
        else:
            plays = Counter()
            for ln in io.open(rp, encoding="utf-8", errors="ignore"):
                try:
                    r = json.loads(ln)
                except Exception:
                    continue
                for it in (r.get("rules") or []):
                    plays[it.get("id")] += 1
            skp = os.path.join(os.path.dirname(eps_glob()), "skills.json")
            try:
                sk = json.load(io.open(skp, encoding="utf-8"))
            except Exception:
                sk = []
            now_ms = int(time.time() * 1000)
            DAY_MS = 86400000
            zombies = []
            for s in (sk if isinstance(sk, list) else []):
                sid = s.get("id")
                n = plays.get(sid, 0)
                if n > 5:
                    continue
                raw = s.get("lastUsedAt") or s.get("at") or 0
                try:
                    last = int(raw)
                except Exception:
                    last = 0
                if last and (now_ms - last) >= 30 * DAY_MS:
                    zombies.append("%s(播%d次)" % (sid, n))
            if zombies:
                rows.append(("warn", "僵尸规则", "%d 条播了≤5次且30天未使用：%s" % (len(zombies), "、".join(zombies[:3]))))
            else:
                rows.append(("ok", "僵尸规则", "没有「播了≤5次且30天未使用」的规则"))
    except Exception as e:
        rows.append(("warn", "僵尸规则", "查不了（%s）" % str(e)[:40]))

    # 检索闸门（可选）
    try:
        evp = os.path.join(ROOT, "memory", "logs", "eval-snapshot.json")
        if not os.path.isfile(evp):
            rows.append(("ok", "检索闸门", "可选未配置（暂无 eval-snapshot.json）"))
        else:
            snap = json.load(io.open(evp, encoding="utf-8"))
            at = str(snap.get("at") or "")
            today = time.strftime("%Y-%m-%d")
            if not at.startswith(today):
                rows.append(("warn", "检索闸门", "今天没跑（最近 %s）" % (at[:16] or "无记录")))
            else:
                bad = len(snap.get("becameWrong") or [])
                rows.append(("ok" if bad == 0 else "warn", "检索闸门", "今天跑过：从对变错 %d 道" % bad))
    except Exception as e:
        rows.append(("warn", "检索闸门", "读不了快照（%s）" % str(e)[:40]))

    # 收工检查状态（可选）
    try:
        sp = os.path.join(ROOT, "memory", "state", "sleep-latest.json")
        if not os.path.isfile(sp):
            rows.append(("ok", "收工检查", "可选未配置（尚未运行收工检查）"))
        else:
            sj = json.load(io.open(sp, encoding="utf-8"))
            warns = list(sj.get("closeoutWarnings") or [])
            checked = str(sj.get("closeoutCheckedAt") or "")
            if not checked:
                rows.append(("ok", "收工检查", "尚未运行收工检查"))
            elif warns:
                rows.append(("warn", "收工检查",
                             "上次收工缺 %d 项：%s" % (len(warns), "；".join(str(w)[:50] for w in warns[:4]))))
            else:
                rows.append(("ok", "收工检查", "上次收工全过（%s）" % checked))
    except Exception as e:
        rows.append(("warn", "收工检查", "读不了 state（%s）" % str(e)[:40]))

    # ── 心智账本（RPE 准不准 + 好奇活不活跃）────────────
    try:
        import subprocess as _sp
        _r = _sp.run([sys.executable, "-X", "utf8", os.path.join(SCRIPTS, "mind.py"), "report", "--days", "7"],
                     capture_output=True, text=True, encoding="utf-8", timeout=30)
        if _r.returncode != 0:
            raise RuntimeError("mind.py report rc=%s: %s" % (_r.returncode, (_r.stderr or "")[:160]))
        _out = _r.stdout or ""
        # RPE：偏差均值
        _dev = None
        _n_settle = 0
        for _l in _out.splitlines():
            if "预期偏差均值" in _l:
                try:
                    _dev = float(_l.split("均值")[1].split()[0])
                except Exception:
                    pass
            if "结算" in _l and "条" in _l:
                try:
                    _n_settle = int(_l.split("结算")[1].strip().split()[0])
                except Exception:
                    pass
        if _dev is None:
            rows.append(("ok", "RPE 准确度", "近 7 天还没结算过（刚起步，正常）"))
        elif _dev <= 2:
            rows.append(("ok", "RPE 准确度", "近 7 天偏差 %.2f 分（<2 算准，%d 条）" % (_dev, _n_settle)))
        elif _dev <= 3:
            rows.append(("warn", "RPE 准确度", "近 7 天偏差 %.2f 分（偏大，%d 条）——预期该更保守" % (_dev, _n_settle)))
        else:
            rows.append(("warn", "RPE 准确度", "近 7 天偏差 %.2f 分（很不准，%d 条）——建议复查预期偏差" % (_dev, _n_settle)))
        # 好奇：消化率
        _cu = _fo = 0
        for _l in _out.splitlines():
            if "记了" in _l and "found" in _l:
                try:
                    _cu = int(_l.split("记了")[1].strip().split()[0])
                    _fo = int(_l.split("found）")[1].strip().split()[0])
                except Exception:
                    pass
        if _cu == 0:
            rows.append(("ok", "好奇活跃度", "近 7 天暂无记录"))
        else:
            rows.append(("ok" if _fo > 0 else "warn", "好奇活跃度",
                         "记 %d 条 / 查到 %d 条" % (_cu, _fo)))
    except Exception as e:
        rows.append(("warn", "心智账本", "跑不了（%s）" % str(e)[:40]))


    return rows


def quick_line(rows):
    bad = [r for r in rows if r[0] == "bad"]
    warn = [r for r in rows if r[0] == "warn"]
    if bad:
        return "⚠️ 体检：%d 项严重（%s）" % (len(bad), "、".join(r[1] for r in bad))
    if warn:
        return "体检：%d 项提醒（%s）" % (len(warn), "、".join(r[1] for r in warn))
    return "体检：全绿"


def main():
    quick = "--quick" in sys.argv
    as_json = "--json" in sys.argv
    rows = check()
    if as_json:
        # 给插件/仪表盘读的结构化输出（2026-11-26 加）
        print(json.dumps(
            [{"level": lvl, "name": name, "detail": detail} for lvl, name, detail in rows],
            ensure_ascii=False,
        ))
        return 0
    if quick:
        print(quick_line(rows))
        return 0

    print("=" * 58)
    print(" 自动化体检 · " + time.strftime("%Y-%m-%d %H:%M"))
    print("=" * 58)
    icons = {"ok": GREEN + "通过" + END, "warn": YELLOW + "提醒" + END, "bad": RED + "严重" + END}
    for lvl, name, detail in rows:
        print("  [%s] %-10s %s" % (icons[lvl], name, detail))
    bad = [r for r in rows if r[0] == "bad"]
    warn = [r for r in rows if r[0] == "warn"]
    print("-" * 58)
    if bad:
        print(" %s %d 项严重、%d 项提醒" % (RED + "需要处理" + END, len(bad), len(warn)))
        return 2
    if warn:
        print(" %s %d 项提醒，不致命" % (YELLOW + "注意" + END, len(warn)))
        return 1
    print(" %s 全部正常" % (GREEN + "✅" + END))
    return 0


if __name__ == "__main__":
    sys.exit(main())
