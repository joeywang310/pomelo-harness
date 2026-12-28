import { z } from "zod"
import { estimate } from "../output/render"
import { costOf, priceSchema, usageOf, type Price, type Usage } from "./usage"

// 未知模型沿用保守的输出上限。需要更大推理空间的摘要请求可以单独指定。
export const outputCap = 4096

export const limitsSchema = z.strictObject({
  maxTokens: z.int().positive().optional(),
  maxCostUSD: z.number().positive().max(1_000_000).optional(),
  maxToolCalls: z.int().positive().optional(),
  maxDurationMs: z.int().min(1).max(86_400_000).optional()
})
export type Limits = z.infer<typeof limitsSchema>
export interface RequestUsage extends Usage {
  fields: ReturnType<typeof usageOf>["fields"]
  source: ReturnType<typeof usageOf>["source"]
  estimated: boolean
  costUSD?: number
}
export interface Stats extends Usage {
  estimated: boolean
  costUSD?: number
  toolCalls: number
  limits: Limits
  warning?: string
}
export type Extend = (message: string, signal: AbortSignal) => Promise<boolean>

// 与日志分离。即使未开启日志、日志写入失败或模型响应格式不合法，也能结算收到的用量。
export interface Meter {
  prepare(payload: object, signal: AbortSignal): Promise<number | undefined>
  record(data: unknown): RequestUsage | void
  noTools?: boolean
  maxOutput?: number
}

export class TaskMeter implements Meter {
  // 在窗口和模型上限生效前记录任务本身可支付的输出。
  taskAvailable?: number
  private estimatedInput = 0
  warmPrefix = false
  reportedPrompt?: number
  private readonly stats: Stats
  private readonly base: Limits
  private lastWarning = 0
  private warningLevel = 0

  constructor(limits: Limits = {}, private price?: Price, private extend?: Extend,
    private notify?: (stats: Stats) => void) {
    this.base = limitsSchema.parse(limits)
    if (price) priceSchema.parse(price)
    if (limits.maxCostUSD && !price) throw Error("设置费用预算前，请先填写当前模型的输入和输出单价。")
    this.stats = {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0,
      toolCalls: 0, estimated: false, limits: { ...this.base }, costUSD: price ? 0 : undefined
    }
  }

  private async reserve(key: "maxTokens" | "maxCostUSD" | "maxToolCalls", needed: number,
    signal: AbortSignal, suggested = needed, context = "") {
    const limit = this.stats.limits[key]
    if (!limit || needed <= limit) return
    const label = { maxTokens: "Token", maxCostUSD: "费用（美元）", maxToolCalls: "工具调用次数" }[key]
    const next = Math.max(limit + this.base[key]!, suggested)
    if (!Number.isFinite(next)) throw Error("无法计算可用预算，请检查单价与上限。")
    const reason = context + label + "预算不足，当前上限 " + Number(limit.toPrecision(8))
    // 加额必须由用户明确同意，包括完全权限模式。新额度只在这一项任务有效。
    if (!this.extend || !await this.extend(reason + "，本次增加至 " + Number(next.toPrecision(8)) + "？", signal)) {
      throw Error(reason + "，已暂停后续操作。")
    }
    signal.throwIfAborted()
    this.stats.limits[key] = next
    this.lastWarning = 0
    this.publish()
  }

  async tools(count: number, signal: AbortSignal) {
    // 先为整批预留名额，避免半批写入后才发现没有预算执行其余步骤。
    // 供应商实际用量可能超出预估。超限后，连第一项写入也要等用户加额后才能开始。
    const { total, costUSD = 0, limits } = this.stats
    if (limits.maxTokens && total >= limits.maxTokens) await this.reserve("maxTokens", total + 1, signal)
    if (limits.maxCostUSD && costUSD >= limits.maxCostUSD) {
      await this.reserve("maxCostUSD", costUSD + limits.maxCostUSD, signal)
    }
    await this.reserve("maxToolCalls", this.stats.toolCalls + count, signal)
    signal.throwIfAborted()
    this.stats.toolCalls += count
    this.publish()
  }

  // 摘要与主模型串行共享一个任务的累计上限，但每次按实际模型计价。
  scope(price: Price | undefined, noTools: boolean, preflight: (input: number, payload: object) => number | undefined,
    afterSummary = 0, maxOutput = outputCap): Meter {
    return {
      noTools, maxOutput,
      prepare: (payload,signal) => this.prepare(payload,signal,{ price, preflight, afterSummary, maxOutput }),
      record: data => this.record(data,{ price })
    }
  }

  async prepare(payload: object, signal: AbortSignal,
    request?: { price?: Price; preflight: (input: number, payload: object) => number | undefined; afterSummary: number; maxOutput: number }) {
    const s = this.stats
    this.estimatedInput = estimate(JSON.stringify(payload))
    const input = this.estimatedInput
    const capacity = request?.preflight(input,payload)
    const price = request ? request.price : this.price
    if (s.limits.maxCostUSD && !price) throw Error("设置费用预算后，请为本次请求使用的模型配置单价。")
    // 输入包含工具定义和协议封装。按无缓存预留，请求时限制最大输出，
    // 返回后再以真实 usage 校准。分词差异和供应商额外计费可能造成小幅超限。
    // 自动压缩已经消耗同一任务的额度。交互模式下主回答若只剩很短的输出，
    // 在发送前向用户明确申请加额。无确认通道时继续严格使用原上限。
    const minimum = this.extend && request?.afterSummary ? Math.min(request.afterSummary,capacity ?? Infinity,1024) : 1
    const purpose = minimum > 1 ? "压缩后需为回答预留 " + minimum + " Token。" : ""
    const suggestedOutput = Math.max(minimum, Math.min(input, 1024))
    await this.reserve("maxTokens", s.total + input + minimum, signal, s.total + input + suggestedOutput, purpose)
    const limits = s.limits
    let available = limits.maxTokens ? limits.maxTokens - s.total - input : Infinity
    if (price && limits.maxCostUSD) {
      const { output, input: normal, cacheRead = 0, cacheWrite = 0 } = price
      const charge = input * Math.max(normal, cacheRead, cacheWrite)
      await this.reserve("maxCostUSD", s.costUSD! + (charge + output * minimum) / 1_000_000,
        signal, s.costUSD! + (charge + output * suggestedOutput) / 1_000_000, purpose)
      if (output > 0) {
        const remaining = (limits.maxCostUSD - s.costUSD!) * 1_000_000 - charge
        available = Math.min(available, Math.max(1, Math.floor(remaining / output)))
      }
    }
    this.taskAvailable = available
    if (capacity !== undefined && capacity <= (request?.maxOutput ?? outputCap)) available = Math.min(available, capacity)
    return Number.isFinite(available) ? available : undefined
  }

  record(data: unknown, request?: { price?: Price }) {
    const { usage, estimated, fields, source } = usageOf(data, this.estimatedInput, estimate(JSON.stringify(data) ?? ""))
    const prompt = usage.input + usage.cacheRead + usage.cacheWrite
    this.reportedPrompt = estimated ? undefined : prompt
    this.warmPrefix = fields.cacheRead && !estimated && prompt > 0 && usage.cacheRead >= prompt * 0.8
    for (const key of Object.keys(usage) as (keyof Usage)[]) this.stats[key] += usage[key]
    this.stats.estimated ||= estimated
    const price = request ? request.price : this.price
    const costUSD = price ? costOf(usage, price) : undefined
    this.stats.costUSD = this.stats.costUSD == null || costUSD == null ? undefined : this.stats.costUSD + costUSD
    this.publish()
    // 本轮用量与累计预算共用同一次归一化，估算标记只作用于这次请求。
    return { ...usage, estimated, fields, source, costUSD }
  }

  private publish() {
    const s = this.stats
    const ratio = Math.max(s.total / (s.limits.maxTokens ?? Infinity),
      (s.costUSD ?? 0) / (s.limits.maxCostUSD ?? Infinity), s.toolCalls / (s.limits.maxToolCalls ?? Infinity))
    this.warningLevel = ratio >= 0.95 ? 2 : ratio >= 0.8 ? 1 : 0
    s.warning = this.warningLevel === 2 ? "预算即将用完，请优先完成必要验证和交付。" :
      this.warningLevel === 1 ? "预算已使用至少 80%，请控制后续调用。" : undefined
    this.notify?.({ ...s, limits: { ...s.limits } })
  }

  warning() {
    const warning = this.stats.warning
    const level = this.warningLevel
    if (level <= this.lastWarning) return
    this.lastWarning = level
    return warning
  }
}
