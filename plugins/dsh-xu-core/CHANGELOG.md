# Changelog

All notable changes to `dsh-xu-core` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
