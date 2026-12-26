import { z } from "zod"

// 统一按每百万 Token 的美元价格录入。未填缓存价格时，按普通输入估算。
// 输入、输出与缓存计数互斥，reasoning 是 output 的子集，只展示不重复计费。
const rate = z.number().nonnegative().max(1_000_000)
export const priceSchema = z.strictObject({
  input: rate, output: rate, cacheRead: rate.optional(), cacheWrite: rate.optional()
})
export type Price = z.infer<typeof priceSchema>

export interface Usage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  total: number
}

function integer(n: unknown) {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined
}

/**
 * OpenAI 和 Gemini 的输入已包含缓存命中，Anthropic 单独上报缓存。
 * 有些代理只返回总数。这时总量用真实值，计费拆分只能估算。
 */
export function usageOf(data: unknown, estimatedInput = 0, estimatedOutput = 0) {
  const body = data as { usageMetadata?: Record<string, unknown>; usage?: Record<string, unknown> } | null
  const g = body?.usageMetadata
  const u = body?.usage
  const responses = body && "output" in body && Array.isArray(body.output)
  const prompt = (u?.prompt_tokens_details ?? u?.input_tokens_details) as { cached_tokens?: number } | undefined
  const completion = (u?.completion_tokens_details ?? u?.output_tokens_details) as { reasoning_tokens?: number } | undefined
  const reportedReasoning = integer(g?.thoughtsTokenCount ?? completion?.reasoning_tokens)
  const reasoning = reportedReasoning ?? 0
  const reportedRead = integer(g?.cachedContentTokenCount ?? u?.cache_read_input_tokens ??
    prompt?.cached_tokens ?? u?.prompt_cache_hit_tokens)
  const cacheRead = reportedRead ?? 0
  const cacheWrite = integer(u?.cache_creation_input_tokens) ?? 0
  const allInput = integer(g?.promptTokenCount ?? u?.prompt_tokens ?? (responses ? u?.input_tokens : undefined))
  const uncached = (responses ? undefined : integer(u?.input_tokens)) ?? (allInput === undefined ? undefined :
    Math.max(0, allInput - cacheRead - cacheWrite) + (integer(g?.toolUsePromptTokenCount) ?? 0))
  const generated = integer(g?.candidatesTokenCount)
  const out = generated === undefined ? integer(u?.output_tokens ?? u?.completion_tokens) : generated + reasoning
  const total = integer(g?.totalTokenCount ?? u?.total_tokens)
  const input = uncached ?? (total === undefined ? estimatedInput :
    Math.max(0, total - (out ?? Math.min(estimatedOutput, total)) - cacheRead - cacheWrite))
  const output = out ?? (total === undefined ? estimatedOutput : Math.max(0, total - input - cacheRead - cacheWrite))
  const sum = input + output + cacheRead + cacheWrite
  const usage: Usage = { input, output, cacheRead, cacheWrite, reasoning, total: total ?? sum }
  const estimated = uncached === undefined || out === undefined || (total != null && total !== sum)
  const fields = { cacheRead: reportedRead != null, cacheWrite: integer(u?.cache_creation_input_tokens) != null,
    reasoning: reportedReasoning != null }
  const source = total != null ? "reported" as const : estimated ? "estimated" as const : "derived" as const
  const reportedInput = uncached === undefined ? undefined : uncached + cacheRead + cacheWrite
  return { usage, estimated, fields, source, reportedInput, reported: total ?? (estimated ? undefined : sum) }
}

export function costOf(usage: Usage, price: Price) {
  return (usage.input * price.input + usage.output * price.output +
    usage.cacheRead * (price.cacheRead ?? price.input) +
    usage.cacheWrite * (price.cacheWrite ?? price.input)) / 1_000_000
}
