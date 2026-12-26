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
  private chats = new Map<string, Thread>()
  readonly sources = new Map<string, Provider>()
  private cards: ProviderCard[] = []
  private warning?: string
  search?: SearchProvider
  private searchAuth?: View["search"]["auth"]
  defaultId = "@local"
  agent: Preset = defaultAgent
  selected = ""

  constructor(file: string, onLog: (id: string) => void) {
    this.db = new DatabaseSync(file)
    this.logs = new LogStore(this.db, onLog)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS selection (slot INTEGER PRIMARY KEY, id TEXT NOT NULL);
    `)
    for (const row of this.db.prepare("SELECT body FROM threads").all()) {
      const chat: Thread = JSON.parse(String(row.body))
      chat.providerId ??= "@local" // 旧版会话使用本地来源，新增供应商不能挪用历史上下文。
      this.chats.set(chat.id, chat)
      if (chat.status !== "idle") {
        chat.status = "idle"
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
    this.selected = this.chats.has(last) ? last : this.ordered()[0]?.id ?? ""
  }

  async configure(config: Config, activate?: string, invalid = false) {
    // 只把卡片公开字段投影到窗口。密钥和存储引用不进入 view 或持久化会话。
    const local = await provider(undefined, net.fetch.bind(net)).catch(() => undefined)
    this.defaultId = config.defaultId
    this.warning = invalid ? "providers.json 格式有误，修正后请在通用设置中重新读取。" : undefined
    this.agent = config.agent
    this.searchAuth = config.search?.auth
    const searchKey = config.search ? config.search.key : process.env.TAVILY_API_KEY
    this.search = searchKey?.trim() && !/[\r\n]/.test(searchKey) ? tavily(searchKey.trim()) : undefined
    this.sources.clear()
    this.cards = config.profiles.map(p => {
      const { id, name, protocol, base, models, auth, preset } = p
      const ready = !!p.key || auth === "none"
      if (ready) this.sources.set(id, customProvider(p, net.fetch.bind(net)))
      return { id, name, protocol, base, models, auth, preset, ready }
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

  get(id: string) {
    const chat = this.chats.get(id)
    if (!chat) throw Error("会话不存在，请重新选择项目")
    return chat
  }

  private ordered() {
    return [...this.chats.values()].sort((a, b) => b.updated - a.updated)
  }

  view(): View {
    const threads = this.ordered().map(({ id, root, title, updated, status }) => ({ id, root, title, updated, status }))
    const chat = this.chats.get(this.selected)
    const activeId = chat?.providerId ?? this.defaultId
    return {
      search: { ready: !!this.search, auth: this.searchAuth },
      chat, threads, activeId, defaultId: this.defaultId, providers: this.cards, agent: this.agent,
      warning: this.warning || (this.sources.has(activeId) ? undefined : "当前供应商未配置或密钥不可用，请在设置中选择模型。")
    }
  }

  persist(chat: Thread) {
    // pending 包含待确认的命令或问题，只在内存中有效。不要把授权 token 写进数据库。
    const { pending, running, ...visible } = chat
    this.db.prepare("INSERT OR REPLACE INTO threads VALUES (?, ?)").run(chat.id, JSON.stringify(visible))
    this.chats.set(chat.id, chat)
  }

  select(id: string) {
    if (id) this.get(id)
    this.selected = id
    this.db.prepare("INSERT OR REPLACE INTO selection VALUES (1, ?)").run(id)
  }

  open(folder: string, fresh = false) {
    const root = realpathSync(folder)
    if (!statSync(root).isDirectory()) throw Error("请选择项目目录")
    const previous = this.ordered().find(c => c.root === root)
    if (previous && !fresh) return this.select(previous.id)
    const id = randomUUID()
    this.persist({
      id, root, title: "新会话", updated: Date.now(), mode: this.agent.mode,
      model: "", providerId: this.defaultId, entries: [], plan: "", step: 0, status: "idle"
    })
    this.select(id)
  }

  remove(id: string) {
    if (this.get(id).status !== "idle") throw Error("请先停止当前任务")
    this.logs.remove(id)
    this.db.prepare("DELETE FROM threads WHERE id=?").run(id)
    this.chats.delete(id)
    if (this.selected === id) this.select(this.ordered()[0]?.id ?? "")
  }

  close() { this.db.close() }
}
