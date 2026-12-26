/**
 * trivial.js —— 「过场回合」判定（#18）
 *
 * 背景（2026-11-18 发现）：
 *   全库试车跑出 8 条 unconsolidatable 的碎片，正文 11–61 字，全是
 *   「在」「收到」「好」「看到了吗」这类单字应答。这不是凝练的问题，
 *   是**写入太宽**：自动捕获把过场回合当「经历」存了。
 *
 * 判据（宁可漏判，不可错杀）：
 *   只在这一轮**看起来什么都没有**时才拦：
 *   1) 用户这句话去空白后 ≤ 12 字
 *   2) 没有工具调用、没有报错
 *   3) 用户句里没有「信号词」（决定/规矩/风险/时间/事件/数字/路径）
 *   4) 助手回复 ≤ 120 字，且回复里没有「动作痕迹」（已完成/跑完/写好/备份/合并…）
 *
 * 2026-11-24 首版被自己的测试打回 5 条（"可以""收工""以后不要这么做"
 * "第三份合同金额对不上""明天下午再弄采购"全被误杀）——所以信号词表里必须
 * 含事件、规矩、中文数字这三类，助手的动作痕迹也要看。
 *
 * 关掉的办法：环境变量 CEREBRUM_CAPTURE_FILTER=0（回滚开关，改完重启生效）。
 */

const SHORT_MAX = 12
const ASSISTANT_MAX = 120

/** 用户句里的「这不是过场」信号：决定 / 规矩 / 风险 / 事件 / 时间 / 交付。 */
const SIGNAL = /(重要|必须|务必|永远|记住|关键|决定|承诺|不要忘记|规矩|规则|以后|不要|不许|别|目标|计划|打算|需要完成|要交付|风险|危险|事故|回滚|删|覆盖|生产|线上|失败|报错|不对|错了|对不上|收工|开工|备份|发布|提交|交付|上线|合并|马上|立刻|紧急|今天|明天|后天|下午|上午|截止|尽快|deadline|critical|must|remember|never|always|promise|goal|plan|deliver|objective|risk|danger|rollback|delete|production|failure|urgent|asap|today|tomorrow)/i

/** 具体内容：阿拉伯数字、中文数字、路径、常见实物名词。 */
const CONTENT = /(\d|[零一二三四五六七八九十百千万亿]|[A-Za-z]:\\|\/|文件|目录|命令|脚本|配置|版本|接口|函数|表|字段|合同|金额|订单|发票|物料|奖品|采购)/i

/** 助手句里的「这轮干了事」痕迹。 */
const ACTION = /(已完成|已完成|跑完|写好|写完|备份|合并|删掉|删除|改好|改成|生成|发布|提交|上线|装好|修好|核对|查到|验证|测试过|通过)/i

/** 是否启用过滤（默认启用；设 0 关闭）。 */
export function filterEnabled() {
  return process.env.CEREBRUM_CAPTURE_FILTER !== '0'
}

/**
 * 这一轮是不是过场？
 * @param {{userText?:string, assistantText?:string, tools?:Array, errors?:number}} turn
 * @returns {{trivial:boolean, reason:string}}
 */
export function isTrivialTurn(turn = {}) {
  if (!filterEnabled()) return { trivial: false, reason: 'filter-off' }

  const userText = String(turn.userText ?? '').trim()
  const assistantText = String(turn.assistantText ?? '').trim()
  const tools = Array.isArray(turn.tools) ? turn.tools : []
  const errors = Number(turn.errors ?? 0)

  if (userText.length === 0) return { trivial: false, reason: 'no-user-text' }
  if (userText.length > SHORT_MAX) return { trivial: false, reason: 'not-short' }
  if (tools.length > 0) return { trivial: false, reason: 'has-tools' }
  if (errors > 0) return { trivial: false, reason: 'has-errors' }
  if (SIGNAL.test(userText)) return { trivial: false, reason: 'has-signal' }
  if (CONTENT.test(userText)) return { trivial: false, reason: 'has-content' }
  if (assistantText.length > ASSISTANT_MAX) return { trivial: false, reason: 'long-answer' }
  if (ACTION.test(assistantText)) return { trivial: false, reason: 'assistant-did-something' }
  return { trivial: true, reason: 'ack-only' }
}
