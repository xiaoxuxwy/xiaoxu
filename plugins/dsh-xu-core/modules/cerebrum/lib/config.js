/**
 * Configuration resolution.
 *
 * Precedence: built-in defaults < $DSH_HOME/cerebrum/config.json < row config
 * (from cordis.patch.yml). Unknown keys are preserved so a newer config file
 * does not break an older build, but numeric knobs are clamped to safe ranges.
 */

import fs from 'node:fs'
import path from 'node:path'
import { workspaceRoot } from '../../../lib/shared/paths.js'
import { readJson, resolveHome, workspaceSlug, backupCorruptFile, isPlainObject } from './core/storage.js'

export const DEFAULT_CONFIG = {
  enabled: true,
  /** Absolute data directory; empty means $DSH_HOME/cerebrum/<workspace-slug>. */
  dataDir: '',
  personality: {
    preset: 'curious-engineer',
    traits: null,
    values: null,
    /** Slow state->trait drift per turn (0 disables it). */
    drift: 0.001,
  },
  memory: {
    dim: 2048,
    sparsity: 32,
    maxEpisodes: 4000,
    /** ACT-R base-level decay exponent d. */
    baseLevelDecay: 0.5,
    /** CA3 attractor: softmax inverse temperature and settling steps. */
    attractor: {
      beta: 12,
      iterations: 2,
    },
  },
  /** Event segmentation (Zacks et al.): when a turn closes an episode. */
  segmentation: {
    maxTurns: 4,
    gapMs: 10 * 60 * 1000,
    surpriseThreshold: 0.72,
  },
  workingMemory: {
    slots: 4,
  },
  /** Loopback JSON API for the optional client UI (127.0.0.1, read-only). */
  api: {
    enabled: true,
    port: 18734,
    /** Optional shared secret; when set, every request must send x-cerebrum-token. */
    token: '',
  },
  /** Client UI (the brain chip/dashboard). Users who dislike it can switch it off. */
  ui: {
    enabled: true,
  },
  autoCapture: {
    enabled: true,
    maxTextChars: 2000,
    toolResultChars: 300,
    /** Do not encode turns shorter than this many characters. */
    minChars: 6,
  },
  prompt: {
    enabled: true,
    /** Prompt section order: after the persona (0), before tool guidance (100-199). */
    order: 90,
    maxChars: 900,
    recallK: 3,
    /** Resident layer (preferences/working agreements) character budget. */
    residentMaxChars: 360,
    /** Schema layer (auto-consolidated rules) character budget, separate. */
    schemaMaxChars: 160,
    /** Inject episodic recall only when the best hit beats this confidence. */
    recallThreshold: 0.35,
    // 2026-12-20 · CA-16：这里原有 casualThreshold: 0.8（闲聊注入门槛），但 service 的闲聊挡板是
    // 硬挡（闲聊直接不注入情节，阈值从没被读到）→ 死配置，已删。默认 casual guard 开（硬挡）；
    // 想放开闲聊注入设 CEREBRUM_CASUAL_GUARD=0，届时走 recallThreshold。旧 config.json 里残留的
    // casualThreshold 也会在 resolveConfig 里被显式清掉，不再保留为误导性的未知键。
    /** 文档线索：把「写在哪一页」自动递到运行期上下文（我们加的，2026-11-08） */
    docHints: false,  // 2026-12-02：与 our-rerank-hints 重复，关掉（rerank-hints 有 fail-open 兜底）
    /** 文档线索的最低分（低于这个不注入，免得嘈杂） */
    docMinScore: 0.12,
  },
  affect: {
    moodBias: 0.5,
  },
  consolidation: {
    everyTurns: 12,
    minCluster: 3,
    intervalMs: 30 * 60 * 1000,
  },
  debug: false,
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const merge = (base, patch) => {
  if (!isObject(patch)) return base
  const out = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (isObject(value) && isObject(base[key])) out[key] = merge(base[key], value)
    else if (value !== undefined) out[key] = value
  }
  return out
}

const clampNumber = (value, fallback, lo, hi) => {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(hi, Math.max(lo, number))
}

export const resolveConfig = (rowConfig, { home = resolveHome(), cwd = process.cwd() } = {}) => {
  // `home`/`cwd` are filesystem locations, not plugin config; accept them both as
  // explicit options and (for convenience) as raw keys.
  const homeDir = typeof rowConfig?.home === 'string' ? rowConfig.home : home
  const cwdDir = typeof rowConfig?.cwd === 'string' ? rowConfig.cwd : cwd
  const fileConfig = readJson(path.join(homeDir, 'cerebrum', 'config.json'), {})
  const merged = merge(merge(DEFAULT_CONFIG, fileConfig), rowConfig)

  merged.enabled = merged.enabled !== false
  merged.personality.drift = clampNumber(merged.personality.drift, DEFAULT_CONFIG.personality.drift, 0, 0.02)
  merged.memory.dim = Math.round(clampNumber(merged.memory.dim, 2048, 256, 8192))
  merged.memory.sparsity = Math.round(clampNumber(merged.memory.sparsity, 32, 8, Math.min(256, merged.memory.dim)))
  merged.memory.maxEpisodes = Math.round(clampNumber(merged.memory.maxEpisodes, 4000, 50, 100000))
  merged.memory.baseLevelDecay = clampNumber(merged.memory.baseLevelDecay, 0.5, 0.1, 1.5)
  merged.memory.attractor.beta = clampNumber(merged.memory.attractor.beta, 12, 2, 40)
  merged.memory.attractor.iterations = Math.round(clampNumber(merged.memory.attractor.iterations, 2, 1, 5))
  merged.segmentation.maxTurns = Math.round(clampNumber(merged.segmentation.maxTurns, 4, 1, 12))
  merged.segmentation.gapMs = clampNumber(merged.segmentation.gapMs, 10 * 60 * 1000, 30e3, 24 * 60 * 60 * 1000)
  merged.segmentation.surpriseThreshold = clampNumber(merged.segmentation.surpriseThreshold, 0.72, 0.2, 1)
  merged.workingMemory.slots = Math.round(clampNumber(merged.workingMemory.slots, 4, 1, 9))
  merged.api.enabled = merged.api.enabled !== false
  merged.api.port = Math.round(clampNumber(merged.api.port, 18734, 1024, 65535))
  merged.ui.enabled = merged.ui.enabled !== false
  merged.autoCapture.maxTextChars = Math.round(clampNumber(merged.autoCapture.maxTextChars, 2000, 200, 20000))
  merged.autoCapture.toolResultChars = Math.round(clampNumber(merged.autoCapture.toolResultChars, 300, 40, 4000))
  merged.autoCapture.minChars = Math.round(clampNumber(merged.autoCapture.minChars, 6, 0, 500))
  merged.prompt.order = clampNumber(merged.prompt.order, 90, -9000, 9000)
  merged.prompt.maxChars = Math.round(clampNumber(merged.prompt.maxChars, 900, 120, 6000))
  merged.prompt.recallK = Math.round(clampNumber(merged.prompt.recallK, 3, 0, 8))
  merged.prompt.residentMaxChars = Math.round(clampNumber(merged.prompt.residentMaxChars, 360, 60, 4000))
  merged.prompt.schemaMaxChars = Math.round(clampNumber(merged.prompt.schemaMaxChars, 160, 40, 2000))
  merged.prompt.recallThreshold = clampNumber(merged.prompt.recallThreshold, 0.35, 0, 1)
  // CA-16：casualThreshold 已删（死配置，见 DEFAULT_CONFIG.prompt 注释）；旧配置/旧 config.json 里
  // 残留的同名键一并清掉，避免「配了却无效」的误导。
  delete merged.prompt.casualThreshold
  // B23：非法值回退与 DEFAULT_CONFIG 保持一致（原 fallback 0.18 与默认 0.5 冲突）。
  merged.affect.moodBias = clampNumber(merged.affect.moodBias, DEFAULT_CONFIG.affect.moodBias, 0, 1)
  merged.consolidation.everyTurns = Math.round(clampNumber(merged.consolidation.everyTurns, 12, 1, 500))
  merged.consolidation.minCluster = Math.round(clampNumber(merged.consolidation.minCluster, 3, 2, 12))
  merged.consolidation.intervalMs = clampNumber(merged.consolidation.intervalMs, 30 * 60 * 1000, 60 * 1000, 24 * 60 * 60 * 1000)

  // Phase 1b: 6-layer path precedence (plan §2.3).
  // Row-config dataDir/docsRoot (layer 1) > XU_CORE_HOME-derived dataDir/docsRoot (layer 3)
  // > $DSH_HOME/cerebrum/config.json dataDir (layer 5) > legacy slug dir (default).
  // XU_CORE_STORE (layer 2) picks the store dir under <root>/memory/cerebrum.
  const rc = rowConfig || {}
  const xuHome = process.env.XU_CORE_HOME && String(process.env.XU_CORE_HOME).trim()
  const allowEmpty = process.env.XU_CORE_ALLOW_EMPTY_STORE === '1'
  let dir
  let fixedDataDir
  const strict = Boolean(xuHome || (rc.dataDir && String(rc.dataDir).trim().length > 0))
  if (rc.dataDir && String(rc.dataDir).trim().length > 0) {
    dir = String(rc.dataDir); fixedDataDir = true
  } else if (xuHome) {
    const xr = path.resolve(String(xuHome).trim())
    let store = process.env.XU_CORE_STORE && String(process.env.XU_CORE_STORE).trim()
    if (!store) {
      let cands = []
      try {
        const base = path.join(xr, 'memory', 'cerebrum')
        cands = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory() && fs.existsSync(path.join(base, d.name, 'episodes.jsonl'))).map((d) => d.name)
      } catch {}
      if (cands.length > 1) {
        const m = '[cerebrum] FATAL: multiple stores under ' + path.join(xr, 'memory', 'cerebrum') + ' (' + cands.join(', ') + '); set XU_CORE_STORE explicitly'
        console.error(m); throw new Error(m)
      }
      store = cands.length === 1 ? cands[0] : 'default'
    }
    dir = path.join(xr, 'memory', 'cerebrum', store); fixedDataDir = true
    if (!(rc.docsRoot && String(rc.docsRoot).trim())) merged.docsRoot = xr
  } else if (fileConfig && fileConfig.dataDir && String(fileConfig.dataDir).trim().length > 0) {
    dir = String(fileConfig.dataDir); fixedDataDir = true
  } else {
    // Fresh install (no config dataDir, no XU_CORE_HOME): align with
    // lib/shared/paths.js defaultWorkspaceRoot() and the Python scripts'
    // _default_root() -> $DSH_HOME/xu-core-workspace, store at
    // <root>/memory/cerebrum/default.
    // Existing installs whose legacy default dir ($DSH_HOME/cerebrum/<slug>)
    // already holds data keep using it, so an upgrade never silently
    // switches to an empty store.
    const legacyDir = path.join(homeDir, 'cerebrum', workspaceSlug(cwdDir))
    let legacyHasData = false
    try { legacyHasData = fs.statSync(legacyDir).isDirectory() && fs.readdirSync(legacyDir).length > 0 } catch {}
    dir = legacyHasData ? legacyDir : path.join(homeDir, 'xu-core-workspace', 'memory', 'cerebrum', 'default')
    fixedDataDir = false
  }

  // C-03 unconditional fail-closed vs fresh-empty cold-start auto-init:
  //   1. Corruption gate (highest priority, never bypassed by XU_CORE_ALLOW_EMPTY_STORE):
  //      - any existing core JSON file that is empty / invalid JSON / non-PlainObject,
  //      - any existing episodes.jsonl with an unparseable JSON line,
  //      - or any `.corrupt-*` file already present in `dir`
  //      triggers `backupCorruptFile` (for the bad file) and throws FATAL.
  //   2. Fresh empty directory (Uninitialized): `dir` does not exist, or exists with
  //      none of the 4 core files and no `.corrupt-*` / `concepts.json` / `edges.json`
  //      -> sets `isFreshEmpty = true` and allows cold-start initialization.
  //   3. Initialized with 0-byte `episodes.jsonl` + all 3 valid core JSON files + no
  //      `.corrupt-*` -> allowed to start cleanly on subsequent restarts.
  //   4. Partial store (some core files missing or stray `concepts.json`/`edges.json`)
  //      -> strict C-03 FATAL unless `XU_CORE_ALLOW_EMPTY_STORE=1`.
  let isFreshEmpty = false
  if (strict) {
    const fatal = (why) => {
      const m = '[cerebrum] FATAL (C-03 fail-closed): ' + why + ' — dataDir=' + dir + '. Refusing to start; set XU_CORE_ALLOW_EMPTY_STORE=1 only for a brand-new installation.'
      console.error(m); throw new Error(m)
    }
    const backupNote = (file) => {
      const backup = backupCorruptFile(file)
      return backup ? `（原字节已备份到 ${backup}）` : '（备份失败/无可备份内容）'
    }
    let dirStat = null
    try { dirStat = fs.statSync(dir) } catch { dirStat = null }
    if (!dirStat) {
      isFreshEmpty = true
    } else if (!dirStat.isDirectory()) {
      fatal('dataDir exists and is not a directory')
    } else {
      let entries = []
      try { entries = fs.readdirSync(dir) } catch { entries = [] }
      const corruptEvidence = entries.filter((name) => name.includes('.corrupt-'))

      const presentCore = []
      const missingCore = []
      for (const coreName of ['affect.json', 'personality.json', 'self.json']) {
        const cp = path.join(dir, coreName)
        let cs = null
        try { cs = fs.statSync(cp) } catch { cs = null }
        if (!cs) {
          missingCore.push(coreName)
          continue
        }
        if (!cs.isFile()) fatal('core file is not a file: ' + coreName)
        if (cs.size <= 0) fatal('core file empty: ' + coreName + ' ' + backupNote(cp))
        let craw
        try { craw = fs.readFileSync(cp, 'utf8') } catch { fatal('cannot read core file: ' + coreName + ' ' + backupNote(cp)) }
        if (craw.charCodeAt(0) === 0xFEFF) craw = craw.slice(1)
        if (craw.trim().length === 0) fatal('core file empty: ' + coreName + ' ' + backupNote(cp))
        let cval
        try { cval = JSON.parse(craw) } catch { fatal('core file invalid JSON: ' + coreName + ' ' + backupNote(cp)) }
        if (!isPlainObject(cval)) {
          const kind = cval === null ? 'null' : Array.isArray(cval) ? 'array' : typeof cval
          fatal(`core file is not a plain JSON object: ${coreName} (${kind}) ` + backupNote(cp))
        }
        presentCore.push(coreName)
      }

      const ep = path.join(dir, 'episodes.jsonl')
      let est = null
      try { est = fs.statSync(ep) } catch { est = null }
      const hasEpisodes = Boolean(est)
      let episodesSize = 0
      if (est) {
        if (!est.isFile()) fatal('episodes.jsonl is not a file')
        episodesSize = est.size
        if (est.size > 0) {
          let raw
          try { raw = fs.readFileSync(ep, 'utf8') } catch { fatal('cannot read episodes.jsonl ' + backupNote(ep)) }
          if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1)
          const lines = raw.split(/\r?\n/)
          let badLine = 0
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].trim().length === 0) continue
            try { JSON.parse(lines[i]) } catch { badLine = i + 1; break }
          }
          if (badLine > 0) fatal(`episodes.jsonl line ${badLine} is not valid JSON ` + backupNote(ep))
        }
      }

      if (corruptEvidence.length > 0) {
        fatal(`corrupt evidence file(s) present (${corruptEvidence.slice(0, 3).join(', ')})`)
      }

      const hasGraphFiles = entries.includes('concepts.json') || entries.includes('edges.json')
      if (!hasEpisodes && presentCore.length === 0 && !hasGraphFiles) {
        isFreshEmpty = true
      } else if (hasEpisodes && presentCore.length === 3) {
        // Complete store (either populated or initialized with 0-byte episodes.jsonl).
      } else if (!allowEmpty) {
        // Partial store (missing core JSON, missing episodes.jsonl, or stray graph files).
        if (!hasEpisodes && missingCore.length > 0 && presentCore.length === 0 && hasGraphFiles) {
          fatal('partial store (graph files present without core files)')
        }
        if (!hasEpisodes) fatal('episodes.jsonl is missing')
        if (missingCore.length > 0) fatal('core file missing: ' + missingCore[0])
        fatal('partial store')
      }
    }
  }

  if (strict) {
    try {
      const ep = path.join(dir, 'episodes.jsonl')
      const lines = fs.existsSync(ep) ? fs.readFileSync(ep, 'utf8').split(/\r?\n/).filter(Boolean).length : 0
      console.log('[cerebrum] root=' + (xuHome ? path.resolve(String(xuHome).trim()) : '(legacy)') + ' dataDir=' + dir + ' episodes=' + lines + (isFreshEmpty ? ' [FRESH_EMPTY]' : '') + (allowEmpty ? ' [ALLOW_EMPTY_STORE]' : ''))
    } catch {}
  }

  return { ...merged, dataDir: dir, fixedDataDir, isFreshEmpty, home: homeDir, cwd: cwdDir }
}

export const configSnapshot = (config) => ({
  enabled: config.enabled,
  dataDir: config.dataDir,
  personality: config.personality.preset,
  memory: { ...config.memory },
  prompt: { ...config.prompt },
  autoCapture: { ...config.autoCapture },
  consolidation: { ...config.consolidation },
})
