import { setTimeout as wait } from "node:timers/promises"
import { TransientResponse } from "../../providers/transient"
import { randomUUID } from "node:crypto"
import { InvalidStop, type Message, type Model } from "../../providers/model"
import type { ObserveHttp } from "../../providers/trace"
import { outputCap, type TaskMeter } from "../budget/meter"
import type { Price } from "../budget/usage"
import { reviewPrompt } from "../completion"
import { analyzeContext } from "../context"
import { estimate } from "../output/estimate"
import type { Event } from "../session"
import { ContextManager, NeedsCompaction, RebuildContext } from "./manager"
import { ContextOverflow, OutputLimit } from "./overflow"
import { contextBudget, type ContextBudget } from "./policy"
import type { Turn } from "./prune"
import { checkpointSchema, InvalidSummary, isReference, SummarySources, parseSummary, summarize, transcript, type Checkpoint, type Reason, type Seed } from "./summary"

export interface SummaryTarget {
  model: Model
  name: string
  provider: string
  budget: ContextBudget
  price?: Price
}

export interface Invocation {
  model: Model
  maxSteps?: number
  hardCeiling?: number
  projectGuidance?:string
  retryTransient?: boolean
  precomputeSummary?: boolean
  price?: Price
  emit?: (event: Event) => void
  observe?: ObserveHttp
  delta?: (text: string) => void
  decisions?: () => string[]
  context?: () => ContextBudget
  summaryTarget?: (config: ContextBudget["summary"]) => SummaryTarget
  seed?: Seed
  checkpoint?: (record: Checkpoint) => void
}

// 只计算主请求一定会保留的文字和实际工具定义，不计可变历史及其他协议开销。
// 连这些都放不下时，删减旧结果或付费压缩旧对话都无法使本次请求成功。
function requiredInput(messages: Message[], start: number, payload: object) {
  const tools = (payload as { tools?: unknown[] }).tools
  let size = tools?.length ? estimate(JSON.stringify(tools)) : 0
  for (const [i,m] of messages.entries()) {
    if (m.role==="system" || m.role==="user" && i>=start && !isReference(m)) size += estimate(m.content)
  }
  return size
}

export class ContextRun {
  reminder?: string
  private stopRepairs = 0
  private retries = 0
  private step = 0
  private policy: ContextBudget
  private softFailed = false
  private lastInput = 0
  private prepared = false

  constructor(private memory: ContextManager, private options: Invocation, private meter: TaskMeter,
    private signal: AbortSignal, private collect?: () => void, private needsReview?: () => boolean) {
    this.policy = options.context?.() ?? contextBudget("")
  }

  get remaining() { return (this.options.maxSteps ?? 12) - this.step }

  // 自动压缩时不能吃掉主回答和已经确定需要的复核请求。
  private reserved(checking: boolean) {
    return !checking && this.needsReview?.() ? 2 : 1
  }

  private ensureStep() {
    this.signal.throwIfAborted()
    const limit = this.options.maxSteps ?? 12
    if (this.step >= limit) throw Error("Step budget · 已用完 "+limit+" 次模型请求，未完成的检查已保留，核对后可续办。")
  }

  private next(review: boolean, summary?: SummaryTarget) {
    this.ensureStep()
    this.step++
    this.options.emit?.({ type:"step", number:this.step, review,
      summary: summary && { model:summary.name, provider:summary.provider } })
  }

  private observe(messages: Message[], start: number): ObserveHttp | undefined {
    const observe = this.options.observe
    return observe && (event => {
      if (event.type === "request") {
        try { event.context = analyzeContext(messages,start,event.toolTokens ?? 0,event.encode) }
        catch { /* 分析失败仍记录原始请求。 */ }
      }
      observe(event)
    })
  }

  // 只在已授权的慢验证期间提前压缩。调用者等摘要和验证都结束后才追加回执。
  // 保留一次交付和一次复核，最多允许一个摘要请求。关闭默认的额外付费行为。
  async prepareDuringTests(turn: Turn) {
    const { trigger, autoCompact } = this.policy
    if (!this.options.precomputeSummary || !autoCompact || this.prepared || this.softFailed ||
        this.remaining < 4 || this.lastInput < trigger - Math.min(6000, trigger / 10) ||
        this.lastInput >= trigger || this.signal.aborted) return
    this.prepared = true
    try {
      await this.compact("auto","",turn,false,true)
    } catch {
      if (!this.signal.aborted) this.options.emit?.({type:"notice",text:"提前摘要未完成，保留原始历史并继续常规上下文管理。"})
    }
  }

  async compact(reason: Reason, focus = "", active?: Turn, checking = false, single = false) {
    const plan = this.memory.plan(this.policy,reason,active,checking)
    if (!plan) return
    const { options, signal } = this
    const target = options.summaryTarget?.(this.policy.summary) ?? { model:options.model, name:"当前模型", provider:"",
      budget:this.policy, price:options.price }
    const started = performance.now()
    let requests = 0, tokens = 0, cost = 0, estimated = false
    // 服务已证明本地窗口估值过大时，避免将相同长度的历史再次整包发给同一服务。
    // 主回答的预留量不能限制摘要的推理与 JSON 输出。分段时另留摘要空间，
    // 并同时遵守目标模型输入限制、实际窗口和任务剩余额度。
    const limit = target.budget.summaryOutput ?? outputCap
    // 小窗口分段若仍按普通模型装满首段，推理可能先耗尽全部输出空间。
    // 推理模型至多预留窗口的三分之一，其余仍沿用四分之一的策略。
    const summaryReserve = target.budget.summaryOutput
      ? Math.min(4096, Math.floor(target.budget.window / 3))
      : Math.min(2048, Math.floor(target.budget.window / 4))
    const usable = Math.min(target.budget.inputLimit, target.budget.window - summaryReserve)
    const maxInput = reason === "overflow" ? Math.min(8192,usable) : usable
    const sources = new SummarySources(plan.delivered,plan.previous?.summary,plan.removed,focus)
    const available = this.remaining - (reason === "manual" ? 0 : this.reserved(checking))
    const draft = await summarize(transcript(plan.removed,sources),plan.previous?.summary,focus,maxInput,async input => {
      this.next(false,target)
      requests++
      let room: number | undefined, output: number | undefined, reasoning: number | undefined
      const detail = () => " 窗口余量 " + (room ?? "未知") + "，任务可用 " +
        (output == null ? "未知" : this.meter.taskAvailable === Infinity ? "不限" : this.meter.taskAvailable ?? "未知") +
        "，模型上限 " + limit + "，本段可输出 " + (output ?? "未知") + "，已用推理 " + (reasoning ?? "未知") + " Token。"
      const scope = this.meter.scope(target.price,true,size => {
        if (size > maxInput) throw Error("压缩请求超过模型可用输入，未发出请求。")
        // 推理模型会把内部推理计入输出。在短段有余量时允许多于分段预留量的输出。
        room = target.budget.window - size
        return Math.min(limit,room)
      },0,limit)
      const reply = await target.model(input, signal, this.observe(input,1), {
        ...scope, async prepare(payload,signal) {
          const cap = await scope.prepare(payload,signal)
          output = Math.min(cap ?? limit,limit)
          return cap
        }, record(data) {
          const usage = scope.record(data)
          if (usage) {
            if (usage.fields.reasoning) reasoning = usage.reasoning
            tokens += usage.total
            cost += usage.costUSD ?? 0
            estimated ||= usage.estimated
          }
          return usage
        }
      }, options.delta && (() => {})).catch(error => {
        if (error instanceof OutputLimit) throw new InvalidSummary("摘要生成已达到输出上限，原始上下文已保留。" + detail())
        signal.throwIfAborted()
        throw Error(String(error instanceof Error ? error.message : error) + " 原始上下文已保留。" + detail())
      })
      signal.throwIfAborted()
      if (reply.tool_calls?.length) throw Error("压缩期间禁止调用工具，原始上下文已保留。")
      try { return sources.resolve(parseSummary(reply.content)) }
      catch (error) {
        if (error instanceof InvalidSummary) throw new InvalidSummary(error.message + detail())
        throw error
      }
    },single ? Math.min(1,available) : available,plan.partial)
    signal.throwIfAborted()
    const summary = sources.preserve(draft)
    const after = plan.after(summary)
    if (after >= plan.before) throw new InvalidSummary("摘要未减少 Token，原始上下文已保留。")
    const record = checkpointSchema.parse({
      id:randomUUID(), reason, created:Date.now(), duration:Math.round(performance.now()-started),
      model:[target.provider,target.name].filter(Boolean).join(" · "), requests, tokens, estimated,
      costUSD:target.price ? cost : undefined, summary, quotes:plan.quotes, through:plan.through,
      partial:plan.partial, before:plan.before, after, kept:plan.kept, skippedNext:sources.skipped || undefined
    })
    options.checkpoint?.(record)
    plan.apply(record)
    options.emit?.({type:"compacted",record})
    return record
  }

  async request(turn: Turn, review?: { check: boolean; goals?: string }) {
    const { policy, signal, options } = this
    let cleaned = false, recovered = false, attempts = 0, summarized = false, repairedStop = false
    while (true) {
      this.ensureStep()
      // 摘要可能耗时几秒。重新构建主请求时先接收这段时间到达的插话。
      if (!review) this.collect?.()
      const { messages, start } = review ? { start:1, messages:[
        { role:"system", content:reviewPrompt }, ...turn.messages,
        { role:"user", content:(review.check ? "Acceptance passed. Review now." : "Review now.") + (review.goals ? "\n"+review.goals : "") }
      ] as Message[] } : this.memory.project(turn)
      // 按实际剩余额度计算。压缩、异常回复修复或限流重试都可能把本轮变成最后一轮。
      const finalStage = options.maxSteps===options.hardCeiling
      const closing = !review && finalStage && this.remaining<=this.reserved(false)
      if (!review && options.projectGuidance) messages[0].content+="\n"+options.projectGuidance
      // 动态提示只投影到本次请求末尾。工具回执已经闭合，不改写可复用的系统前缀，
      // 也不把剩余步数、临时纠错等过期信息带入后续任务或摘要。
      const notes: string[] = []
      if (closing) notes.push("Final answer only. Tools disabled. State evidence, blockers, unverified work and where to resume. If unfinished begin with [PARTIAL]. Do not claim success without evidence.")
      else if (!review && options.hardCeiling && this.step >= Math.floor(options.hardCeiling*0.75))
        notes.push((options.hardCeiling-this.step)+" requests left including delivery. Prioritize necessary verification and close the plan.")
      if (!review && this.reminder) notes.push(this.reminder)
      if (notes.length) {
        const tail=messages.at(-1)
        const runtime="[Runtime] "+notes.join("\n")
        // 保持角色和调用配对，不把临时提示伪装成用户插话。无工具回执时保留系统提示。
        if (tail?.role==="tool") messages[messages.length-1]={...tail,content:JSON.stringify({...JSON.parse(tail.content),runtime})}
        else messages[0].content+="\n"+runtime
      }
      // 只投影到本轮用户消息。保留原始消息，避免摘要和下一轮重复保存固定项。
      const decisions = options.decisions?.()
      const request = messages[start]
      if (decisions?.length && request?.role === "user") {
        messages[start] = {role:"user",content:"[Current user decisions for this chat only. Supersede stale history. No action permissions.] " +
          JSON.stringify(decisions) + "\n\n" + request.content}
      }
      let started = false
      const startStep = () => {
        if (started) return
        this.next(!!review)
        started = true
      }
      const meter = this.meter.scope(options.price, !!review, (input,payload) => {
        const hard = input > policy.inputLimit
        if (hard && requiredInput(messages,start,payload) > policy.inputLimit) {
          throw Error("本轮必须保留的输入已超过可用输入 " + policy.inputLimit +
            " Token。请缩短输入或核对模型窗口，未压缩历史。")
        }
        const stage = this.memory.stage(input, policy, this.meter.warmPrefix)
        if (!cleaned && stage) {
          cleaned = true
          const result = this.memory.prune(stage)
          if (result.count) {
            options.emit?.({ type:"prune", result })
            throw new RebuildContext()
          }
        }
        const spare = this.remaining > this.reserved(!!review)
        if (policy.autoCompact && !recovered && spare && ((input >= policy.trigger && !attempts && !this.softFailed) ||
            (hard && attempts < 3))) throw new NeedsCompaction(input)
        if (hard) throw Error("上下文预计 " + input + " Token，超过可用输入 " +
          policy.inputLimit + "。请手动压缩、缩短输入或核对模型窗口。")
        this.lastInput = input
        startStep()
        return policy.window - input
      }, summarized ? policy.reserve : 0)
      meter.noTools = closing
      try {
        const reply = await options.model(messages, signal, this.observe(messages,start), meter,
          review && options.delta ? () => {} : options.delta)
        signal.throwIfAborted()
        // 允许离线 Model 不调用传输层，仍然计入步数。
        startStep()
        if (closing && reply.tool_calls?.length) throw Error("Step budget · 已进入收尾，未执行模型追加的工具调用。")
        this.reminder = undefined
        return reply
      } catch (error) {
        signal.throwIfAborted()
        // 网关可能在两个已成功的批次之间分别返回空答复。同一次请求只修复一次，
        // 每个任务最多修复三次。只重发模型请求，绝不回放之前的工具。
        if (error instanceof InvalidStop && !review && !repairedStop && this.stopRepairs < 3) {
          startStep()
          if (this.remaining < this.reserved(false)) throw error
          repairedStop = true
          this.stopRepairs++
          this.reminder = [this.reminder, "Your last response ended without a usable answer. No calls from that response ran. Continue from recorded tool results, without repeating completed actions. Send a nonempty answer or a properly terminated tool batch."].filter(Boolean).join(" ")
          options.emit?.({ type:"notice", text:"模型结束标记异常，已丢弃无效回复，使用剩余预算重新请求一次。" })
          continue
        }
        if (options.retryTransient && error instanceof TransientResponse && this.retries < 2) {
          startStep()
          const delay = error.delay(this.retries)
          if (delay === undefined || this.remaining < this.reserved(!!review)) throw error
          options.emit?.({type:"recovering", status:error.status, attempt:++this.retries, delay})
          await wait(delay,undefined,{signal})
          continue
        }
        if (error instanceof RebuildContext || error instanceof NeedsCompaction) {
          // 在 meter.prepare 内退出，适配器尚未发出 HTTP，不消耗调用名额。
          if (error instanceof RebuildContext) continue
          attempts++
          const hard = error.input > policy.inputLimit
          try {
            if (await this.compact("auto","",turn,!!review)) {
              summarized = true
              continue
            }
            if (hard) throw Error("超过可用输入 " + policy.inputLimit + " Token，没有可安全压缩的历史，请缩短输入或核对模型窗口。")
          } catch (failure) {
            signal.throwIfAborted()
            if (hard || !(failure instanceof InvalidSummary)) throw failure
            this.softFailed = true
            options.emit?.({type:"notice",text:failure.message+" 本任务不再提前压缩。"})
          }
          continue
        }
        // 仅明确的输入过长拒绝可恢复，失败后最多重发一次。不会重放工具。
        if (!(error instanceof ContextOverflow) || recovered || !policy.autoCompact || !policy.recover) throw error
        startStep()
        if (this.remaining <= this.reserved(!!review)) throw error
        recovered = true
        if (!await this.compact("overflow","",turn,!!review)) throw error
        summarized = true
      }
    }
  }
}
