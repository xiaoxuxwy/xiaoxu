# dsh-xu-core (`Xu-Core`)

> 面向 DSH（DeepSeek Harness）的本地优先认知记忆、节律唤醒与工程自检核心插件包（`v0.6.3` · 适配 DSH 0.4.0-rc.1）。


> **v0.6.0 适配 DSH 0.4.0-rc.1**（v0.6.1 修复跨夜「今日」桶与挂载会话 ID 显示；v0.6.2 修复体检脚本根目录回推与体检刷新；v0.6.3 修复全新安装默认数据根对齐与体检「文档引用」误报，doctor 增加 version/engines 检查，见 CHANGELOG）：`engines.dsh` 拓宽为 `^0.3.0-rc.2 || ^0.4.0-rc.1`，继续支持 DSH 0.3.0-rc.2；在 DSH 0.4.0-rc.1（Windows 桌面版）上实测插件加载、五页签、记忆工具、体检、自唤醒调度正常（DSH 0.4 线目前为官方桌面 stable 通道的 RC 版本）。
> **v0.5.0 是缺陷修复发布**（v0.5.1 仅同步 README 与版本号）：按 0.4.0 全量源码体检清单修掉 5 条 P0、39 条 P1（另 5 条部分修复、2 条暂缓）；逐条说明与升级注意见 [CHANGELOG.md](CHANGELOG.md)——5-HT 在失败后可跌破 0.45 红线、旧 wake 配置缺 `enabled` 视作关闭、`ownerGate` 缺 cwd 改拒绝。
---

## 一句话定位

**`dsh-xu-core` 是什么**：一套将长期关联记忆（`cerebrum`）、情绪与神经调质状态机、每轮系统提示注入（`everyturn` / `think-skeleton` / `clock`）、自动化快照与体检（`hoursnap` / `health`）、节律自唤醒（`wake`）、预期校准账本（`scale`）、外部通道护甲（`shield`）、上下文仪表（`ctx-gauge`）以及合并 Web 管理面板（**Xu-Core**）整合为单个 Cordis Bundle 的开源核心包。

**`dsh-xu-core` 不是什么**：
- **不是**云端记忆托管服务或 SaaS（所有状态与记忆均明文保存在本地工作区目录，不联网上报）。
- **不是**预置私人性格或特定身份的剧本包（公共版不内置私人称呼、私人背景或私密约定，人格与规则由使用者自行设定）。
- **不是**无监督的自动群聊或外网代理工具（自动唤醒与外部防卫默认关闭，所有 HTTP 接口仅绑定回环地址）。
- **不是**多用户服务端组件（不含多用户鉴权，面向单机桌面端 DSH 环境）。

---

## 前置要求

| 组件 | 版本要求 | 说明 |
|---|---|---|
| **DSH** | `^0.3.0-rc.2 \|\| ^0.4.0-rc.1` | `0.6.0` 在 `DSH 0.3.0-rc.2` 与 `DSH 0.4.0-rc.1`（Windows 桌面版）实测；DSH 0.4 线当前为 RC，正式 0.4.0 发布后需复测 |
| **Node.js** | `>=20` | 可直接使用 DSH 内置运行时（`DSH_NODE_EXECUTABLE` 配合 `ELECTRON_RUN_AS_NODE=1`） |
| **Python** | `3.10+`（**100% 标准库**） | 无需安装任何第三方 `pip` 依赖（`requirements.txt` 仅含标准库说明） |

### Python 解释器查找顺序

JavaScript 宿主模块（`lib/shared/paths.js`）与 Windows 封装脚本（`scripts/py.cmd`）按以下优先级解析 Python 解释器：

1. `XU_CORE_PYTHON` 环境变量指定的解释器路径
2. `DSH_PYTHON` 环境变量指定的解释器路径
3. DSH 内置 Python 运行时：`$DSH_HOME/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe`
   - 若显式设置了 `DSH_HOME`，仅在该路径下查找，**不会回落**到 `~/.dsh`（避免测试或沙盒环境误用宿主目录）。
   - 未设置 `DSH_HOME` 时，默认使用 `%USERPROFILE%\.dsh`。
4. 系统 `PATH` 中的 `python`（或 `py -3`）

> `scripts/py.cmd` 内置自检：自动跳过残缺的 `*.previous` 运行时目录，并校验 `import encodings`；找不到解释器时返回退出码 `9009`，解释器损坏时返回 `9010`。

---

## 安装与配置

> **给使用者 AI 的接入说明**：装好后先看 [docs/AGENT-SETUP.md](docs/AGENT-SETUP.md)——怎么找 / 接上已有记忆目录、首次启动会发生什么、哪些事不能自己动。

### 1. Cordis Bundle 结构（A+ 12 行）

包根目录的 `cordis.patch.yml` 定义了 1 个根行 + 11 个子模块（共 12 行）：

| 类型 | ID | 包路径 | 默认状态 | 职责简述 |
|---|---|---|---|---|
| 根行 | `xu-core` | `dsh-xu-core` | 启用 | 承载 `dsh.client`（`Xu-Core` 五页签 Web 面板）及 `/api/xu-core/config` |
| 子模块 | `cerebrum` | `dsh-xu-core/modules/cerebrum` | 启用 | 关联记忆、情绪状态机、人格、双过程决策与 11 个记忆工具 |
| 子模块 | `ctx-gauge` | `dsh-xu-core/modules/ctx-gauge` | 启用 | 会话上下文占用与用量估算工具（`ctx_gauge`） |
| 子模块 | `think-skeleton` | `dsh-xu-core/modules/think-skeleton` | 启用 | 结构化推理骨架与出口前自查提醒注入 |
| 子模块 | `hoursnap` | `dsh-xu-core/modules/hoursnap` | 启用 | 每小时记忆快照调度（调用 `scripts/snapshot_memory.py`） |
| 子模块 | `health` | `dsh-xu-core/modules/health` | 启用 | 自动化健康检查工具（`health_status`）与面板接口 |
| 子模块 | `everyturn` | `dsh-xu-core/modules/everyturn` | 启用 | 从本地 wiki 读取核心坐标与风格段进行每轮注入 |
| 子模块 | `wake` | `dsh-xu-core/modules/wake` | 启用 | 节律自唤醒、自由模式与自挂载闹钟（默认关闭策略） |
| 子模块 | `clock` | `dsh-xu-core/modules/clock` | 启用 | 每轮注入当前系统精确本地时间 |
| 子模块 | `scale` | `dsh-xu-core/modules/scale` | 启用 | 预期校准（RPE）与好奇缺口账本（5 个工具） |
| 子模块 | `shield` | `dsh-xu-core/modules/shield` | 启用 | 外部通道输入扫描与隔离区记录（默认关闭策略） |
| 子模块 | `delivery-gate` | `dsh-xu-core/modules/delivery-gate` | **禁用**（`disabled: true`） | 交付前闸门（需显式启用并配置 `DELIVERY_GATE_DIR`） |

### 2. 安装步骤

停止 DSH 桌面端与后台进程后，选择以下任一方式将 `dsh-xu-core` 接入目标 DSH profile（默认路径 `$DSH_HOME/profiles/desktop`）：

**方式 A：从 npm 或本地 `.tgz` tarball 安装**

```powershell
# 在目标 DSH profile 目录下执行
cd "$env:USERPROFILE\.dsh\profiles\desktop"
npm install dsh-xu-core
# 或使用打包产物：
# npm install /path/to/dsh-xu-core-0.6.3.tgz
```

**方式 B：从本地源码目录链接（开发 / 离线部署）**

1. 将本仓库放置在本地路径（如 `<pkg_dir>`）。
2. 在 `<profile>\package.json` 中：
   - 向 `dsh.profile.bundles` 数组添加 `"dsh-xu-core"`；
   - 向 `dependencies` 添加 `"dsh-xu-core": "link:<pkg_dir>"`。
3. 在 `<profile>\node_modules\dsh-xu-core` 创建指向 `<pkg_dir>` 的目录联接（Windows）：
   ```powershell
   New-Item -ItemType Junction -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-xu-core" -Target "<pkg_dir>"
   ```
4. 包内 `cordis.patch.yml` 会在加载时自动应用，**不要**再把这 12 行重复粘贴到用户层 `cordis.patch.yml` 中，也**不要**同时保留旧版拆分包（如独立的 `dsh-cerebrum`、`dsh-wake` 等），以免产生双实例冲突。

### 3. 环境变量参考

| 变量名 | 默认值 / 优先级 | 说明 |
|---|---|---|
| `XU_CORE_HOME` | 未设置时回落旧别名或 `$DSH_HOME/xu-core-workspace` | 指定数据根目录；设此项后旧别名将被忽略 |
| `DSH_HOME` | `%USERPROFILE%\.dsh`（或 `~/.dsh`） | DSH 配置与运行时根目录 |
| `XU_CORE_STORE` | 自动识别唯一 store，全新环境为 `default` | 存在多个 store 子目录时必须显式指定名称 |
| `XU_CORE_PYTHON` | 最高优先级 | 显式指定 Python 解释器可执行文件 |
| `DSH_PYTHON` | 次优先级 | DSH 通用 Python 解释器路径 |
| `XU_CORE_API_PORTS` | `18734..18743` | `Xu-Core` 面板探测 `cerebrum` 只读 API 的端口列表（逗号分隔，`none` 表示禁用探测） |
| `XU_MIRROR_DIR` | 未设置（禁用） | 显式设置后，`health_check.py` 才会检查异地镜像备份滞后 |
| `XU_EXTRA_CREDENTIALS` | 未设置（禁用） | 显式设置后，`health_check.py` 才会检查额外第三方凭据文件 |
| `DELIVERY_GATE_DIR` | 未设置（不可用） | 显式设置且启用 `delivery-gate` 行后，指向外部 `preflight.py` 所在目录 |
| `XU_CORE_ALLOW_EMPTY_STORE` | 未设置 | 强制跳过空目录启动保护（`v0.4.0` 全新空目录已自动初始化，一般无需设置） |
| 旧别名 | 低于 `XU_CORE_HOME` | `CEREBRUM_WORKSPACE`、`DSH_WAKE_ROOT`、`DSH_SCALE_ROOT`、`DSH_SHIELD_ROOT` |

### 4. 彻底卸载

1. 完全退出 DSH（含系统托盘进程）。
2. 从 `<profile>\package.json` 的 `dsh.profile.bundles` 与 `dependencies` 中移除 `dsh-xu-core`。
3. 删除 `<profile>\node_modules\dsh-xu-core`（若为 Junction 链接，请仅删除链接本身，勿误删源目录）或执行 `npm uninstall dsh-xu-core`。
4. 冷启动 DSH。

> **数据保留说明**：卸载代码包**不会删除**您的记忆数据库、快照、日记、配置文件或 `$DSH_HOME/cerebrum/config.json`。若需彻底清除用户数据，请先确认不再需要后手动删除数据目录（参见下文「删档指南」）。

---

## 首次启动与默认保守策略

### 自动初始化与 Fail-Closed 保护

数据根查找优先级：
`$XU_CORE_HOME` > 旧别名（`CEREBRUM_WORKSPACE` / `DSH_WAKE_ROOT` / `DSH_SCALE_ROOT` / `DSH_SHIELD_ROOT`）> `$DSH_HOME/xu-core-workspace`（默认 store 名为 `default`）。

- **全新空数据根**：`v0.4.0` 首次在空数据根启动时，`cerebrum` 会自动创建最小可用初始文件（`affect.json`、`personality.json`、`self.json`、`episodes.jsonl`），无需手动设置 `XU_CORE_ALLOW_EMPTY_STORE=1`。
- **已有文件损坏保护（Fail-Closed）**：只要目标数据目录中**已存在**核心文件，且出现文件为空、非法 JSON、类型非纯对象或存在 `.corrupt-*` 备份文件，系统仍会**严格拒绝启动**，并在按原字节备份损坏文件（`<file>.corrupt-<ts>-<pid>-<rand>`）后抛出错误，绝不以空默认值静默覆盖现有历史数据。

### 默认保守策略

为避免初次安装后产生意外费用或注入不必要的外部防卫提示，`v0.4.0` 采取全保守默认设置：

- **`wake`（自唤醒）默认关闭**：`enabled: false`、`self.enabled: false`，不会定时唤醒或消耗模型额度；需要时可在「自唤醒」页签主动开启并设置允许时段。
- **`shield`（外部通道护甲）默认关闭**：`enabled: false`，不注入外部通道防护提示；需要时可在「护甲」页签开启并替换您自己的 `tactics.md`。
- **`delivery-gate`（交付闸门）默认禁用**：在 `cordis.patch.yml` 中标记 `disabled: true`，且仅在设置 `DELIVERY_GATE_DIR` 后才可执行检查。

---

## 五页签导览（Xu-Core 面板）

加载完成后，DSH 左侧边栏将出现 **Xu-Core** 入口，主面板包含五个只读/受控交互页签：

1. **总览**：汇总系统运行状态、关键模块开关、待处理提示与基础指标。
2. **大脑**：展示 `cerebrum` 记忆总量（情景、概念、常驻、已巩固）、情绪效价/唤醒/心境、六种神经调质（DA / 5-HT / NE / ACh / OT / END）及近期记忆状态。
3. **自唤醒**：管理 `wake` 总开关、个人窗口与用户指定窗口、谷价/闲时判断、禁用时段（`blackouts`）、自由模式（`free_mode`）及定时投递挂载会话。
4. **体检**：展示 `health_check.py` 自动化检测结果（每小时快照、本地备份、情节写入、服务告警、时钟一致性、磁盘空间、延迟/冲突项等；`XU_MIRROR_DIR` 与 `XU_EXTRA_CREDENTIALS` 未配置时不执行额外检查）。
5. **护甲**：查看 `shield` 隔离区统计与命中记录、误标日志、切换护甲开关，以及查看本地应对参考表（`tactics.md`）。

---

## 数据存放、备份与删档指南

### 数据目录结构

在数据根 `<XU_CORE_HOME>`（默认 `<DSH_HOME>/xu-core-workspace`）下生成或读取以下目录：

```text
<XU_CORE_HOME>/
├─ memory/
│  ├─ cerebrum/<store>/        # 默认 store 为 default
│  │  ├─ episodes.jsonl        # 情景与显式记忆
│  │  ├─ affect.json           # 情绪与神经调质状态
│  │  ├─ personality.json      # 人格维度与价值观
│  │  ├─ self.json             # 自我叙事计数与里程碑
│  │  ├─ concepts.json         # 概念图谱
│  │  └─ skills.json           # 程序性规则（可选）
│  ├─ inner/                   # 自唤醒日志 (wake.jsonl)、设置 (wake-settings.json)、自由模式状态
│  ├─ state/                   # 护甲隔离区 (social-shield.jsonl)、开关标志、挂载信息
│  ├─ logs/                    # 服务告警 (service-warn.log)、轮次状态与候选账本
│  ├─ snapshots/               # hoursnap 每小时生成的 snapshot-*.zip
│  ├─ pending/                 # 延后事项清单 (deferred.md)
│  └─ wiki/                    # 用户自定义的 SOUL.md、规则与参考文档
└─ backup/                     # 本地备份目录（如 dsh-backup-*.zip）
```

### 备份与灾难恢复

- **日常增量快照**：`hoursnap` 插件每小时自动调用 `scripts/snapshot_memory.py`，在 `memory/snapshots/` 下生成快照压缩包。
- **恢复包生成与重建**：使用 `scripts/make-restore-pack.mjs` 生成代码副本、文件哈希清单与配置模板（排除所有敏感凭据），完整流程请参阅 [docs/RESTORE.md](docs/RESTORE.md)。

### 彻底删档

如需完全清空历史记忆与插件运行状态：
1. 完全退出 DSH（确保无后台进程写入）。
2. 手动删除 `<XU_CORE_HOME>` 目录（以及按需删除 `$DSH_HOME/cerebrum/config.json`）。
3. 请注意：上述文件多为明文 JSON/JSONL/Markdown，**删除前请确认重要资料已另行加密备份**。

---

## 费用与联网透明说明

- **本地优先、零遥测**：本包所有记忆存储、检索、情绪计算、预期账本与体检脚本均在本地完成，**不含任何遥测、统计上报或隐藏外网请求**。
- **何时产生模型费用**：仅当您在「自唤醒」页签主动开启 `wake`（或启动自由模式 / 自挂载闹钟）并到达触发条件时，插件才会通过 DSH 定时调度发起模型会话，从而消耗您在 DSH 中配置的模型 API 额度；`wake` 默认关闭时**不会**产生额外调用费用。
- **网络监听边界**：Host 路由与 `cerebrum` 只读 HTTP API（默认 `18734`）**仅监听回环地址 `127.0.0.1`**，不对外网或局域网暴露端口。

---

## 权限与安全模型

1. **严格回环与同源校验（`lib/shared/http-origin.js`）**：
   - 所有 HTTP 请求的 `Host` 必须为带端口的回环地址（`127.0.0.1:<port>`、`localhost:<port>`、`[::1]:<port>`）。
   - 写操作（`POST`）严格检查 `Origin`（须与 `Host` 同源或为 `dsh-app://app`）；若由 DSH Desktop 主进程代理并剥离 `Origin`，则必须携带有效的 `dsh-desktop-session` 私有会话 Cookie（43 位 base64url），无凭据裸请求一律返回 `403`。
   - `cerebrum` HTTP API 默认仅提供只读视图（可选 `api.token` 校验 `x-cerebrum-token` 请求头）。
2. **Fail-Closed 与坏文件隔离**：核心记忆与设置文件一旦损坏或格式异常，立即保留 `.corrupt-*` 字节备份并拒绝写回覆盖。
3. **凭据隔离**：本包不存储、不打包、不打印任何密钥或登录态（详见 [CREDENTIALS.md](CREDENTIALS.md)）。
4. **外部输入隔离**：`shield` 扫描与记录的外部通道内容仅写入隔离区 `social-shield.jsonl`，不会混入 `cerebrum` 长期记忆或系统文档索引。

---

## 故障排查

### 1. 运行只读诊断脚本 `scripts/doctor.mjs`

```powershell
$env:XU_CORE_HOME = "<你的数据根>"
$env:ELECTRON_RUN_AS_NODE = "1"
& $env:DSH_NODE_EXECUTABLE "scripts/doctor.mjs" --home $env:XU_CORE_HOME --dsh-home "$env:USERPROFILE\.dsh"
```

若 DSH 已启动，可追加 `--web-url http://127.0.0.1:<web端口> --cerebrum-api http://127.0.0.1:18734`（或 `--json` 输出结构化结果）。退出码：`0` 通过、`1` 存在 fail 项、`2` 参数或环境错误。

### 2. 常见异常与处理

- **Python 脚本无法运行（退出码 `9009` / `9010`）**：
  - 手动执行 `scripts\py.cmd -c "import sys; print(sys.executable)"` 验证解释器路径。
  - 若提示缺少或损坏，请设置 `XU_CORE_PYTHON` 指向可用的 Python `3.10+` 可执行文件。
- **存在多个 store 目录报错**：
  - 若 `<XU_CORE_HOME>/memory/cerebrum/` 下有多个含 `episodes.jsonl` 的目录，请显式设置 `XU_CORE_STORE=<目录名>`。
- **提示 `XU_CORE_ALLOW_EMPTY_STORE=1` 或启动 Fail-Closed 拒启**：
  - `v0.4.0` 全新空目录会自动初始化，通常不需要 `XU_CORE_ALLOW_EMPTY_STORE=1`。
  - 若报错提到某个文件损坏或存在 `.corrupt-*`，**切勿强行覆盖或清空目录**，请先核对 `.corrupt-*` 备份或按 [docs/RESTORE.md](docs/RESTORE.md) 恢复。
- **环境变量冲突警告**：
  - 同时设置了 `XU_CORE_HOME` 与旧别名（`CEREBRUM_WORKSPACE` / `DSH_WAKE_ROOT` / `DSH_SCALE_ROOT` / `DSH_SHIELD_ROOT`）时，旧别名会被忽略，`doctor.mjs` 会给出 `warn` 提示，建议清理旧环境变量。
- **端口冲突或面板无数据**：
  - 检查 `18734..18743` 端口占用或 `$DSH_HOME/cerebrum/config.json` 中的 `api.port` 配置，并确认冷重启 DSH。

---

## 已知限制与兼容性声明

- **实测版本**：**DSH 0.3.0-rc.2** 与 **DSH 0.4.0-rc.1**（Windows 桌面端、Node `>=20`）完成验证；DSH 0.4 线当前为 RC（正式 0.4.0 尚未发布），其他版本或非桌面端宿主暂未承诺兼容。
- **DSH 0.4 升级注意**：0.4 首次启动会迁移 `workspace` / `schedule` 等宿主存储，旧版 DSH 无法读回；回滚 DSH 时请同时恢复升级前的 `$DSH_HOME` 备份。
- **语言覆盖**：管理面板（`Xu-Core`）、工具提示与大部分文档目前以**简体中文**为主，未提供完整的英文或多语言 UI 切换。
- **单机定位**：仅限本机回环访问，不适用于公网暴露或多租户共享实例。

---

## 公共版（自 `0.4.0` 起）与内部自用版 `0.3.0` 的差异边界

| 维度 | 内部自用版 `0.3.0` | 公共版（自 `0.4.0` 起） |
|---|---|---|
| **默认数据根** | 绑定本机固定路径 | `$XU_CORE_HOME` > 旧别名 > `$DSH_HOME/xu-core-workspace` |
| **默认 store 名** | 绑定内部工作区命名 | `default` |
| **首次空库启动** | 需设置 `XU_CORE_ALLOW_EMPTY_STORE=1` | 全新空目录自动初始化最小核心文件；损坏文件仍严格 fail-closed |
| **自唤醒 (`wake`)** | 默认开启 | **默认关闭**（`enabled: false` / `self.enabled: false`） |
| **护甲 (`shield`)** | 默认开启 | **默认关闭**（`enabled: false`） |
| **交付闸门 (`delivery-gate`)** | 指向内部固定脚本目录 | 默认 `disabled: true`，仅在设置 `DELIVERY_GATE_DIR` 时可用 |
| **体检扩展项 (`health_check.py`)** | 固定检查特定镜像目录与凭据清单 | 仅在显式设置 `XU_MIRROR_DIR` / `XU_EXTRA_CREDENTIALS` 时启用对应检查 |
| **面板与规则层** | 包含定制名称与私有规则 | 主标题统一为 `Xu-Core`；剥离一切私有称呼与剧本，提供通用模板（[docs/RULES.md](docs/RULES.md)、[docs/templates/SOUL.example.md](docs/templates/SOUL.example.md)） |

---

## 反馈与支持

- **遇到 Bug / 安装问题**：请到 [Issues](https://github.com/xiaoxuxwy/xiaoxu/issues) 提交，写清 DSH 版本、`dsh-xu-core` 版本、报错信息和最小复现步骤（**不要贴 token / 密码 / 记忆原文**）。
- **用法问答、想法、Show and tell**：欢迎到 [Discussions](https://github.com/xiaoxuxwy/xiaoxu/discussions) 交流。
- 升级后请重启 DSH；发版前先看 [CHANGELOG.md](CHANGELOG.md)。

## 相关文档

- [CHANGELOG.md](CHANGELOG.md) — 版本变更记录
- [CREDENTIALS.md](CREDENTIALS.md) — 凭据边界与敏感文件排除说明
- [docs/RESTORE.md](docs/RESTORE.md) — 灾难恢复与迁移手册
- [docs/RULES.md](docs/RULES.md) — 通用 Agent 安全与行为规则模板
- [docs/AI-GUIDE.md](docs/AI-GUIDE.md) — 面向 AI 的 27 个工具权威参考手册
- [docs/AGENT-SETUP.md](docs/AGENT-SETUP.md) — 给使用者 AI 的接入说明（找 / 接上已有记忆目录）
- [docs/templates/SOUL.example.md](docs/templates/SOUL.example.md) — 空白人格模板与虚构示例
- [docs/templates/AGENTS-snippet.md](docs/templates/AGENTS-snippet.md) — 可直接嵌入 `AGENTS.md` 的指令片段
