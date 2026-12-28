import { catalog, extensionPrompt } from "../../src/extensions/catalog"
import { attachExtensions, type Policy } from "../../src/tools"
import type { Library } from "./library"
import { safeExcerpt } from "../../src/runtime/evidence"
import { reasons } from "../../src/runtime/context/summary"
import { previousTurns, titleOf } from "./history"
import { estimate } from "../../src/runtime/output/estimate"
import { randomUUID } from "node:crypto"
import { Session, connect, workspace, codingPrompt, shell, type Event, type Request, type Provider, type SearchProvider, clip, captureLimit } from "../../src"
import type { Preset } from "../settings/providers"
import type { RunLog } from "./logs"
import type { Thread, Entry } from "../protocol"

type Response = string | boolean
type Waiting = Request | { action: "ask"; question: string }

/**
 * 一条会话对应一个 Agent。run 管一次完整任务，wait 只负责挂起和唤醒，
 * record 把运行时事件投影成可显示的记录。内存中的模型消息始终留在子进程。
 */
export class Agent {
  private flush?: ReturnType<typeof setTimeout>
  private extensionVersion?:string
  private session?: Session
  private answer?: (value: Response) => void
  private stopped = false
  private turn = ""
  private checkCommand?: string
  private failedChecks = 0
  private active = new Map<string | undefined, Extract<Entry, { type: "tool" }>>()
  private tools?: Awaited<ReturnType<typeof workspace>>

  constructor(private chat: Thread, private notify: (thread?: Thread) => void,
    private source: Provider, private preset: Preset, private log: RunLog, private library: Library, private search?: SearchProvider) {}

  private target(id: string) {
    if (this.chat.activeTurn !== id || this.stopped) throw Error("原任务已结束或正在停止，请重新发送")
    if (this.chat.compressing === "manual") throw Error("正在手动压缩，请稍后再发送")
  }

  steer(text: string, id: string, replan: boolean) {
    this.target(id)
    if (!this.session?.busy || (this.chat.pending && !replan)) throw Error("请等待任务准备完成，或先处理当前请求")
    this.session.steer(text, id, replan ? "replan" : "steer")
    this.log.message("steer", replan ? "暂停重判" : "补充指令", text)
    this.chat.entries.push({ type:"user", text })
    this.notify(this.chat)
  }

  enqueue(text: string, id: string, check?: string) {
    this.target(id)
    if (check && this.chat.mode === "read") throw Error("只读模式不能运行验收")
    const queue = this.chat.queue ??= []
    if (queue.length >= 20) throw Error("待办已满，请先移除一项")
    queue.push({ id:randomUUID(), text, check })
    this.notify(this.chat)
  }

  // 桌面端在创建日志和验收上下文前排队。暂停时允许另起任务，不自动重新发送旧输入。
  async run(text: string, check?: string, manual = false, resume?: string) {
    const c = this.chat
    if (c.status !== "idle") throw Error("当前有任务运行，请选择补充或排队")
    if (resume) {
      if (c.queue?.[0]?.id !== resume) throw Error("队列已变化，请核对后再继续")
      if (c.mode === "read" && c.queue.some(item=>item.check)) throw Error("只读模式不能运行排队的验收命令")
      c.queuePaused = false
    } else {
      await this.execute(text, check, manual)
      if (manual) return
    }
    while (!c.queuePaused && c.queue?.length) {
      const next = c.queue.shift()!
      await this.execute(next.text, next.check, false)
    }
  }

  private async execute(text: string, check: string | undefined, manual: boolean) {
    const c = this.chat
    this.stopped = false
    const selected = this.source.choices.includes(c.model) ? c.model : undefined
    const chosen = selected || this.source.choices[0]
    const turnId = this.log.start(manual ? "手动压缩上下文" : text, this.source.name, chosen, c.mode, this.preset.maxSteps, check, !!manual)
    this.turn = c.activeTurn = turnId
    this.checkCommand = check
    this.failedChecks = 0
    if (!manual && !c.entries.length && c.title === "新会话") {
      c.title = titleOf(text)
    }
    c.status = "busy"
    c.step = 0
    c.stats = undefined
    c.contextNotice = undefined
    if (manual) c.compressing = "manual"
    else {
      c.plan = ""
      c.updated = Date.now()
      c.entries.push({ type:"user", text, turnId })
    }
    this.notify(c)

    try {
      // 任务边界重新采样。CC Switch 在应用外修改也能生效，运行中不替换已授权的连接。
      const extensions = await catalog(this.library.extensions)
      if (this.session && this.extensionVersion!==extensions.fingerprint) this.resetExtensions()
      if (!this.session) {
        this.extensionVersion = extensions.fingerprint
        // 重启或切换模型后，用历史中已完成的问答恢复上下文。失败的请求和审批不能重放。
        const previous = previousTurns(manual ? c.entries : c.entries.slice(0,-1))
        const policy:Policy = c.mode === "read" ? {} : {
          journal: changes => this.library.changes.begin(c, this.turn, changes),
          search: this.search, web: c.mode === "full",
          onProcesses: running => { c.running = running; this.notify(c) },
          approve: async (request, signal) => await this.wait(request, signal) === true,
          ask: async (question, signal) => String(await this.wait({ action: "ask", question }, signal))
        }
        policy.java = this.preset.javaProjects?.find(p=>p.root===c.root)
        if (this.tools) await attachExtensions(this.tools,c.root,policy,extensions)
        const tools = this.tools ??= await workspace(c.root,policy,extensions)
        const { model } = await connect(tools, selected, this.source)
        this.session = new Session({
          autoProject:!policy.java?.disablePreload,
          decisions: () => c.entries.flatMap(e=>e.type==="user" && e.turnId && e.decision && !e.excluded ? [e.decision] : []),
          context: () => this.library.contexts.budget(c.providerId ?? "@local", chosen),
          seed: this.library.contexts.seed(c.id),
          summaryTarget: target => this.library.summaryTarget(c.providerId ?? "@local",chosen,target),
          checkpoint: record => this.library.contexts.insert(c.id,record),
          model, tools, maxSteps: this.preset.maxSteps, previous,
          continuous:this.preset.continuous, retryTransient:this.preset.retryTransient,
          limits: this.preset.limits, concurrency: this.preset.concurrency, review: this.preset.review,
          price: this.preset.prices?.find(p => p.providerId === c.providerId && p.model === chosen)?.price,
          extend: async (target, signal) => await this.wait({ action: "budget", target }, signal) === true,
          delta: chunk => {
            if (this.stopped) return
            c.streaming = (c.streaming ?? "") + chunk
            if (!this.flush) this.flush = setTimeout(() => {
              this.flush = undefined
              if (c.streaming) this.notify()
            }, 40)
          },
          observe: this.log.http, emit: event => this.record(event),
          hasCheck: () => !!this.checkCommand,
          check: (_, signal) => this.verify(signal)
        }, codingPrompt(c.root, c.mode !== "read",extensionPrompt(extensions,c.mode !== "read")))
      }
      if (this.stopped) throw Error("已停止")
      if (manual) {
        const record = await this.session.compact(text)
        this.log.finish("success","压缩前 " + record.before + " → 压缩后 " + record.after + " Token")
      } else await this.session.submit(text, turnId)
      if (c.context) c.context.reclaimable = this.session.reclaimable.saved
    } catch (e) {
      if (c.queue?.length) c.queuePaused = true
      const message = this.stopped ? "已停止任务，已执行的改动仍保留。" : e instanceof Error ? e.message : String(e)
      this.log.finish(this.stopped ? "cancelled" : "error", message)
      if (manual) {
        c.contextNotice = { text:this.stopped ? "已取消压缩，原始上下文已保留。" : message, error:true }
      } else {
        c.entries.push({ type: this.stopped ? "note" : "error", text: message })
        this.dispose()
        this.library.contexts.abandon(c.id,turnId)
      }
    } finally {
      for (const item of this.active.values()) {
        item.state = "error"
        item.output = "任务已中断，操作结果未知"
      }
      this.active.clear()
      c.pending = undefined
      c.progress = undefined
      c.streaming = undefined
      c.compressing = undefined
      c.activeTurn = undefined
      c.verifying = undefined
      c.status = "idle"
      if (!c.queue?.length || c.queuePaused || manual) this.notify(c)
    }
  }

  // 验收命令来自本次用户输入，不注册成模型工具。拒绝会结束任务，测试失败才回到模型。
  private async verify(signal: AbortSignal) {
    const command = this.checkCommand
    if (!command) return
    const target = this.chat.root
    const timeout = 120_000
    const approved = await this.wait({ action: "shell", command, target, timeout, check: true }, signal)
    if (!approved) throw Error("已取消验收，任务未确认完成。")
    const name = "acceptance"
    this.record({ type: "call", name, args: { command } })
    try {
      const output = await shell(command, target, signal, timeout, captureLimit)
      this.record({ type: "tool", name, ok: true, output: clip(output) || "验收通过" })
    } catch (error) {
      this.record({ type: "tool", name, ok: false, output: clip(String(error)) })
      signal.throwIfAborted()
      if (++this.failedChecks >= 3) throw Error("验收连续失败三次，请检查测试输出。")
      return command + "\n" + String(error)
    }
  }

  private wait(request: Waiting, signal: AbortSignal) {
    signal.throwIfAborted()
    // 完全权限只代答操作审批。业务提问仍交给人，文件差异与版本检查仍然保留。
    const auto = this.chat.mode === "full" && request.action !== "ask" && request.action !== "budget" && request.action !== "mcp_connect"
    // 所有写入都是独占操作，审批时只有一个活跃条目。读操作可以并行，不能复用同一结果槽。
    const writing = request.action === "write" ? this.active.values().next().value : undefined
    const complete = this.log.approval(request, auto)
    if (auto) {
      if (request.action === "write" && writing) writing.diff = request.diff
      complete(true)
      return Promise.resolve(true)
    }
    return new Promise<Response>((resolve, reject) => {
      const c = this.chat
      c.pending = { token: randomUUID(), request }
      c.status = "waiting"
      // 每次确认都有独立 token。相同按钮的重复点击不能批准下一条操作。
      const finish = (value?: Response) => {
        complete(value)
        this.answer = undefined
        c.pending = undefined
        c.status = "busy"
        signal.removeEventListener("abort", abort)
        if (value === true && request.action === "write" && writing) writing.diff = request.diff
        if (value === undefined) reject(signal.reason)
        else resolve(value)
        this.notify(c)
      }
      const abort = () => finish()
      signal.addEventListener("abort", abort, { once: true })
      this.answer = finish
      this.notify(c)
    })
  }

  respond(token: string, answer: Response) {
    const pending = this.chat.pending
    if (!pending || token !== pending.token || !this.answer) throw Error("这条请求已经失效")
    if ((pending.request.action === "ask") !== (typeof answer === "string")) throw Error("答复类型错误")
    this.answer(answer)
  }

  rebuild(removedId?: string) {
    this.chat.context = undefined
    this.chat.contextNotice = undefined
    if (!this.session) return
    this.session.restore(previousTurns(this.chat.entries),this.library.contexts.seed(this.chat.id),removedId)
    this.chat.context = { tokens:this.session.messageTokens, messagesOnly:true, reclaimable:this.session.reclaimable.saved }
  }

  prune() {
    if (this.chat.status !== "idle") throw Error("请等待本轮结束")
    const result = this.session?.prune()
    if (result?.count && this.chat.context) {
      const c = this.chat.context
      c.tokens = Math.max(0, c.tokens - result.saved)
      c.reclaimable = 0
      c.pruned = (c.pruned ?? 0) + result.saved
    }
    return result
  }

  stop(expected?: string) {
    if (expected !== undefined && expected !== this.chat.activeTurn) throw Error("原任务已结束，未停止其他任务")
    if (this.chat.queue?.length) this.chat.queuePaused = true
    this.stopped = true
    this.session?.cancel()
  }

  // 只在没有任务运行时调用。新会话从已完成的问答恢复，不能重放过期工具或沿用授权。
  resetExtensions() {
    this.tools?.replaceExtensions()
    this.tools?.outputs.clear()
    this.session = undefined
    this.chat.context = undefined
  }

  dispose() {
    if (this.session) this.session.dispose()
    else this.tools?.dispose()
    this.tools = undefined
    this.session = undefined
    this.chat.context = undefined
  }

  async stopProcess(id: string) {
    const stop = this.tools?.get("process_stop")
    if (!stop) throw Error("进程已关闭")
    await stop.run({ process_id: id }, AbortSignal.timeout(2000))
  }

  private record(event: Event) {
    this.log.record(event, this.stopped)
    const c = this.chat
    if (event.type === "task_checkpoint") {
      const entry = c.entries.findLast(e=>e.type==="user" && e.turnId===event.checkpoint.turnId)
      if (entry?.type==="user") entry.checkpoint = event.checkpoint
      c.progress = event.checkpoint.phase
      this.notify(c)
      return
    }
    // 进度已随检查点保存，不新增对话消息，也不打断正在显示的模型输出。
    if (event.type === "commentary") return
    if (event.type !== "usage") c.streaming = undefined
    if (event.type === "prune" && c.context) c.context.pruned = (c.context.pruned ?? 0) + event.result.saved
    if (event.type === "verifying") c.verifying = event.count
    if (event.type === "turn_ended" || event.type === "step" || event.type === "call") c.verifying = undefined
    if (event.type === "usage") c.stats = event.stats
    if (event.type === "step") {
      c.step = event.number
      if (c.compressing !== "manual") c.compressing = event.summary ? "auto" : undefined
    }
    if (event.type === "compacted") {
      const { reason,before,after } = event.record
      c.context = { tokens:after, messagesOnly:true }
      c.contextNotice = { text:reasons[reason] + " · " + before.toLocaleString("en-US") + " → " + after.toLocaleString("en-US") + " Token" }
    }
    if (event.type === "call") {
      c.progress = "执行 "+event.name
      const args = event.args as Record<string, unknown> | null
      // 项目内只显示相对路径，让人一眼看到文件名。外部绝对路径保留完整上下文。
      const raw = typeof args?.path === "string" ? args.path : ""
      const path = raw === c.root ? "." : raw.startsWith(c.root + "/") ? raw.slice(c.root.length + 1) : raw
      const label = [args?.server, args?.tool, args?.skill, args?.goal, args?.module, args?.test, args?.runId, args?.pattern, path, args?.command, args?.question, args?.url, args?.query, args?.process_id]
        .filter(v => typeof v === "string" && v.length).join(" · ")
      const item = { type: "tool", name: event.name, state: "active", uncertain: args?.background===true || undefined,
        label: clip(label, event.name==="acceptance" ? 4096 : 500), output: "" } as const
      this.active.set(event.callId, item)
      c.entries.push(item)
    }
    if (event.type === "tool") {
      const item = this.active.get(event.callId)
      if (!item) return
      if (event.skipped) item.skipped = true
      if (event.cancelled || this.stopped) item.uncertain = true
      if (event.observation && !item.uncertain && event.name!=="read_file") {
        const {status,summary,runId}=event.observation
        item.observation={status,summary:safeExcerpt(summary),runId}
      }
      item.output = event.output
      item.state = event.ok ? "success" : "error"
      if (event.ok && event.name === "update_plan") c.plan = event.output
      this.active.delete(event.callId)
    }
    if (event.type === "notice") c.entries.push({ type: "warning", text:event.stage?.report??event.text, draft:event.stage?.draft })
    if (event.type === "done") {
      c.entries.push({ type: "assistant", text: event.answer })
      if (c.context) c.context.tokens += estimate(JSON.stringify({role:"assistant",content:event.answer}))
    }
    this.notify(c)
  }
}
