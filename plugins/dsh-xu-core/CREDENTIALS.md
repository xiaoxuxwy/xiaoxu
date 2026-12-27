# dsh-xu-core 凭据与敏感信息边界说明

> **核心承诺**：本软件包**不包含、不保存、也不向任何外部服务器发送任何 API Key、Token、Cookie 或账号凭据**。

---

## 1. 宿主 DSH 核心凭据

| 名称 | 位置 | 管理方式与恢复规则 |
|---|---|---|
| `.credentials.yaml` | `$DSH_HOME/.credentials.yaml`（Windows 默认 `%USERPROFILE%\.dsh\.credentials.yaml`） | 由 DSH `0.3.0-rc.2` / `0.4.0-rc.1` 官方登录流程生成并管理，存放宿主账号与模型 API Key。**严禁手动明文复制、严禁进入恢复包、严禁粘贴进日志或对话。** 迁移新机时直接通过 DSH 登录界面重新认证或填写模型 Key。 |

---

## 2. 可选扩展凭据检查（`XU_EXTRA_CREDENTIALS`）

自 `v0.4.0` 公共版起，`scripts/health_check.py` 默认**不再**预设任何私人第三方工具凭据清单。

如果您的本地工作流依赖自定义的外部工具或第三方通道凭据文件（通常存放在 `$DSH_HOME/` 下），并希望将其纳入「体检」页签的缺失检查中，可以通过环境变量 `XU_EXTRA_CREDENTIALS` 显式声明：

- 未设置 `XU_EXTRA_CREDENTIALS` 时：体检跳过额外凭据检查（保持洁净、不误报）。
- 设置 `XU_EXTRA_CREDENTIALS` 后（例如填入需要检查的文件名清单）：`health_check.py` 仅校验对应文件是否存在于 `$DSH_HOME` 中，**绝不读取或输出文件内容**。

---

## 3. 可选本地 API 令牌（`cerebrum`）

`cerebrum` 模块在 `127.0.0.1`（默认端口 `18734`）提供只读视图 API。如果您希望为该回环接口增加一层本地共享密钥保护，可在 `$DSH_HOME/cerebrum/config.json` 中设置：

```json
{
  "api": {
    "enabled": true,
    "port": 18734,
    "token": "<由您本机随机生成的本地令牌>"
  }
}
```

- 设置后，请求需携带 `x-cerebrum-token` 请求头（或在面板前端对应的本地存储中配置）。
- 该配置仅保存在您自己的 `$DSH_HOME` 中，请勿提交到版本库或共享给他人。

---

## 4. 恢复打包与诊断脚本的敏感文件排除机制

为防止误将敏感文件带入备份清单或日志，`scripts/make-restore-pack.mjs` 与 `scripts/doctor.mjs` 内置敏感文件名过滤规则，命中以下模式时**一律跳过、不读取内容、不写入恢复包**：

- `.credentials.yaml`、`credentials.yaml`、`.credentials.yml`、`credentials.yml`
- `.env` 及 `.env.*`
- 任何扩展名为 `.txt`、`.json`、`.yaml`、`.yml`、`.ini`、`.cfg`、`.conf`、`.env`，且文件名包含以下关键词之一的文件：
  `key`、`token`、`secret`、`cookie`、`credential`、`password`、`passwd`、`auth`

---

## 5. 新机迁移与回填步骤

1. 在目标机器安装同版 DSH（`0.3.0-rc.2` 或 `0.4.0-rc.1`），通过 DSH 官方登录流程重建 `$DSH_HOME/.credentials.yaml` 与模型 Key。
2. 如使用了自定义扩展工具且配置了 `XU_EXTRA_CREDENTIALS`，请通过密码管理器自行将对应凭据文件放回 `$DSH_HOME/`。
3. 如启用了 `cerebrum` 的 `api.token`，请在 `$DSH_HOME/cerebrum/config.json` 中重新生成本地随机令牌。
4. 运行只读诊断确认环境健康：
   ```powershell
   $env:ELECTRON_RUN_AS_NODE = "1"
   & $env:DSH_NODE_EXECUTABLE "scripts/doctor.mjs" --home "<XU_CORE_HOME>" --dsh-home "<DSH_HOME>"
   ```
5. 任何排查或求助过程中，**切勿**将 `.credentials.yaml`、`token` 或 Cookie 原文贴入对话或公开 Issue。
