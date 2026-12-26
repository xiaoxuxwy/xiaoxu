# dsh-vpn-exit-guard

A DeepSeek Harness plugin that watches the VPN exit on a chosen Wi-Fi network and cuts that Wi-Fi when the exit stops matching the requirement. It does not switch nodes or VPN software by itself.

## What it does

- **Wi-Fi binding**: only checks while connected to the chosen Wi-Fi; on other networks it skips without judging or disconnecting.
- **Three guard requirements**:
  - *Region guard*: egress country must equal the selected region (HK / US / TW / JP).
  - *Detailed node guard*: in addition, the VPN client's currently selected node must equal the chosen node.
  - *Exact egress IP* (optional, works with either mode): measured egress IP must equal the saved IPv4/IPv6 address.
- **Auto-detection on startup**:
  - Installed VPN software from the Windows uninstall registry, marked running / not running.
  - Running VPN signs: known VPN processes, system/local proxy ports, TUN adapters. Egress lookups go through the local HTTP proxy when one is detected.
  - Clash-compatible node APIs (Clash / mihomo / sing-box and similar clients): from config files, live Windows named pipes, or common local API ports. Lists selectable region nodes and switches them via the client API, verifying the new egress before accepting the switch.
- **On failure**: after 3 attempts (12 s apart), sets the chosen Wi-Fi profile to manual (Windows) and disconnects it, then stops until manually re-armed.
- **Sidebar panel**: enable/disable, interval (1–1440 minutes), Wi-Fi picker, guard mode, region/node switch, exact IP, "re-detect VPN", check-only probe, log tail.

## Guardrails and limits

- The plugin never changes nodes or VPN software automatically. Node switching happens only when you click "Switch node", because rapid exit-IP hopping is bad for account reputation.
- Detailed node guard and node listing need a Clash-compatible API. Clients without one (for example iKuuuVPN, a local-proxy only client tested on Windows) still work for region / exact-IP guard, but their nodes cannot be listed or verified.
- Egress requirement is region code only (HK/US/TW/JP) or an exact IP you supply.
- Wi-Fi commands: Windows (netsh) is what has been tested. macOS (`networksetup`) and Linux (`nmcli`) branches exist but were not verified on this machine.
- State and logs live in `~/.dsh/vpn-guard/`.

## Install

From a local copy of this folder:

```
plugin_manager install_bundle target=<path-to-dsh-vpn-exit-guard>
plugin_manager set_plugin target="include:vpn-guard" enabled=true
```

Or, in a profile that supports npm/pnpm plugin installs, from this repository's subdirectory (monorepo package):

```
dsh plugin add github:xiaoxuxwy/xiaoxu/plugins/dsh-vpn-exit-guard
```

After enabling, open "VPN 守卫" in the sidebar. Pick the Wi-Fi, choose a guard mode and region/node (or leave exact IP empty), run "Check now" to confirm the facts, then enable the guard.

## Privacy

- All state stays on the local machine: `~/.dsh/vpn-guard/state.json` and `guard.log`.
- The secret of the Clash-compatible API is read from the local client config at runtime and is never written to state or logs.
- Network requests only go to public IP-echo services (ipinfo.io, Cloudflare trace, api.country.is) and to the local VPN client API/pipe to list/switch nodes.

## Chinese / 中文

给 DeepSeek Harness 的 VPN 出口守卫：盯住你选的 Wi-Fi，按「地区 / 详细节点 / 精确出口 IP」验收 VPN 出口；不合格就断开该 Wi-Fi 并停手等你重连。启动时自动识别电脑里装的 VPN 软件和正在运行的节点接口，支持 Clash 兼容 API 的软件可列节点、手动切节点；iKuuuVPN 这类只开本地代理的软件可做地区 / 精确 IP 守卫。不做自动切换节点或自动切换 VPN。详见 [docs/DETAIL.md](docs/DETAIL.md)。

MIT License.
