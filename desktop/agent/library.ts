import { version } from "../../package.json"
import { Changes } from "./changes"
import { ccSource } from "../settings/cc"
import type { SummaryTarget } from "../../src/runtime/context/run"
import type { ContextSettings } from "../../src/runtime/context/policy"
import { ContextStore } from "./context-store"
import { identifyTurns, restoredSize, withoutTurn } from "./history"
import { metrics, type Query } from "./metrics"
import { LogStore } from "./logs"
import { DatabaseSync } from "node:sqlite"
import { net } from "electron"
import { randomUUID } from "node:crypto"
import { realpathSync, statSync } from "node:fs"
import { provider, customProvider, type Provider, tavily, type SearchProvider } from "../../src"
import { defaultAgent, type Config, type Preset, type ProviderCard } from "../settings/providers"
import type { Thread, View } from "../protocol"

/**
 * 每条会话独立存一行，侧栏只取摘要。磁盘上的会话不携带任何可继续执行的授权。
 * 同一个 SQLite 连接仅由 Agent 进程持有，renderer 刷新不会丢失运行中的会话。
 */
export class Library {
  private db: DatabaseSync
  readonly logs: LogStore
  readonly changes: Changes
  readonly contexts: ContextStore
  private chats = new Map<string, Thread>()
  readonly sources = new Map<string, Provider>()
  private cards: ProviderCard[] = []
  private warning?: string
  search?: SearchProvider
  private searchAuth?: View["search"]["auth"]
  defaultId = "@local"
  extensions?:Config["extensions"]
  agent: Preset = defaultAgent
  selected = ""

  constructor(file: string, onLog: (id: string) => void) {
    this.db = new DatabaseSync(file)
    this.changes = new Changes(this.db)
    this.contexts = new ContextStore(this.db)
    this.logs = new LogStore(this.db, onLog)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS selection (slot INTEGER PRIMARY KEY, id TEXT NOT NULL);
    `)
    const durations=new Map(this.db.prepare("SELECT run,json_extract(meta,'$.duration') AS ms FROM logs WHERE kind='task' AND json_valid(meta)").all()
      .filter(row=>typeof row.ms==="number").map(row=>[String(row.run),Number(row.ms)]))
    for (const row of this.db.prepare("SELECT body FROM threads").all()) {
      const chat: Thread = JSON.parse(String(row.body))
      for (const entry of chat.entries) {
        if (entry.type==="user" && entry.turnId && entry.checkpoint?.elapsedMs==null) entry.elapsedMs=durations.get(entry.turnId)
      }
      if (chat.queue?.length) chat.queuePaused = true
      chat.providerId ??= "@local" // 旧版会话使用本地来源，新增供应商不能挪用历史上下文。
      this.chats.set(chat.id, chat)
      if (identifyTurns(chat.entries)) this.persist(chat)
      if (chat.status !== "idle") {
        chat.status = "idle"
        const last = chat.entries.findLast(item=>item.type==="assistant" || item.type==="user" && item.turnId)
        if (last?.type === "user" && last.turnId) {
          this.contexts.abandon(chat.id,last.turnId)
          if (last.checkpoint) last.checkpoint.phase = "运行中断，需核对结果"
        }
        for (const item of chat.entries) {
          if (item.type === "tool" && item.state === "active") {
            item.state = "error"
            item.output = "任务中断，操作结果未知"
          }
        }
        chat.entries.push({ type: "note", text: "上次运行被中断，请检查工作区后继续。未自动重试。" })
        this.persist(chat)
      }
    }
    const last = String(this.db.prepare("SELECT id FROM selection WHERE slot=1").get()?.id ?? "")
    this.selected = this.chats.has(last) ? last : this.ordered().find(c=>!c.archived)?.id ?? ""
  }

  async configure(config: Config, activate?: string, invalid = false) {
    // 只把卡片公开字段投影到窗口。密钥和存储引用不进入 view 或持久化会话。
    const local = await provider(undefined, net.fetch.bind(net)).catch(() => undefined)
    this.defaultId = config.defaultId
    this.warning = invalid ? "providers.json 格式有误，修正后请在通用设置中重新读取。" : undefined
    this.extensions = config.extensions
    this.agent = config.agent
    this.searchAuth = config.search?.auth
    const searchKey = config.search ? config.search.key : process.env.TAVILY_API_KEY
    this.search = searchKey?.trim() && !/[\r\n]/.test(searchKey) ? tavily(searchKey.trim()) : undefined
    this.sources.clear()
    this.cards = config.profiles.map(p => {
      const { id, name, protocol, base, models, auth, preset, stream, linked } = p
      if (linked) {
        try {
          const { card } = ccSource(id)
          this.sources.set(id, { name: card.name, choices: card.models, create(model, tools) {
            let previous: string | undefined
            let run: ReturnType<Provider["create"]>
            return (...args) => {
              const current = ccSource(id)
              if (!current.card.models.includes(model)) throw Error("CC Switch 模型已变化，请重新读取配置")
              if (previous !== current.key) {
                run = customProvider({ ...current.card, key: current.key, bearer: current.bearer, stream }, net.fetch.bind(net)).create(model, tools)
                previous = current.key
              }
              return run(...args)
            }
          } })
          return { ...card, stream, linked, ready: true }
        } catch { return { id, name, protocol, base, models, auth, preset, linked, stream, ready: false } }
      }
      const ready = !!p.key || auth === "none"
      if (ready) this.sources.set(id, customProvider(p, net.fetch.bind(net)))
      return { id, name, protocol, base, models, auth, preset, ready, stream }
    })
    if (local) {
      this.sources.set("@local", local)
      this.cards.push({
        id: "@local", name: local.name + " · 本地配置", models: local.choices, protocol: local.name === "Claude" ? "anthropic" : "openai",
        local: true, base: "", preset: false, auth: "none", ready: true
      })
    }
    const chat = this.chats.get(this.selected)
    if (activate && chat) {
      if (chat.providerId !== activate || !this.sources.get(activate)?.choices.includes(chat.model)) chat.model = ""
      chat.providerId = activate
      this.persist(chat)
    }
  }

  private target(config: NonNullable<ContextSettings["summary"]>) {
    const p = this.cards.find(card => card.id === config.providerId)
    const source = this.sources.get(config.providerId)
    if (!p || p.local || !source || p.protocol !== config.protocol || p.base !== config.base ||
        !source.choices.includes(config.model)) throw Error("压缩模型不可用或目标地址已变化，请在上下文管理中重新选择。")
    return source
  }

  setContextSettings(settings: ContextSettings) {
    if (settings.summary) this.target(settings.summary)
    this.contexts.save(settings)
  }

  summaryTarget(providerId: string, chosen: string, config?: ContextSettings["summary"]): SummaryTarget {
    const source = config ? this.target(config) : this.sources.get(providerId)
    if (!source) throw Error("尚未配置压缩模型")
    const id = config?.providerId ?? providerId
    const model = config?.model ?? chosen
    return { provider:source.name, name:model, model:source.create(model,new Map()),
      budget:this.contexts.budget(id,model), price:this.agent.prices?.find(p=>p.providerId===id && p.model===model)?.price }
  }

  metrics(input: Query) {
    return metrics(this.db, this.chats, input, Date.now(), this.logs.warning)
  }

  get(id: string) {
    const chat = this.chats.get(id)
    if (!chat) throw Error("会话不存在，请重新选择项目")
    return chat
  }

  private ordered() {
    return [...this.chats.values()].sort((a, b) => b.updated - a.updated)
  }

  view(): View {
    const threads = this.ordered().map(({ id, root, title, updated, status, isolation, archived }) => ({ id, root, title, updated, status, isolation, archived }))
    const chat = this.chats.get(this.selected)
    const activeId = chat?.providerId ?? this.defaultId
    if (chat && !chat.context && chat.entries.length && chat.status === "idle") {
      chat.context = { tokens:restoredSize(chat.entries,this.contexts.seed(chat.id)), restored:true }
    }
    return {
      contextSettings: this.contexts.settings, windows: this.contexts.windows,
      search: { ready: !!this.search, auth: this.searchAuth },
      chat, checkpoints: chat && this.contexts.overview(chat.id),
      runtimeVersion:version, threads, activeId, defaultId: this.defaultId, providers: this.cards, agent: this.agent,
      warning: this.warning || (this.sources.has(activeId) ? undefined : "当前供应商未配置或密钥不可用，请在设置中选择模型。")
    }
  }

  persist(chat: Thread) {
    // pending 包含待确认的命令或问题，只在内存中有效。不要把授权 token 写进数据库。
    const { activeTurn, verifying, pending, running, context, progress, streaming, compressing, contextNotice, ...visible } = chat
    this.db.prepare("INSERT OR REPLACE INTO threads VALUES (?, ?)").run(chat.id, JSON.stringify(visible))
    this.chats.set(chat.id, chat)
  }

  select(id: string) {
    if (id && this.get(id).archived) throw Error("请先恢复已归档的工作区")
    this.selected = id
    this.db.prepare("INSERT OR REPLACE INTO selection VALUES (1, ?)").run(id)
  }

  archive(root:string, archived:boolean) {
    const members = this.ordered().filter(c=>c.root===root)
    if (!members.length || members.some(c=>!c.isolation || c.status!=="idle")) throw Error("此工作区暂时不能归档")
    const parent = members[0].isolation!.parent
    if (archived) this.open(parent)
    for (const c of members) {
      c.archived = archived
      this.persist(c)
    }
    if (!archived) this.select(members[0].id)
  }

  open(folder: string, fresh = false, isolated?:Thread["isolation"], source?:Thread) {
    const root = realpathSync(folder)
    if (!statSync(root).isDirectory()) throw Error("请选择项目目录")
    const previous = this.ordered().find(c => c.root === root)
    if (previous?.archived) return this.archive(root,false)
    if (previous && !fresh) return this.select(previous.id)
    const id = randomUUID()
    this.persist({
      id, root, isolation:isolated ?? previous?.isolation, title: "新会话", updated: Date.now(), mode: source?.mode ?? this.agent.mode,
      model: source?.model ?? "", providerId: source?.providerId ?? this.defaultId, entries: [], plan: "", step: 0, status: "idle"
    })
    this.select(id)
  }

  updateTurn(chat:Thread, turnId:string, update:{excluded:boolean}|{decision?:string}) {
    if (chat.status!=="idle") throw Error("请等待任务结束")
    const entry = chat.entries.find(e=>e.type==="user" && e.turnId===turnId)
    if (!entry || entry.type!=="user") throw Error("找不到这轮对话")
    if ("decision" in update && update.decision && entry.excluded) throw Error("请先恢复这轮对话")
    const next = { ...chat, context:undefined, contextNotice:undefined,
      entries:chat.entries.map(e=>e===entry ? {...entry,...update} : e) }
    this.db.exec("BEGIN IMMEDIATE")
    try {
      // 摘要可能跨轮引用决定，宁可从可见问答重建，也不能重新启用过期信息。
      this.contexts.suspend(chat.id)
      this.persist(next)
      this.db.exec("COMMIT")
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    } finally { this.chats.set(chat.id,chat) }
    Object.assign(chat,next)
  }

  deleteTurn(chat: Thread, turnId: string) {
    const next = withoutTurn(chat, turnId)
    const index = chat.entries.findIndex(e=>e.type==="user" && e.turnId===turnId)
    const affected = new Set(chat.entries.slice(index).flatMap(e=>e.type==="user" && e.turnId ? [e.turnId] : []))
    next.contextNotice = undefined
    this.db.exec("BEGIN IMMEDIATE")
    try {
      this.changes.clear(chat.id,turnId)
      this.contexts.forget(chat.id,affected)
      this.persist(next)
      this.db.exec("COMMIT")
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    } finally { this.chats.set(chat.id,chat) }
    Object.assign(chat,next)
  }

  remove(id: string) {
    if (this.get(id).status !== "idle") throw Error("请先停止当前任务")
    this.changes.clear(id)
    this.contexts.forget(id)
    this.logs.remove(id)
    this.db.prepare("DELETE FROM threads WHERE id=?").run(id)
    this.chats.delete(id)
    if (this.selected === id) this.select(this.ordered().find(c=>!c.archived)?.id ?? "")
  }

  close() { this.db.close() }
}
