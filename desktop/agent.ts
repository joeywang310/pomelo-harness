import { randomUUID } from "node:crypto"
import { Session, connect, workspace, codingPrompt, shell, type Event, type Request, type Provider } from "../src"
import type { RunLog } from "./logs"
import type { Thread, Entry } from "./protocol"

type Response = string | boolean
type Waiting = Request | { action: "ask"; question: string }

/**
 * 一条会话对应一个 Agent。run 管一次完整任务，wait 只负责挂起和唤醒，
 * record 把运行时事件投影成可显示的记录。内存中的模型消息始终留在子进程。
 */
export class Agent {
  private session?: Session
  private answer?: (value: Response) => void
  private stopped = false
  private checkCommand?: string
  private failedChecks = 0
  private current?: Extract<Entry, { type: "tool" }>

  constructor(private chat: Thread, private notify: (thread: Thread) => void,
    private source: Provider, private maxSteps: number, private log: RunLog) {}

  async run(text: string, check?: string) {
    const c = this.chat
    if (c.status !== "idle") {
      if (this.stopped || !this.session?.busy || c.pending) throw Error("请等待任务准备完成，或先处理当前请求")
      this.session.steer(text)
      this.log.message("steer", "补充指令", text)
      c.entries.push({ type: "user", text })
      this.notify(c)
      return
    }

    this.stopped = false
    const selected = this.source.choices.includes(c.model) ? c.model : undefined
    this.log.start(text, this.source.name, selected || this.source.choices[0], c.mode, this.maxSteps, check)
    this.checkCommand = check
    this.failedChecks = 0
    if (!c.entries.length && c.title === "新会话") {
      const first = text.split(/[。！？\n]/, 1)[0].trim() || text
      const chars = Array.from(first)
      c.title = chars.length > 32 ? chars.slice(0, 32).join("") + "…" : first
    }
    c.status = "busy"
    c.step = 0
    c.plan = ""
    c.updated = Date.now()
    c.entries.push({ type: "user", text })
    this.notify(c)

    try {
      if (!this.session) {
        // 重启或切换模型后，用历史中已完成的问答恢复上下文。失败的请求和审批不能重放。
        const previous: { prompt: string; answer: string }[] = []
        let prompt = ""
        for (const entry of c.entries.slice(0, -1)) {
          if (entry.type === "user") prompt += entry.text + "\n"
          if (entry.type === "assistant" && prompt) previous.push({ prompt, answer: entry.text })
          if (entry.type === "assistant" || entry.type === "note" || entry.type === "error") prompt = ""
        }
        const tools = await workspace(c.root, c.mode === "read" ? {} : {
          approve: async (request, signal) => await this.wait(request, signal) === true,
          ask: async (question, signal) => String(await this.wait({ action: "ask", question }, signal))
        })
        const { model } = await connect(tools, selected, this.source)
        this.session = new Session({
          model, tools, maxSteps: this.maxSteps, previous: previous.slice(-24),
          observe: this.log.http, emit: event => this.record(event),
          check: (_, signal) => this.verify(signal)
        }, codingPrompt(c.root, c.mode !== "read"))
      }
      if (this.stopped) throw Error("已停止")
      await this.session.submit(text)
    } catch (e) {
      const message = this.stopped ? "已停止任务，已执行的改动仍保留。" : e instanceof Error ? e.message : String(e)
      this.log.finish(this.stopped ? "cancelled" : "error", message)
      c.entries.push({ type: this.stopped ? "note" : "error", text: message })
      this.session = undefined
    } finally {
      this.current = undefined
      c.pending = undefined
      c.status = "idle"
      this.notify(c)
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
      const output = await shell(command, target, signal, timeout)
      this.record({ type: "tool", name, ok: true, output: output || "验收通过" })
    } catch (error) {
      this.record({ type: "tool", name, ok: false, output: String(error) })
      signal.throwIfAborted()
      if (++this.failedChecks >= 3) throw Error("验收连续失败三次，请检查测试输出。")
      return command + "\n" + String(error)
    }
  }

  private wait(request: Waiting, signal: AbortSignal) {
    signal.throwIfAborted()
    // 完全权限只代答操作审批。业务提问仍交给人，文件差异与版本检查仍然保留。
    const auto = this.chat.mode === "full" && request.action !== "ask"
    const complete = this.log.approval(request, auto)
    if (auto) {
      if (request.action === "write" && this.current) this.current.diff = request.diff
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
        if (value === true && request.action === "write" && this.current) this.current.diff = request.diff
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

  stop() {
    this.stopped = true
    this.session?.cancel()
  }

  private record(event: Event) {
    this.log.record(event, this.stopped)
    const c = this.chat
    if (event.type === "step") c.step = event.number
    if (event.type === "call") {
      const args = event.args as Record<string, unknown> | null
      // 项目内只显示相对路径，让人一眼看到文件名。外部绝对路径保留完整上下文。
      const raw = typeof args?.path === "string" ? args.path : ""
      const path = raw === c.root ? "." : raw.startsWith(c.root + "/") ? raw.slice(c.root.length + 1) : raw
      const label = [args?.pattern, path, args?.command, args?.question]
        .filter(v => typeof v === "string" && v.length).join(" · ")
      this.current = { type: "tool", name: event.name, state: "active", label, output: "" }
      c.entries.push(this.current)
    }
    if (event.type === "tool") {
      const item: Extract<Entry, { type: "tool" }> = this.current ?? { type: "tool", name: event.name, label: "", output: "", state: "active" }
      if (!this.current) c.entries.push(item)
      item.output = event.output
      item.state = event.ok ? "success" : "error"
      if (event.ok && event.name === "update_plan") c.plan = event.output
      this.current = undefined
    }
    if (event.type === "done") c.entries.push({ type: "assistant", text: event.answer })
    this.notify(c)
  }
}
