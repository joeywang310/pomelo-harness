import { prefix } from "../../src/text"
import { inputSize } from "../../src/runtime/context"
import { version } from "../../package.json"
import { randomUUID } from "node:crypto"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import type { DatabaseSync } from "node:sqlite"
import type { Event, Request } from "../../src"
import { logEncoder, type ObserveHttp } from "../../src/providers/trace"
import type { Command, LogItem, LogList, LogDetail } from "../protocol"

/** 摘要和正文分列。旧会话无需迁移，重启只修正未完成的记录，绝不重放请求。 */
export class LogStore {
  warning?: string

  constructor(private db: DatabaseSync, private notify: (id: string) => void) {
    db.exec('CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT, run TEXT, ' +
      'kind TEXT, meta TEXT, input BLOB, output BLOB);' +
      'CREATE INDEX IF NOT EXISTS log_runs ON logs(chat,run,id);' +
      "CREATE INDEX IF NOT EXISTS log_start ON logs(json_extract(meta,'$.started')) WHERE kind='task' AND json_valid(meta);" +
      'CREATE INDEX IF NOT EXISTS log_tasks ON logs(chat,kind,id);' +
      "UPDATE logs SET meta=json_set(meta,'$.state','interrupted') WHERE json_valid(meta) AND json_extract(meta,'$.state')='active'")
  }

  // input 在开始时写一次，output 在收到结果时写一次。界面能看到还在等待中的请求。
  save(chat: string, item: LogItem, data: string) {
    try {
      const packed = data ? deflateRawSync(data, { level: 1 }) : null
      const meta = JSON.stringify(item)
      if (!item.id) {
        const row = this.db.prepare("INSERT INTO logs(chat,run,kind,meta,input) VALUES(?,?,?,?,?)")
          .run(chat, item.run, item.kind, meta, packed)
        item.id = Number(row.lastInsertRowid)
      } else {
        this.db.prepare("UPDATE logs SET meta=?,output=? WHERE chat=? AND id=?").run(meta, packed, chat, item.id)
      }
    } catch {
      // 记录失败不改变任务执行结果，更不能因此重复执行工具。
      this.warning = "部分日志写入失败，请检查本机存储空间。"
    }
    try { this.notify(chat) } catch { this.warning = "日志通知失败，请刷新。" }
  }

  read({ id, run, entry }: Extract<Command, { type: "logs" }>): LogList | LogDetail {
    if (entry) {
      const row = this.db.prepare("SELECT input,output FROM logs WHERE chat=? AND id=?").get(id, entry)
      if (!row) throw Error("找不到这条日志")
      const decode = (data: unknown) => data instanceof Uint8Array ? inflateRawSync(data).toString() : ""
      return { input: decode(row.input), output: decode(row.output) }
    }
    const parse = (row: Record<string, unknown>): LogItem => ({ ...JSON.parse(String(row.meta)), id: Number(row.id) })
    const tasks = this.db.prepare("SELECT id,meta FROM logs WHERE chat=? AND kind='task' AND json_valid(meta) ORDER BY id DESC").all(id).map(parse)
    const items = this.db.prepare("SELECT id,meta FROM logs WHERE chat=? AND run=? AND kind!='task' AND json_valid(meta) ORDER BY id")
      .all(id, run ?? tasks[0]?.run ?? "").map(parse)
    return { tasks, items, warning: this.warning }
  }

  rate({ id, run, verdict }: Extract<Command,{type:"rateRun"}>) {
    const result = this.db.prepare("UPDATE logs SET meta=json_set(meta,'$.verdict',?) WHERE chat=? AND run=? AND kind='task' AND json_valid(meta) AND json_extract(meta,'$.state') != 'active'")
      .run(verdict,id,run)
    if (!result.changes) throw Error("任务尚未结束或已删除")
    this.notify(id)
  }

  remove(id: string) { this.db.prepare("DELETE FROM logs WHERE chat=?").run(id) }
}

type State = LogItem["state"]

/**
 * 一条会话同一时刻只有一个任务。HTTP 请求串行，工具并发，审批记录有各自独立的结束回调。
 * 这里跟踪开始与结束，Session 只需要按原顺序发事件，无需了解 SQLite 或窗口。
 */
export class RunLog {
  private run = ""
  private step = 0
  private review = false
  private summary?: { model:string; provider:string }
  private notice?: string
  private encode = logEncoder()
  private task?: LogItem
  private current?: LogItem
  private tools = new Map<string | undefined, LogItem>()
  private stats?: Extract<Event, { type: "usage" }>["stats"]

  constructor(private store: LogStore, private chat: string, private onContext?: (size: number) => void) {}

  private clean(s: string) {
    const preview = JSON.parse(this.encode(s))
    return typeof preview === "string" ? prefix(preview,320).replace(/\s+/g, " ") : "长内容，点击查看详情"
  }

  private answer = ""

  private begin(kind: LogItem["kind"], label: string, note: string, input: string, fields: Partial<LogItem> = {}) {
    const item: LogItem = { id: 0, run: this.run, step: this.step, kind, label: this.clean(label),
      note: this.clean(note), started: Date.now(), state: "active", ...fields }
    this.store.save(this.chat, item, input)
    return item
  }

  private end(item: LogItem, state: State, output: string) {
    item.state = state
    if (item.executed !== false) item.duration = Math.max(0, Date.now() - item.started)
    this.store.save(this.chat, item, output)
  }

  start(prompt: string, provider: string, model: string, mode: string, maxSteps: number, check?: string, manual = false) {
    this.answer = ""
    this.run = randomUUID()
    this.step = 0
    this.review = false
    this.summary = undefined
    this.stats = undefined
    this.notice = undefined
    this.task = this.begin("task", prompt, provider + " · " + model, this.encode({ prompt, provider, model, mode, maxSteps, check }),
      { provider: this.clean(provider), model: this.clean(model), version, checkConfigured: !!check })
    // 诊断随结束记录一起写入。崩溃中断时保留原有事件，避免把未知值误记成零。
    this.task.diagnostics = { manual, maxSteps, recoveries:0, backoffMs:0, folded:0, savedTokens:0, compactions:0 }
    return this.run
  }

  readonly http: ObserveHttp = event => {
    if (event.type === "request") {
      this.encode = event.encode
      this.current = this.begin("http", this.summary ? "压缩上下文" : this.review ? "模型复核" : "模型请求",
        "POST " + event.url, event.input, { review: this.review, context: event.context,
          ...(this.summary && { compact:true, model:this.clean(this.summary.model), provider:this.clean(this.summary.provider) }) })
      if (!this.review && !this.summary && event.context) this.onContext?.(inputSize(event.context))
    } else if (this.current) {
      if (this.current.context && event.reportedInput !== undefined) {
        this.current.context.reported = event.reportedInput
        if (!this.review && !this.summary) this.onContext?.(event.reportedInput)
      }
      this.current.status = event.status
      this.current.tokens = event.tokens
      this.current.usage = event.usage
      this.current.headersMs = event.headersMs
      this.current.requestMs = event.requestMs
      this.end(this.current, event.cancelled ? "cancelled" : event.ok ? "success" : "error", event.output)
      this.current = undefined
    }
  }

  record(event: Event, cancelled = false) {
    const d = this.task?.diagnostics
    if (d) {
      if (event.type === "prune") { d.folded += event.result.count; d.savedTokens += event.result.saved }
      if (event.type === "recovering") { d.recoveries++; d.backoffMs += event.delay }
      if (event.type === "compacted") d.compactions++
      if (event.type === "task_checkpoint") d.goals = event.checkpoint.goals.length
    }
    if (event.type === "notice") this.notice = event.text
    if (event.type === "usage") this.stats = event.stats
    if (event.type === "step") { this.step = event.number; this.review = !!event.review; this.summary = event.summary }
    if (event.type === "call") {
      const { name, callId, args } = event
      const o = args as Record<string, unknown> | null
      const note = String(o?.path ?? o?.command ?? o?.pattern ?? o?.question ?? o?.url ?? o?.query ?? o?.process_id ?? o?.server ?? o?.skill ?? callId ?? "")
      this.tools.set(callId, this.begin(callId ? "tool" : "check", callId ? name : "任务验收", note,
        this.encode({ callId, name, requestedName:event.requestedName, arguments: args }), { lane: event.lane, queueMs: event.queueMs,
          parallel: event.parallel, groupParallel: event.groupParallel, executed: event.executed, position: event.position }))
    }
    if (event.type === "tool") {
      const { callId, ok, output } = event
      const item = this.tools.get(callId)
      if (item) {
        Object.assign(item, { rawChars: event.rawChars, sentChars: output.length, rawTokens: event.rawTokens,
          sentTokens: event.sentTokens, captureClipped: event.captureClipped, outputClipped: event.outputClipped, truncated: event.truncated, refused: event.refused })
        this.end(item, ok ? "success" : cancelled || event.cancelled || event.skipped ? "cancelled" : "error", this.encode({ callId, ok, output }))
      }
      this.tools.delete(callId)
    }
    if (event.type === "retry") this.message("retry", event.source === "review" ? "复核退回" :
      event.source === "completion" ? "完成度检查退回" : "验收失败，返回模型", event.reason, "error", event.source)
    if (event.type === "done") this.answer = event.answer
    if (event.type === "turn_ended") {
      const r = event.result
      this.finish(r.status === "completed" ? "success" : r.status === "cancelled" ? "cancelled" : "error",
        r.status === "cancelled" ? "已停止任务，已执行的改动仍保留。" : r.reason ?? this.answer, r)
    }
  }

  message(kind: "retry" | "steer" | "result", title: string, text: string, state: State = "success", retrySource?: LogItem["retrySource"]) {
    const item = this.begin(kind, title, text, "", { retrySource })
    this.end(item, state, this.encode({ text }))
  }

  approval(request: Request | { action: "ask"; question: string }, auto: boolean) {
    const names = { mcp_connect:"连接 MCP", mcp_call:"执行 MCP", web:"联网", stdin:"进程输入", budget:"增加预算", read:"外部读取", write:"写入", list:"外部目录", search:"外部搜索" }
    const note = request.action === "ask" ? request.question : request.action === "shell"
      ? (request.check ? "验收" : "命令") + " · " + request.command
      : names[request.action] + " · " + request.target.split("/").at(-1)
    const item = this.begin("approval", request.action === "ask" ? "用户答复" : auto ? "自动允许" : "操作审批",
      note, this.encode(request), { automatic: auto, checkApproval: request.action === "shell" && !!request.check })
    return (answer?: boolean | string) => {
      if (!auto && typeof answer === "boolean") item.label = answer ? "用户批准" : "用户拒绝"
      this.end(item, answer === undefined ? "cancelled" : answer === false ? "error" : "success",
        this.encode({ auto, answer }))
    }
  }

  finish(state: State, text: string, turn?: import("../../src").TurnResult) {
    if (!this.task) return
    if (turn && this.task.diagnostics) {
      this.task.diagnostics.review = turn.review
      this.task.diagnostics.pendingJobs = turn.pendingJobs
    }
    if (this.current) this.end(this.current, state, this.encode({ text }))
    for (const item of this.tools.values()) this.end(item, state, this.encode({ text }))
    this.tools.clear()
    const title = state === "success" ? "最终回答" : state === "cancelled" ? "任务已停止" : "任务失败"
    this.message("result", title, text, state)
    this.end(this.task, state, this.encode({ steps: this.step, usage: this.stats, notice: this.notice, result: text, turn }))
    this.current = this.task = undefined
  }
}
