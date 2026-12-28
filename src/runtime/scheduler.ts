import type { ProgressTracker } from "./progress"
import type { CommandState, Lane, Tool, ToolCall } from "../providers/model"
import type { Event } from "./session"
import { renderOutput, estimate } from "./output/render"
import type { OutputStore } from "./output/store"
import { ApprovalDenied, MissingTestRunner, captureLimit, clip } from "../tools/shared"

export class Replan extends Error {
  constructor() { super("用户要求暂停并重新判断任务") }
}

interface Job {
  call: ToolCall
  args: unknown
  tool?: Tool
  lane: Lane
  error?: unknown
}

export interface Outcome {
  callId: string
  name: string
  args: unknown
  ok: boolean
  missingRunner?: boolean
  refused?: boolean
  skipped?: boolean
  interrupted?: boolean
  command?: CommandState
  readIdentity?: string
  output: string
}

export interface Registry extends Map<string, Tool> {
  skillMentions?: (prompt:string) => string[]
  outputs?: OutputStore
  dispose?(): void
}

function prepare(call: ToolCall, tools: Registry): Job {
  const { name, arguments: raw } = call.function
  try {
    const tool = tools.get(name)
    if (!tool) throw Error("Unknown or disabled tool: " + name)
    const args: unknown = JSON.parse(raw)
    const lane = typeof tool.lane === "function" ? tool.lane(args) : tool.lane ?? "exclusive"
    return { call, args, tool, lane }
  } catch (error) {
    // 参数损坏的请求也要生成一条结果，否则下一轮无法闭合模型的 tool_call_id。
    return { call, args: raw, error, lane: "exclusive" }
  }
}

/**
 * 只在两个独占操作之间并发。每个 worker 取第一项仍有名额的工作，
 * 因而一次批量 grep 不会占满文件读取和网络请求的全部槽位。
 */
async function parallel(jobs: Job[], run: (job: Job) => Promise<void>, concurrency: number) {
  const free: Record<Lane, number> = { search: 2, network: 3, read: concurrency, exclusive: 0 }
  async function worker() {
    while (jobs.length) {
      const next = jobs.findIndex(job => free[job.lane] > 0)
      if (next < 0) return
      const [job] = jobs.splice(next, 1)
      free[job.lane]--
      try { await run(job) } finally { free[job.lane]++ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker))
}

export async function schedule(calls: ToolCall[], tools: Registry, signal: AbortSignal,
  emit?: (event: Event) => void, concurrency = 4, owner?: string, tracker?: ProgressTracker) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw Error("Invalid concurrency")
  if (calls.length > 128) throw Error("Too many tool calls in a single response (max 128)")
  const allowance = Math.min(4000, Math.floor(12000 / calls.length))
  const results = new Map<ToolCall, Outcome>()

  // 同轮调用同时进入队列。排队时间包含并发槽位和独占操作的等待。
  const queued = performance.now()
  const positions = new Map(calls.map((call,i) => [call,i+1]))
  let active = 0
  const running = new Map<string, number>()
  async function execute({ call, args, tool, error, lane }: Job) {
    const { id: callId, function: { name } } = call
    const blocked = !signal.aborted && tracker?.before(name,args)
    const executed = !!tool && !signal.aborted && !blocked
    const group = lane + ":" + name
    if (executed) {
      active++
      running.set(group,(running.get(group) ?? 0)+1)
    }
    emit?.({ type: "call", name, args, callId, lane, groupParallel: executed ? running.get(group) : undefined, position: positions.get(call), executed,
      queueMs: Math.round(performance.now() - queued), parallel: executed ? active : undefined })
    let ok = true
    let skipped = false, interrupted = false
    let refused = false, missingRunner = false
    let command: CommandState | undefined
    let readIdentity: string | undefined
    let raw: string
    try {
      signal.throwIfAborted()
      if (blocked) throw Error(blocked)
      if (!tool) throw error
      raw = await tool.run(args, signal, state => { command = state }, id => { readIdentity = id })
    } catch (e) {
      ok = false
      missingRunner = e instanceof MissingTestRunner
      refused = e instanceof ApprovalDenied || !tools.has(name)
      interrupted = signal.reason instanceof Replan
      skipped = !!blocked || (interrupted && !executed)
      raw = blocked || (skipped ? "Skipped before start. Reconsider the new user instruction." :
        interrupted ? "Interrupted by new instruction. Check for partial effects before proceeding." : String(e))
    }
    // 存储有上限。原始命令还在流入时，进程层就要限制累积量，避免海量日志占满内存。
    const captured = clip(raw, captureLimit)
    const output = renderOutput(name, captured, allowance, tools.outputs, { owner })
    const result = { callId, name, args, ok, output, missingRunner, refused, skipped, interrupted, command, readIdentity }
    results.set(call, result)
    tracker?.record(result)
    if (executed) {
      active--
      running.set(group,running.get(group)!-1)
    }
    emit?.({ type: "tool", callId, name, ok, output, refused, skipped, cancelled: signal.aborted && !ok && !skipped,
      rawChars: executed ? raw.length : undefined, truncated: raw !== output,
      captureClipped: captured !== raw, outputClipped: captured !== output,
      rawTokens: executed ? estimate(raw) : undefined, sentTokens: estimate(output) })
  }

  let batch: Job[] = []
  for (const call of calls) {
    const job = prepare(call, tools)
    if (job.lane !== "exclusive") {
      batch.push(job)
      continue
    }
    await parallel(batch, execute, concurrency)
    batch = []
    await execute(job)
  }
  await parallel(batch, execute, concurrency)
  // 界面按实际结束时间更新，模型历史按原顺序回填。取消后尚未开始的工作也有错误结果。
  return calls.map(call => results.get(call)!)
}
