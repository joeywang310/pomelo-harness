import { schedule, type Registry } from "./scheduler"
import { Completion, reviewDecision, reviewPrompt } from "./completion"
import { TaskMeter, type Stats, type Limits, type Extend } from "./budget/meter"
import type { Price } from "./budget/usage"
import { renderOutput } from "./output/render"
import type { Message, Model } from "../providers/model"
import type { ObserveHttp } from "../providers/trace"

/**
 * 建议先读 Session.task。以“读一个文件并解释”为例，通常需要两次模型请求。
 * 第一轮收到 read_file，调度器把文件内容写入 history 后继续循环。
 * 第二轮把更新后的 history 发给模型，拿到文字回答后才有机会结束任务。
 *
 * Event 给界面展示进度，Message 保存在 history 中供模型下一轮使用。
 * 例如 call 表示准备调用工具，只有随后的 tool 事件才知道执行是否成功。
 */
export type Event =
  | { type: "usage"; stats: Stats }
  | { type: "step"; number: number }
  | { type: "call"; callId?: string; name: string; args: unknown }
  | { type: "tool"; callId?: string; name: string; ok: boolean; output: string }
  | { type: "notice"; text: string }
  | { type: "retry"; reason: string }
  | { type: "done"; answer: string }

interface Options {
  model: Model
  tools: Registry
  concurrency?: number
  limits?: Limits
  price?: Price
  extend?: Extend
  review?: boolean
  maxSteps?: number
  // 重启后只恢复已完成的对话，工具的中间状态和授权请求不能重放。
  previous?: { prompt: string; answer: string }[]
  // 返回 undefined 表示通过，返回字符串则把失败原因交给模型修正，抛错会停止任务。
  check?: (answer: string, signal: AbortSignal) => Promise<string | undefined>
  emit?: (event: Event) => void
  observe?: ObserveHttp
}

export class Session {
  // 多个任务共享同一份对话历史。第 0 条是系统提示，clear 时保留它。
  private history: Message[]
  // queue 是“做完再做”的独立任务，steering 是“当前任务还要考虑”的补充要求。
  private queue: string[] = []
  private steering: string[] = []
  // 一次连续处理队列共用一个取消信号，模型请求、授权等待和工具执行都能收到它。
  private active?: AbortController

  constructor(private options: Options, system: string) {
    this.history = [{ role: "system", content: system }]
    for (const turn of options.previous ?? []) {
      this.history.push({ role: "user", content: turn.prompt }, { role: "assistant", content: turn.answer })
    }
    const limit = options.maxSteps ?? 12
    if (!Number.isSafeInteger(limit) || limit < 1) throw Error("Invalid maxSteps")
  }

  get busy() { return !!this.active }
  cancel() { this.active?.abort() }

  clear() {
    if (this.busy) throw Error("Cannot clear an active session")
    this.history.length = 1
    this.options.tools.dispose?.()
  }

  steer(text: string) {
    if (!this.busy) throw Error("No active task")
    this.steering.push(text)
  }

  /**
   * 同一个会话只能有一个执行循环，否则两个任务可能交错写入 history。
   * 空闲时，调用方会等到队列处理完。忙碌时，submit 入队后立即返回，
   * 此时 await submit() 只表示任务已排队，界面要通过 done 事件判断完成。
   */
  async submit(prompt: string) {
    this.queue.push(prompt)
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
  private async task(prompt: string, signal: AbortSignal) {
    const { maxSteps = 12, tools, model, check, emit, limits, price, extend, review } = this.options
    const completion = new Completion()
    const meter = new TaskMeter(limits, price, extend, stats => emit?.({ type: "usage", stats }))
    const start = this.history.length
    this.history.push({ role: "user", content: prompt })
    let step = 0

    // 普通推理与可选复核共享步数和费用。复核只看当前任务，结论不作为新的用户指令保存。
    const request = async (messages: Message[], checking = false) => {
      if (step >= maxSteps) throw Error("Step budget exhausted: " + maxSteps)
      signal.throwIfAborted()
      step++
      emit?.({ type: "step", number: step })
      meter.review = checking
      const reply = await model(messages, signal, this.options.observe, meter)
      signal.throwIfAborted()
      return reply
    }
    const retry = (reason: string) => {
      const message = renderOutput("acceptance", reason, 4000, tools.outputs)
      emit?.({ type: "retry", reason: message })
      this.history.push({ role: "user", content: message })
    }

    while (true) {
      // 插话只放在完整轮次之间，不插入工具调用和结果之间。
      for (const content of this.steering.splice(0)) this.history.push({ role: "user", content })
      const warning = meter.warning()
      if (warning) this.history.push({ role: "user", content: "[Runtime] " + warning })
      const reply = await request([...this.history])
      const calls = reply.tool_calls
      if (calls?.length) {
        if (calls.length > 128) throw Error("单轮工具调用超过 128 次，未执行。")
        await meter.tools(calls.length, signal)
        this.history.push(reply)
        const results = await schedule(calls, tools, signal, emit, this.options.concurrency)
        for (const result of results) {
          const { callId, ok, output } = result
          this.history.push({ role: "tool", tool_call_id: callId, content: JSON.stringify({ ok, output }) })
          completion.observe(result)
        }
        signal.throwIfAborted()
        continue
      }

      // 候选回答不会提前显示。先做本地检查，再跑用户指定的命令，最后才消耗额外的复核请求。
      this.history.push(reply)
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
        retry("Acceptance check failed: " + reason)
        continue
      }

      if (review && completion.complex) {
        const assessment = await request([
          { role: "system", content: reviewPrompt }, ...this.history.slice(start),
          { role: "user", content: check ? "Acceptance passed or no command configured. Review now." : "Review now." }
        ], true)
        if (this.steering.length) continue
        if (assessment.tool_calls?.length) throw Error("复核期间禁止调用工具。")
        const result = reviewDecision(assessment.content ?? "")
        if (result.status === "blocked") throw Error("任务受阻：" + result.reason)
        if (result.status === "needs_user" && !tools.has("ask_user")) throw Error("需要用户确认：" + result.reason)
        if (result.status !== "completed") {
          retry(completion.retry((result.status === "needs_user" ? "Use ask_user: " : "") + result.reason))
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
