// dsh-clock —— 每轮把真实系统时间注入运行时上下文
//
// 为什么要有它（2026-11-29）：
//   同一天里我两次「推时间」，一次差 20 分钟，一次差 50 分钟。规矩（AGENTS 铁律 5）
//   写着「时间只能取不能推」，照样犯——因为危险的不是「不知道」，是「以为知道」。
//   人不知道时间时不会硬猜；我会。所以需要一个不靠自觉的机制。
//
// 机制选择（读 @deepseek-ai/dsh-system-prompt 源码确认，不是猜的）：
//   · section({ text }) 的 text 也可以是函数（源码：typeof section.text === "function"），
//     但每次文本变化都会往 session 里追加一条 "The following replaces the earlier
//     instructions from …"。时间每轮都变 → 每轮一条 → 把 history 撑爆。❌
//   · context({ text }) 是「运行时上下文」，assemble 每轮重新取快照
//     （renderContextSnapshot：This snapshot supersedes earlier runtime-context snapshots），
//     不会逐条追加历史。✅ 用这个。
//
// 它不做什么：不联网、不存数据、不注册工具、不改任何别的 section。

export const name = 'dsh-clock'

// 依赖宿主提供的 systemPrompt 服务（dsh-base 里有）
export const inject = ['systemPrompt']

/**
 * 当前本地时间，形如 `2026-11-29 20:41:07 (UTC+08:00)`。
 * 纯函数，测的时候可以直接传一个 Date 进去。
 */
export function formatNow(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  const off = -d.getTimezoneOffset() // 分钟，东八区是 +480
  const sign = off >= 0 ? '+' : '-'
  const oh = p(Math.floor(Math.abs(off) / 60))
  const om = p(Math.abs(off) % 60)
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} (UTC${sign}${oh}:${om})`
  )
}

/** 注入的那句话。单独提出来，方便测试断言。 */
export function renderClockText(now = new Date()) {
  return (
    `当前时间：${formatNow(now)}` +
    '——这是系统在本轮组装提示词时读取的，不是推算出来的。' +
    '涉及时间的判断照抄这个，别自己算。'
  )
}

export function apply(ctx) {
  const sp = ctx.get?.('systemPrompt') ?? ctx.systemPrompt
  if (!sp?.context) {
    // 宿主没这个服务就安静跳过，不影响别的插件
    return
  }
  ctx.effect(
    () =>
      sp.context({
        name: 'dsh-clock',
        order: 90, // 早于 CONTEXT_ORDERS.WORKING_DIRECTORY(100)
        text: () => renderClockText(), // 每轮 assemble 时现算
      }),
    'dsh-clock:context',
  )
}
