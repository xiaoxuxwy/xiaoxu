# 观听·见微（dsh-our-sense 0.3.1）· 第二代整合版（侧耳内嵌 + 视觉取证 + 判断卡 + 面板；侧耳 dsh-our-ear 为第一代轻量版，进入维护）

给 DSH 装一只公开的「眼」：本地音画时间轴、按窗口取证、候选关系与判断卡。P1 公开插件骨架 + Sense sidecar 已把**视觉轻轨原型**（镜头切分 / 关键帧 / OCR / 画质 / 对齐检查 / 通用物体轨迹 objects）与**侧耳音频合流**（`tracks.audio`：speech / vad / acoustics / events / speakers）接进 `sense_analyze`：本地视频 → `<data>/media/<media_id>/sense_timeline.json` → `sense_window`。P3 把**离线规则运行时** `sidecar/judge_runtime.py`（纯 stdlib + `schema_gate`）接进 sidecar 与插件：`sense_relations` 出事件图 + 候选关系（含 alternatives / gate 状态），`sense_judge` 出离线判断卡（`reviewed_by_agent=false`、`confidence ≤ medium`、过 Schema Gate），均读已有公开时间轴、不联网、不改时间轴。P4 接入**按需深看**：`POST /api/sense/deep_look`（`sidecar/vlm_client.py`）取窗口内关键帧调本地小 VLM（Qwen3-VL-2B-Instruct Q4_K_M + mmproj，llama-cli 短命子进程），输出标 `model_inference` / 低置信；`GET /models` 返回真实模型/侧耳/重模型锁状态；`POST /release` 释放本进程锁并清理过期/僵尸锁；跨进程互斥锁 `sidecar/heavy_lock.py` 落 `<data>/locks/heavy_model.lock`。**公开版默认深看仍由宿主 `read_image` 承担**，本地 VLM 是纯本地/离线可选增强。**0.3.0 新接入**：跨素材库检索、VLM 复核判断卡（显式请求才触发，独立字段 `vlm_review`，confidence 封顶 low）、高光与剪辑点（纯启发式排序）、流式字幕与抽取式实时纪要、无障碍辅助（前端）——详见「0.3.0 新能力（五项）」。**仍未接入**：音频质量评估；不伪造结果。侧耳离线时音频轨标 `missing` + warnings，不阻塞视觉结果。

## 边界

- 本公开版只处理公开音画时间轴（`tracks.audio` / `tracks.visual`），不含任何私有增强，不含任何额外采集入口。
- **不可用于情绪及人脸识别，不可用于非法用途。**
- 只绑 `127.0.0.1`；所有请求需 `X-Sense-Token`；不发 CORS 头；token 不硬编码、不进日志。
- Host 代理路由 `/api/our-sense/*`、`/api/our-ear/*` 以 `kind:'prefix'` 经 `webServer.register` 挂载，显式声明 `auth:'required'`（与宿主默认一致）：DSH Connection 的 `webserver/authorize` 在进入 handler 前完成 Host/Origin 来源检查与凭据验证，未过返回 401/403/503；handler 只使用宿主选定的 Peer，**不重复调用 `connection.admit`**（官方约定路由 handler 不重复准入）。插件自身另加一层同源校验（Host 必须是 loopback、Origin 同 host，无 Origin 的写请求需 `dsh-desktop-session` cookie），不发送任何 CORS 头。上面的 `X-Sense-Token` 是插件→本机 sidecar（127.0.0.1:18770）的上游凭据，由插件从 `<data>/.auth-token` 现读注入，不经浏览器传递。
- **query token 的例外**：只有 `GET/HEAD /api/sense/media/<id>/file`、`GET/HEAD /api/sense/media/<id>/frame/<name>` 与 0.3.0 的 `GET /api/sense/live/stream`（SSE，浏览器 EventSource 带不了自定义头）接受 `?token=<X-Sense-Token>`（浏览器原生 `<video>` / `<img>` 带不了自定义头）；其余端点只认 `X-Sense-Token` 头。**本地回环假设**：sidecar 只绑 `127.0.0.1`、不发 CORS，所以 query token 只暴露给本机进程/本机浏览器历史与日志；它不是短时效签名（无 TTL），任何能读本机 URL/历史的人都能拿到——如需跨主机/多用户使用，必须改成短时效 capability token 或 blob 代理。服务端日志已把 `token=...` 脱敏为 `token=***`。
- 关系与判断卡默认由**离线规则**产出（未经 Agent/VLM 复核），不伪装成语义结论，不伪造证据。离线判断卡硬封顶 `confidence ≤ medium` 且 `reviewed_by_agent=false`。0.3.0 的 VLM 复核是**显式请求**（`review_with_vlm:true` 或 `POST /api/sense/judge/review`）才触发的二段意见，写回原卡独立字段 `vlm_review`（`confidence` 封顶 `low`、`evidence_kind=model_inference`、`claim_checks[]` 三态 `visual_consistent|visual_conflict|visual_insufficient`），不覆盖原卡、不改写原离线结论，也不等于已核准。
- 本地深看只描述可见场景/动作/物体，不做身份/情绪结论；输出如实标 `evidence_kind: "model_inference"`、`confidence: "low"`、`caveat`；画面文字以 OCR 为准。`deep_look` 失败返回明确错误码，不伪装成功、不 500。
- **第二代（0.2.0）**：第一代「侧耳」（`dsh-our-ear`）的 sidecar 代码已复制进 `sidecar/ear/` 并在同一进程内嵌启动（127.0.0.1 临时内部端口，不对外）；所有 `ear_*` 工具与 `/api/our-ear/*` 同源代理改走 **18770** 的 `/api/ear/*`，鉴权统一 `X-Sense-Token`。旧侧耳数据（旧布局 `<工作区>\tools\our-ear\data`，或 env `SENSE_EAR_LEGACY_DIR` 显式指定）首次启动自动迁到 `<data>\ear`；旧的 18760 端口与 `X-Ear-Token` 不再使用。`dsh-our-ear` 源码/发布包保持原样、维护阶段不再加功能。

## 工具清单（24 个：sense_* 13 + ear_* 11）

| 工具 | P1 状态 | 说明 |
|---|---|---|
| `sense_analyze` | 可用（视觉 + objects + 侧耳音频合流） | 调 `POST /api/sense/analyze`：校验本地视频文件 → 视觉原型 `process_video()`（含 objects，默认开）→ 试侧耳音频合流 → 写公开时间轴；返回 `media_id` + `summary`（schema / 时长 / shots / keyframes / ocr / objects / objects_status / audio_track）+ `warnings` + `quality` + `alignment_check` + `timeline_path`。纯音频/无视频轨 → `ERR_NO_VIDEO_TRACK`；失败返回 `ok:false` + `code` + `error`，不伪造结果 |
| `sense_window` | 可用 | `[t0, t1]` 闭区间查 `<data>/media/<id>/sense_timeline.json`；时间保留 3 位小数；缺字段容错 |
| `sense_relations` | 可用（离线规则运行时） | 调 `POST /api/sense/relations`：读公开时间轴（`t0`/`t1` 可选，省略=全片；只给一端时 t0→0、t1→`duration_s`）→ `judge_runtime.build_events` + `build_relations`；返回事件 + 候选关系（`precedes` / `co-occurs` / `responds` / `supports` / `contradicts` / `likely_contributes`，含 `alternatives`）+ `counts` + `gate_ok`。lib 用 `formatRelationsText` 输出可读文本 |
| `sense_judge` | 可用（离线规则运行时；可选二段 VLM 复核） | 调 `POST /api/sense/judge`：`question` 必填、`template?`（T1..T7 前缀优先）、`t0`/`t1?`；读时间轴（可裁窗）→ `judge_runtime.judge_with_gate`；成功返回 `judgment_id` + `card`（结论/证据/置信/替代解释/回看/unsure/missing_evidence）+ `template` + `gate`（ok/needs_rewrite/violations/changes）+ `saved`，并落盘 `<data>/media/<id>/judgments/<judgment_id>.json`（每张卡一个文件，不覆盖旧卡）。离线卡：`reviewed_by_agent=false`、`confidence ≤ medium`。可选 `review_with_vlm:true`（默认 false，绝不自动触发）+ `judgment_id?`（复核旧卡）或 `question`（现算卡再复核）+ `max_frames?`（默认 3，上限 4）→ 走 `POST /api/sense/judge/review`，结果写回原卡 `vlm_review` 独立字段，不覆盖原卡。lib 用 `formatJudgeText` / `formatJudgeReviewText` 输出可读文本 |
| `sense_deep_look` | 可用（可选增强；需过内存门 + 侧耳不忙 + 重模型锁） | 调 `POST /api/sense/deep_look`：取 `[t0,t1]` 内关键帧（≤4 张，按时间均匀选）→ UTF-8 提示词文件 → llama-cli（`-f`，`-n 384`，`--no-warmup`）→ 返回 `{ok,id,window,model,frames,answer,evidence_kind:"model_inference",confidence:"low",caveat,elapsed_ms}`；失败 `ok:false`+`code`（`ERR_MEMORY_LOW`/`ERR_VLM_UNAVAILABLE`/`ERR_HEAVY_LOCK_BUSY`/`ERR_EAR_BUSY`/`ERR_NO_KEYFRAMES`/`ERR_MEDIA_NOT_FOUND`/`ERR_VLM_TIMEOUT`/`ERR_VLM_INFERENCE`/`ERR_VLM_RUN_FAILED`/`ERR_VLM_EMPTY_ANSWER`）。lib 用 `formatDeepLookText` 输出可读文本 |
| `sense_models_status` | 可用 | 调 `GET /models`：本地 VLM 模型/model/mmproj/llama-cli 路径、是否存在与大小、内存门（可用 GiB / 门槛）与超时/帧数/`-n` 参数、侧耳在线与版本、heavy_model.lock 当前持有者。lib 用 `formatModelsText` |
| `sense_release` | 可用（只释放本进程锁 + 清理过期/僵尸锁） | 调 `POST /release`（可选 `model` 过滤）：释放本进程（观听 sidecar）持有的锁、清理 stale（pid 已死/超 ttl）锁；深看推理进行中不释放自己正在用的锁；绝不释放别的进程的活锁；本地 VLM 是短命子进程，无常驻模型可卸载。lib 用 `formatReleaseText` |
| `sense_micro_probe` | 可用（P6；需 sidecar 已接入 `POST /api/sense/micro_probe`） | 调 `POST /api/sense/micro_probe`：`id` 必填、`t0`/`t1` 必填（窗口 ≤15 秒）、`fps ∈ {15,30,60}`（默认 30）、可选 `roi=[x,y,w,h]`、`seed_points=[[x,y],[x,y]]`（A=tail / B=body；省略则自动角点、仅启发式）。返回 `{ok,id,probe_id,t0,t1,fps,result:{tracks 摘要,audio 摘要,align:{lag_ms,corr,reliable}|null,projection},artifacts:[{name,kind,url}],warnings}`；`projection.png` 是白底黑轨迹几何投影（`evidence_kind=measured/derived_geometry`）。纯物理量测、0 新模型权重、不输出识字结论。lib 用 `formatMicroProbeText` 输出可读文本 |
| `sense_outline` | 可用（L0/L1 分层目录） | 调 `GET /api/sense/outline/<id>`：按 30s 分段的目录 + 关键词/说话人 + L4 登记（relations/judgments 有无与张数）；文本硬上限 2000 字符 |
| `sense_search` | 可用（L1 分层检索 + 跨素材库检索） | 关键词子串、大小写不敏感，**词面匹配不是语义检索**。单素材：调 `GET /api/sense/search/<id>?q=&tracks=&limit=`，在 speech / ocr / events / speakers / objects / shots / scenes / summary 中检索；`tracks` 可为字符串数组或逗号串，`limit` 默认 10 上限 50；文本硬上限 2500 字符。跨素材库：`scope:"all"` 或 `id:"*"`（也可用 `ids` 限定子集）→ 调 `POST /api/sense/search`，`per_media_limit` 默认 3（上限 50，防单条霸屏）、`max_chars` 默认 3500（≥200，上限 20000）、`limit` 默认 20（上限 50）；命中带 `media_id` / `media_title` / `modality` / `snippet` / `match_field` / `t0` / `t1` |
| `sense_objects` | 可用（L2.5 物体轨道） | 调 `GET /api/sense/objects/<id>?track_id=&t0=&t1=&limit=`：按 track_id/窗口查聚合物体轨（`limit` 默认 15 上限 50）；文本硬上限 2500 字符 |
| `sense_highlights` | 可用（纯启发式，不跑模型） | 调 `POST /api/sense/highlights`：读已有时间轴，按 `preset`（general / speech / action）做滑窗打分（步长 2.0s / 窗长 8.0s；6 信号：声学能量 / 声音事件 / 语音密度+说话人切换 / 镜头切分 / OCR 变化 / 物体运动；相对本片基线归一）；`top_n` 默认 8 上限 50、`min_clip_s` / `max_clip_s` 可选。相邻高分窗合并、边界在 ±1.5s 内吸附到 VAD 静音/句尾或镜头切点。条目：`clip_id` / `t0` / `t1` / `score`（0–100 相对分）/ `evidence_kind:"derived_score"` / `reasons[]` / `preview_text` / `keyframe_t`；响应顶层 `highlights[]` + `cut_points[]`（剪辑点建议）+ `stats` + `notes`，并落盘 `<data>/media/<id>/highlights.json`。导出 `GET /api/sense/media/<id>/highlights/export?format=edl|srt|md`（CMX 3600 EDL / SRT / Markdown，JSON 返回 `content`）。**只是剪辑建议，不是质量结论** |
| `sense_live_notes` | 可用（抽取式，非生成式） | 不给 `id`：读当前实时会话分节纪要（`GET /api/sense/live/minutes`，规则分节：VAD 静默≥6s / OCR 或镜头切换 / 单节时长上限 30s，`rule_extract` 原文抽取带时间码）。给 `id`：读已落盘素材的抽取式纪要（`POST /api/sense/notes`，`t0`/`t1` 可选、`max_points` 默认 12 上限 50；points 带时间码 + 原文要点 / keywords / event_labels）。`extractive=true`、`generated=false`——不调用生成模型。文本硬预算 ~3500 字符 |

**侧耳（ear_*，11 个，全部经 `/api/ear/*` 走 18770 内嵌耳服务）**：`ear_analyze`（音视频分析/转写）· `ear_ask`（窗口深听）· `ear_fetch`（链接抓取）· `ear_frames`（锚点帧）· `ear_live_status`（实时听状态）· `ear_models_status` · `ear_pipeline_status`（分阶段进度）· `ear_recent`（最近分析）· `ear_release`（释放）· `ear_system_status` · `ear_window`（按时间窗查转写/声学）。参数、超时环境变量（`EAR_*_TIMEOUT_MS`）、输出语义与第一代一致。

sidecar 不可用时，工具返回人可读的 `ERR_SENSE_OFFLINE`（正常加载时插件会自动拉起 sidecar，见「启动」）。

（第三代补充）`sense_window` 支持 `fields / detail / max_items_per_track / max_chars`（default summary：每字段≤8 条、输出≤4000 字符，尾注“…还有 X 条”）；`sense_relations` 支持 `page / limit`；`ear_window` 输出硬上限 4000 字符。分析产物在 `<data>/media/<id>/` 下分层：L0 `manifest.json` · L1 `index.json`（30s 段 + 词倒排 + L4 登记）· L2 `timeline/audio|visual/*.json`（300s 分片）· L2.5 `tracks/objects.json` · L4 `relations.json` + `judgments/*.json`；`sense_timeline.json` 保持完整 canonical（schema 0.7；layer 文件标 0.8）；旧素材在首次 outline/search/objects 时惰性补层。

## 面板（第二代整合）

一个侧栏入口「观听·见微」：页签 = 观听分析台 · 见微推理台 · **侧耳**（原侧耳完整界面：分析台/后台设置，实时听在分析台内联）· 后台设置与流水线；私有扩展插件（`dsh-our-sense-private`，可选装、不随公开包发布）会追加「人脸档案室」「实时观听窗」两页签（只出现在私有扩展里，公开包不含任何私有代码）。扩展点：`window.__OUR_SENSE_EXT__ = {version:1,tabs:[],registerTab(tab)}` + `our-sense:ext-ready` / `our-sense:ext-changed` 事件；`tab={id,label,order?,render(h,pageProps)}`。

0.3.0 面板新增（`client.js`）：检索范围切换「当前素材 / 全部素材库」（全库结果按素材分组、可跳到时间点）；「候选高光」抽屉（preset 三档 + 生成候选高光 + EDL/SRT/MD 导出 + 剪辑点列表）；见微推理台判断卡下方的「VLM 复核」独立分区（需 ≥6 GiB，不盖「已复核」印章）；实时双栏（大字滚动字幕流 `aria-live` + 实时分节纪要，可复制/导出）；抽取式纪要卡片（当前素材）；「画面变化简述稿」抽屉（shots + OCR + objects + 声音事件，勾选并入 deep_look 时标注来源，可复制/导出 txt/vtt）；无障碍字幕模式（见下节）。

## 0.3.1 新内容（2027-01-02）

- **工具总开关**：面板顶栏「工具：开 / 关」胶囊；关 = 逐个调 `ctx.tools.register` 的 disposer，把 24 个工具从 DSH 工具表摘掉（下一轮模型步起不可见），面板与 sidecar 照常；状态落 `<data>/tools-switch.json`（缺省开、原子写、容忍 BOM）。Host 本地路由 `GET/POST /api/our-sense/api/tools-switch`，不走 sidecar。详见下文「工具总开关（0.3.1）」。
- **VLM 复核判断卡修复（真机成功态 2027-01-02 03:37 / 03:46 各一次）**：① prompt 带上每条 claim 的模态（`[audio]` / `[visual]`），并明确「没有音频输入、纯音频主张一律 `visual_insufficient`」；② 确定性守卫：显式模态非空且不含 `visual` 的主张强制 `visual_insufficient` + 固定依据，不看模型乱判；③ 多条卡缺失逐条行（输出截断/提前停）按 `visual_insufficient` 兜底，不再把整体结论和整段 answer 复制给缺失条目（单条卡保留整体结论映射）；④ 清洗 answer 里混入的提示词回显 / `(truncated)` 残片；⑤ `frame_t` 校正到实际输入帧的最近帧（纯音频条为 null）；⑥ `degraded` 透传；⑦ 逐条输出预算按 claim 数给 `max_out`（`min(1536, max(384, 160+90*n))`），`ctx` 按 prompt 长度 + 图像 token + 输出预算放大（1024 对齐）；⑧ 整体 `verdict` 由逐条汇总（保守顺序：不足 > 冲突 > 一致），不是对 answer 全文做子串匹配。
- **`micro_probe` 无音轨降级**：无音轨素材 `track_project` 不再整体报 `ERR_AUDIO_DECODE`——视觉 track/projection 照常，`audio` 标 `ok:false / available:false / error / reason`，`align` 标不可用（不伪造数字）；纯音频 `audio_envelope` 模式仍明确报错。
- **口径更正**：紧内存档 6.64 GiB 实机已验证（2026-12-31 23:02，见 `P9_TIGHT_MEM_REPORT.md`）；准确边界是「6.0–6.2 GiB 极限边缘未测」。工具描述里过期的「面板尚未接入」「≥7 GiB」已改为实际（面板在「观听·见微」页签；内存门 ≥6.0 GiB，6–7 GiB tight 档单帧降载）。
- **文档**：安装说明书更新到 0.3.1。

## 0.3.0 新能力（五项）

以下五项均为本地能力，不联网、不新增采集入口；各自边界写在前面，别把启发式当结论。

1. **跨素材库检索**（`sense_search` 扩展 + `sidecar/library_index.py`）
   - 用途：`scope:"all"` 或 `id:"*"`（`ids` 可限定子集）一次搜遍 `<data>/media/` 下所有已分析素材；`per_media_limit` 默认 3、`max_chars` 默认 3500、`limit` 默认 20（上限 50）。命中带 `media_id` / `media_title` / `modality` / `snippet` / `match_field` / `t0` / `t1`；仍是**关键词子串 + 时间窗**，不是语义检索。
   - 索引：后端库级索引 `<data>/library_index.json`（不复制整条时间轴正文）；每次搜索前增量刷新（仅新增目录或 `index.json` mtime 变化才局部更新），缺失 L1 `index.json` 的旧素材**惰性补建**（调 `sense_layer.make_index`）；坏 `timeline` / 坏 `index.json` 跳过并记 `skipped_media`，不拖垮整库；`list_media` / `status` 只读不刷新。
   - 路由：`POST /api/sense/search`（仅 `scope=all`）、`GET /api/sense/library`、`GET /api/sense/library/search?q=&tracks=&limit=`。

2. **VLM 复核判断卡**（`sense_judge` 扩展 + `sidecar/judge_review.py`）
   - 用途：显式 `judgment_id`（复核已落盘旧卡）或 `question`（现算离线卡再复核）+ `review_with_vlm:true`（默认 **false，绝不自动触发**）+ `max_frames?`（默认 3、上限 4）→ `POST /api/sense/judge/review`（`POST /api/sense/judge_review` 兼容别名）。
   - 走本地 VLM 原路径：`deep_look` 的 6.0 GiB 内存门（6–7 GiB tight 档压成单帧）、`heavy_model.lock`、侧耳忙检。
   - 结果：写回原卡 JSON 的独立顶层字段 `vlm_review`（原子写，不覆盖原卡 / `alternatives` / 旧证据）；`confidence` 封顶 `low`、`evidence_kind:"model_inference"`；`claim_checks[]` 三态 `verdict`（`visual_consistent` / `visual_conflict` / `visual_insufficient`），每条带 `claim_index` / `visible_basis` / `frame_t`；整体带 `model` / `memory_tier` / `frames_used` / `reviewed_at` / `caveat`。`schema_gate.validate_vlm_review` 校验：越权断言词（情绪/身份/心理等）、缺失 `visible_basis` 一律降级 `visual_insufficient`。
   - 边界：复核只是**低置信模型意见**，不改变原卡结论、不等同已核准；`question` 现算的卡若未指定 `judgment_id`，不在原卡上写回。

3. **高光与剪辑点**（新工具 `sense_highlights` + `sidecar/highlights.py`）
   - 用途：`POST /api/sense/highlights {id, preset?, top_n?, min_clip_s?, max_clip_s?}`：读已有时间轴，滑窗 2.0s（窗长 8.0s）、相对本片基线归一、6 信号（声学能量 / 声音事件 / 语音密度+说话人切换 / 镜头切分 / OCR 变化 / 物体运动），相邻高分窗合并，边界 ±1.5s 吸附到 VAD 静音/句尾或镜头切点。
   - 输出：`highlights[]`（`clip_id` / `t0` / `t1` / `score` 0–100 相对分 / `evidence_kind:"derived_score"` / `reasons[]` / `preview_text` / `keyframe_t`）+ `cut_points[]` + `stats` + `notes`，落盘 `<data>/media/<id>/highlights.json`。
   - 导出：`GET /api/sense/media/<id>/highlights/export?format=edl|srt|md` → CMX 3600 EDL / SRT / Markdown（JSON 返回 `content`）。
   - 边界：纯启发式排序与规则候选，**不是质量结论，需人工复核**。

4. **流式字幕 + 实时纪要**（`sense_live_notes` + `live_minutes` / `live_notes`）
   - 实时：`LiveSession` 的 `segments` 加 `seq`（从 1 递增，`status:"final"`），快照顶层带 `seq` / `partial`；`GET /api/sense/live/stream` 为 SSE（`event: update` / `done`，不发 CORS，支持 `?token=`）；`GET /api/sense/live?since_seq=N` 返回 `seq > N` 的增量；`GET /api/sense/live/minutes` 规则分节（VAD 静默 ≥6s / OCR 或镜头切换 / 单节上限 30s），`rule_extract` 原文抽取带时间码。
   - 导出/落盘：`POST /api/sense/live/export {format:"srt"|"vtt"|"md", id?}`；`POST /api/sense/live/stop` 停机自动落盘 `<data>/media/<id>/subtitles.srt`、`subtitles.vtt`、`minutes.md`。
   - 新工具 `sense_live_notes`：不给 `id` 读当前实时纪要；给 `id` 读已落盘素材的抽取式纪要（`POST /api/sense/notes`，`t0`/`t1` 可选、`max_points` 默认 12 上限 50）。文本预算 ~3500 字符。
   - 边界：**抽取式、非 LLM 生成**（`extractive=true`、`generated=false`），摘要质量取决于原始转写，不代表人工纪要。

5. **无障碍辅助（前端，`client.js`）**
   - `Alt+A` 切换无障碍字幕模式：纯黑底白字高对比，4 档字号 24/32/40/48；实时字幕按 `<video>` `currentTime` 找 `tracks.audio.speech` 真实段（不造字幕）；非语音事件角标（如 `[掌声]`，来自 `tracks.audio.events`）；说话人匿名色标 + 文字前缀 `[说话人 A]`（稳定哈希，不泄露身份）。
   - 画面变化简述稿：`shots` + `ocr` + `objects` + 可选 `deep_look` 汇总，逐条标注来源，可复制/导出 txt/vtt。
   - 键盘/读屏语义：`aria-live`、`role`、`aria-label` 等；可选 Web Speech API 本机朗读（不可用时隐藏朗读入口，**绝不云端 TTS**）。
   - 边界声明：**本地辅助工具**，不替代专业人工速记、医疗级听觉/视觉辅具或紧急安全预警设备。

## 内存门（VLM deep_look / 复核共用）

- 默认门槛 `DEFAULT_MIN_AVAIL_GIB = 6.0`（env `SENSE_VLM_MIN_AVAIL_GIB` 可覆盖）。`< 6.0` 返回 `ERR_MEMORY_LOW` 不启动 llama-cli；**6.0–7.0 为紧内存档**：强制单帧、`--image-max-tokens 512`、`-c 2048`（0.3.1 起判断卡复核按 prompt/输出预算放大 ctx），返回 `memory_tier:"tight"` 与 `degraded:{reason:"low_memory",max_frames:1,ctx:<实际>,image_max_tokens:512,available_gib}`；≥7.0 为 `normal`、`degraded:null`。**紧内存档已在 6.64 GiB 可用实机验证**（2026-12-31 23:02，见 `P9_TIGHT_MEM_REPORT.md`）；准确边界：6.64 GiB 验过，**6.0–6.2 GiB 极限边缘未测**（峰值 RSS 4.2–4.5 GiB，余量小，可能换页）。
- 共用：`deep_look` 与 `sense_judge` 的 `review_with_vlm`（`judge_review.review_card`）走同一个 `vlm_client.deep_look` 入口，同一道内存门 / 重模型锁 / 侧耳忙检；复核 `max_frames` 默认 3，tight 档压到 1 帧。

## 数据目录

- 默认 `<包根>/data`；env `SENSE_DATA_DIR` 可覆盖。
- token：`<data>/.auth-token`；首次启动生成随机值并写 0600，之后沿用。
- 公开时间轴：`<data>/media/<id>/sense_timeline.json`（由 `sense_analyze` 生成；供 `sense_window` 读取）、`<data>/media/<id>/keyframes/*.jpg`（`deep_look` 读关键帧，路径相对 media 目录）。
- analyze 成功后写 `<data>/media/<id>/source.json`（`{"src": "<绝对路径>"}`，供 `/file` 与波形降采样；失败不写）；可选 `<data>/media/<id>/waveform.json`（`[0..1,...]` 或 `{"peaks":[0..1,...]}`）优先用于时间轴波形。
- `<data>/config.json`（P5：`objects_enabled` / `run_ocr` / `objects_model` / `vlm_model` / `version`；由 `GET/POST /api/sense/config` 读写，未知键/坏类型/危险值拒绝）。
- 0.3.0 数据：`<data>/library_index.json`（库级检索索引，含 `skipped_media`）；`<data>/media/<id>/highlights.json`（高光候选 + 剪辑点）；`<data>/media/<id>/subtitles.srt`、`subtitles.vtt`、`minutes.md`（实时停止自动落盘）；`<data>/media/<id>/judgments/<judgment_id>.json`（判断卡落盘，VLM 复核写独立字段 `vlm_review`）。
- 重模型锁：`<data>/locks/heavy_model.lock`（字段 `{pid, owner, model, mem_mb, started_at, heartbeat_at, ttl_s, lease_id}`）；`deep_look` 临时提示词写 `<data>/tmp/p4_vlm_prompt_*.txt`，用完即删。
- `sense_analyze` 还会在同目录写 `keyframes/k_*.jpg` 与 `bench.json`（视觉原型自带）；不写 `private/`。
- 读侧耳：`<EAR_DATA_DIR 或 <data>/ear>/.auth-token`，向 `GET /health` 与 `POST /analyze` 带 `X-Ear-Token`（不进日志/响应）。
- 音频合流成功后：`tracks.audio` 写五键；顶层 `audio_track: "ok"`、`warnings: []`、`provenance.audio_merge`（ear_media_id / 两边 audio_offset / time_shift_s / source / counts）；`bench.json` 追加 `audio_merge` 计时。
- 合流失败 / 侧耳离线 / 超时 / `/analyze` ok:false → 顶层 `audio_track: "missing"`、`warnings` 追加带错误码的说明、`tracks.audio` 保持空五键，视觉结果照常返回（`ok:true`）。

## 安装 / 环境变量

- **Python 依赖**：`python -m pip install -r requirements.txt`（必需：numpy / opencv-python / onnxruntime / sherpa-onnx / rapidocr-onnxruntime / Pillow / scenedetect / psutil）；可选组件见 `requirements-optional.txt`（`soundcard` 实时听、`yt-dlp` 链接抓取）。Windows 上可用 `onnxruntime-directml` 替换 `onnxruntime` 启用 DirectML（缺 DML 自动回退 CPU）。
- **模型根**：`OUR_SENSE_MODELS_DIR` 优先；未设时依次用「包根上两级 workspace\models（旧布局，存在时）」→「<包根>\models」。各具体变量仍最优先：`SENSE_VLM_DIR` / `SENSE_VLM_MODEL` / `SENSE_VLM_MMPROJ` / `SENSE_LLAMA_CLI` / `EAR_MODELS_DIR` / `EAR_LLAMA_DIR` / `EAR_HOME` / `EAR_DATA_DIR` 等。模型根下按 `vision/vlm/Qwen3-VL-2B-Instruct/`、`vision/objects/`、`hearing/...`、`sensevoice/...` 放置。
- **模型下载 / 校验**：模型权重不随 npm 包分发；清单 `models.manifest.json` 记录每个条目的 URL、大小与 sha256。`python scripts/fetch_models.py --models-root <模型根>` 按清单下载并校验（`--verify-only` 只校验不下载；`--only id1,id2` 只取指定条目；`--force` 才覆盖已有文件）。未传 `--models-root` 时取 `OUR_SENSE_MODELS_DIR` 或 `<工作区>/models`。`llama-cli.exe` 不在模型根下，按清单 `runtimes` 手动准备或用 `SENSE_LLAMA_CLI` 指定。许可与第三方声明见 `LICENSE`、`THIRD_PARTY_NOTICES.md`。
- **二进制**：`SENSE_FFMPEG` / `SENSE_FFPROBE` 优先；未设时依次查 PATH → `<工作区>/tools/bin`（旧布局）→ `<包根>/bin`。`llama-cli`：`SENSE_LLAMA_CLI` 优先，否则旧布局 `<工作区>/tools/llama-midasheng/build-vulkan/bin/llama-cli.exe`，或 `<模型根>/llama/{vulkan,cpu}/llama-cli.exe` / `<模型根>/llama/llama-cli.exe`，再 PATH。
- **临时目录**：`SENSE_TMP_DIR` 优先；否则 `<工作区>/tmp`（存在时）→ `<包根>/tmp`（存在时）→ 系统临时目录。夹具/运行默认目录可用 `SENSE_FIXTURES_DIR` / `SENSE_RUNS_DIR` 覆盖。
- **自动拉起 sidecar 的 Python**：`SENSE_PYTHON` → `DSH_PYTHON` → DSH 运行时自带 python（`dsh-runtimes`）→ PATH 上的 python。
- **非旧布局安装**（如 `node_modules/dsh-our-sense`）：设 `OUR_SENSE_MODELS_DIR` + `SENSE_FFMPEG`（+ `SENSE_FFPROBE`，VLM 深看需可找到 `llama-cli`）即可；旧布局（`<工作区>\tools\our-sense` + `<工作区>\models`）无需设置任何 env。

## 启动

```
python -X utf8 <安装目录>/sidecar/sense_server.py
```

端口：`--port` > env `SENSE_PORT` > `18770`；数据根：`--data-dir` > env `SENSE_DATA_DIR` > `<包根>/data`。插件加载时会自动拉起 sidecar：`lib/index.js` 的 `ensureSidecarServer()` 先探 `127.0.0.1:<SENSE_PORT>`，已在监听就不动，否则用 `SENSE_PYTHON` / `DSH_PYTHON` / DSH 运行时自带 python / PATH 上的 python 启动 `sidecar/sense_server.py`（启动日志写 `<data>/logs/sidecar-boot.log`）；也可按上面的命令手动启动。

sidecar 端点（全部要 `X-Sense-Token`；媒体/帧两个只读端点与 `GET /api/sense/live/stream` 额外允许 `?token=`）：`GET /health`、`GET /status`、`GET /models`、`POST /release`、`GET /api/sense/media`、`GET /api/sense/timeline/<id>`、`GET/HEAD /api/sense/media/<id>/file`、`GET/HEAD /api/sense/media/<id>/frame/<name>`、`GET /api/sense/task/<task_id>`、`GET/POST /api/sense/config`、`POST /api/sense/storage/clear`、`POST /api/sense/panic`、`POST /api/sense/window`、`POST /api/sense/analyze`、`POST /api/sense/relations`、`POST /api/sense/judge`、`POST /api/sense/deep_look`、`POST /api/sense/micro_probe`、`GET/HEAD /api/sense/media/<id>/micro_probe/<probe_id>/<name>`；0.3.0 新增：`POST /api/sense/search`（`scope=all`）、`GET /api/sense/library`、`GET /api/sense/library/search`、`POST /api/sense/judge/review`（`POST /api/sense/judge_review` 兼容别名）、`POST /api/sense/highlights`、`GET /api/sense/media/<id>/highlights/export?format=edl|srt|md`、`GET /api/sense/live/stream`（SSE）、`GET /api/sense/live?since_seq=N`、`GET /api/sense/live/minutes`、`POST /api/sense/live/export`、`POST /api/sense/live/stop`、`POST /api/sense/notes`。

## 显微探针 `sense_micro_probe`（P6 / v0.6）

- 定位：显微探针：局部高帧率 ROI 解帧 + 10ms 高频声学包络 + 亚像素光流 + 两点刚体投影；**纯物理量测、0 新模型权重；只给轨迹/声学量，不输出识字结论**。
- 工具参数：`id`（必填，已分析媒体的安全 id）、`t0`/`t1`（必填数字，秒；`0 ≤ t0 < t1` 且 `t1 - t0 ≤ 15`，超限在 lib 侧直接报 `ERR_WINDOW_TOO_LONG`、不发请求；空窗口 `t1 = t0`、负 `t0` 也在本地拒）、`fps`（15/30/60，可省略，默认 30）、`roi`（可选 `[x,y,w,h]`，宽高须为正）、`seed_points`（可选 `[[x,y],[x,y]]`，2–16 个点；A=tail、B=body；省略则自动角点且仅启发式，物理投影请显式给）。
- 请求：`POST /api/sense/micro_probe`（JSON，鉴权同其它端点）；sidecar 校验 `0 ≤ t0 < t1`、窗口 ≤15s、fps ∈ {15,30,60}：超限窗口 → 400 `ERR_WINDOW_TOO_LONG`，空/负窗口 → 400 `ERR_BAD_RANGE`，坏 fps → 400 `ERR_BAD_FPS`，坏 roi → 400 `ERR_BAD_ROI`，坏 seed_points → 400 `ERR_BAD_SEED_POINTS`，未知 id → 404 `ERR_MEDIA_NOT_FOUND`；运行期失败（如 `ERR_NEED_TWO_SEEDS`）→ 200 `ok:false` + `code`/`error`。
- 响应：`{ok:true, id, probe_id, t0, t1, fps, result:{tracks 摘要, audio 摘要, align:{lag_ms,corr,reliable}|null, projection}, artifacts:[{name:"projection.png", kind:"projection", url:"/api/sense/media/<id>/micro_probe/<probe_id>/projection.png"}], warnings:[...]}`。文本摘要含窗口/fps/probe_id、轨迹数/有效点数、onset/active 数、align 的 lag_ms/corr/reliable（缺省或 lag 为 null 时显示「未对齐（原因）」）、artifacts 名称与 url、warnings。字段缺失容错、不伪造数字（兼容 `result.track` 与 `result.tracks`、`peak_corr` 与 `corr`、`*_len` 瘦身摘要）。
- 产物：`GET/HEAD /api/sense/media/<id>/micro_probe/<probe_id>/<name>` → `image/png`（`projection.png`：白底黑轨迹 · 几何投影 · `evidence_kind=measured/derived_geometry`）。
- 同源代理（Host `lib/index.js`）：`POST /api/our-sense/api/sense/micro_probe`；产物 `GET/HEAD /api/our-sense/api/sense/media/<id>/micro_probe/<probe_id>/projection.png` 走流式二进制转发（`proxyStream` 原样 pipe，`image/png` 与 `HEAD`/`Range` 头透传，不解码 PNG）。代理白名单仍只含 `/health /status /models /release` + `/api/sense/*` 已列白名单路径。
- 面板（`client.js` 观听分析台）：在「多轨时间轴」下方新增「显微探针」卡片——`t0`/`t1` 数字输入（默认 `0` 到 `min(5, duration)`）、`fps` 选择 15/30/60（默认 30）、「运行显微探针」按钮；`t1 - t0 > 15` 时禁用并提示「窗口 ≤15 秒」；运行中按钮禁用并显示「探针运行中…」；无素材/未选中时禁用。成功后显示摘要行（probe_id、轨迹数/有效点、onset/active、对齐 lag/corr/reliable 或「未对齐」）、warnings（珊瑚色）与 `projection.png`（`<img>`，标注「白底黑轨迹 · 几何投影 · evidence_kind=measured/derived_geometry」，点击放大、点遮罩关闭）；失败显示错误码+信息（如 `ERR_WINDOW_TOO_LONG`）。切换素材或重新分析（`analysisSeq` 变化）时清空旧探针结果并取消在途响应写入（`microSeq` 守卫），防止张冠李戴。
- 环境变量：`SENSE_MICRO_PROBE_TIMEOUT_MS`（默认 `120000`，lib HTTP 超时，也用于同源代理）。
- 测试：`test/test_plugin.mjs`（24 工具注册、参数校验、离线 `ERR_SENSE_OFFLINE`、`formatMicroProbeText`）、`test/test_client_logic.mjs`（`microProbeView` / `microArtifactUrl` / 控件文案与 CSS）、`test/test_client_proxy.mjs`（POST JSON 代理与 PNG 二进制流式，mock sidecar）。

## `/api/sense/analyze` 契约（P1）

- 请求：`POST {"src": "<本地视频文件路径>", "media_id"?: "<可选，安全标识>"}`；`src` 必须是已存在的本地文件（目录 / 特殊文件 / 不存在 → 400 `ERR_SRC_NOT_FILE` / 404 `ERR_SRC_NOT_FOUND` / 400 `ERR_BAD_REQUEST`）；`media_id` 省略则生成 `m-<YYYYmmdd-HHMMSS>-<8 hex>`，非法（含路径分隔符）→ 400 `ERR_BAD_ID`。不做任意 shell，路径只作为 ffprobe / OpenCV 参数传入。
- 处理：按包根相对路径加载 `p0/vision/vision_proto.py`（不放进 `sys.path` 前段、不遮蔽系统 numpy/cv2；scenedetect 由原型自己 append `p0/pylib`），先 `probe_format_and_streams()` 判有无视频轨，再 `process_video(src, out_dir, media_id=..., source="auto")`（OCR、镜头切分、关键帧、画质、对齐检查、objects 全开：`run_objects=True`、`objects_model="yolox_nano"`、`objects_sample_fps=2.0`）；**视觉落盘后**再 `audio_merge.attach_ear_audio()` 调侧耳 `POST /analyze` 并把 `timeline.json` 映射进 `tracks.audio`，重写 `sense_timeline.json` 与 `bench.json`。
- 成功（HTTP 200）：`{"ok": true, "id": media_id, "media_id": media_id, "summary": {"schema_version": "0.7", "duration_s": ..., "shots": n, "keyframes": n, "ocr": n, "objects": n, "objects_status": "ok|disabled|skipped_vfr|skipped_time_mismatch|error", "audio_track": "ok|missing", "elapsed_ms": <视觉+音频合流>}, "warnings": [...], "quality": {...}, "alignment_check": {...}, "timeline_path": "<out_dir>/sense_timeline.json", "out_dir": ...}`。`audio_track: "missing"` = 侧耳离线 / 版本过旧 / 鉴权失败 / `/analyze` 返回 ok:false（如素材无音轨）/ 超时 / 未启用；`warnings` 写明原因，`tracks.audio` 为空五键，视觉不受影响（`ok:true`）。
- 失败（不 500 崩）：无视频轨 → HTTP 200 `{"ok": false, "code": "ERR_NO_VIDEO_TRACK", ...}`；视觉分析异常 / 未写出时间轴 → HTTP 200 `{"ok": false, "code": "ERR_ANALYZE_FAILED", "error": ...}`；视觉原型加载失败 → HTTP 200 `{"ok": false, "code": "ERR_ANALYZE_ENGINE_UNAVAILABLE", ...}`。
- `GET /status` 的 `analysis_engine` 为 `"vision_proto + objects + ear audio merge (P1)"`，`not_implemented` 为 `[]`（deep_look / relations / judge 均已接）。

## `/api/sense/relations` 与 `/api/sense/judge` 契约（P3 接线）

- 公共：请求 `id` 或 `media_id`（安全标识）；读 `<data>/media/<id>/sense_timeline.json`。读不到 → HTTP 404 `{"ok":false,"code":"ERR_MEDIA_NOT_FOUND","error":...}`；id 非法 → 400 `ERR_BAD_ID`；时间轴损坏/非对象 → 500 `ERR_BAD_TIMELINE`。`t0`/`t1` 可选（有限数字，单位秒；两者都给须 `t1 ≥ t0`；只给一端：`t0→0`、`t1→duration_s`；非法 → 400 `ERR_BAD_RANGE`）。给了窗口就先 `sense_core.window_query` 裁窗（闭区间重叠；裁窗后保留 `visual.objects_status` 等标量字段；事件时间码仍是原片时间），再走 `judge_runtime`。运行时内部异常 → HTTP 200 `{"ok":false,"code":"ERR_RELATIONS_FAILED"|"ERR_JUDGE_FAILED","error":...}`，不 500 崩。
- `POST /api/sense/relations` 成功：`{"ok":true,"id","window":[t0,t1]|null,"events":[...],"relations":{"links":[...],"downgraded_count":n,"gate_ok":bool},"counts":{"events":n,"links":m,"downgraded":d}}`。`links` 已过 `schema_gate.validate_relations`（缺 alternatives/时间码的 `likely_contributes` 会被降级）。
- `POST /api/sense/judge`：`question` 必须是非空字符串（否则 400 `ERR_BAD_QUESTION`）；`template` 可选字符串（T1..T7 前缀优先，非字符串 → 400 `ERR_BAD_REQUEST`）。成功：`{"ok":true,"id","card":{question,window,answer,claims,unsure,missing_evidence,reviewed_by_agent:false,caveat},"template":"T4","gate":{"ok","needs_rewrite","violations","changes","downgraded_count"}}`。`reviewed_by_agent` 恒为 `false`、每条 claim `confidence ∈ {low,medium}`（服务端兜底 + `schema_gate` 硬封顶）；`gate.ok`/`needs_rewrite` 如实回传（`judge_with_gate` 会先按 gate 建议修正并复验）。无证据时 `answer` 以「证据不足」/「拿不准」开头，不编结论。

## objects 与音频合流（P1B 增补）

**objects（§4.6 / §3.3，仍 schema 0.7）**

- `tracks.visual.objects`：`[{track_id, cls, t0, t1, states:[{t, bbox:[x,y,w,h], conf}], state:clear|weak|unclear, evidence_kind:"detector", velocity:[vx,vy], speed_px_s}]`；`tracks.visual.objects_status`：`ok`（跑了）/ `skipped_vfr`（非 CFR：avg≠r 或 PTS 间隔不均匀；未跑模型，objects=[]）、`skipped_time_mismatch`（采样帧号与真实 packet PTS 对不上；未采用）、`disabled`（`run_objects=False` / `--no-objects`）、`error`（模型/加载异常，不阻塞视觉）。
- 时间口径：只对 CFR 跑 `p0/objects/objects_proto.py::process_video(video, model="yolox_nano", sample_fps=2.0)`；它内部的 `frame_idx/native_fps` **不直接进 timeline**：核对采样帧（k·stride）落在真实 packet PTS 上偏差 ≤ max(20 ms, 半帧) 后，用 `t_media = pts_media[idx]`（= stream_pts − fmt_start）映射每个 state；`t0/t1` 取映射后 states 的最小/最大。速度原样保留（CFR 下与时间原点无关）。
- `validate_timeline` 支持可选 objects/objects_status（旧 timeline 无此键仍通过；有则校验必备键、state 枚举、t0≤t1、states 非空、bbox 4 元）。
- `process_video(..., run_objects: bool = True, objects_model="yolox_nano", objects_sample_fps=2.0)`；CLI `suite` / `video` 加 `--no-objects`。`bench.json` 记 `objects_status / objects_count / objects_info`（含 timing、timebase、time_check）。

**音频合流（`sidecar/audio_merge.py`，只读侧耳）**

- 流程：`ear_client.check_ear()`（版本 ≥ 0.2.4）→ `POST http://127.0.0.1:<EAR_PORT>/analyze {"src": 绝对路径}`（同步等待，超时 `SENSE_EAR_TIMEOUT_MS`，默认 90000 ms）→ 优先读 `<EAR_DATA_DIR>/media/<ear_id>/timeline.json`（读不到用响应内嵌 `timeline`）→ 映射五键。
- 映射：`speech←speech`、`vad←vad_segments`、`acoustics←acoustics`、`events←events`、`speakers←speakers`；侧耳其它字段（media/anchors/semantic/notes/…）不搬；`private/faces/expressions/facial_cues` 递归剔除。每个条目补 `evidence_kind`+`confidence`（若侧耳未自带）：speech=model_inference（conf 无 → unsure）、vad=detector（unsure）、acoustics=measured（high）、events=model_inference（按 `top[0]` raw score 分档，原 top 保留）、speakers=model_inference（匿名聚类，unsure）。
- 时间口径：侧耳 `t` 已是媒体时间（`wav_t + audio_offset`，`audio_offset = a_start − fmt_start`）。合流按 `shift = sense.audio_offset_s − ear.media.audio_offset`，`t_merged = ear_t + shift`（一般 0；不等时换算并写 `warnings` 的 `audio_time_shift:` 与 `provenance.audio_merge`）。
- 顶层字段：`audio_track`（"ok"|"missing"）、`warnings`（字符串列表）；`provenance.audio_merge`（ear_media_id / ear_audio_offset_s / sense_audio_offset_s / time_shift_s / time_basis / source / mapped_fields / missing_ear_fields）。
- 环境变量：`SENSE_EAR_TIMEOUT_MS`、`SENSE_AUDIO_MERGE=0` 可关闭合流（→ missing + warning）。
- **限制**：侧耳 `/analyze` 是同步阻塞（无作业轮询），超时后服务端可能仍在跑，本次只标 missing；`audio_merge` 的 analyze 路径尚未参与 `heavy_model.lock`（P4 先把锁与双保险用在 `deep_look`）；speech 的 `conf` 侧耳目前恒为 null → confidence=unsure；ASR 文本未校对（3 s 截断样本实测「开饭时间早上9点。」即模型输出原样）；只做视频（纯音频仍 `ERR_NO_VIDEO_TRACK`）。


## 按需深看 `POST /api/sense/deep_look`（P4）

- 请求：`{"id"|"media_id": "<安全标识>", "t0": <秒>, "t1": <秒>, "question"?: "<可选，最多 2000 字>"}`。`t0`/`t1` 必须是有限数字，`t1 >= t0`；只接受显式 `t0`/`t1`（不像 relations/judge 那样可省略）。参数错误 → HTTP 400 `ERR_BAD_RANGE` / `ERR_BAD_QUESTION` / `ERR_BAD_ID`；时间轴缺失 → HTTP 404 `ERR_MEDIA_NOT_FOUND`（其余业务失败 → HTTP 200 `{"ok":false,"code":...,"error":...}`，绝不 500）。
- 选帧：读 `<data>/media/<id>/sense_timeline.json` 的 `tracks.visual.keyframes`，取时间点落在 `[t0,t1]` 闭区间内的关键帧（按 `t` 排序；同一文件去重；最多 4 张，超过时按索引均匀抽选覆盖窗口含首尾）；`path` 相对 media 目录解析并做越界检查；窗内无帧 → `ERR_NO_KEYFRAMES`；帧文件缺失 → `ERR_KEYFRAME_MISSING`。
- 检查顺序：参数/素材 → 进程内串行（本进程同时只跑一个深看，否则 `ERR_HEAVY_LOCK_BUSY`）→ 内存门（`psutil.virtual_memory().available`，失败回退 Windows `GlobalMemoryStatusEx`；`< 6.0 GiB` → `ERR_MEMORY_LOW`，不启动子进程；持锁后再复核一次）→ 模型/二进制存在性（缺 → `ERR_VLM_UNAVAILABLE`，带 `missing` 列表）→ 侧耳过渡保护 → 抢 `heavy_model.lock`（被占 → `ERR_HEAVY_LOCK_BUSY`，带 `holder`）。
- 侧耳过渡保护（§7.2，ear 0.2.4 尚不认锁）：`ear_client.check_ear()`；侧耳离线（`ERR_EAR_OFFLINE`）→ 跳过、不阻塞；在线 → 带 `X-Ear-Token` 查 `GET /pipeline` 与 `GET /live`：任一 `active=true` → `ERR_EAR_BUSY`；在线但状态查不到（鉴权失败/版本过旧/响应异常/请求失败）→ 保守 `ERR_EAR_BUSY`（无法确认空闲）。已知边界：检查与侧耳真正起任务之间仍有 TOCTOU 窗口，等侧耳接入 `heavy_model.lock` 后消除。
- 推理：中文提示词写 `<data>/tmp/p4_vlm_prompt_*.txt`（UTF-8，`-f` 传，避免 `-p` 乱码；含固定约束「只描述可见场景/动作/物体，不推断身份/情绪，看不清就说看不清」+ 用户问题）；命令 `llama-cli -m <model> --mmproj <mmproj> -c <ctx> -n 384 -ngl auto --temp 0 -st --no-display-prompt --no-warmup -f <prompt> --image a[,b...]`。上下文：1 帧 → `-c 4096`；2–3 帧 → `-c 2048 --image-max-tokens 512`；4 帧 → `-c 4096 --image-max-tokens 512`（P0 只实测 1–3 帧，4 帧按 token 账保守用 4096）。超时默认 180s（`SENSE_VLM_TIMEOUT_S`）→ kill 子进程 → `ERR_VLM_TIMEOUT`。退出/异常一律释放锁并删临时提示词。
- 结果判定：`rc != 0` → `ERR_VLM_RUN_FAILED`；stdout 出现 `Error:`（超上下文时 rc 仍为 0，P0 坑）→ `ERR_VLM_INFERENCE`；答案解析去掉 banner / prompt 回显 / 尾部 `[ Prompt: ... ]` 与 `Exiting...`，空答案 → `ERR_VLM_EMPTY_ANSWER`。
- 成功（HTTP 200）：`{"ok":true,"id","window":[t0,t1],"model":"Qwen3-VL-2B-Instruct-Q4_K_M.gguf","frames":[{"t","path","why"}],"answer":"...","evidence_kind":"model_inference","confidence":"low","caveat":"...","elapsed_ms":n}`。`frames` 是喂给 VLM 的相对路径；`answer` 是模型原文（可能看错/漏看/脑补，不是事实）。
- 限制：单次 8–20s、RSS 4.2–4.5 GiB（P0 实测）；4 帧未实测；默认深看仍交宿主 `read_image`；本地 VLM 不保证文字读对（画面文字走 OCR）。

## `GET /models` 与 `POST /release`（P4）

- `GET /models` → `{"ok":true,"models":[{"id":"vlm","name":"Qwen3-VL-2B-Instruct-Q4_K_M","kind":"vision-language","loaded":false,"on_demand":true,"available":bool,"missing":[...],"model_path","model_exists","model_size_bytes","mmproj_path","mmproj_exists","mmproj_size_bytes","llama_cli_path","llama_cli_exists","evidence_kind":"model_inference","confidence":"low"}],"ear":{...check_ear 结果...},"heavy_lock":{path,exists,held,state,reason,remaining_s,holder{pid,owner,model,mem_mb,started_at,heartbeat_at,ttl_s,remaining_s}},"vlm_runtime":{model_available,min_available_gib,available_gib,memory_ok,inference_running,timeout_s,max_frames,max_tokens,can_run,blocked_by},"note":"..."}`。只读，不启动推理；token 不出现在响应里。
- `POST /release`（body 可空，可选 `{"model":"vlm"}` 过滤）→ `{"ok":true,"released":[{path,reason:"owned",why,owner,pid,model}],"cleaned_stale":[{...,reason:"stale",why}],"requested":...,"heavy_lock":{...},"note":"..."}`。语义：① 只释放**本进程（观听 sidecar）**持有的锁（`pid` 匹配；给了 `model` 还须 `model` 匹配）；② 清理 stale 锁（pid 已死 / 心跳超 ttl / 损坏且超 5s 宽限）；③ 深看推理进行中（本进程 `in_flight`）**不释放**自己正在用的锁（否则别的进程会抢进来顶爆内存），仅清理 stale；④ **绝不释放别的进程的活锁**；⑤ 本地 VLM 是短命子进程，没有常驻模型可卸载（`loaded` 恒为 false）。

## 重模型锁 `sidecar/heavy_lock.py`（P4，方案 §7.2）

- 路径：`<data>/locks/heavy_model.lock`（data = env `SENSE_DATA_DIR` 或 `<pkg>/data`；也接受显式 `data_dir`/`path`）。
- 字段：`{pid, owner, model, mem_mb, started_at, heartbeat_at, ttl_s, lease_id}`；时间 ISO 8601（毫秒精度、带本地时区偏移）。
- 抢锁：`O_CREAT|O_EXCL` 原子创建；已存在则读旧记录判断：`pid` 不存活 → 僵尸锁可回收；`heartbeat_at`（缺则 `started_at`）超 `ttl_s` → 过期可回收；记录损坏但文件 mtime < 5s → 视为正在写，按持有处理（busy）；否则 busy。回收前先拿 `<lock>.reclaim` 互斥标记（O_EXCL，超 10s 视为回收者崩掉可清）并复核一次。
- 心跳：Lease 期间后台线程每 `max(0.15, min(ttl_s/4, 10s))` 原子替换续约（临时文件 + `os.replace`）；`release()` 只在锁内 `lease_id` 仍是自己的才删除；幂等。
- 通用 API：`acquire(data_dir=None, owner, model, mem_mb, ttl_s=60, path=None, heartbeat=True) -> Lease`（context manager / `.release()`）、`inspect_lock(...)`、`release_stale(...)`（只清 stale）、`release_owned(pid=None, model=None, ...)`（只清自己的，pid 默认本进程）、`read_lease/classify/pid_alive/lock_path`。抢不到抛 `HeavyLockBusy`（`code="ERR_HEAVY_LOCK_BUSY"`，带 `holder`）。
- 进程存活：Windows 用 `psutil` 或 `OpenProcess/GetExitCodeProcess`（不调用 `os.kill(pid,0)`，避免 Windows 上误终止进程）；POSIX 用 `os.kill(pid, 0)`。已知边界：PID 复用可能误判存活（有 TTL 兜底）。

## P4 环境变量（测试 / 调参用，生产默认即可）

| 变量 | 默认 | 说明 |
|---|---|---|
| `OUR_SENSE_MODELS_DIR` | 未设时：旧布局 `<workspace>/models`（存在时）否则 `<包根>/models` | 统一模型根（vision / objects / hearing / sensevoice 等） |
| `SENSE_VLM_DIR` | `<模型根>/vision/vlm/Qwen3-VL-2B-Instruct` | 模型目录（派生下面两项默认值） |
| `SENSE_VLM_MODEL` / `SENSE_VLM_MMPROJ` | `<VLM_DIR>/Qwen3-VL-2B-Instruct-Q4_K_M.gguf` / `mmproj-F16.gguf` | 显式覆盖模型/mmproj 路径 |
| `SENSE_LLAMA_CLI` | 旧布局 `<workspace>/tools/llama-midasheng/build-vulkan/bin/llama-cli.exe`；否则 `<模型根>/llama/...` 或 PATH | llama-cli 路径 |
| `SENSE_VLM_MIN_AVAIL_GIB` | `6.0` | 启动前可用内存门槛（GiB） |
| `SENSE_VLM_TIMEOUT_S` | `180` | 单次推理超时（秒） |
| `SENSE_VLM_MAX_TOKENS` | `384` | `-n`（P0：`-n 160` 会截断） |
| `SENSE_VLM_MAX_FRAMES` | `4`（上限 4） | 单次最多关键帧数（P0 只实测到 3 帧） |
| `SENSE_EAR_CHECK` | 开（`1`） | `0/false` 关闭侧耳 `/pipeline` `/live` 双保险（仅测试用） |
| `SENSE_DEEP_LOOK_TIMEOUT_MS` | `200000` | lib 侧 HTTP 超时（毫秒；覆盖 180s 推理 + 启动开销） |

## P5 / MVP-1 面板后端接口（`?` 表示可选）

鉴权：除下面的例外，一律 `X-Sense-Token` 头。两个只读媒体端点（`/file`、`/frame`）另允许 `?token=`（仅 `GET/HEAD`；非 GET/HEAD 一律 405 + `Allow: GET, HEAD`）；0.3.0 起 `GET /api/sense/live/stream`（SSE）也允许 `?token=`。

- **`GET /api/sense/media`** → `{ok:true, items:[{id, media_id, title, duration_s, quality, alignment_check, audio_track, objects_status, warnings, has_relations, judgment_count, created_at}]}`。扫描 `<data>/media/*/sense_timeline.json`；按 `mtime` 新→旧、名称升序。缺字段容错（`duration_s/quality/alignment_check` 可为 null；`audio_track/objects_status` 缺省 `"unknown"`）；坏 JSON/非对象跳过。`title`：时间轴 `title` → 源文件名（`source.json` / `media_meta.json`）→ `media_id`。`has_relations`/`judgment_count` 以落盘文件为主：`media/<id>/judgments/*.json`（0.3.0 起 `sense_judge` 每张卡落一个文件）、`media/<id>/relations.json`，并兼容旧 `<data>/judgments/` 布局与时间轴内嵌字段。
- **`GET /api/sense/timeline/<id>`** → `{ok:true, id, timeline, waveform_peaks, waveform_available}`；缺 → 404 `ERR_MEDIA_NOT_FOUND`；坏 id → 400 `ERR_BAD_ID`；时间轴损坏 → 500 `ERR_BAD_TIMELINE`。`waveform_peaks`（0..1，最多 400 点）：优先 `<media>/waveform.json`（`[...]` 或 `{"peaks":[...]}`）；否则对源文件（`source.json.src` > `media_meta.json` 源路径 > `audio16k.wav`）用 `ffmpeg`（`SENSE_FFMPEG` > `tools/bin/ffmpeg.exe` > PATH）解码 8k 单声道 s16、等宽 300 bin RMS 归一化；做不到 → `[]` + `waveform_available:false`（不造假）。已有 `waveform.json` 少于 200 点时原样近似返回（不强造）。
- **`GET/HEAD /api/sense/media/<id>/file`** → 本地源视频播放口。源路径：`<media>/source.json`（`{"src": "<绝对路径>"}`，analyze 成功后写入；失败不写）→ `<media>/media_meta.json`（`src/source/source_path/video/path/file` 中存在的文件）→ `<media>/audio16k.wav`。没有/不可读 → 404 `ERR_SOURCE_UNKNOWN`；媒体目录不存在 → 404 `ERR_MEDIA_NOT_FOUND`；坏 id → 400 `ERR_BAD_ID`。`Range` 支持 `bytes=start-end`、`bytes=start-`、`bytes=-suffix`；不可满足（start≥size / start>end / suffix=0 / 空文件带 Range）→ 416 + `Content-Range: bytes */<size>` + JSON `ERR_RANGE_NOT_SATISFIABLE`；多段/非 bytes/语法坏 → 忽略 Range 发 200 全量。206 带 `Content-Range` 与 `Accept-Ranges: bytes`。`media_id` 走 `SAFE_ID` 白名单 + `realpath` 越界检查。
- **`GET/HEAD /api/sense/media/<id>/frame/<name>`** → `<media>/keyframes/<name>` 的 `image/jpeg`。`name` 仅允许 `^k_[A-Za-z0-9_-]+\.jpg$`，不得含 `..`、`/`、`\`（非法 → 400 `ERR_BAD_FRAME_NAME`）；文件缺失 → 404 `ERR_FRAME_NOT_FOUND`。
- **`POST /api/sense/analyze`**：默认同步（原契约不变）。新增 `async?: bool`；`async:true` → 立即 `{ok:true, async:true, task_id, media_id}`（`media_id` 可传或生成；`src` 校验在提交前同步做）。任务注册表**只在内存**：最多 64 个（超出淘汰最老终态），终态保留 1h（新任务提交时清理），服务重启丢失；满且无可淘汰 → 503 `ERR_TASK_LIMIT`。
- **`GET /api/sense/task/<task_id>`** → `{ok:true, task_id, state:"queued|running|done|error", media_id, current_phase, phases:[{id, label, state, elapsed_ms, error?, warnings?}], phase_order:["A+C","B","E"], warnings, error?, result?}`；未知 → 404 `ERR_TASK_NOT_FOUND`。**诚实阶段映射**：实际顺序是 `A+C`（vision_proto：解封装 probe + 镜头/关键帧/OCR/画质/objects）→ `B`（`audio_merge.attach_ear_audio` 侧耳合流）→ `E`（重读时间轴 + 汇总）；**没有 D 阶段、不伪造未发生的进度**，`phases` 只在这三个真实边界更新，`elapsed_ms` 为真实墙钟耗时；`result` 是同步接口同结构的完整响应（失败也保留，`state:"error"` 且 `result.code` 同同步错误码）。同步与异步共用 `_analyze_impl`；`bench.json` 的阶段耗时未拆进 `phases`。
- **`GET/POST /api/sense/config`**：读写 `<data>/config.json`（默认 `{}`，读取时补齐有效默认值返回）。允许键：`objects_enabled`(bool，默认 true → `process_video(run_objects=...)`)、`run_ocr`(bool，默认 true → `process_video(run_ocr=...)`)、`objects_model`(str，白名单仅 `yolox_nano` → `process_video(objects_model=...)`)、`vlm_model`(null 或安全标识 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`；**仅存储，暂不生效**，VLM 路径仍由 `vlm_client` 决定)、`version`(非负 int ≤1000000)。拒绝未知键/坏类型/危险值 → 400 `ERR_BAD_CONFIG`；POST 是部分更新（合并后原子写盘）；返回 `{ok:true, config}`。不放摄像头/私有项。
- **`POST /api/sense/storage/clear`**：`{"scope":"public_cache"}` → 只清空 `<data>/cache/` 与 `<data>/tmp/` 的内容（保留空目录；不删 `media/<id>/sense_timeline.json` / `keyframes` / 其它）；`{ok:true, scope:"public_cache", freed_bytes}`。任何 `private_*` → HTTP 200 `{ok:false, code:"ERR_NOT_AVAILABLE"}`（私有数据不归公开 sidecar 管）；其它 scope/缺 scope → 400 `ERR_BAD_SCOPE`。
- **`POST /api/sense/panic`**（body 可空）→ `{ok:true, cancelled_tasks, released_lock, cleared}`：对注册表内 `queued/running` 任务置协作取消标志（当前阶段跑完后在阶段边界停下；**无法杀线程/内核调用**），计数 `cancelled_tasks`；清空整个任务注册表（`cleared` = 清掉的任务数；被清任务再查 → 404）；若本进程持有 `heavy_model.lock` 则 `heavy_lock.release_owned(pid=本进程)`（`released_lock` 为释放记录列表；深看推理进行中时不释放，避免并发顶爆内存）。不碰侧耳/摄像头（无权限）。
- **`GET /status`** 增加 `active_tasks`（queued/running 数）与 `task_count`；`GET /health` 响应完全不变（`{ok, name, version}`）；`version` 为 `0.3.0`。

## 测试

```
python -X utf8 -m unittest discover -s <安装目录>/test -p "test_sense.py" -v
python -X utf8 -m unittest discover -s <安装目录>/test -p "test_schema_gate.py" -v
python -X utf8 -m unittest discover -s <安装目录>/test -p "test_judge_runtime.py" -v
node --check <安装目录>/lib/index.js
node <安装目录>/test/test_plugin.mjs
node <安装目录>/test/test_client_logic.mjs
node <安装目录>/test/test_client_proxy.mjs
```

> P6：`test_plugin.mjs` 断言 24 工具（含 `sense_micro_probe` / `sense_highlights` / `sense_live_notes` 校验/格式化）、`test_client_logic.mjs` 断言显微探针纯函数与控件文案、`test_client_proxy.mjs` 断言 `POST /api/our-sense/api/sense/micro_probe` 与产物 PNG 二进制流式（mock sidecar，不依赖真实 18770）。

> 可按文件分别用 `-p` 跑（如 `test_vision_singlepass.py` / `test_ear_merged.py` / `test_bootfix.py` / `test_micro_probe.py` / `test_live.py` / 0.3.0 的 `test_library.py` / `test_judge_review.py` / `test_highlights.py` / `test_live_seq.py` / `test_live_minutes.py` / `test_live_notes.py` 等）。

`test_sense.py` 的 E2E 测试会起临时端口 sidecar（临时数据目录，`EAR_PORT` 指向空闲端口走侧耳离线回退）、用 `<tmp>/vision_fixtures/{sync,vfr}.mp4` 与 `<tmp>/objects_fixtures/obj_move.mp4` 跑真实 analyze + window（夹具缺失则 skip；`<tmp>` 见「安装 / 环境变量」）；`AudioMergeTests` 用假侧耳覆盖合流成功 / 偏移换算 / 缺字段 / 离线 / ok:false / 超时。P3 新增 `SenseServerTests` 的 relations/judge 端点测试（ok 结构、裁窗、`media_id` 别名、缺 media → 404 `ERR_MEDIA_NOT_FOUND`、缺/空/非字符串 question → 400 `ERR_BAD_QUESTION`、坏窗口、无证据如实「证据不足」、schema_gate 复验、`reviewed_by_agent=false` 与 `confidence ≤ medium`）；`test_plugin.mjs` 新增 `formatRelationsText` / `formatJudgeText`、参数校验与 `ERR_SENSE_OFFLINE` 断言。P4 新增 `HeavyLockUnitTests`（10：抢/放/心跳/僵尸回收/TTL/不删别人活锁/只清 stale）、`VlmClientUnitTests`（13：选帧、命令参数、UTF-8 `-f` 提示词、解析去回显、rc=0 但 stdout `Error:` 判失败、超时、锁释放、锁忙、内存门、模型缺失、侧耳忙、参数校验）、`EarBusyProbeTests`（4：离线跳过/管线忙/live 忙/空闲）、`DeepLookServerGateTests`（5：模型缺失、内存低、侧耳 pipeline/live 忙、侧耳空闲与离线）；`SenseServerTests` 更新 `/models` `/release` 与 deep_look 参数/锁忙/僵尸锁清理断言，并把 `test_11` 的 VFR objects 断言对齐 hardening 的 PTS 改动（`objects_status="ok"` 取代旧 `skipped_vfr`）。P5 新增 `UiBackendTests`（8：media 列表、timeline+waveform、file Range+鉴权、frame 安全、async+tasks 轮询、config 读写、storage/clear、panic）。P1 集成细节见 `P1_INTEGRATION_REPORT.md`，P1B（objects + 音频合流）实测与限制见 `P1B_REPORT.md`，P3 接线与 E2E 实测见 `P3_WIRING_REPORT.md`，P4 深看/锁/E2E 见 `P4_DEEP_LOOK_REPORT.md`，P5 UI 后端契约/E2E/限制见 `P5_UI_BACKEND_REPORT.md`。


## 工具总开关（0.3.1）

- 面板顶栏新增「工具：开 / 关」胶囊（`data-tools-switch`）。**关** = 调 `ctx.tools.register` 返回的 disposer，把 24 个工具（`sense_*` 13 + `ear_*` 11）从 DSH 工具注册表摘掉（下一轮模型步起模型看不到它们）；**开** = 重新注册。面板与 sidecar 不受影响。
- 状态落 `<data>/tools-switch.json`（`{"enabled": true|false}`，原子写；文件缺失/损坏按开；读取容忍 UTF-8 BOM）；重载/重启后按文件状态决定是否注册。
- Host 本地路由（不经 sidecar）：`GET /api/our-sense/api/tools-switch` 读状态；`POST` 同源带 `{"enabled": true|false}` 切换（跨源 403、坏 body 400、非 GET/POST 405、控制器未就绪 503）。
- 与既有开关的区别：「界面冻结」只冻主画布；「全停」(`/api/sense/panic`) 只停活跃任务/清缓冲/停重模型；一代侧耳的总开关只是入口拦截（`PLUGIN_DISABLED`）。只有这是真的把工具从上下文摘掉。
- 测试：`test/test_tools_switch.mjs`（24 disposer、持久化、BOM、同源/坏 body/405、重载后关状态、再开、卸载清理）+ `test_plugin.mjs` 开关段落 + `test_client_logic.mjs` 胶囊断言。
