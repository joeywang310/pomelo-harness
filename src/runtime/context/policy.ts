import { z } from "zod"

// 窗口决定单次请求能容纳的上下文，任务预算则累计所有已发生的请求。
export const windowSize = z.int().min(1024).max(1_000_000_000)
export const contextSettings = z.strictObject({
  autoPrune: z.boolean().default(true),
  autoCompact: z.boolean().default(true),
  threshold: z.int().min(50).max(95).default(85),
  keep: z.int().min(256).max(1_000_000).default(16_384),
  recover: z.boolean().default(true),
  // 只有显式指定时，才允许把历史交给另一个模型；地址及协议一并绑定。
  summary: z.strictObject({
    providerId: z.string().min(1).max(64), model: z.string().min(1).max(200),
    base: z.string().min(1).max(2048), protocol: z.enum(["openai","responses","anthropic","gemini"])
  }).optional(),
  reserve: z.int().min(256).max(1_000_000).default(8192)
})
export type ContextSettings = z.output<typeof contextSettings>
export const defaults = contextSettings.parse({})

export function windowHint(model: string) {
  if (/^(deepseek-flash|deepseek-v4-pro|claude-(fable-5-2|opus-5-6|sonnet-5-6|haiku-5-5))$/.test(model)) return 1_000_000
  if (/^(models\/)?gemini-2\.5-flash$/.test(model)) return 1_048_576
  if (model === "gpt-4o") return 128_000
}
export const windowKey = (providerId: string, model: string) => JSON.stringify([providerId, model])
export function contextBudget(model: string, custom?: number, settings = defaults) {
  const window = custom || windowHint(model) || 128_000
  // 小窗口不能全部让给回复，留出至少 3/4 给系统提示、工具定义、历史和当前输入。
  const reserve = Math.min(settings.reserve, Math.floor(window / 4))
  const inputLimit = window - reserve
  const trigger = Math.min(inputLimit, Math.floor(window * settings.threshold / 100))
  const keep = Math.min(settings.keep, Math.floor(trigger / 2))
  // 官方 deepseek-flash 和兼容网关的 V4 都出现过 4096 个 Token 全用于推理的情况。
  // 仅增加摘要的输出空间，实际请求仍受当前窗口和剩余任务预算限制。
  const reasoning = /^deepseek-flash$/i.test(model) || /(?:^|\/)deepseek-v4(?:[.-]|$)/i.test(model)
  const summaryOutput = reasoning ? 8192 : undefined
  return { ...settings, window, reserve, inputLimit, trigger, keep, summaryOutput }
}
export type ContextBudget = ReturnType<typeof contextBudget>
