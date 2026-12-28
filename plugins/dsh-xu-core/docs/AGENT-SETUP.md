# 给使用者的 AI 接入说明（AGENT-SETUP）

> 面向安装 `dsh-xu-core` 的使用者的 AI Agent。先读 [README](../README.md) 的「安装与配置」「数据存放」和 [AI-GUIDE](AI-GUIDE.md)；本页只讲装完后怎么接上使用者的记忆、哪些事不能自己动。

## 1. 确认装好的是最新版

- 最新版是 `dsh-xu-core@0.6.3`（`npm view dsh-xu-core version` 应返回 `0.6.3`；不要锁定旧版 `0.4.0`）。
- 安装 / 更新后**重启 DSH**（完整退出，含托盘进程）。左侧边栏应出现 **Xu-Core**，含总览 / 大脑 / 自唤醒 / 体检 / 护甲五页签。

## 2. 找使用者的记忆目录（不会扫描全盘，只认下面这些位置）

按优先级：

1. cordis 行配置 `cerebrum` 的 `dataDir` / `docsRoot`（使用者在 `cordis.patch.yml` 里配的，别擅自改）
2. 环境变量 `XU_CORE_HOME=<root>`
3. 旧别名：`CEREBRUM_WORKSPACE` / `DSH_WAKE_ROOT` / `DSH_SCALE_ROOT` / `DSH_SHIELD_ROOT`
4. `$DSH_HOME/cerebrum/config.json` 里的 `dataDir`，形如 `<root>/memory/cerebrum/<store>`（插件会据此回推 `<root>`）
5. 默认 `$DSH_HOME/xu-core-workspace`

**已有 dsh-xu-core 数据**：只要上面任一命中 `<root>/memory/cerebrum/<store>/episodes.jsonl`，就沿用这套，**不要覆盖、不要清空**。要明确指定已有根：

- 设 `XU_CORE_HOME=<root>`（`<root>` 下应已有 `memory/cerebrum/<store>/`），或
- 写 `$DSH_HOME/cerebrum/config.json` 的 `dataDir` 为 `<root>/memory/cerebrum/<store>`。

**全新安装且没有任何配置**：建议先定好 `XU_CORE_HOME=<root>` 再启动——不同子模块的默认目录兜底不完全一致，显式配置最稳。

**别的 agent 的自有记忆**：插件不会自动识别或转换格式。目录结构对得上（`<root>/memory/cerebrum/<store>/episodes.jsonl`）的按上面配路径；结构不同就交给使用者决定：迁移、还是从空库开始。

## 3. 全新库会发生什么

- 首次启动自动创建最小可用文件（位于 `<root>/memory/cerebrum/<store>/`）：`affect.json`、`personality.json`、`self.json`、`episodes.jsonl`。
- 默认人格与规则是通用模板，不要假扮成别人。要个性化，由使用者或其 agent 写 `<root>/memory/wiki/SOUL.md`、规则文件等（模板见 `docs/templates/SOUL.example.md`、`docs/RULES.md`）。
- 默认策略：`wake` 自唤醒关闭、`shield` 护甲关闭、`delivery-gate` 禁用，不会自己定时醒来或打扰使用者。
- 损坏保护：已有核心文件为空 / 非法 JSON / 存在 `.corrupt-*` 时会拒绝启动；**不要删除或覆盖**，先备份并向使用者报告。

## 4. 红线（详见 AI-GUIDE）

- 不要擅自改 `cordis.patch.yml`、`$DSH_HOME/cerebrum/config.json`，也不要启用被禁用的模块；要改先问使用者。
- 不要外发记忆、日志、凭据。
- 开启自唤醒（`wake_ctl(action="set")`）、放宽次数、修改主人窗口等耗费额度的动作，先经使用者同意。

## 5. 装完自检

- 重启后应能调用 `cerebrum_recall` / `cerebrum_remember`，Xu-Core「大脑」页有状态。
- 打开「体检」页：如果大脑页有数据、体检页却全是「尚未初始化 / 可选未配置」，先回头查第 2 步——根目录可能对不上。
