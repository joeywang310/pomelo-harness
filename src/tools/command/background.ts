import { lookupMiss, type BuildResult } from "./targets"
import { buildConflict, missingTestRunner } from "./verification"
import { TestSignals } from "./test-signals"
import type { TrackCommand } from "../../providers/model"
import { randomUUID } from "node:crypto"
import { setTimeout as wait } from "node:timers/promises"
import { z } from "zod"
import { authorize, type Policy, tool } from "../shared"
import type { ToolSet } from "../registry"
import { RecentText } from "./output"
import { openChannel, type Channel } from "./child"

// Electron 退出时会主动结束 worker。等待已发出的 TERM 完成或升级为 KILL，
// 避免定时器随 worker 提前消失。这里不保存可供其他会话操作的进程 ID。
const stopping = new Set<Promise<void>>()
export async function waitForStops() {
  await Promise.all(stopping)
}

const process_id = z.string().uuid()
const yield_ms = z.int().min(0).max(10_000).optional()

// 公开的是不透明的工作区句柄。工具永远不能传入 PID 操作宿主机上的其他进程。
class Job {
  readonly id = randomUUID()
  private channel?: Channel
  readonly state: { command: string; status: string; verification: boolean; id: string; missingRunner?: boolean; lookupMiss?:boolean; failedTests?:boolean; build?:ReturnType<BuildResult> }
  private output = new RecentText(1_048_576)
  private timeout?: ReturnType<typeof setTimeout>
  private finishStop?: () => void

  constructor(readonly command: string, readonly tty: boolean, private changed: () => void, verification: boolean, private build?:BuildResult) {
    this.state = { command, status: "running", verification, id:this.id }
  }
  get running() { return this.state.status === "running" }

  async start(cwd: string, ms: number) {
    const tests=new TestSignals(this.command)
    const missingBefore=!this.tty && missingTestRunner(this.command,cwd)
    this.channel = await openChannel(this.command, cwd, this.tty, {
      append: (text,stream="stdout") => {
        tests.append(stream,text)
        this.output.append(text)
      },
      close: reason => {
        clearTimeout(this.timeout)
        if (this.running) {
          const output=this.output.read()
          const problem=tests.finish(reason==="exit 0")
          this.state.failedTests=!!problem || (reason!=="exit 0" && tests.junit)
          if (!this.tty && !this.state.verification && !this.output.start && (reason==="exit 1" || reason==="exit 2"))
            this.state.lookupMiss=lookupMiss(this.command,reason,output)
          if (reason==="exit 127" && missingBefore && missingTestRunner(this.command,cwd)) this.state.missingRunner=true
          const conflict=reason==="exit 0" && (buildConflict(this.command,output) ?? problem)
          this.state.status = conflict ? conflict.name+" failure despite exit 0" : reason
          if (this.build) this.state.build=this.build(this.state.status,output)
          this.changed()
        }
        // 父进程收到 TERM 后可能先于同组的孙进程退出。
        this.finishStop?.()
      }
    })
    if (this.running) this.timeout = setTimeout(() => this.stop("timed out"), ms)
  }

  stop(reason = "stopped") {
    if (!this.running) return
    this.state.status = reason
    this.changed()
    clearTimeout(this.timeout)
    const { promise, resolve } = Promise.withResolvers<void>()
    stopping.add(promise)
    this.finishStop = () => {
      clearTimeout(timer)
      this.channel?.kill("SIGKILL")
      this.finishStop = undefined
      stopping.delete(promise)
      resolve()
    }
    const timer = setTimeout(this.finishStop, 500)
    this.channel?.kill("SIGTERM")
  }

  write(input: string, end: boolean) {
    if (!this.running) throw Error("Process is no longer running: " + this.state.status)
    this.channel!.write(input, end)
  }

  async read(offset: number, limit: number, ms: number, signal: AbortSignal) {
    const deadline = Date.now() + ms
    while (this.running && offset >= this.output.end && Date.now() < deadline) {
      await wait(Math.min(40, deadline - Date.now()), undefined, { signal })
    }
    signal.throwIfAborted()
    const start = Math.max(offset, this.output.start)
    if (start > this.output.end) throw Error("Offset beyond available output")
    const text = this.output.read(start, limit)
    return JSON.stringify({
      process_id: this.id, status: this.state.status, tty: this.tty, offset: start, next_offset: start + text.length,
      dropped: start - offset, output: text
    })
  }

  summary() {
    return { process_id: this.id, command: this.command, status: this.state.status, tty: this.tty, length: this.output.end }
  }
}

export function backgroundTools(tools: ToolSet, cwd: string, policy: Policy) {
  const jobs = new Map<string, Job>()
  function changed() {
    const running = [...jobs.values()].filter(job => job.running)
    policy.onProcesses?.(running.map(({ id, command, tty }) => ({ id, command, tty })))
  }
  tools.onDispose(() => {
    for (const job of jobs.values()) job.stop()
    jobs.clear()
  })

  function get(id: string) {
    const job = jobs.get(id)
    if (!job) throw Error("Unknown or expired process in this session")
    return job
  }

  tools.set("process_list", tool("List active and recent background commands in this session.",
    z.strictObject({}), async () => JSON.stringify([...jobs.values()].map(job => job.summary()))))
  tools.set("process_output", tool("Read background output from zero-based offset, following next_offset. yield_ms waits for new output or exit.",
    z.strictObject({ process_id, offset: z.int().nonnegative().optional(), limit: z.int().min(1).max(16000).optional(), yield_ms }),
    ({ process_id, offset = 0, limit = 4000, yield_ms = 0 }, signal, track) => {
      const job = get(process_id)
      track?.(job.state)
      return job.read(offset, limit, yield_ms, signal)
    }))
  tools.set("write_stdin", tool("Write exact text to a background process. Include a newline to submit. eof closes a pipe or sends Ctrl-D in a TTY.",
    z.strictObject({ process_id, input: z.string().max(16000), eof: z.boolean().optional() }),
    async ({ process_id, input, eof = false }, signal) => {
      const job = get(process_id)
      if (!policy.shell) await authorize(policy, {
        action: "stdin", target: job.command, input, eof, processId: job.id
      }, signal)
      job.write(input, eof)
      return "Input sent. Use process_output to read the response."
    }))
  tools.set("process_stop", tool("Terminate only the specified session process and its process group.",
    z.strictObject({ process_id }), async ({ process_id }) => {
      const job = get(process_id)
      job.stop()
      return JSON.stringify(job.summary())
    }))

  return async (command: string, timeout: number, tty: boolean, delay: number, verification: boolean, signal: AbortSignal, track?: TrackCommand, build?:BuildResult) => {
    signal.throwIfAborted()
    if ([...jobs.values()].filter(job => job.running).length >= 4) throw Error("Stop a background process first (max 4)")
    for (const [id, job] of jobs) if (jobs.size >= 12 && !job.running) jobs.delete(id)
    const job = new Job(command, tty, changed, verification, build)
    await job.start(cwd, timeout)
    jobs.set(job.id, job)
    track?.(job.state)
    changed()
    try { return await job.read(0, 4000, delay, signal) }
    catch (error) { job.stop(); throw error }
  }
}
