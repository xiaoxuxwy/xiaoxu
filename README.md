# xiaoxu — DeepSeek Harness plugins

Small, local-first plugins for DeepSeek Harness (DSH). Each plugin is a self-contained subpackage under `plugins/`.

## Plugins

### [dsh-xu-core](plugins/dsh-xu-core)

Local-first cognitive core bundle for single-user desktop DSH: persistent memory, affect/neuromodulator state, rule injection, system self-check, optional wake scheduling, external-channel guard, and a unified five-tab panel. All memory data is stored locally as plain text; automatic wake and guard are off by default.

Install from npm with `dsh plugin add dsh-xu-core`, or install the subfolder under `plugins/dsh-xu-core`.

### [dsh-vpn-exit-guard](plugins/dsh-vpn-exit-guard)

Watches the VPN exit on a chosen Wi-Fi network and disconnects that Wi-Fi when the exit stops matching the requirement (region, detailed node, or exact egress IP). Auto-detects installed VPN software, running VPN signs, and Clash-compatible node APIs. It never switches nodes or VPN software by itself.

### [dsh-redact-panel](plugins/dsh-redact-panel)

Local document redaction sidebar panel: on/off switch, pending/redacted lists, custom redaction terms, batch masking for `.docx`, `.xlsx`, `.pdf`, `.txt`, `.md`, `.csv`. Ships the `redact.py` engine; everything runs on your machine and the mapping tables stay in a folder you choose.

### [dsh-our-ear](plugins/dsh-our-ear) — Side Ear

A local ear for DSH agents: timestamped transcription, acoustic measurements, anonymous speaker clustering, sound events and anchor frames for audio and video — with on-demand deep listening, opt-in real-time capture (Chinese streaming ASR), link fetch, a layered pipeline panel and a pre-load memory budget gate. Everything runs through a loopback-only local sidecar (`127.0.0.1:18760`, `X-Ear-Token` auth, no CORS) on Windows 10/11 x64 + DSH 0.4.x. See the plugin's [README](plugins/dsh-our-ear/README.md) for what it solves, how it works and its limits, and [docs/AGENT-GUIDE.md](plugins/dsh-our-ear/docs/AGENT-GUIDE.md) for the agent runbook. Install from npm: `dsh plugin add dsh-our-ear`.

### [dsh-our-sense](plugins/dsh-our-sense) — 观听·见微 / GuanTing JianWei

Local ear + eye + evidence archive for DSH agents: one unified timestamped timeline combining transcription, acoustic measurements, anonymous speakers, sound events, shots, keyframes, OCR and object tracks. Adds single-item and cross-library keyword search, time-window evidence lookup, offline candidate relations and judgment cards, on-demand local VLM deep look and explicit VLM card review, micro motion probes, heuristic highlight and cut-point candidates with EDL/SRT/MD export, streaming captions with extractive live minutes, and an accessibility subtitle mode — with 24 Host tools (`sense_*` 13 + `ear_*` 11) behind one loopback sidecar (`127.0.0.1:18770`, `X-Sense-Token`, no CORS). First-generation `dsh-our-ear` is now in maintenance and its code is embedded here. Works on Windows (tested); models and ffmpeg are prepared by the user. See the [README](plugins/dsh-our-sense/README.md), the [agent install guide](plugins/dsh-our-sense/docs/AGENT-GUIDE.md) and the [product description](docs/观听见微-上架产品介绍-0.3.0.md). Install from npm: `dsh plugin add dsh-our-sense`. **0.3.1** adds a panel-level tools master switch (`工具：开/关`, unregisters all 24 Host tools from the DSH tool registry without stopping the panel or sidecar), makes VLM card review modality-aware and conservative (audio-only claims are never marked visually consistent), and degrades `micro_probe` gracefully on audio-less media.

### [dsh-our-sense-private](plugins/dsh-our-sense-private) — 观听·见微 optional local extension

Optional companion bundle for `dsh-our-sense` (independent install, data kept separate): a self-managed face gallery (add / list / rename / delete / match), visible facial-appearance cues with rejection gates (not emotion recognition), and a manually opened live camera window on `127.0.0.1:18780`. The camera is off by default and can only be opened from the panel; everything stays local. See the [README](plugins/dsh-our-sense-private/README.md). Install from npm: `dsh plugin add dsh-our-sense-private`.

## Install (from this monorepo)

Copy the plugin subfolder locally and use `plugin_manager install_bundle target=<folder>`, or install from the subdirectory with DSH's plugin manager (`github:xiaoxuxwy/xiaoxuxu/plugins/dsh-vpn-exit-guard`, `github:xiaoxuxwy/xiaoxuxu/plugins/dsh-redact-panel`).

## License

MIT — see each plugin's `LICENSE`. The panel and VPN guard require Windows for the tested feature set; details and limits are in each plugin's `README.md`.
