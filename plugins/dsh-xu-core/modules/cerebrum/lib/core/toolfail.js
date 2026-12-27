/**
 * 工具失败判定（2026-11-17）
 *
 * 背景（实测 2516 条 tool/result）：
 *   宿主 isError=true 只占 1.9%——只有“执行抛错”才会置真
 *   而 pwsh 返回非零退出码、脚本报错、备份被拒这类“业务失败”，
 *   宿主仍当作正常返回（isError=false），只在结果文本里留 `[exit code: N]`
 *
 * 所以判定要看两处：宿主标记 + 结果里的退出码。
 */

const EXIT_RE = /\[exit code: (-?\d+)\]/
// 2026-12-13：探测性失败——脚本/命令/路径不存在（旧地图扑空），不是「事情搞砸了」。
// 这类不计入情绪系统的 errors，否则一次试探就把整轮判成挫败。
const PROBE_RE = /can't open file|No such file or directory|does not exist|不是内部或外部命令|CommandNotFoundException|无法识别/i

/**
 * @param {object|null} message  宿主 tool/result 的 message 对象
 * @param {string} resultText   结果文本
 * @returns {{failed:boolean, reason:string, probe?:boolean}}
 */
export function toolFailure(message, resultText) {
  const probe = PROBE_RE.test(String(resultText || ''))
  if (message && message.isError === true) {
    return { failed: true, reason: 'isError', probe }
  }
  const m = EXIT_RE.exec(String(resultText || ''))
  if (m && m[1] !== '0') {
    return { failed: true, reason: `exit ${m[1]}`, probe }
  }
  return { failed: false, reason: '' }
}
