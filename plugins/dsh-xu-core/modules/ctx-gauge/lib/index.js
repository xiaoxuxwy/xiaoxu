/**
 * dsh-ctx-gauge — 给模型自己的"仪表"。
 *
 * 一个工具：ctx_gauge。读本机会话日志 + 用量账本，报出：
 *   轮次 / 步数 / 工具调用 / 注入 / 压缩 / 剪枝（精确）
 *   上下文占用估算（账本 tokens × 标定系数 0.53，误差 ~2%）
 *   余额 / 今日已用
 *
 * 为什么不走 dsh-context 的 HTTP 路由：/api/dsh-context/* 需要 Electron 会话令牌，全部 401。
 */
import { collect, render } from './gauge.js'

export const name = 'ctx-gauge'

/** 只需要工具注册表。 */
export const inject = ['tools']

const tool = {
  name: 'ctx_gauge',
  description:
    '读取自己的运行状态：轮次、步数、工具调用、注入/压缩/剪枝次数、上下文占用估算（1M 窗口的百分比）、余额与今日花费。想知道"上下文还够不够""这一轮花了多少"时调用。数字来自本机会话日志与用量账本，不联网。',
  parameters: {
    type: 'object',
    properties: {
      session: { type: 'string', description: '要读的会话 id；不传就读最新修改的那个会话' },
      format: { type: 'string', enum: ['text', 'json'], description: '默认 text；json 给机器读' },
    },
    required: [],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object' },
    render: (_args, value) => [{ type: 'text', text: value.text }],
  },
  async execute(args = {}) {
    const snapshot = collect(typeof args.session === 'string' && args.session ? args.session : undefined)
    if (!snapshot) return { text: '读不到会话日志（~/.dsh/sessions 下没找到）。', ok: false }
    const text = args.format === 'json' ? JSON.stringify(snapshot, null, 2) : render(snapshot)
    return { text, ok: true, session: snapshot.session }
  },
}

export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(tool), 'ctx-gauge:tool')
}
