import { randomUUID } from "node:crypto"
import { ContextManager, type PreviousTurn } from "./context/manager"
import { ContextRun, type Invocation } from "./context/run"
import { messageSize, type Checkpoint, type Seed } from "./context/summary"
import type { Pruned } from "./context/prune"
import type { Registry } from "./scheduler"
import { TurnRuntime, type TurnResult, type TaskCheckpoint } from "./turn"
import { TaskMeter, type Stats, type Limits, type Extend } from "./budget/meter"
import type { Lane } from "../providers/model"

/**
 * 建议先读 TurnRuntime.loop。以“读一个文件并解释”为例，通常需要两次模型请求。
 * 第一轮收到 read_file，调度器把文件内容写入 history 后继续循环。
 * 第二轮把更新后的 history 发给模型，拿到文字回答后才有机会结束任务。
 *
 * Event 给界面展示进度，Message 保存在 history 中供模型下一轮使用。
 * 例如 call 表示准备调用工具，只有随后的 tool 事件才知道执行是否成功。
 */
export type Event =
  | { type: "task_checkpoint"; checkpoint: TaskCheckpoint }
  | { type: "recovering"; status:number; attempt:number; delay:number }
  | { type: "commentary"; text: string }
  | { type: "turn_started"; turnId: string }
  | { type: "turn_ended"; result: TurnResult }
  | { type: "verifying"; count: number }
  | { type: "prune"; result: Pruned }
  | { type: "usage"; stats: Stats }
  | { type: "step"; number: number; review?: boolean; summary?: { model: string; provider: string } }
  | { type: "compacted"; record: Checkpoint }
  | { type: "call"; callId?: string; name: string; requestedName?:string; args: unknown; lane?: Lane; queueMs?: number; parallel?: number; groupParallel?: number; position?: number; executed?: boolean }
  | { type: "tool"; callId?: string; name: string; ok: boolean; output: string; observation?:import("./evidence").Observation; rawChars?: number; truncated?: boolean; refused?: boolean
      rawTokens?: number; sentTokens?: number; captureClipped?: boolean; outputClipped?: boolean; skipped?: boolean; cancelled?: boolean }
  | { type: "notice"; text: string; stage?: {report:string;draft:string} }
  | { type: "retry"; reason: string; source?: "completion" | "check" | "review" }
  | { type: "done"; answer: string }

export interface Options extends Invocation {
  autoProject?: boolean
  pauseOnError?: boolean
  // 宿主可动态声明本次是否真的配置了验收命令。
  hasCheck?: () => boolean
  tools: Registry
  concurrency?: number
  limits?: Limits
  extend?: Extend
  continuous?: boolean
  review?: boolean
  // 重启后只恢复已完成的对话，工具的中间状态和授权请求不能重放。
  previous?: PreviousTurn[]
  // 返回 undefined 表示通过，返回字符串则把失败原因交给模型修正，抛错会停止任务。
  check?: (answer: string, signal: AbortSignal) => Promise<string | undefined>
}

export class Session {
  private memory: ContextManager
  private queue: { prompt: string; id: string }[] = []
  private paused = false
  private current?: TurnRuntime
  private draining = false
  private active?: AbortController
  private manual = false

  private options: Options
  constructor({ previous, seed, ...options }: Options, private system: string) {
    this.options = options
    this.memory = new ContextManager(system, options.tools.outputs, previous, seed)
    const limit = options.maxSteps ?? 12
    if (!Number.isSafeInteger(limit) || limit < 1) throw Error("Invalid maxSteps")
  }

  get busy() { return this.draining || !!this.active }
  get turnId() { return this.current?.id }
  get pending() { return this.queue.map(item => item.prompt) }
  get queuePaused() { return this.paused }
  cancel(expectedTurnId?: string) {
    if (expectedTurnId !== undefined && expectedTurnId !== this.turnId) throw Error("原任务已结束，未停止其他任务")
    this.current?.cancel()
    this.active?.abort()
  }

  discardQueue() {
    this.queue = []
    this.paused = false
  }

  clear() {
    if (this.busy) throw Error("Cannot clear an active session")
    this.discardQueue()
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

  steer(text: string, expectedTurnId?: string, mode: "steer" | "replan" = "steer") {
    if (this.manual) throw Error("正在手动压缩，请稍后再发送")
    if (expectedTurnId !== undefined && expectedTurnId !== this.turnId) throw Error("原任务已结束，请重新发送")
    if (!this.current) throw Error("No active task")
    this.current.steer(text, mode)
  }

  // 忙时 submit 仅确认入队。只有第一个调用者等待队列排空。
  async submit(prompt: string, id: string = randomUUID()) {
    if (this.manual) throw Error("正在手动压缩，请稍后再发送")
    this.queue.push({ prompt, id })
    if (!this.busy && !this.paused) await this.resume()
  }

  async resume() {
    if (this.busy) throw Error("请等待当前任务结束")
    this.paused = false
    this.draining = true
    try {
      while (this.queue.length) {
        const { prompt, id } = this.queue.shift()!
        this.current = new TurnRuntime(id, this.memory, this.options)
        await this.current.run(prompt)
      }
    } catch (error) {
      if (this.options.pauseOnError && this.queue.length) this.paused = true
      else this.discardQueue()
      throw error
    } finally {
      this.current = undefined
      this.draining = false
    }
  }

  dispose() {
    this.discardQueue()
    this.cancel()
    this.options.tools.dispose?.()
  }
}
