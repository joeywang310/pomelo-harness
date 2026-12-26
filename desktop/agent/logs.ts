import { randomUUID } from "node:crypto"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import type { DatabaseSync } from "node:sqlite"
import type { Event, Request } from "../../src"
import { logEncoder, type ObserveHttp } from "../../src/providers/trace"
import type { Command, LogItem, LogList, LogDetail } from "../protocol"

/** 摘要和正文分列。旧会话无需迁移，重启只修正未完成的记录，绝不重放请求。 */
export class LogStore {
  private warning?: string

  constructor(private db: DatabaseSync, private notify: (id: string) => void) {
    db.exec('CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT, run TEXT, ' +
      'kind TEXT, meta TEXT, input BLOB, output BLOB);' +
      'CREATE INDEX IF NOT EXISTS log_runs ON logs(chat,run,id);' +
      'CREATE INDEX IF NOT EXISTS log_tasks ON logs(chat,kind,id);' +
      "UPDATE logs SET meta=json_set(meta,'$.state','interrupted') WHERE json_extract(meta,'$.state')='active'")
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
    this.notify(chat)
  }

  read({ id, run, entry }: Extract<Command, { type: "logs" }>): LogList | LogDetail {
    if (entry) {
      const row = this.db.prepare("SELECT input,output FROM logs WHERE chat=? AND id=?").get(id, entry)
      if (!row) throw Error("找不到这条日志")
      const decode = (data: unknown) => data instanceof Uint8Array ? inflateRawSync(data).toString() : ""
      return { input: decode(row.input), output: decode(row.output) }
    }
    const parse = (row: Record<string, unknown>): LogItem => ({ ...JSON.parse(String(row.meta)), id: Number(row.id) })
    const tasks = this.db.prepare("SELECT id,meta FROM logs WHERE chat=? AND kind='task' ORDER BY id DESC").all(id).map(parse)
    const items = this.db.prepare("SELECT id,meta FROM logs WHERE chat=? AND run=? AND kind!='task' ORDER BY id")
      .all(id, run ?? tasks[0]?.run ?? "").map(parse)
    return { tasks, items, warning: this.warning }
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
  private notice?: string
  private encode = logEncoder()
  private task?: LogItem
  private current?: LogItem
  private tools = new Map<string | undefined, LogItem>()
  private stats?: Extract<Event, { type: "usage" }>["stats"]

  constructor(private store: LogStore, private chat: string) {}

  private begin(kind: LogItem["kind"], label: string, note: string, input: string) {
    const clean = (s: string) => {
      const preview = JSON.parse(this.encode(s))
      return typeof preview === "string" ? preview.slice(0, 320).replace(/\s+/g, " ") : "长内容，点击查看详情"
    }
    const item: LogItem = { id: 0, run: this.run, step: this.step, kind, label: clean(label),
      note: clean(note), started: Date.now(), state: "active" }
    this.store.save(this.chat, item, input)
    return item
  }

  private end(item: LogItem, state: State, output: string) {
    item.state = state
    item.duration = Math.max(0, Date.now() - item.started)
    this.store.save(this.chat, item, output)
  }

  start(prompt: string, provider: string, model: string, mode: string, maxSteps: number, check?: string) {
    this.run = randomUUID()
    this.step = 0
    this.stats = undefined
    this.notice = undefined
    this.task = this.begin("task", prompt, provider + " · " + model, this.encode({ prompt, provider, model, mode, maxSteps, check }))
  }

  readonly http: ObserveHttp = event => {
    if (event.type === "request") {
      this.encode = event.encode
      this.current = this.begin("http", "模型请求", "POST " + event.url, event.input)
    } else if (this.current) {
      this.current.status = event.status
      this.current.tokens = event.tokens
      this.end(this.current, event.cancelled ? "cancelled" : event.ok ? "success" : "error", event.output)
      this.current = undefined
    }
  }

  record(event: Event, cancelled = false) {
    if (event.type === "notice") this.notice = event.text
    if (event.type === "usage") this.stats = event.stats
    if (event.type === "step") this.step = event.number
    if (event.type === "call") {
      const { name, callId, args } = event
      const o = args as Record<string, unknown> | null
      const note = String(o?.path ?? o?.command ?? o?.pattern ?? o?.question ?? o?.url ?? o?.query ?? o?.process_id ?? callId ?? "")
      this.tools.set(callId, this.begin(callId ? "tool" : "check", callId ? name : "任务验收", note,
        this.encode({ callId, name, arguments: args })))
    }
    if (event.type === "tool") {
      const { callId, ok, output } = event
      const item = this.tools.get(callId)
      if (item) this.end(item, ok ? "success" : cancelled ? "cancelled" : "error", this.encode({ callId, ok, output }))
      this.tools.delete(callId)
    }
    if (event.type === "retry") this.message("retry", "验收失败，返回模型", event.reason, "error")
    if (event.type === "done") this.finish("success", event.answer)
  }

  message(kind: "retry" | "steer" | "result", title: string, text: string, state: State = "success") {
    const item = this.begin(kind, title, text, "")
    this.end(item, state, this.encode({ text }))
  }

  approval(request: Request | { action: "ask"; question: string }, auto: boolean) {
    const names = { web:"联网", stdin:"进程输入", budget:"增加预算", read:"外部读取", write:"写入", list:"外部目录", search:"外部搜索" }
    const note = request.action === "ask" ? request.question : request.action === "shell"
      ? (request.check ? "验收" : "命令") + " · " + request.command
      : names[request.action] + " · " + request.target.split("/").at(-1)
    const item = this.begin("approval", request.action === "ask" ? "用户答复" : auto ? "自动允许" : "操作审批",
      note, this.encode(request))
    return (answer?: boolean | string) => {
      if (!auto && typeof answer === "boolean") item.label = answer ? "用户批准" : "用户拒绝"
      this.end(item, answer === undefined ? "cancelled" : answer === false ? "error" : "success",
        this.encode({ auto, answer }))
    }
  }

  finish(state: State, text: string) {
    if (!this.task) return
    if (this.current) this.end(this.current, state, this.encode({ text }))
    for (const item of this.tools.values()) this.end(item, state, this.encode({ text }))
    this.tools.clear()
    const title = state === "success" ? "最终回答" : state === "cancelled" ? "任务已停止" : "任务失败"
    this.message("result", title, text, state)
    this.end(this.task, state, this.encode({ steps: this.step, usage: this.stats, notice: this.notice, result: text }))
    this.current = this.task = undefined
  }
}
