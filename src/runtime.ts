import type { Message, Model, Reply, Tool } from "./model"
import type { ObserveHttp } from "./trace"

/**
 * 建议先读 Session.task。以“读一个文件并解释”为例，通常需要两次模型请求。
 * 第一轮收到 read_file，dispatch 把文件内容写入 history 后继续循环。
 * 第二轮把更新后的 history 发给模型，拿到文字回答后才有机会结束任务。
 *
 * Event 给界面展示进度，Message 保存在 history 中供模型下一轮使用。
 * 例如 call 表示准备调用工具，只有随后的 tool 事件才知道执行是否成功。
 */
export type Event =
  | { type: "step"; number: number }
  | { type: "call"; callId?: string; name: string; args: unknown }
  | { type: "tool"; callId?: string; name: string; ok: boolean; output: string }
  | { type: "retry"; reason: string }
  | { type: "done"; answer: string }

interface Options {
  model: Model
  tools: Map<string, Tool>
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
        await this.task(this.queue.shift()!, controller.signal)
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
    const { maxSteps = 12, model, check, emit } = this.options
    this.history.push({ role: "user", content: prompt })

    for (let number = 1; number <= maxSteps; number++) {
      signal.throwIfAborted()
      // 1. 在两轮之间取走补充指令，避免把用户消息插到工具请求和对应结果中间。
      for (const content of this.steering.splice(0)) {
        this.history.push({ role: "user", content })
      }
      emit?.({ type: "step", number })
      const reply = await model([...this.history], signal, this.options.observe)
      signal.throwIfAborted()
      this.history.push(reply)

      // 2. 有工具就按顺序执行整批，然后让模型看结果。同轮附带的文字只是过程说明。
      // 中途取消时 dispatch 会跳过剩余操作，但仍补齐每个调用 ID 对应的错误结果。
      if (reply.tool_calls?.length) {
        for (const call of reply.tool_calls) await this.dispatch(call, signal)
        signal.throwIfAborted()
        continue
      }

      // 3. 没有工具才验收候选回答。推理或验收期间的新指令优先于旧答案。
      if (this.steering.length) continue
      const answer = reply.content ?? ""
      const reason = await check?.(answer, signal)
      signal.throwIfAborted()
      if (this.steering.length) continue
      if (reason !== undefined) {
        emit?.({ type: "retry", reason })
        this.history.push({ role: "user", content: "Acceptance check failed: " + reason })
        continue
      }
      emit?.({ type: "done", answer })
      return
    }
    throw Error("Step budget exhausted: " + maxSteps)
  }

  /** 把模型提供的工具名和 JSON 参数转换为一次本地调用，再写回一条 tool 消息。 */
  private async dispatch(call: NonNullable<Reply["tool_calls"]>[number], signal: AbortSignal) {
    const { name, arguments: raw } = call.function
    let output: string
    let ok = true
    let started = false
    try {
      signal.throwIfAborted()
      const tool = this.options.tools.get(name)
      if (!tool) throw Error("Unknown or disabled tool: " + name)
      // JSON 可解析只说明语法正确。参数校验由 tools/shared.ts 的 tool 包装器完成。
      const args: unknown = JSON.parse(raw)
      started = true
      this.options.emit?.({ type: "call", callId: call.id, name, args })
      signal.throwIfAborted()
      output = await tool.run(args, signal)
    } catch (error) {
      // 例如测试退出码为 1，把错误当作观察结果交还模型，它才能继续定位和修复。
      // 模型请求本身的异常在 task 中向上抛出，不走这条路径。
      // 参数解析失败、工具被禁用或批次取消时，也保留调用 ID 和原始参数供定位。
      if (!started) this.options.emit?.({ type: "call", callId: call.id, name, args: raw })
      ok = false
      output = String(error)
    }
    if (output.length > 16000) output = output.slice(0, 16000) + "\n[truncated]"
    this.history.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ ok, output }) })
    this.options.emit?.({ type: "tool", callId: call.id, name, ok, output })
  }
}
