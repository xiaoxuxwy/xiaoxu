# xiaoxu — DeepSeek Harness plugins

Small, local-first plugins for DeepSeek Harness (DSH). Each plugin is a self-contained subpackage under `plugins/`.

## Plugins

### [dsh-vpn-exit-guard](plugins/dsh-vpn-exit-guard)

Watches the VPN exit on a chosen Wi-Fi network and disconnects that Wi-Fi when the exit stops matching the requirement (region, detailed node, or exact egress IP). Auto-detects installed VPN software, running VPN signs, and Clash-compatible node APIs. It never switches nodes or VPN software by itself.

### [dsh-redact-panel](plugins/dsh-redact-panel)

Local document redaction sidebar panel: on/off switch, pending/redacted lists, custom redaction terms, batch masking for `.docx`, `.xlsx`, `.pdf`, `.txt`, `.md`, `.csv`. Ships the `redact.py` engine; everything runs on your machine and the mapping tables stay in a folder you choose.

## Install (from this monorepo)

Copy the plugin subfolder locally and use `plugin_manager install_bundle target=<folder>`, or install from the subdirectory with DSH's plugin manager (`github:xiaoxuxwy/xiaoxuxu/plugins/dsh-vpn-exit-guard`, `github:xiaoxuxwy/xiaoxuxu/plugins/dsh-redact-panel`).

## License

MIT — see each plugin's `LICENSE`. The panel and VPN guard require Windows for the tested feature set; details and limits are in each plugin's `README.md`.
