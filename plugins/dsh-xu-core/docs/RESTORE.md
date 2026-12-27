# dsh-xu-core 灾难恢复手册（RESTORE）

适用版本：`dsh-xu-core` `v0.6.0` · 宿主：`DSH 0.3.0-rc.2` / `DSH 0.4.0-rc.1`（Windows 桌面版）  
通用占位符约定：
- `<XU_CORE_HOME>`：数据根目录（默认 `<DSH_HOME>\xu-core-workspace`；若显式设置了 `XU_CORE_HOME` 则以它为准）
- `<DSH_HOME>`：DSH 配置根（默认 `%USERPROFILE%\.dsh` 或 `~/.dsh`）
- `<store>`：记忆库子目录名（全新安装默认 `default`）

> ⚠️ **隐私与加密安全提示**：  
> 您的 `cerebrum` 记忆库（`episodes.jsonl`）、日记、快照及本地状态文件均为**明文存储**。请务必自行妥善保管包含个人数据的备份介质。**本手册与 `scripts/make-restore-pack.mjs` 仅处理包体副本、哈希清单与配置模板，不替代操作系统级全盘加密（如 BitLocker / FileVault）或加密离线备份方案。**

---

## 0. 恢复包里有什么

通过 `scripts/make-restore-pack.mjs` 生成的恢复包目录位于 `<out>\<时间戳>-xu-core-restore\`，结构如下：

| 路径 | 内容 |
|---|---|
| `code\` | `dsh-xu-core` 整包副本（`lib\`、`modules\`、`scripts\`、`docs\`、`cordis.patch.yml`、`cordis.patch.yml.template`、`requirements.txt`、`CREDENTIALS.md` 等；已排除 `node_modules`、`__pycache__`、`.git` 与软链接） |
| `backup-manifest.json` | 打包时间戳、包文件 sha256 清单（`code/...`）、关键数据文件只读校验哈希（`data/...`，**不含活数据正文**）、文本行数统计基准（`counts`） |
| `profile-metadata.json` | DSH profile 元数据快照：`dsh.profile.bundles`、`dependencies` 中 `dsh-*` 依赖、`node_modules` 链接目标，以及用户层 `cordis.patch.yml` 的哈希（**不复制配置正文**） |
| `RESTORE.md` | 本手册副本 |
| `cordis.patch.yml.template`、`requirements.txt`、`CREDENTIALS.md` | 模板与说明副本 |

**严格不包含**：活的 `cerebrum` 数据内容、wiki 正文、任何 `.credentials.yaml` / Key / Token / Cookie 值。您的历史数据备份请通过您自己的全量数据归档（如本地备份压缩包或 `memory\snapshots\` 快照）另行保存与恢复。

---

## 1. 准备同版 DSH 与运行环境

1. 在新设备或新沙盒目录安装同版 **DSH `0.3.0-rc.2` 或 `0.4.0-rc.1`**（Windows 桌面版；0.4 线当前为 RC）。
2. 启动 DSH 并走官方登录流程，自动生成新的 `<DSH_HOME>\.credentials.yaml` 与模型 API Key（**不要跨机明文搬运旧的 `.credentials.yaml`**，详见 [../CREDENTIALS.md](../CREDENTIALS.md)）。
3. **Python 环境**：本包所有 Python 脚本仅依赖 **Python 3.10+ 标准库（stdlib-only）**，无需运行 `pip install` 安装任何第三方包。解释器按以下顺序自动查找：
   - `XU_CORE_PYTHON` > `DSH_PYTHON` > `<DSH_HOME>\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe`（显式设置了 `DSH_HOME` 时不再回落到 `~/.dsh`）> 系统 `PATH` 中的 `python` / `py -3`。
4. **Node.js 环境**：使用 Node `>=20`，或配合 `ELECTRON_RUN_AS_NODE=1` 调用 `DSH_NODE_EXECUTABLE`。

---

## 2. 还原数据根（`<XU_CORE_HOME>`）

1. 确定目标数据根目录 `<XU_CORE_HOME>`，并建议在系统或启动脚本中显式设置环境变量 `XU_CORE_HOME=<XU_CORE_HOME>`（清除旧别名 `CEREBRUM_WORKSPACE` / `DSH_WAKE_ROOT` / `DSH_SCALE_ROOT` / `DSH_SHIELD_ROOT`，避免优先级冲突）。
2. **还原代码层**：将恢复包的 `code\` 复制到目标安装路径（例如 `<XU_CORE_HOME>\tools\dsh-xu-core\` 或任意独立的包目录 `<pkg_dir>`）。
3. **还原数据层**（如从历史数据备份恢复）：将您的加密数据归档解压至 `<XU_CORE_HOME>`，确保以下核心目录就位：
   - `<XU_CORE_HOME>\memory\cerebrum\<store>\`（包含 `episodes.jsonl`、`affect.json`、`personality.json`、`self.json`）
   - `<XU_CORE_HOME>\memory\wiki\`（您自定义的 `SOUL.md` 与文档）
   - `<XU_CORE_HOME>\memory\state\`、`<XU_CORE_HOME>\memory\logs\`、`<XU_CORE_HOME>\memory\snapshots\`
4. **Store 识别与损坏保护**：
   - 若 `<XU_CORE_HOME>\memory\cerebrum\` 下存在多个含 `episodes.jsonl` 的子目录，必须显式设置 `XU_CORE_STORE=<store>`。
   - **全新安装**：若 `<XU_CORE_HOME>` 下尚无 store 目录，自 `v0.4.0` 起首次启动会自动以 `default` 为名初始化最小可用文件，无需设置 `XU_CORE_ALLOW_EMPTY_STORE=1`。
   - **损坏文件拦截**：若从备份恢复时存在不完整、0 字节或非法 JSON 的核心文件，系统会按原字节备份为 `.corrupt-*` 并拒绝启动；此时请先核对损坏原因并重新解压完整备份。
5. *可选*：若需 `doctor.mjs` 核对恢复前后的文件 sha256 一致性，可将恢复包内的 `backup-manifest.json` 复制到 `<XU_CORE_HOME>\backup-manifest.json`。

---

## 3. 接入 `dsh-xu-core`（A+ 12 行结构）

确认 DSH 已完全退出后，操作目标 profile 目录（通常为 `<DSH_HOME>\profiles\desktop`）：

### 3.1 全新 profile 安装

1. 编辑 `<profile>\package.json`：
   - 在 `dsh.profile.bundles` 中加入 `"dsh-xu-core"`。
   - 在 `dependencies` 中加入 `"dsh-xu-core": "link:<pkg_dir>"`（或使用 npm / tarball 正常安装）。
2. 若使用本地 `link:` 方式，在 `<profile>\node_modules\dsh-xu-core` 创建指向 `<pkg_dir>` 的 Junction（Windows PowerShell）：
   ```powershell
   $profileDir = "<DSH_HOME>\profiles\desktop"
   $pkgDir     = "<pkg_dir>"
   New-Item -ItemType Junction -Path "$profileDir\node_modules\dsh-xu-core" -Target $pkgDir
   ```
3. 包内 `cordis.patch.yml` 已包含完整的 12 行（1 根行 `xu-core` + 10 个启用子行 + `delivery-gate` 且 `disabled: true`），DSH 会自动合并，无需手抄到用户层 `cordis.patch.yml`。

### 3.2 从旧版独立拆分包迁移

若原 profile 中曾安装过旧版拆分的独立包，迁移前请先备份 `<profile>\package.json`、`<profile>\cordis.patch.yml` 与联接清单，然后清理旧项：
1. 从 `dsh.profile.bundles` 和 `dependencies` 移除旧的独立包名（如 `dsh-cerebrum`、`dsh-ctx-gauge`、`dsh-think-skeleton`、`dsh-hoursnap`、`dsh-health`、`dsh-everyturn`、`dsh-wake`、`dsh-clock`、`dsh-scale`、`dsh-shield`、`dsh-delivery-gate`）。
2. 仅删除 `<profile>\node_modules\` 下对应的旧链接/目录，不要删除真实数据目录。
3. 清理用户层 `<profile>\cordis.patch.yml` 中残留的旧 `ctx-gauge` / `wake` 等手工条目，避免与包内 12 行产生同 ID 双实例冲突。

---

## 4. 核对配置文件与模板

1. **`<DSH_HOME>\cerebrum\config.json`**（按需配置 `dataDir`、`docsRoot` 与本机空闲端口，默认 `18734`）：
   ```json
   {
     "autoCapture": { "enabled": true, "maxTextChars": 2000, "toolResultChars": 300, "minChars": 6 },
     "docsRoot": "<XU_CORE_HOME>",
     "dataDir": "<XU_CORE_HOME>/memory/cerebrum/<store>",
     "api": { "enabled": true, "port": 18734, "token": "" },
     "ui": { "enabled": true },
     "prompt": { "maxChars": 900 }
   }
   ```
   > 路径建议使用 `/` 或正确转义的 `\\`。若配置了 `api.token`，切勿将其粘贴进公开文档或恢复包。
2. **模板核对**：`cordis.patch.yml.template` 为结构参考，不包含任何真值。`doctor.mjs` 会比对 `cordis.patch.yml` 与 `cordis.patch.yml.template` 的缩进与内容一致性。
3. **凭据回填**：对照 [../CREDENTIALS.md](../CREDENTIALS.md)，仅按需补充本机工作所需的扩展凭据（如有）。

---

## 5. 冷启动与运行 `doctor.mjs` 只读验收

完成以上步骤并确认设置了 `XU_CORE_HOME`（若需）后，**先执行离线只读检查**，再冷启动 DSH：

```powershell
$root    = "<XU_CORE_HOME>"
$dshHome = "<DSH_HOME>"
$pkgDir  = "<pkg_dir>"

$env:XU_CORE_HOME = $root
$env:ELECTRON_RUN_AS_NODE = "1"
& $env:DSH_NODE_EXECUTABLE "$pkgDir\scripts\doctor.mjs" --home $root --dsh-home $dshHome --json
```

冷启动 DSH 后，可执行在线探测（仅探本机回环地址，超时 5 秒）：

```powershell
& $env:DSH_NODE_EXECUTABLE "$pkgDir\scripts\doctor.mjs" --home $root --dsh-home $dshHome `
  --web-url http://127.0.0.1:<DSH_WEB_PORT> --cerebrum-api http://127.0.0.1:18734 --json
```

### 验收标准

- `doctor.mjs` 退出码为 `0`（`ok: true`，`counts.fail === 0`）。
- 重点检查项全绿：`package.json`、`cordis.patch.yml`（12 行）、`cordis.patch.yml template`、`home`、`cerebrum store`、`episodes.jsonl`、`package core files`、`client tabs`（包含 `总览` / `大脑` / `自唤醒` / `体检` / `护甲` 与 `data-xu-tab`）。
- 在 DSH 中确认侧边栏可见 **Xu-Core** 入口，五个页签均可正常打开且无控制台报错；通过 `cerebrum_state` 核对恢复后的记忆计数与 `backup-manifest.json` 中的 `counts` 一致。

---

## 6. 生成新恢复包与演练命令

当需要为当前稳定环境制作新的恢复打包清单时（只读数据根与 DSH 配置根，仅写入 `--out` 指定的外部目录）：

```powershell
$env:ELECTRON_RUN_AS_NODE = "1"
& $env:DSH_NODE_EXECUTABLE "<pkg_dir>\scripts\make-restore-pack.mjs" `
  --home "<XU_CORE_HOME>" `
  --dsh-home "<DSH_HOME>" `
  --out "<外部输出目录，不能位于 XU_CORE_HOME 或包目录内>"
```

---

## 7. 失败回滚

若冷启动后发现插件未加载、实例重复、记忆计数异常或面板空白：

1. 正常退出 DSH（含系统托盘）。
2. 将 `<profile>\package.json`、`<profile>\cordis.patch.yml` 与 `node_modules` 还原至迁移前备份。
3. 将 `<DSH_HOME>\cerebrum\config.json` 恢复原状；若数据目录在测试过程中被写入异常，停止所有进程后从干净的数据备份重新解压覆盖。
4. 若是在独立沙盒目录中做恢复演练，直接删除沙盒 `<XU_CORE_HOME>` 与测试 `<DSH_HOME>` 即可，绝不会影响生产环境。
