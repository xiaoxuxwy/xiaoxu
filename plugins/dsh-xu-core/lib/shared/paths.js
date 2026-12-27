// dsh-xu-core — shared path & runtime resolvers (Phase 1b).
//
// 6-layer precedence for the workspace root (plan v2.3 §2.3):
//   1. row config explicit        (callers: e.g. cerebrum rowConfig.dataDir / docsRoot)
//   2. module single-file/param   (callers: DSH_EVERYTURN_SOUL/US/TONE, XU_CORE_STORE, XU_CORE_PYTHON)
//   3. XU_CORE_HOME
//   4. legacy root aliases        (CEREBRUM_WORKSPACE, DSH_WAKE_ROOT, DSH_SCALE_ROOT, DSH_SHIELD_ROOT)
//   5. $DSH_HOME/cerebrum/config.json  (cerebrum dataDir/docsRoot — resolved in cerebrum/config.js)
//   6. default $DSH_HOME/xu-core-workspace (~/.dsh/xu-core-workspace)
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function resolveDshHome() {
  const raw = process.env.DSH_HOME
  if (raw && String(raw).trim()) return path.resolve(String(raw).trim())
  return path.join(os.homedir(), '.dsh')
}

export function defaultWorkspaceRoot() {
  // Layer 5 compatibility: an existing $DSH_HOME/cerebrum/config.json may point at an
  // already-initialized workspace via its dataDir (<root>/memory/cerebrum/<store>).
  // Honour that so upgrades keep reading the same SOUL / rules / logs root; with no
  // such config (fresh installs) keep the public default $DSH_HOME/xu-core-workspace.
  try {
    const cfg = path.join(resolveDshHome(), 'cerebrum', 'config.json')
    if (fs.existsSync(cfg)) {
      const j = JSON.parse(fs.readFileSync(cfg, 'utf8'))
      const raw = typeof j?.dataDir === 'string' ? j.dataDir.trim() : ''
      if (raw) {
        const p = path.resolve(raw)
        const m = /^(.*)[\\/]memory[\\/]cerebrum[\\/][^\\/]+[\\/]?$/i.exec(p)
        if (m && m[1]) {
          const cand = path.resolve(m[1])
          try { if (fs.existsSync(cand)) return cand } catch {}
        }
      }
    }
  } catch {}
  return path.join(resolveDshHome(), 'xu-core-workspace')
}

export const DEFAULT_ROOT = defaultWorkspaceRoot()
export const LEGACY_ROOT_ENVS = ['CEREBRUM_WORKSPACE', 'DSH_WAKE_ROOT', 'DSH_SCALE_ROOT', 'DSH_SHIELD_ROOT']

/** Layer 3 > layer 4 > layer 6. Layers 1/2/5 are applied by the callers that own them. */
export function workspaceRoot(legacyNames = []) {
  const xu = process.env.XU_CORE_HOME
  if (xu && String(xu).trim()) return path.resolve(String(xu).trim())
  const names = Array.isArray(legacyNames) ? legacyNames : [legacyNames]
  for (const n of names) {
    if (!n) continue
    const v = process.env[n]
    if (v && String(v).trim()) return path.resolve(String(v).trim())
  }
  return defaultWorkspaceRoot()
}

export function rootPath(...parts) {
  return path.join(workspaceRoot(), ...parts)
}

/** Old root aliases present while XU_CORE_HOME is explicit -> they are ignored (doctor warns). */
export function ignoredLegacyEnvs() {
  const xu = process.env.XU_CORE_HOME
  if (!xu || !String(xu).trim()) return []
  return LEGACY_ROOT_ENVS.filter((n) => process.env[n] && String(process.env[n]).trim())
}

/** Absolute path of the dsh-xu-core package root from a module file URL.
 *  modules/<name>/lib/index.js -> three levels up = package root. */
export function packageRootFrom(metaUrl, ups = 3) {
  let dir = path.dirname(fileURLToPath(metaUrl))
  for (let i = 0; i < ups; i += 1) dir = path.dirname(dir)
  return dir
}

/** Layer 2 single-param override XU_CORE_PYTHON > DSH_PYTHON > bundled runtime > PATH `python`. */
export function resolvePython() {
  const explicit = process.env.XU_CORE_PYTHON
  if (explicit && String(explicit).trim()) return String(explicit).trim()
  const dsh = process.env.DSH_PYTHON
  if (dsh && String(dsh).trim()) return String(dsh).trim()
  const rawDshHome = process.env.DSH_HOME
  const dshHome = rawDshHome && String(rawDshHome).trim()
    ? path.resolve(String(rawDshHome).trim())
    : path.join(os.homedir(), '.dsh')
  const cand = path.join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe')
  try { if (fs.existsSync(cand)) return cand } catch {}
  return 'python'
}
