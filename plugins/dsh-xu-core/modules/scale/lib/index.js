/**
 * dsh-scale — 心智账本的秤（两条线：RPE 校准 + 好奇缺口）。
 *
 * 设计（2026-12-02）：
 *   - 只在旁边记账，零接触核心：不 import cerebrum，不写 skills.json，不改任何核心文件
 *   - 所有逻辑都在 tools\mind.py，本插件只负责把工具调用转成 CLI
 *   - 账本仍是 memory\logs\failure-candidates.jsonl（kind 多态：rpe-expect / rpe-settle / curious / found）
 *
 * 五个工具：scale_expect / scale_settle / scale_curious / scale_found / scale_report
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import { workspaceRoot, resolvePython } from '../../../lib/shared/paths.js'
import { fileURLToPath } from 'node:url'

export const name = 'scale'

/** Hard dependency: the tool registry. */
export const inject = ['tools']

const ROOT = workspaceRoot('DSH_SCALE_ROOT')
const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const MIND = process.env.DSH_SCALE_MIND || path.join(PKG_ROOT, 'scripts', 'mind.py')
const CLI_TIMEOUT_MS = 20000

/** 工具必须声明 output（DSH 的约束）：统一 {ok, text}，render 成一行文本。 */
const OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean', description: '这条账记成功了没有' },
      text: { type: 'string', description: '给模型看的一行结果' },
    },
    required: ['ok', 'text'],
    additionalProperties: false,
  },
  render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
}

function runCli(args) {
  return new Promise((resolve) => {
    const p = spawn(resolvePython(), ['-X', 'utf8', MIND, ...args], { windowsHide: true, shell: false })
    let out = ''
    let err = ''
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    const timer = setTimeout(() => { try { p.kill() } catch {}; finish({ ok: false, text: `跑不了：超时（${CLI_TIMEOUT_MS}ms）` }) }, CLI_TIMEOUT_MS)
    p.stdout.on('data', (d) => { out += String(d) })
    p.stderr.on('data', (d) => { err += String(d) })
    p.on('close', (code) => {
      clearTimeout(timer)
      const text = (out + (err ? '\n' + err : '')).trim()
      finish({ ok: code === 0, text: text || `（没输出，exit ${code}）` })
    })
    p.on('error', (e) => { clearTimeout(timer); finish({ ok: false, text: '跑不了：' + (e?.message ?? e) }) })
  })
}

const S = (description) => ({ type: 'string', description })
const N = (description) => ({ type: 'integer', description })

const tools = [
  {
    name: 'scale_expect',
    description: '任务开始前记下预期：这件事我预计能到几分（1-10），打算用哪些工具。返回 id，任务结束时用同一个 id 结算。**必须在动手前记**，不能事后补。',
    parameters: {
      type: 'object',
      properties: {
        task: S('任务一句话描述'),
        score: N('预期完成度 1-10（10 = 全绿，0 = 返工）'),
        tools: { type: 'array', items: { type: 'string' }, description: '打算用的工具名，例如 ["pwsh","read","edit"]' },
      },
      required: ['task', 'score'],
      additionalProperties: false,
    },
    output: OUTPUT,
    execute: async (args) => runCli(['expect', String(args.task), String(args.score), (args.tools || []).join(',')]),
  },
  {
    name: 'scale_settle',
    description: '任务结束后结算：传入每个工具的真实成败（如 ["pwsh:ok","read:ok","edit:fail"]），算出 actual 与 rpe 并落账。同一个 id 只结算一次；要重算传 force。',
    parameters: {
      type: 'object',
      properties: {
        id: S('scale_expect 返回的 id'),
        results: { type: 'array', items: { type: 'string' }, description: '每个工具的结果，tool:ok 或 tool:fail' },
        force: { type: 'boolean', description: '已结算过还要重算时传 true' },
      },
      required: ['id', 'results'],
      additionalProperties: false,
    },
    output: OUTPUT,
    execute: async (args) => {
      const a = ['settle', String(args.id), '--results', (args.results || []).join(',')]
      if (args.force) a.push('--force')
      return runCli(a)
    },
  },
  {
    name: 'scale_curious',
    description: '遇到让「我以为」落空的信息时当场记一笔：原来以为什么、打算查什么。**记的当场就去查（1-2 次工具调用）**，查到用 scale_found 落一句人话；没查就没缘，不设过期、不进待办。',
    parameters: {
      type: 'object',
      properties: {
        what: S('遇到什么（一句）'),
        expected: S('我原来以为的是什么'),
        check: S('打算怎么查'),
      },
      required: ['what'],
      additionalProperties: false,
    },
    output: OUTPUT,
    execute: async (args) => {
      const a = ['curious', String(args.what)]
      if (args.expected) a.push('--expected', String(args.expected))
      if (args.check) a.push('--check', String(args.check))
      return runCli(a)
    },
  },
  {
    name: 'scale_found',
    description: '查完落一句人话：「原来以为 X，现在知道 Y」。这一句就是学习本身。',
    parameters: {
      type: 'object',
      properties: {
        id: S('scale_curious 返回的 id'),
        got: S('现在知道什么（一句人话）'),
      },
      required: ['id', 'got'],
      additionalProperties: false,
    },
    output: OUTPUT,
    execute: async (args) => runCli(['found', String(args.id), '--got', String(args.got)]),
  },
  {
    name: 'scale_report',
    description: '读出近 N 天的账：RPE 组（预期偏差均值、高估/低估次数、RPE 正负比）与好奇组（记了几条、查到几条、消化率）。',
    parameters: {
      type: 'object',
      properties: {
        days: N('看最近几天，默认 7'),
      },
      required: [],
      additionalProperties: false,
    },
    output: OUTPUT,
    execute: async (args) => runCli(['report', '--days', String(args.days || 7)]),
  },
]

export function apply(ctx) {
  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool), `scale:tool:${tool.name}`)
  }
}
