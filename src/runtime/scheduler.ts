import { lookupMiss, searchMiss } from "../tools/command/targets"
import { buildConflict, failedTests, UnconfirmedBuild } from "../tools/command/verification"
import type { Coverage, SearchLine, VisibleReads } from "../tools/files/sections"
import type { Observation } from "./evidence"
import type { ProgressTracker } from "./progress"
import type { CommandState, Lane, Tool, ToolCall } from "../providers/model"
import type { Event } from "./session"
import { renderOutput, estimate } from "./output/render"
import type { OutputStore } from "./output/store"
import { ApprovalDenied, MissingTestRunner, captureLimit, clip } from "../tools/shared"
import { normalizeArguments } from "./arguments"

export class Replan extends Error {
  constructor() { super("用户要求暂停并重新判断任务") }
}

interface Job {
  call: ToolCall
  args: unknown
  tool?: Tool
  lane: Lane
  error?: unknown
  notice?: string
}

export interface Outcome {
  observation?:Observation
  requestedName?:string
  callId: string
  name: string
  args: unknown
  ok: boolean
  missingRunner?: boolean
  failedTests?: boolean
  refused?: boolean
  skipped?: boolean
  interrupted?: boolean
  command?: CommandState
  readIdentity?: string
  coverage?:Coverage
  matches?:SearchLine[]
  output: string
}

export interface Registry extends Map<string, Tool> {
  buildSnapshot?: (signal:AbortSignal)=>Promise<string>
  staleChecks?: (ids:string[],signal:AbortSignal)=>Promise<string[]>
  skillMentions?: (prompt:string) => string[]
  outputs?: OutputStore
  dispose?(): void
}

// 只认明确的只读别名。保留原始消息及其签名，权限和重复检测使用规范名。
function canonical(call:ToolCall, tools:Registry) {
  return call.function.name==="Read" && !tools.has("Read") && tools.has("read_file") ? "read_file" : call.function.name
}

function prepare(call: ToolCall, tools: Registry): Job {
  const name = canonical(call,tools)
  const raw = call.function.arguments
  try {
    const tool = tools.get(name)
    if (!tool) throw Error("Unknown or disabled tool: " + name)
    const args = normalizeArguments(call.function.name,JSON.parse(raw))
    if (name!==call.function.name && (!args || typeof args!=="object" || Array.isArray(args) ||
      Object.keys(args).some(k=>!["path","offset","limit"].includes(k)) ||
      !tool.input.safeParse(args).success)) throw Error('Use read_file {"path":"file","offset":1,"limit":300}. offset starts at line 1.')
    let notice:string|undefined
    if (name==="grep" && args && typeof args==="object" && "context" in args &&
      typeof args.context==="number" && Number.isSafeInteger(args.context) && args.context>8) {
      args.context=8
      notice="[context capped at 8 lines per side]\n"
    }
    if (name==="read_file" && args && typeof args==="object" && "ranges" in args) {
      if ("offset" in args || "limit" in args || "column" in args)
        throw Error("Use ranges alone, or offset/limit/column for a single page")
      const parsed=tool.input.safeParse(args)
      if (!parsed.success && parsed.error.issues.some(i=>i.path[0]==="ranges"))
        throw Error('Use ranges:[{"start":1,"end":20}] with positive inclusive line numbers, up to 12 blocks.')
    }
    if (name==="shell") {
      const parsed=tool.input.safeParse(args)
      if (!parsed.success) throw Error(parsed.error.message+(parsed.error.issues.some(i=>i.path[0]==="yield_ms")?" Use yield_ms from 0 to 10000.":""))
    }
    const lane = typeof tool.lane === "function" ? tool.lane(args) : tool.lane ?? "exclusive"
    return { call, args, tool, lane, notice }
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
  emit?: (event: Event) => void, concurrency = 4, owner?: string, tracker?: ProgressTracker,
  visibleReads?: VisibleReads) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw Error("Invalid concurrency")
  if (calls.length > 128) throw Error("Too many tool calls in a single response (max 128)")
  const allowance = Math.min(4000, Math.floor(6000 / calls.length))
  const results = new Map<ToolCall, Outcome>()
  const pendingReads=new Map<string,Promise<string>>()

  // 同轮调用同时进入队列。排队时间包含并发槽位和独占操作的等待。
  const queued = performance.now()
  const positions = new Map(calls.map((call,i) => [call,i+1]))
  let active = 0
  const running = new Map<string, number>()
  async function execute({ call, args, tool, error, lane, notice }: Job) {
    const callId = call.id
    const name = canonical(call,tools)
    const requestedName = call.function.name!==name ? call.function.name : undefined
    let observation:Observation|undefined
    const blocked = !signal.aborted && tracker?.before(name,args)
    const executed = !!tool && !signal.aborted && !blocked
    const group = lane + ":" + name
    if (executed) {
      active++
      running.set(group,(running.get(group) ?? 0)+1)
    }
    emit?.({ type: "call", name, requestedName, args, callId, lane, groupParallel: executed ? running.get(group) : undefined, position: positions.get(call), executed,
      queueMs: Math.round(performance.now() - queued), parallel: executed ? active : undefined })
    let ok = true
    let skipped = false, interrupted = false
    let refused = false, missingRunner = false
    let command: CommandState | undefined
    let readIdentity: string | undefined
    let coverage:Coverage|undefined
    const matches:SearchLine[]=[]
    let raw: string
    try {
      signal.throwIfAborted()
      if (blocked) throw Error(blocked)
      if (!tool) throw error
      const tokens=allowance-(notice ? estimate(notice) : 0)
      raw = await tool.run(args, signal, state => { command = state }, id => { readIdentity = id },
        {tokens,observe:value=>{observation=value},
          ...(name==="grep" && visibleReads ? {match:(line:SearchLine)=>matches.push(line)} : {}),
          ...(name==="read_file" ? {pendingReads,visibleReads,cover:(read:Coverage)=>{coverage=read}} : {})})
      if (notice) raw=notice+raw
    } catch (e) {
      ok = false
      if (e instanceof UnconfirmedBuild && !observation) observation={status:"unverified",summary:e.conflict.name+" 日志有错误，退出码不能确认成功。"+clip(e.conflict.detail,360)}
      if (name==="shell" && e instanceof Error && !(e instanceof ApprovalDenied) && !observation) {
        const command=(args as {command?:string})?.command
        const exit=/^Exit ([12])\n/.exec(e.message)
        if (exit && !(args as {verification?:boolean})?.verification && typeof command==="string") {
          const status="exit "+exit[1]
          if (lookupMiss(command,status,e.message.slice(exit[0].length)))
            observation={status:"observed",summary:"未找到候选文件或命令，未作为验收结果"}
          else if (searchMiss(command,status))
            observation={status:"observed",summary:"搜索无匹配，未作为构建失败"}
        }
        const diagnostic=typeof command==="string" && buildConflict(command,e.message)
        if (diagnostic) {
          const line=e.message.split("\n").findIndex(l=>l.includes(diagnostic.detail))
          const detail=e.message.split("\n").slice(Math.max(0,line),Math.max(0,line)+3).join(" ")
          observation={status:"failed",summary:diagnostic.name+" 构建失败 · "+clip(detail || diagnostic.detail,360)}
        }
      }
      missingRunner = e instanceof MissingTestRunner
      refused = e instanceof ApprovalDenied
      interrupted = signal.reason instanceof Replan
      skipped = !!blocked || (interrupted && !executed)
      raw = blocked || (skipped ? "Skipped before start. Reconsider the new user instruction." :
        interrupted ? "Interrupted by new instruction. Check for partial effects before proceeding." : String(e))
    }
    // 存储有上限。原始命令还在流入时，进程层就要限制累积量，避免海量日志占满内存。
    if (command?.build) observation=command.build
    if (observation?.shellBuild && observation.status!=="passed") ok=false
    if (!observation && command?.status.endsWith("failure despite exit 0")) {
      observation={status:"unverified",summary:command.status+" · 后台构建未确认通过"}
      ok=false
    }
    if (name==="run_tests" && observation?.status!=="passed") ok=false
    const captured = clip(raw, captureLimit)
    // 只缩短可取回的普通源码转储。失败、验证、后台命令和复合命令保留原预算。
    const shell=args as {command?:string;verification?:boolean;background?:boolean}|null
    const dump=name==="shell" && tools.outputs && ok && !observation && !command &&
      !shell?.verification && !shell?.background && typeof shell?.command==="string" &&
      /^(?:cat|head|tail|rg|grep|sed -n)\s/.test(shell.command) && !/[;&|`$<>\n]/.test(shell.command)
    const output = renderOutput(name, captured, dump ? Math.min(1600,allowance) : allowance, tools.outputs, { owner })
    const result = { callId, name, requestedName, observation, args, ok, output, missingRunner, refused, skipped, interrupted, command, readIdentity,
      failedTests:name==="shell" && !ok && failedTests(raw),
      matches:ok && output===raw && matches.length ? matches : undefined,
      coverage:ok && output===raw ? coverage : undefined }
    results.set(call, result)
    tracker?.record(result)
    if (executed) {
      active--
      running.set(group,running.get(group)!-1)
    }
    emit?.({ type: "tool", callId, name, ok, output, ...(observation && {observation}), refused, skipped, cancelled: signal.aborted && !ok && !skipped,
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
