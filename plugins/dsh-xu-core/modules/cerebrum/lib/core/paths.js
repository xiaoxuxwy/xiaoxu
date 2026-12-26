/**
 * Workspace paths.
 *
 * Defaults follow workspaceRoot(['CEREBRUM_WORKSPACE']). Deployments on
 * another machine can override CEREBRUM_WORKSPACE or XU_CORE_HOME without patching code.
 */
import path from 'node:path'
import { workspaceRoot } from '../../../../lib/shared/paths.js'

export const WORKSPACE_ROOT = workspaceRoot(['CEREBRUM_WORKSPACE'])
export const LOG_DIR = path.join(WORKSPACE_ROOT, 'memory', 'logs')

export const normalizePath = (value) =>
  String(value).replace(/\//g, '\\').toLowerCase().replace(/\\+$/, '')

const extraBotRoots = String(process.env.XU_CORE_BOT_ROOTS || '')
  .split(/[;,]/)
  .map((s) => s.trim())
  .filter(Boolean)
  .map((p) => normalizePath(path.resolve(p)))

export const BOT_ROOTS = [...new Set([
  normalizePath(path.join(WORKSPACE_ROOT, 'bots')),
  ...extraBotRoots,
])]
