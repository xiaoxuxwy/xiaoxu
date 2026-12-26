# VPN 守卫（dsh-vpn-exit-guard）详细说明

盯住你选的那个 Wi-Fi 上的 VPN：按设定的要求定时检查出口；不合格就断开所选 Wi-Fi 并停下，等你重连后再手动上岗。左侧栏「VPN 守卫」页可以开关、改巡逻间隔、选 Wi-Fi、选节点、选守卫方式、填精确出口 IP。

## 三种守卫要求

- **地区守卫**（默认）：实测出口在你选的地区（香港 HK / 美国 US / 台湾 TW / 日本 JP）内即可，不管具体哪个节点。
- **详细节点守卫**：出口地区必须一致，并且 VPN 软件当前选中的节点等于你选的具体节点。软件自己换了节点就算不合格；没有可用的节点接口时也按不合格算。
- **精确出口 IP**（可选，两种方式都能叠加）：填一个 IPv4/IPv6 保存后，每轮还要求实测出口 IP 与它完全相同；留空不限。

切换节点后实测出口；一致才算成功并记住，不一致会自动切回上一个节点。切节点时若旧的精确 IP 与新节点出口不符，会被清空并写日志。

## 自动识别（不绑定某个 VPN 品牌）

启动和刷新页面时做三层识别：

1. **已安装的 VPN 软件**：读 Windows 卸载注册表（HKLM / WOW6432Node / HKCU 的 Uninstall 项，只读），按名称关键词（vpn、clash、mihomo、v2ray、xray、sing-box、nekoray、hiddify、shadowsocks、wireguard、openvpn、proton、nord、surfshark、expressvpn、tailscale、zerotier、outline、warp、ikuuu、快连 等）筛选，显示名称与版本，并按正在运行的进程标「运行中 / 没在跑」。仅作展示，不启动、不关闭、不切换任何软件。非 Windows 暂不扫描已安装列表。
2. **正在运行的 VPN 迹象**：常见 VPN 进程名；本机代理端口（系统代理设置、环境变量或常见端口）；TUN 网卡描述（TAP / TUN / WireGuard / wintun / Meta / Clash / sing-box 等）。任一在线即视为 VPN 在跑。
3. **节点接口**（Clash 兼容 API）：按以下顺序查找——配置文件里的 `external-controller` / `external-controller-pipe` / sing-box `clash_api.external_controller` → 运行中的命名管道（mihomo / clash / verge / sing-box 等）→ 常见本地端口 9090 / 9097 / 9099 等。`secret` 从本地配置读取。找到后从 `/proxies` 取含地区节点的 Selector 分组，并支持切换。

没有 Clash 兼容 API 的客户端（如只提供本地 HTTP 代理的客户端）：地区守卫和精确 IP 守卫仍可用（出口查询优先走本机代理，直连兜底）；节点列表、切换节点和详细节点守卫不可用，页面会列出检测到的进程与代理端口。

## 每轮查什么

- VPN 迹象是否在线；
- 出口查询：ipinfo.io 与 Cloudflare trace 并行（优先经本机代理 curl，直连 https 兜底），都不行再问 api.country.is；
- 验收：`loc == 所选地区`；详细节点守卫再加 `客户端当前节点 == 所选节点`；填了精确 IP 再加 `ip == 精确 IP`。

同一轮连试 3 次（间隔 12 秒），有一次全过就算正常；3 次都失败才算断。

## 断了做什么

- Windows：把所选 Wi-Fi 配置改为手动连接（`netsh wlan set profileparameter name=<ssid> connectionmode=manual`），再 `netsh wlan disconnect`；
- macOS：`networksetup -setairportpower en0 off`；
- Linux：`nmcli radio wifi off`。

之后状态记为「已触发断网」，守卫停下，等待手动「重新上岗」。Windows 下被改成手动连接的 Wi-Fi 需要你重连（必要时在系统 Wi-Fi 设置里改回自动连接）。

## 页面设置

- 启用开关、巡逻间隔（1–1440 分钟）
- 盯哪个 Wi-Fi（已保存的 + 扫得到的，可手填）
- 守卫方式（地区守卫 / 详细节点守卫）、重新侦测 VPN
- 出口节点（地区 + 具体节点 + 切换节点）
- 精确出口 IP + 保存 IP
- 立即体检（只看不断网）、重新上岗
- 近期日志（30 条）

## 数据与隐私

- 状态和日志在 `~/.dsh/vpn-guard/state.json`、`guard.log`（Windows 为 `%USERPROFILE%\.dsh\vpn-guard\`）。
- 节点接口的 secret 仅在运行时从本机配置读取，不写入状态或日志。
- 出口查询只发往公开 IP 查询服务，不发送任何本机内容。

## 安装到其他 DSH

纯 Node 内置模块，无第三方 npm 依赖。把插件目录拷过去：

```
plugin_manager install_bundle target=<目录>
plugin_manager set_plugin target="include:vpn-guard" enabled=true
```

默认设置：已停用、未选 Wi-Fi、地区守卫、HK。先选 Wi-Fi 与地区/节点，点「立即体检」确认结果，再启用。

## 已知限制

- 只在 Windows 真机验证过；macOS / Linux 分支未验证。
- 识别 VPN 软件依赖关键词、进程名、端口与注册表，特殊命名或非标准模式的客户端可能识别不到。
- 详细节点守卫 / 切换节点只支持 Clash 兼容 API；不支持自动切换节点或自动切换 VPN（设计如此）。
