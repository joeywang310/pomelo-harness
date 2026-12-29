// 审查只改变交付时的判断。权限和用户指定的验收命令始终由宿主独立执行。
export function taskIntent(prompt:string) {
  const text=prompt.replace(/(?:不要|不用|无需|别|禁止|先不)(?:再|直接)?(?:修复|修改|改动|改|写)(?:代码|文件)?|(?:do not|don't)\s+(?:edit|fix|modify)/gi,"")
  const edit=/(?:并|顺便|同时|帮我|请|然后|再|需要|直接|给我|开始|^|[，。；\s])(?:把.{0,32}?)?(?:修复|修改|改一下|改下|改代码|修好|修一下|修正|解决|补上|优化|实现|重构|开发|编写|新增|添加|更新|改掉|改成)|\b(?:fix|implement|edit|modify|refactor|patch)\b/i.test(text) ||
    /(?:请|帮我|^|[，。；])在[^，。；\n]{1,60}(?:中|里)(?:实现|修复|优化|新增|修改|调整)/.test(text)
  // “实现后检查最终差异”是交付动作。不要将它与“我改了代码，请检查”混为一类。
  const reviewText=!edit ? text : text.replace(/(?:请|并|最后|然后|完成后|改完后)?(?:检查|核对|查看)(?:一下)?(?:最终|最后的?|本次)(?:差异|改动|变更|diff)|(?:check|inspect|review) (?:the )?final diff/gi,"")
  const review=/(?:只读|审查|审阅|评审|检查(?:一下|下)?(?:代码|改动|变更|是否)|核对(?:一下|下)?(?:代码|改动|变更|是否)|是否完成|有没有完成|\b(?:review|audit)\b)/i.test(reviewText) ||
    /(?:代码|改了|改完|手动改|变更|改动|提交|分支|修改).{0,50}(?:检查|核对|看看|看下|看一下|有没有问题)/s.test(reviewText)
  const instructions=text.replace(/(?:允许|可以|可选|无需|不用|不要|不必|不要求|不需要)[^，。；\n]{0,14}(?:编译|构建|测试|单测|验收)/g,"")
  const required=/(?:必须|保证|确保|务必|需要|请|并|然后|实际|运行|执行|跑)[^，。；\n]{0,12}(?:编译|构建|测试|单测|验收)|(?:编译|测试|单测|构建).{0,8}(?:必须通过|要通过|跑通)|\b(?:run|pass|require)\s+(?:the\s+)?(?:tests?|build|compilation)\b/i.test(instructions)
  return {review,edit,required}
}
