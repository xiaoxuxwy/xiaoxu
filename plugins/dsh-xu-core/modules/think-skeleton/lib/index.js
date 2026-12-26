// dsh-think-skeleton —— 往系统提示里放"推理两步走"规则
//
// 为什么要有它：
//   用户多次发现模型的推理链滑成英文。软规则提示往往不够早，
//   真正早、真正硬的杠杆是**系统提示**。
//
// 它做什么：只加一个 section，order -90（身份之后、人格之前）。
// 它不做什么：不存数据、不联网、不注册工具、不统计 —— 复核的人是用户，不是代码。
//
// 文本是三句，各有各治的病：
//   ① 骨架：治"整段滑成英文"
//   ② 展开：治"为了变中文把术语翻烂"
//   ③ 收尾：治"表演成中文"

export const name = 'dsh-think-skeleton'

// 依赖宿主提供的 systemPrompt 服务（dsh-base 里就有）
export const inject = ['systemPrompt']

/** 唯一要打磨的东西：这段话。改这里 → 重启 → 生效（link 装，不用重编）。 */
export const RULE = [
  '推理（包括内部思考链）用中文写——换模型、换会话、换任务都一样，不是只把回复写成中文。',
  '分两步走。',
  '① 骨架：先用一句中文说清这一轮要判断什么、为什么。',
  '② 展开：技术细节用最省的语言——代码、标识符、路径、协议名、公式保持英文原样，不翻译。',
  '面向用户的回复保持与用户一致的语言（默认中文）；不为了显得像中文而硬翻术语。',
  '',
  '派活判断（默认先想；小活直接干）：',
  '· 开新活先问自己「这活能不能派」；小活可以直接干，但同轮工具调用 ≥4 次还没派 → 停一下。',
  '· 能派就派；不能派只有三种：要跨多轮接续、需要用户拍板（涉及资金 / 不可逆变更 / 个人隐私）、子智能体做会出错。',
  '· 派的时候不能只说「你去干」——完成标准、拆段、每段报什么，都要写进任务书。',
  '· 这条省的是自己的上下文和额度。',
  '',
  '出口前自查：',
  '· 「记了 / 已改 / 已加 / 顺手…」必须能在本轮找到对应的工具结果；找不到就改写成「打算做」或删掉。',
  '· 「待会 / 顺带」当场做，或明确记入待办/延后清单，不许悬空。',
  '· 「做不到」先查上游 / 官方 / 别的实现；查不到才说「我手上这份不行」。',
].join('\n')

export function apply(ctx) {
  const systemPrompt = ctx.get?.('systemPrompt') ?? ctx.systemPrompt
  if (!systemPrompt?.section) {
    // 宿主没这个服务就别硬塞；安静跳过，不影响其它插件
    return
  }
  ctx.effect(
    () =>
      systemPrompt.section({
        name: 'think-skeleton',
        order: -90,
        text: RULE,
      }),
    'think-skeleton:section',
  )

  // 2026-12-15：0.3.0 把 system prompt 以 in-history 方式插在历史里（压缩后 18:33:06 才插一次），
  // 顶部那段模型容易忽略 → 每步再给一条靠后的 runtime 提醒（refreshContext 每步刷新）。
  if (systemPrompt?.context) {
    ctx.effect(
      () =>
        systemPrompt.context({
          name: 'think-skeleton-reminder',
          order: 135,
          text: '（本轮提醒）推理骨架用中文写：先一句中文说清这一轮要判断什么、为什么，再展开技术细节；代码、标识符、路径、公式保持英文原样。',
        }),
      'think-skeleton:context-reminder',
    )
  }
}
