import { randomUUID } from "node:crypto"
import { ContextManager, type PreviousTurn } from "./context/manager"
import { ContextRun, type Invocation } from "./context/run"
import { messageSize, type Checkpoint, type Seed } from "./context/summary"
import { toolMessage, type Pruned } from "./context/prune"
import { schedule, type Registry } from "./scheduler"
import { Completion, reviewDecision } from "./completion"
import { TaskMeter, type Stats, type Limits, type Extend } from "./budget/meter"
import { renderOutput } from "./output/render"
import type { Lane } from "../providers/model"

/**
 * 建议先读 Session.task。以“读一个文件并解释”为例，通常需要两次模型请求。
 * 第一轮收到 read_file，调度器把文件内容写入 history 后继续循环。
 * 第二轮把更新后的 history 发给模型，拿到文字回答后才有机会结束任务。
 *
 * Event 给界面展示进度，Message 保存在 history 中供模型下一轮使用。
 * 例如 call 表示准备调用工具，只有随后的 tool 事件才知道执行是否成功。
 */
export type Event =
  | { type: "prune"; result: Pruned }
  | { type: "usage"; stats: Stats }
  | { type: "step"; number: number; review?: boolean; summary?: { model: string; provider: string } }
  | { type: "compacted"; record: Checkpoint }
  | { type: "call"; callId?: string; name: string; args: unknown; lane?: Lane; queueMs?: number; parallel?: number; groupParallel?: number; position?: number; executed?: boolean }
  | { type: "tool"; callId?: string; name: string; ok: boolean; output: string; rawChars?: number; truncated?: boolean; refused?: boolean
      rawTokens?: number; sentTokens?: number; captureClipped?: boolean; outputClipped?: boolean; cancelled?: boolean }
  | { type: "notice"; text: string }
  | { type: "retry"; reason: string; source?: "completion" | "check" | "review" }
  | { type: "done"; answer: string }

interface Options extends Invocation {
  tools: Registry
  concurrency?: number
  limits?: Limits
  extend?: Extend
  review?: boolean
  // 重启后只恢复已完成的对话，工具的中间状态和授权请求不能重放。
  previous?: PreviousTurn[]
  // 返回 undefined 表示通过，返回字符串则把失败原因交给模型修正，抛错会停止任务。
  check?: (answer: string, signal: AbortSignal) => Promise<string | undefined>
}

export class Session {
  private memory: ContextManager
  // queue 是“做完再做”的独立任务，steering 是“当前任务还要考虑”的补充要求。
  private queue: { prompt: string; id: string }[] = []
  private steering: string[] = []
  // 一次连续处理队列共用一个取消信号，模型请求、授权等待和工具执行都能收到它。
  private active?: AbortController
  private manual = false

  private options: Options
  constructor({ previous, seed, ...options }: Options, private system: string) {
    this.options = options
    this.memory = new ContextManager(system, options.tools.outputs, previous, seed)
    const limit = options.maxSteps ?? 12
    if (!Number.isSafeInteger(limit) || limit < 1) throw Error("Invalid maxSteps")
  }

  get busy() { return !!this.active }
  cancel() { this.active?.abort() }

  clear() {
    if (this.busy) throw Error("Cannot clear an active session")
    this.memory = new ContextManager(this.system,this.options.tools.outputs)
    this.options.tools.dispose?.()
  }

  restore(previous: PreviousTurn[], seed?: Seed, removedId?: string) {
    if (this.busy) throw Error("请等待当前任务结束")
    if (removedId) this.memory = this.memory.without(removedId,previous,seed)
    else {
      this.options.tools.outputs?.clear()
      this.memory = new ContextManager(this.system, this.options.tools.outputs, previous, seed)
    }
  }

  get messageTokens() { return messageSize(this.memory.project().messages) }

  get compacting() { return this.manual }

  get reclaimable() { return this.memory.prune("manual", true) }

  prune() {
    if (this.busy) throw Error("请等待当前任务结束再清理")
    return this.memory.prune("manual")
  }

  private meter(price = this.options.price) {
    const { limits, extend, emit } = this.options
    return new TaskMeter(limits,price,extend,stats=>emit?.({ type:"usage", stats }))
  }

  async compact(focus = "") {
    if (this.busy) throw Error("请等待当前任务结束再压缩")
    const controller = this.active = new AbortController()
    this.manual = true
    try {
      const duration = this.options.limits?.maxDurationMs
      const signal = duration ? AbortSignal.any([controller.signal, AbortSignal.timeout(duration)]) : controller.signal
      const policy = this.options.context?.()
      const target = this.options.summaryTarget?.(policy?.summary)
      const options = { ...this.options, summaryTarget: target ? () => target : undefined }
      const run = new ContextRun(this.memory,options,this.meter(target?.price),signal)
      const result = await run.compact("manual",focus)
      if (!result) throw Error("可压缩的历史较短，暂时无需压缩。")
      return result
    } finally {
      this.active = undefined
      this.manual = false
    }
  }

  steer(text: string) {
    if (this.manual) throw Error("正在手动压缩，请稍后再发送")
    if (!this.busy) throw Error("No active task")
    this.steering.push(text)
  }

  /**
   * 同一个会话只能有一个执行循环，否则两个任务可能交错写入 history。
   * 空闲时，调用方会等到队列处理完。忙碌时，submit 入队后立即返回，
   * 此时 await submit() 只表示任务已排队，界面要通过 done 事件判断完成。
   */
  async submit(prompt: string, id: string = randomUUID()) {
    if (this.manual) throw Error("正在手动压缩，请稍后再发送")
    this.queue.push({ prompt, id })
    if (this.busy) return
    const controller = this.active = new AbortController()
    try {
      while (this.queue.length) {
        const duration = this.options.limits?.maxDurationMs
        const signal = duration ? AbortSignal.any([controller.signal, AbortSignal.timeout(duration)]) : controller.signal
        try {
          await this.task(this.queue.shift()!, signal)
        } catch (error) {
          this.options.tools.dispose?.()
          if (signal.aborted && !controller.signal.aborted) throw Error("任务达到时长上限，已停止执行。")
          throw error
        }
      }
    } finally {
      // 取消或异常时也走这里。丢弃未执行的请求，保留已经发生的对话和工具结果。
      this.active = undefined
      this.queue = []
      this.steering = []
    }
  }

  /**
   * 这里是 Agent Loop。每次请求模型消耗一步，一步里可以执行多个工具。
   * 工具返回、用户插话、验收失败都可能触发下一步，三种情况共用同一预算。
   */
  private async task({ prompt, id }: { prompt: string; id: string }, signal: AbortSignal) {
    const { tools, check, emit, review } = this.options
    const completion = new Completion()
    const meter = this.meter()
    const turn = this.memory.begin(prompt, id)
    const history = turn.messages
    const run = new ContextRun(this.memory,this.options,meter,signal,()=>{
      // 主请求边界接收插话，禁止将用户消息插入工具调用与结果之间。
      for (const content of this.steering.splice(0)) {
        history.push({ role:"user", content })
        turn.prompts?.push(content)
      }
    })
    const retry = (reason: string, source: "completion" | "check" | "review" = "completion") => {
      const message = renderOutput("acceptance", reason, 4000, tools.outputs, { owner:id })
      emit?.({ type: "retry", reason: message, source })
      history.push({ role: "user", content: message })
    }

    while (true) {
      const warning = meter.warning()
      if (warning) history.push({ role: "user", content: "[Runtime] " + warning })
      const reply = await run.request(turn)
      const calls = reply.tool_calls
      if (calls?.length) {
        if (calls.length > 128) throw Error("单轮工具调用超过 128 次，未执行。")
        await meter.tools(calls.length, signal)
        history.push(reply)
        const results = await schedule(calls, tools, signal, emit, this.options.concurrency, id)
        for (const result of results) {
          history.push(toolMessage(result))
          completion.observe(result)
        }
        signal.throwIfAborted()
        continue
      }

      // 候选回答不会提前显示。先做本地检查，再跑用户指定的命令，最后才消耗额外的复核请求。
      history.push(reply)
      if (this.steering.length) continue
      const answer = reply.content ?? ""
      const missing = completion.inspect()
      if (missing) {
        retry(completion.retry(missing))
        continue
      }
      const reason = await check?.(answer, signal)
      signal.throwIfAborted()
      if (this.steering.length) continue
      if (reason !== undefined) {
        retry("Acceptance check failed: " + reason, "check")
        continue
      }

      if (review && completion.complex) {
        const assessment = await run.request(turn,{ check:!!check })
        if (this.steering.length) continue
        if (assessment.tool_calls?.length) throw Error("复核期间禁止调用工具。")
        const result = reviewDecision(assessment.content ?? "")
        if (result.status === "blocked") throw Error("任务受阻：" + result.reason)
        if (result.status === "needs_user" && !tools.has("ask_user")) throw Error("需要用户确认：" + result.reason)
        if (result.status !== "completed") {
          retry(completion.retry((result.status === "needs_user" ? "Use ask_user: " : "") + result.reason), "review")
          continue
        }
      }
      // 验收或模型复核可能持续很久。后台命令若在这段期间失败，候选答案也要退回。
      const lateFailure = completion.inspect()
      if (lateFailure) {
        retry(completion.retry(lateFailure))
        continue
      }
      const notice = completion.limitation
      if (notice) emit?.({ type: "notice", text: notice })
      emit?.({ type: "done", answer })
      return
    }
  }

  dispose() {
    this.cancel()
    this.options.tools.dispose?.()
  }
}
