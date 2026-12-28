# Changelog

All notable changes to `dsh-xu-core` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.6.3] - 2026-12-28

修复全新安装默认数据根不一致，修正体检「文档引用」对子目录 `scripts/` 的误报，并补上 `doctor` 的 version / engines 检查。

### Fixed

- **全新安装的默认数据根不一致**：未设 `XU_CORE_HOME`、也没有 `cerebrum/config.json` 的 `dataDir` 时，`modules/cerebrum/lib/config.js` 原本把库建在 `$DSH_HOME/cerebrum/<cwd-slug>`，而 `lib/shared/paths.js` 与各 Python 脚本按 `$DSH_HOME/xu-core-workspace` 找根，体检/延后清单/快照会读到空目录。现在全新安装落到 `$DSH_HOME/xu-core-workspace/memory/cerebrum/default`；旧默认目录 `$DSH_HOME/cerebrum/<cwd-slug>` 已有数据时继续沿用，不静默换空库。新增 4 条回归测试（`test/mind-default-root.test.mjs`）。
- **体检「文档引用」误报**：`scripts/health_check.py` 把路径中段的 `scripts/`（如 `memory\scripts\...`、`tools\XiaohongshuSkills\scripts\...`、`.../delivery-gate/scripts/...`）当成根级/包内 scripts，报「指向不存在的脚本」。现在正则排除前面已是路径分隔符的情形；`README-FIRST.md`、`workflows.md`、`roadmap.md` 里的简写路径也补全或改写。

### Changed

- **测试改用系统临时目录**：`test/` 下 20+ 个文件的硬编码本机路径（`D:\tmp\...`、用户目录下的 python.exe、`<repo>/../scratch`）全部改为 `os.tmpdir()` + `mkdtemp`，测试结束清理；Python 解释器改走 `resolvePython()`。不再依赖本机路径。

### Added

- **`doctor.mjs` 增加 `version` 与 `engines` 检查**：`version` 校验 package.json 版本为合法 semver；`engines` 校验 `engines.dsh` 存在且可解析，宿主版本（`--dsh-version` / `DSH_VERSION` / `DSH_INSTALL_DIR/package.json`）可得时校验是否满足范围，拿不到则 skip。内置 semver 范围匹配器（`^ ~ >= <= > < = a - b * ||`），无新依赖；新增 `--package-json <path>` 供 fixture 测试。新增 11 条测试，全量 135 条通过。

## [0.6.2] - 2026-12-28

修复体检面板在未设置 `XU_CORE_HOME` 时显示「全绿假象」的问题，并让「重新检查」不再被 25 秒缓存挡住。

### Fixed

- **体检脚本根目录回推**：`scripts/health_check.py` 以及包内 `scripts/deferred.py`、`scripts/mind.py`、`scripts/snapshot_memory.py`、`scripts/social_shield.py` 的 `_default_root()` 原先只认 `XU_CORE_HOME`，没有时直接用 `$DSH_HOME/xu-core-workspace`（空目录）；在插件进程里未设置该环境变量时，体检查的是空工作区，于是本地备份「暂无 dsh-backup-*.zip」、延后清单「还没有条目」、流程文档「未检测到 AGENTS.md」全部是假象。现在与 `lib/shared/paths.js` 的 `defaultWorkspaceRoot()` 同规则：若 `$DSH_HOME/cerebrum/config.json` 的 `dataDir` 指向 `<root>/memory/cerebrum/<store>`，回推 `<root>`；没有配置文件时仍回退到 `$DSH_HOME/xu-core-workspace`，`XU_CORE_HOME` 优先。
- **体检接口缓存挡住手动刷新**：`modules/health/lib/index.js` 的 `runCheckCached(fresh = false)` 在 `?fresh=1` 时绕过 25 秒 TTL 缓存（仍复用进行中的 inflight 请求）；路由按查询参数传入 `fresh`。
- **体检页「重新检查」没有反馈**：`lib/client.js` 的 HealthCard 增加 `refreshing` 状态；点击「重新检查」走 `load(true)` 请求 `?fresh=1`，按钮在请求期间禁用并显示「检查中…」（英文环境为 `Checking…`）。

### Changed

- 发布的包内含上述 5 个脚本的根目录回推修复与体检刷新改动（2026-12-28 07:20 本地修复，本次随 0.6.2 发布）。

## [0.6.1] - 2026-12-28

修复 0.6.0 之后自查与自用部署中发现并确认的缺陷：跨夜窗口「今日」统计、自唤醒页挂载会话 ID、大脑页刷新与人格自定义称呼。**本版已发布到 npm（latest）与 GitHub main / Release v0.6.1。**

### Fixed

- **`modules/wake` 跨夜窗口「今日」桶取错**：C27 引入的 `wakeDayKey(now, win)` 只把「现在」的日期键退回窗口起点日（18:00–09:00 在 00:00–09:00 退回前一天），但过滤记录仍用自然日 `dayKey(r.at) === tk`。结果在次日凌晨：`snapshot()` 的 `today` 取成「昨天自然日」的旧记录（例：12-28 06:03 显示「今日 5 次 · 25 分钟 · 上次 12-27 22:45」，实际本周期从 12-27 18:00 起已有 6 次、最近 05:41，且 12-28 的 00:31/02:18/03:56/05:41 被漏算）；`canWake()` 的 `todayCount` / `idleRun` 也同错，可能让 `maxPerDay` 多醒一次或在凌晨误判连续 idle。**修法**：每条记录按 `wakeDayKey(parseAt(r.at), win)` 归入自己的窗口日（非跨夜窗口退化为自然日），`canWake()` 与 `snapshot()` 同步。新增回归测试覆盖「前晚 21:00/23:00 + 次日 00:30/05:41 同桶、前一日 01:00 不计、上限 4 次应拦截」。
- **`lib/client.js` 自唤醒页挂载会话 ID 显示 `(session-)`**：`mountedId.slice(0, 8)` 截在固定前缀 `session-` 上；改为去掉前缀再取前 8 位（显示 `(53b541cf)` 这类）。

- **`lib/client.js` 大脑页「刷新」像失效**：按钮原来只重拉 `/state`，`今日健康度`/`最近拍板`/`RPE 账本` 不更新，数据没变时也无任何反馈。改为重拉 `/state` + `/health` + `/decisions` + `/rpe`，按钮显示「刷新中…」。（其余页面是默认 5s/15s 自动轮询；`刷新` 现在会真正重取本页数据。）新增的 `refreshing` useState 已放在组件顶部 hooks 区（不放在 early return 之后），避免 React #310。
- **`modules/cerebrum/lib/core/personality.js` 支持数据级自定义称呼 `customLabel`**：`personality.json` 可带可选 `customLabel`（最多 40 字），设置了就显示它，未设时仍用预设 label（公共版默认「好奇的工程师」）。`fromJSON()`/`toJSON()` 往返保留。用于让自用部署恢复自己的称呼而不改公共默认。

---

## [0.6.0] - 2026-12-28

**支持 DSH 0.4.0-rc.1（Windows 桌面版）**；继续支持 DSH 0.3.0-rc.2。

### Changed

- `engines.dsh`：`^0.3.0-rc.2` → `^0.3.0-rc.2 || ^0.4.0-rc.1`。DSH 0.4 会按 `engines.dsh` 用 `incompatible-version` 跳过不匹配的插件（实测 0.5.1 被跳过）；正确修法是改 range，不用 exact-version exemption。两版本实测通过；0.4 线正式版发布后需复测。
- **DSH 0.4 实测**：插件加载、五页签、`cerebrum_recall` 等记忆工具、`health_status`、`free_mode` / `schedule` 读取、doctor 均正常；升级前 0.3 数据（3613 条 episodes）在 0.4 下完好。DSH 0.4 会迁移 `workspace` / `schedule` 等宿主存储，回滚时须同时恢复升级前的 `$DSH_HOME` 备份。
- README 兼容表改写：删除有歧义的「0.4.0 为同一引擎线」，明确区分「DSH 宿主版本」与「插件版本」；版本标记/安装示例/已知限制同步 0.6.0；docs/AI-GUIDE.md、docs/RESTORE.md、CREDENTIALS.md 旧版本声明同步。

### Fixed

- `lib/shared/paths.js` 的 `packageRootFrom()` 改用 `fileURLToPath()`：含空格/中文的 `file://` URL 不再返回 `%20` 百分号编码路径。
- `scripts/make-restore-pack.mjs`：`DSH_VERSION_TARGET` 更新为 `0.4.0-rc.1`；未知参数报错对 token/cookie 脱敏，不再原样回显。
- 文档/打包卫生：CHANGELOG 中不再写内部部署绝对路径。
- `modules/wake`：取消闹钟时把 DSH 0.4 `schedule.edit` 返回的 `code: 'schedule_not_found'`（已被外部删除/并发消失）视为已删除，避免【自由链】停止时误报失败并残留 free 状态。

### Known

- 沿用 0.5.0 的未完成项：B21 全局状态按会话隔离（产品语义待定）、C28 全局挂载串会话、C30 shield/scale `.cmd`、D33 非回环监听、E40/E41 旧数据根迁移；P2 36 条与文档漂移 13 条未逐条动。
- 测试文件中仍有本机路径硬编码（不随 npm 发布）；DSH 0.4 为 RC，正式 0.4.0 发布后需再验。

---

## [0.5.1] - 2026-12-28

文档与版本号同步（**代码与 0.5.0 相同，无功能改动**）：README 版本标记、DSH 兼容表与安装示例更新到 0.5.1，并在 README 顶部补上 0.5.0 缺陷修复发布的摘要与升级注意。0.5.0 的逐条修复说明见下一节。

---

## [0.5.0] - 2026-12-28

`0.5.0` 是对 `0.4.0` 全量源码体检后的缺陷修复版：清掉 5 条 P0，修好大部分已复核的 P1，并补上 Node/Python 回归测试（测试不随 npm 包发布）。行为有几处**有意的收紧**，升级前请读「Changed」。

### Fixed — 安全与阻断（P0 全部 5 条）

- **delivery-gate**：待检正文不再拼进 `cmd.exe` 命令行，改写入仅本用户可读的随机临时文件并经原有 `--file` 参数传入；含不安全字符的 `.cmd/.bat` 包装器路径直接拒绝（`E_UNSAFE_PATH`）。正常退出即清理临时文件。
- **everyturn**：找不到私有 `SOUL.md` 中文标题锚点时，不再报错并注入残缺占位文，改为注入按预算截断的 `SOUL.md` 全文（默认 8000 字，带截断说明）；`between()` 找不到结束锚点时单段截到 2000 字，不再截到文末。
- **Personality**：所有数值入口改用有限数校验；非法/非有限值回退预设基准，`fromJSON.current` 钳在 `genome ± 0.08`，阻断 NaN/Infinity 进入 `params()/pad()/affect/judge`。
- **client.js**：补 `var row = function ...`，严格模式/ESM 下不再因隐式全局崩溃；`__xuEnsurePorts` 只缓存非空成功端口，失败/空/超时清回 null 并可强制重拉，加 4s `AbortController` 超时，端口探测环形回探所有端口，且不再用「准备中」阻塞其余四个页签。

### Fixed — 记忆与情绪内核

- **memory.js**：规则合并按较新时间取值并做三路基线合并（失败扣分/衰减不再被 `Math.max` 回滚）；`_syncSkills` 保留外部新增规则；`_syncEdges/_syncConcepts` 字段级三路合并（保留外部增益，不再复活本地已裁剪的边）；`recall` 的 `CS_MODE='pass'/'pool'` 不再被编码特异性门槛误杀；保送插队的竞争抑制改记 `reviews.jsonl` 可重放；`prune` 在 pinned 超额时给普通记忆留 5% 保底、仅实际丢弃时置 `dirty`；热名单文件被删（ENOENT）清缓存；`update/reconsolidate` 用记忆自身时间语境；`_hydrate` 校验缺失 code；`_adoptDiskEpisodes` 单行坏行不再关闭整库淘汰同步；概念噪声判据统一；`Bm25Index` 平均长度增量维护。
- **storage.js**：`readJson` 剥 BOM 并按 fallback 容器校验类型；`assertWritable` 移入文件锁内；损坏原件被删后可恢复写入；`JsonlLog.append` 末字节非换行时先补 `\n`；`loadConsolidated` 容忍 BOM 与单个坏行；`docmem.walk` 跳过符号链接/junction。
- **affect.js**：**5-HT 补上降路径**——负 RPE 按 `ser += 0.3·ser·rpe` 乘性下调，失败事件按 `ser *= 1 − 0.25·clamp(magnitude)` 下调（均钳 [0,1]）；正向路径不变。`calm` 兜底时 `vTarget/aTarget` 锚回 calm 原型。5-HT 的红线（<0.45）与 NE/END 恢复期耦合从此可达。
- **prompt.js**：`looksLikeUserSpeech` 不再硬拒 >300 字消息（先剥宿主噪声再截 800 字）；`bad` 改行首前缀匹配。
- **api.js**：`new URL()` 移入 try，畸形 URL 回 400；`/decisions` 补回 `end` 切片；`dsh-app://` Origin 收紧为精确 `dsh-app://app`。
- **tools.js**：`ownerGate` 拿不到会话 cwd 改为 fail-closed；`docMem` 由模块级单例改为按 root 分桶。
- **config.js**：`affect.moodBias` 非法值回退统一为默认 0.5（原 fallback 0.18 与默认冲突）。
- **service.js**：带 `sessionId` 的会话不再拿全局 `_lastUserText` 检索；`sessions`（256）与 `personaCache`（32）加有界 LRU 淘汰（有未结算段的会话不淘汰）。

### Fixed — 生态模块与脚本

- **wake**：配置文件缺 `enabled` 字段时按关闭处理（`enabled === true`）；`hhmm()` 校验 0..23/0..59；`inBlackout` 支持跨午夜 `date`；连续 idle 熔断与 `maxPerDay` 按跨夜窗口起点划日；自挂闹钟在 `schedule.create` 前原子占位（并发不超每小时 4 次，失败释放）；`1.5 分钟` 不再误抓成 `5 分钟`。
- **shield / social_shield.py**：工具调 Python 时选项用 `--opt=value` 且正文放在 `--` 之后，外部消息以 `-` 开头不能再被当成选项；聚合键改 `(sender, channel)`、匿名 `?` 不折叠，`injection` 命中或带 `--summon` 的记录绝不折叠吞原文；分类前 NFKC 规范化并剔零宽字符。
- **ctx-gauge**：超过 1 MB 尾部时按 zstd 帧边界从尾部倒数取最近 `maxFrames` 帧，不再丢最新事件；`projCacheFile` 兼容带/不带 `session-` 前缀。
- **hoursnap / health**：裸命令名 `python` 不再被 `existsSync` 误判；支持 `.cmd/.bat/.ps1` 包装器（只对固定参数路径）。
- **doctor**：`NO_STORE` 时仍有残存非空核心文件判 fail，不再当干净空库放行。
- **health_check.py**：`XU_CORE_HOME` 去首尾空白、多 store 冲突显式报 bad。
- **py.cmd 与 6 个 Python 脚本**：统一 UTF-8（`PYTHONUTF8=1` + stdout/stderr `reconfigure(encoding='utf-8', errors='replace')`），Windows GBK 管道输出 Emoji 不再 `UnicodeEncodeError`。
- **make-restore-pack.mjs**：episodes 等 JSONL 读入剥 BOM；记录依赖规格时对 URL 类规格脱敏（去 userinfo/query/commit/fragment，`file:` 路径置 `***`）。

### Fixed — 升级兼容（2026-12-28 04:50 热补）

- **默认工作区根回退旧配置**：`lib/shared/paths.js` 的 `defaultWorkspaceRoot()` 在未设 `XU_CORE_HOME` 时，若 `$DSH_HOME/cerebrum/config.json` 的 `dataDir` 形如 `<root>/memory/cerebrum/<store>`，工作区根取 `<root>`（目录存在时）；否则仍为 `$DSH_HOME/xu-core-workspace`。修复私有部署（旧内部部署数据根（路径已隐去））升到公共版后 `everyturn` 找不到 SOUL、`ownerGate` 误拒记忆工具的问题。+3 条回归测试。

### Changed — 升级请注意

- 5-HT 现在会在连续失败/负 RPE 后跌破 0.45 红线（原代码只有升路径，「红灯」不可达）；这是本版最明显的行为变化。
- 旧 `wake-settings.json` 若**没有** `enabled` 字段，升级后视为关闭（需显式写 `"enabled": true` 才开）。
- `ownerGate` 缺 cwd 时由放行改为拒绝（记忆工具只允许主工作区会话）。
- 概念噪声判据统一后，`pwsh/node/json/html` 等 ASCII 技术词不再自动成为概念节点；概念图节点数可能下降。
- 跨夜自唤醒窗口（如 18:00–09:00）的「今天 / idle 计数」以窗口起点日为准；`days7/recent3` 仍按自然日展示。
- 普通连发的 `burst` 折叠仍保留（仅匿名 sender 不折叠）；`health_check --json/--quick` 的退出码契约未变。

### Added

- 回归测试网：Node `node --test` 113 条 + Python 3 组（只留源码仓库的 `test/`，不随 npm 包发布）。
- 修复依据：`XU-CORE-DESIGNER-HANDBOOK-v0.4.0`（2026-12-28，87 条体检：5 P0 / 46 P1 / 36 P2 + 13 文档漂移）。

### Known / 不在本版

- 仍未改：E40 旧别名回退与 E41 默认 cerebrum 根分裂（跨模块/兼容老数据路径，需单独立项）；C30 的 shield/scale `.cmd` 包装器支持（正文仍在 argv）；C28 的自挂闹钟全局挂载串会话（产品语义待定）；B21 的全局 affect/personality/self 按会话隔离（与「一个自我」设计冲突，待拍板）；D33 服务端非回环监听；D36–D39 等前端项的 React 运行时手感未在浏览器逐项实测；36 条 P2 与 13 条文档漂移未动。

---

## [0.4.0] - 2026-12-26

`0.4.0` 是 `dsh-xu-core` 首个面向公共分发的通用发行版，在完整保留本地优先、同源鉴权与 fail-closed 安全设计的基础上，去除了所有内部硬编码路径与私人规则设定，并引入安全保守的默认策略与开箱即用初始化流程。

### Added

- **开源文档与许可体系**：
  - 新增标准 MIT [LICENSE](LICENSE)。
  - 新增面向用户的 [README.md](README.md) 与 [CHANGELOG.md](CHANGELOG.md)。
  - 新增面向 AI 的工具权威指南 [docs/AI-GUIDE.md](docs/AI-GUIDE.md)，完整覆盖全部 7 个模块、27 个工具的精确参数 Schema 与调用边界。
  - 新增通用安全规则模板 [docs/RULES.md](docs/RULES.md)、空白人格模板与虚构示例 [docs/templates/SOUL.example.md](docs/templates/SOUL.example.md)，以及可粘贴片段 [docs/templates/AGENTS-snippet.md](docs/templates/AGENTS-snippet.md)。
- **首次全新空数据根自动初始化**：
  - 当检测到全新的空数据目录时，`cerebrum` 自动生成最小可用初始文件（`affect.json`、`personality.json`、`self.json`、`episodes.jsonl`），无需手动配置 `XU_CORE_ALLOW_EMPTY_STORE=1` 即可完成初次启动。
- **扩展能力按需开关**：
  - `health_check.py` 支持通过 `XU_MIRROR_DIR` 按需开启异地镜像滞后检查。
  - `health_check.py` 支持通过 `XU_EXTRA_CREDENTIALS` 按需开启自定义第三方凭据存在性检查。
  - `delivery-gate` 支持通过 `DELIVERY_GATE_DIR` 指定外部检查脚本目录（默认禁用）。

### Changed

- **默认路径与 Store 通用化**：
  - 默认数据根优先级调整为：`$XU_CORE_HOME` > 旧版环境变量别名（`CEREBRUM_WORKSPACE` / `DSH_WAKE_ROOT` / `DSH_SCALE_ROOT` / `DSH_SHIELD_ROOT`）> `$DSH_HOME/xu-core-workspace`。
  - 默认 store 名称由内部固定命名变更为通用 `default`。
- **保守默认策略（Opt-in）**：
  - `wake` 默认策略改为 `enabled: false` 且 `self.enabled: false`，避免新装环境自动定时唤醒并消耗模型额度。
  - `shield` 默认策略改为 `enabled: false`，避免默认注入外部通道防护提示。
  - `delivery-gate` 在 `cordis.patch.yml` 中保持 `disabled: true`。
- **面板与文档中性化**：
  - Web 管理面板主标题统一为 `Xu-Core`（五个页签：总览 / 大脑 / 自唤醒 / 体检 / 护甲）。
  - 全面重写 [CREDENTIALS.md](CREDENTIALS.md) 与 [docs/RESTORE.md](docs/RESTORE.md)，采用通用占位符与标准路径说明，剥离所有私有称呼、私人背景与本机绝对路径。
- **包发布元数据**：
  - `package.json` 调整为可公共分发状态（纳入 `README.md`、`LICENSE`、`CHANGELOG.md`、`docs/` 等文件）。

### Fixed

- **Python 运行时路径隔离**：显式设置 `DSH_HOME` 时，`resolvePython()` 与 `scripts/py.cmd` 仅在该 `DSH_HOME` 下的 `dsh-runtimes` 查找 Python，不再错误回落到宿主用户目录 `~/.dsh`，防止沙盒或测试环境跨目录读取运行时。
- **首次安装门槛**：修复空数据根未提前创建核心 JSON/JSONL 文件时直接报错无法初始化面板的问题（同时保留对损坏文件的严格拦截）。

### Security

- **损坏文件 Fail-Closed 保护不变**：任何已有核心文件出现空文件、非法 JSON、类型错误或存在 `.corrupt-*` 文件时，继续严格执行字节级 `.corrupt-*` 备份并拒绝启动，绝不回退空默认值覆盖数据。
- **严格同源与回环限制不变**：所有 Web 路由继续强制校验 `Host` 为带端口回环地址；写路由严格校验同源 `Origin` 或 DSH Desktop 私有 `dsh-desktop-session` Cookie（43 位 base64url）；`cerebrum` API 默认只读且仅监听 `127.0.0.1`。
- **零凭据打包**：`scripts/make-restore-pack.mjs` 与 `scripts/doctor.mjs` 持续跳过所有敏感凭据文件名，不读取、不打印、不打包任何密钥内容。

### Breaking & Compatibility vs 0.3.0

- **与内部自用版 `0.3.0` 的差异**：
  1. 若从内部自用版 `0.3.0` 迁移至 `0.4.0`，且原数据不在 `$DSH_HOME/xu-core-workspace`，**必须**显式设置 `XU_CORE_HOME` 指向原有数据根（存在非 `default` 命名的 store 时，自动识别唯一含 `episodes.jsonl` 的子目录，多于一个时需设 `XU_CORE_STORE`）。
  2. 升级到 `0.4.0` 后，如需继续使用 `wake` 自动唤醒或 `shield` 外部通道防护，需在对应配置文件或面板页签中显式开启。
  3. 公共版 `0.4.0` 不再内置私人规则与个人话术文本，原有 `SOUL.md` / 规则配置需保留在用户自己的数据目录 `<XU_CORE_HOME>/memory/wiki/` 中。
- **宿主兼容性**：本版本仅针对 **`DSH 0.3.0-rc.2`** 完成集成与验收测试。
