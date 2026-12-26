// 只认可明确的输入窗口拒绝。超时、限流、网关 5xx、输出截断和流中断都不属于可重发的情况。
export class ContextOverflow extends Error {
  constructor() { super("模型拒绝了过长的上下文，请压缩历史、缩短输入或核对模型窗口。") }
}

export function rejectedContext(status: number, code: unknown, message: unknown) {
  if (![400,413,422].includes(status)) return false
  if (code === "context_length_exceeded" || code === "context_window_exceeded") return true
  return typeof message === "string" &&
    /maximum context length|prompt is too long|input token count .*exceeds the maximum|input length exceeds|context (?:length|window) exceeded|输入.{0,10}超过.{0,8}(?:上限|窗口)/i.test(message)
}

// 输入超长与输出截断的处理不同。后者不会触发窗口恢复或重复请求。
export class OutputLimit extends Error {
  constructor() { super("模型输出已达到长度上限，未收到完整结果。请检查可用窗口和任务预算。") }
}
