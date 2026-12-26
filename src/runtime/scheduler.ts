import type { CommandState, Lane, Tool, ToolCall } from "../providers/model"
import type { Event } from "./session"
import { renderOutput } from "./output/render"
import type { OutputStore } from "./output/store"
import { ApprovalDenied, captureLimit, clip } from "../tools/shared"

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
  refused?: boolean
  command?: CommandState
  output: string
}

export interface Registry extends Map<string, Tool> {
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
  emit?: (event: Event) => void, concurrency = 4) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw Error("Invalid concurrency")
  if (calls.length > 128) throw Error("Too many tool calls in a single response (max 128)")
  const allowance = Math.min(4000, Math.floor(12000 / calls.length))
  const results = new Map<ToolCall, Outcome>()

  async function execute({ call, args, tool, error }: Job) {
    const { id: callId, function: { name } } = call
    emit?.({ type: "call", name, args, callId })
    let ok = true
    let refused = false
    let command: CommandState | undefined
    let raw: string
    try {
      signal.throwIfAborted()
      if (!tool) throw error
      raw = await tool.run(args, signal, state => { command = state })
    } catch (e) {
      ok = false
      refused = e instanceof ApprovalDenied || !tools.has(name)
      raw = String(e)
    }
    // 存储有上限。原始命令还在流入时，进程层就要限制累积量，避免海量日志占满内存。
    const output = renderOutput(name, clip(raw, captureLimit), allowance, tools.outputs)
    results.set(call, { callId, name, args, ok, output, refused, command })
    emit?.({ type: "tool", callId, name, ok, output })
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
