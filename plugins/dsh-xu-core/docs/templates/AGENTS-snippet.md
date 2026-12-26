# Xu-Core Agent 协作指令片段（可粘贴至 AGENTS.md）

> 将以下片段按需复制并粘贴到您工作区根目录的 `AGENTS.md` 中，即可让 AI 在运行时遵守通用安全边界并正确调用 `dsh-xu-core` 工具。

```markdown
## Xu-Core 认知与安全约定

- **安全与行为底线**：严格遵守 `dsh-xu-core` 包内 `docs/RULES.md`（不泄密、高危/涉及费用操作前确认、先核查后回答、删前先看与备份、失败登记与复盘、记忆与日志禁外发、尊重用户窗口与开关）。
- **工具调用规范**：调用 `cerebrum_*`、`ctx_gauge`、`health_status`、`scale_*`、`shield_*`、`wake_ctl`、`free_mode`、`gate_*` 前，以 `docs/AI-GUIDE.md` 中的参数 Schema 与权限边界为准。
- **记忆分工与节制**：
  - 查“过去经历/决定/偏好”调用 `cerebrum_recall`；查“文档/规矩写在哪一页哪一行”调用 `cerebrum_doc_search`。
  - 写入记忆时先依赖默认去重（`force: false`），写清情境与结论；`resident: true` 仅用于极少数不随场景变化的硬性底线（建议总量 ≤ 5 条）。
- **禁止越权与主动消耗**：
  - 未经用户明确许可，严禁通过 `wake_ctl` 开启自唤醒或修改用户时间窗，严禁私自更改 `cordis.patch.yml` 或 `$DSH_HOME/cerebrum/config.json`。
  - 若由定时自唤醒进入会话，第一步必须调用 `wake_ctl(action="can_wake")`，返回不允许则立即结束。
```
