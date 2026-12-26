# dsh-redact-panel

A DeepSeek Harness sidebar panel for **local document redaction**. It runs entirely on your machine: no document content leaves the computer, and the bundled engine `engine/redact.py` only reads the input file.

## What it does

- **Sidebar panel** (id `redact`): master on/off switch, scanning list, already-redacted list, custom redaction terms, batch button and progress.
- **Four configurable folders** (defaults under `~/RedactPanel/`):
  - `1.未脱密` — pending source documents (main scan folder)
  - `2.已脱密` — redacted outputs
  - `3.处理还原后的材料` — restored text (`unmask`)
  - `4.映射表` — `*.map.json` mapping tables (keep them, do not delete)
- **Formats**: `.docx`, `.xlsx`, `.pdf` (optional OCR fallback), `.txt`, `.md`, `.csv`.
- **Tool**: `redact_status` returns a structured state snapshot.
- **API**: `GET /api/redact/state`, `POST /api/redact/set`, `POST /api/redact/batch` (same-origin only).

## Requirements

- Python 3.10+ (the plugin auto-detects the DSH bundled Python under `~/.dsh/dsh-runtimes/*/dependencies/python`, then `python` / `python3` on PATH; override with `DSH_REDACT_PYTHON`).
- Python packages (see `requirements.txt`):

  ```
  python-docx
  openpyxl
  PyMuPDF
  rapidocr_onnxruntime
  ```

  `python-docx` and `openpyxl` cover the Office files. PDF text-layer extraction uses PyMuPDF; scanned PDFs fall back to RapidOCR (larger install, CPU heavy). Plain `.txt`/`.md`/`.csv` need no extra packages.

## Install

```
plugin_manager install_bundle target=<path-to-dsh-redact-panel>
plugin_manager set_plugin target="include:redact" enabled=true
```

or `dsh plugin add github:xiaoxuxwy/xiaoxu/plugins/dsh-redact-panel`.

Then open 「脱敏」 in the sidebar. Before the first run, create the four folders (or change `dirs` via `POST /api/redact/set` / `~/.dsh/redact-panel/redact-settings.json`). The settings file is created on first save; defaults are returned if it does not exist.

## Data and privacy

- Settings and job state: `~/.dsh/redact-panel/redact-settings.json`, `redact-job.json`, `redact-hits.json` (override data dir with `DSH_REDACT_DATA_DIR`).
- Everything runs locally; mapping tables stay in the folder you configure. Keep them as private as the original documents: they are the key to restoring redacted entities.
- `engine/redact.py` never overwrites its input; it writes outputs to the configured output folders and refuses when the output path equals the input path.

## Verify the engine alone

```sh
python engine/redact.py mask input.txt --out out.masked.txt --map out.map.json
```

Use `unmask` with the same map file to restore. See `--help` for details.

## Limits

- Windows is the tested platform; the host module spawns Python directly so other systems should work if Python is on PATH.
- PDFs are processed page by page at 200 dpi; OCR can be slow on large files.
- Redaction is lexical/template-based, not a guarantee of anonymity — review outputs before sharing.
- Only Windows DSH was used for testing.

MIT License. 中文说明见下。

## 中文

本地文档脱敏面板：左侧栏「脱敏」，本机运行，内容不出电脑。可开关、扫描待脱敏文件、查看已脱敏清单、设置自定义脱敏词、批量脱敏；四个目录默认在 `~/RedactPanel/` 下（1.未脱密 / 2.已脱密 / 3.处理还原后的材料 / 4.映射表），可在设置里改路径。引擎 `engine/redact.py` 随插件打包，需要 Python 3 及 `requirements.txt` 里的库（PDF 才用 PyMuPDF / RapidOCR；txt / md / csv 不需要额外库）。数据与配置在 `~/.dsh/redact-panel/`。
