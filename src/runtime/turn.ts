import { ContextRun } from "./context/run"
import type { ContextManager } from "./context/manager"
import { toolMessage } from "./context/prune"
import { Completion, reviewDecision } from "./completion"
import { TaskMeter } from "./budget/meter"
import { renderOutput } from "./output/render"
import { schedule, Replan } from "./scheduler"
import type { Event, Options } from "./session"

export interface TurnResult {
  turnId: string
  status: "completed" | "cancelled" | "failed"
  reason?: string
  steps: { main: number; summary: number; review: number }
  acceptance: "none" | "pending" | "passed" | "failed"
  review: "none" | "pending" | "passed" | "failed"
  pendingJobs: number
}

// 任务持有总取消信号。重新规划只撤销本次推理提出的操作，不重置预算或历史。
export class TurnRuntime {
  private controller = new AbortController()
  private batch = new AbortController()
  private steering: string[] = []
  private completion = new Completion()
  private ended = false
  private result: TurnResult
  private signal: AbortSignal

  constructor(readonly id: string, private memory: ContextManager, private options: Options) {
    const duration = options.limits?.maxDurationMs
    const signal = this.controller.signal
    this.signal = duration ? AbortSignal.any([signal, AbortSignal.timeout(duration)]) : signal
    this.result = {
      turnId:id, status:"failed", steps:{ main:0, summary:0, review:0 },
      acceptance:options.check && (options.hasCheck?.() ?? true) ? "pending" : "none",
      review:"none", pendingJobs:0
    }
  }

  cancel() { if (!this.ended) this.controller.abort() }

  steer(text: string, mode: "steer" | "replan") {
    if (this.ended || this.signal.aborted) throw Error("任务已结束或正在停止")
    this.steering.push(text)
    if (mode === "replan") this.batch.abort(new Replan())
  }

  private emit = (event: Event) => {
    if (event.type === "step") {
      this.result.steps[event.summary ? "summary" : event.review ? "review" : "main"]++
    }
    this.options.emit?.(event)
  }

  async run(prompt: string) {
    try {
      this.emit({ type:"turn_started", turnId:this.id })
      const answer = await this.loop(prompt)
      this.signal.throwIfAborted()
      this.ended = true
      this.result.status = "completed"
      this.emit({ type:"done", answer })
    } catch (error) {
      this.ended = true
      this.result.status = this.controller.signal.aborted ? "cancelled" : "failed"
      if (this.signal.aborted && !this.controller.signal.aborted) error = Error("任务达到时长上限，已停止执行。")
      this.result.reason = error instanceof Error ? error.message : String(error)
      this.memory.interrupt(this.id)
      this.options.tools.dispose?.()
      throw error
    } finally {
      this.result.pendingJobs = this.completion.running
      this.emit({ type:"turn_ended", result:this.result })
    }
  }

  private async loop(prompt: string) {
    const { id, signal, completion, emit } = this
    const { tools, check, review, limits, price, extend } = this.options
    const meter = new TaskMeter(limits,price,extend,stats=>emit({type:"usage", stats}))
    const turn = this.memory.begin(prompt, id)
    const history = turn.messages
    const run = new ContextRun(this.memory,{ ...this.options, emit },meter,signal,()=>{
      if (this.batch.signal.aborted) this.batch = new AbortController()
      // 主请求边界接收插话，禁止将用户消息插入工具调用与结果之间。
      for (const content of this.steering.splice(0)) {
        history.push({ role:"user", content })
        turn.prompts?.push(content)
      }
    },()=>!!review && completion.complex)
    const retry = (reason: string, source: "completion" | "check" | "review" = "completion") => {
      const message = renderOutput("acceptance", reason, 4000, tools.outputs, { owner:id })
      emit({ type: "retry", reason: message, source })
      history.push({ role: "user", content: message })
    }

    while (true) {
      if (this.result.acceptance === "passed") this.result.acceptance = "pending"
      if (review && completion.complex) {
        this.result.review = "pending"
        if (run.remaining < 2) throw Error("Step budget exhausted: 额度不足，尚未执行模型复核。")
        if (run.remaining === 2) history.push({ role:"user", content:"[Runtime] Last main request. One step reserved for review. Report unresolved work accurately." })
      }
      const warning = meter.warning()
      if (warning) history.push({ role: "user", content: "[Runtime] " + warning })
      const reply = await run.request(turn)
      const operation = AbortSignal.any([signal, this.batch.signal])
      const calls = reply.tool_calls
      if (calls?.length) {
        if (calls.length > 128) throw Error("单轮工具调用超过 128 次，未执行。")
        if (!operation.aborted) {
          try { await meter.tools(calls.length, operation) }
          catch (error) { if (!(error instanceof Replan)) throw error }
        }
        history.push(reply)
        const results = await schedule(calls, tools, operation, emit, this.options.concurrency, id)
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
      if (completion.verifying) {
        emit({ type:"verifying", count:completion.verifying })
        try { await completion.waitForVerification(operation) }
        catch (error) { if (error instanceof Replan) continue; throw error }
        if (this.steering.length) continue
        const failure = completion.inspect()
        if (failure) { retry(completion.retry(failure)); continue }
      }
      let reason: string | undefined
      if (check && this.result.acceptance !== "none") {
        this.result.acceptance = "pending"
        try { reason = await check(answer, operation) }
        catch (error) {
          signal.throwIfAborted()
          if (operation.aborted) continue
          this.result.acceptance = "failed"
          throw error
        }
        signal.throwIfAborted()
        this.result.acceptance = reason === undefined ? "passed" : "failed"
      }
      // 失败证据先入历史，再在下一主请求边界收取插话。
      if (reason !== undefined) {
        retry("Acceptance check failed: " + reason, "check")
        continue
      }

      if (this.steering.length) continue
      if (review && completion.complex) {
        const assessment = await run.request(turn,{ check:this.result.acceptance === "passed" })
        if (this.steering.length) continue
        this.result.review = "failed"
        if (assessment.tool_calls?.length) throw Error("复核期间禁止调用工具。")
        const result = reviewDecision(assessment.content ?? "")
        if (result.status === "blocked") throw Error("任务受阻：" + result.reason)
        if (result.status === "needs_user" && !tools.has("ask_user")) throw Error("需要用户确认：" + result.reason)
        if (result.status !== "completed") {
          retry(completion.retry((result.status === "needs_user" ? "Use ask_user: " : "") + result.reason), "review")
          continue
        }
        this.result.review = "passed"
      }
      // 验收或模型复核可能持续很久。后台命令若在这段期间失败，候选答案也要退回。
      const lateFailure = completion.inspect()
      if (lateFailure) {
        retry(completion.retry(lateFailure))
        continue
      }
      const notice = completion.limitation
      if (notice) emit({ type: "notice", text: notice })
      if (this.steering.length) continue
      return answer
    }
  }
}
