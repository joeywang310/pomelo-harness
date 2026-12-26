import { net, safeStorage, shell } from "electron"
import { existsSync } from "node:fs"
import { readFile, writeFile, rename, unlink } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { z } from "zod"
import { listModels } from "../../src/providers/catalog"
import { defaultAgent, agentPreset, endpoint, profile, searchProfile, type Config, type PrivateProfile } from "./providers"
import type { Input } from "../protocol"

const schema = z.strictObject({
  search: searchProfile.optional(),
  profiles: z.array(profile.extend({ keyRef: z.string().uuid().optional() })),
  defaultId: z.string(), agent: agentPreset
})
type Operation = Extract<Input, { type: "init" | "settings" }>
type Request = (input: Input) => Promise<string>

// 密钥和目标地址一起加密，手动修改 providers.json 的地址也不能把原密钥转发给其他服务。
function binding(p: Pick<PrivateProfile, "id" | "protocol" | "base">) {
  return JSON.stringify([p.id, p.protocol, p.base])
}

const searchBinding = "Tavily · https://api.tavily.com/search"

export class Settings {
  private config: Config = { profiles: [], defaultId: "@local", agent: defaultAgent }
  private file: string
  private loaded = false
  private initializing?: Promise<string>
  busy = false

  constructor(private home: string) { this.file = join(home, "providers.json") }

  private async decrypt(ref: string, expected: string) {
    try {
      const encrypted = await readFile(join(this.home, ref + ".key"))
      const data = JSON.parse((await safeStorage.decryptStringAsync(encrypted)).result)
      if (data.binding === expected && typeof data.key === "string") return data.key as string
    } catch { /* 钥匙串不可用时只标记此项待配置，其他服务仍可使用。 */ }
  }

  private async encrypt(binding: string, key: string) {
    if (!await safeStorage.isAsyncEncryptionAvailable()) throw Error("系统加密不可用，请取消勾选记住密钥")
    const bytes = await safeStorage.encryptStringAsync(JSON.stringify({ binding, key }))
    const ref = randomUUID()
    await writeFile(join(this.home, ref + ".key"), bytes, { flag: "wx", mode: 0o600 })
    return ref
  }

  private async load(): Promise<Config> {
    if (!existsSync(this.file)) return this.config
    const raw = await readFile(this.file, "utf8")
    const config: Config = schema.parse(JSON.parse(raw))
    const search = config.search
    if (search?.auth === "saved" && search.keyRef) search.key = await this.decrypt(search.keyRef, searchBinding)
    if (search?.auth === "session" && this.config.search?.auth === "session") search.key = this.config.search.key
    const ids = new Set<string>()
    for (const p of config.profiles) {
      if (ids.has(p.id)) throw Error("供应商 ID 重复")
      ids.add(p.id)
      p.base = endpoint(p)
      if (p.auth === "session") {
        p.key = this.config.profiles.find(old => old.auth === "session" && binding(old) === binding(p))?.key
      }
      if (p.auth === "saved" && p.keyRef) p.key = await this.decrypt(p.keyRef, binding(p))
    }
    return config
  }

  private async write(config: Config) {
    const profiles = config.profiles.map(({ key, ...publicFields }) => publicFields)
    const search = config.search && { auth: config.search.auth, keyRef: config.search.keyRef }
    const temp = this.file + "." + randomUUID()
    try {
      await writeFile(temp, JSON.stringify({ ...config, profiles, search }, null, 2) + "\n", { flag: "wx", mode: 0o600 })
      await rename(temp, this.file)
    } finally { await unlink(temp).catch(() => {}) }
  }

  /** 只允许主进程打开固定配置文件、解密或落盘。获取模型清单与保存表单共用地址及密钥检查。 */
  async handle(command: Operation, request: Request) {
    // 重连和窗口挂载可能同时读取首屏配置。共享同一次解密与状态广播，避免后到的窗口误报离线。
    // 显式重载、保存与删除仍然互斥，不能吞掉用户发起的配置修改。
    if (command.type !== "init" || command.reload) return this.apply(command, request)
    if (this.initializing) return this.initializing
    this.initializing = this.apply(command, request)
    try { return await this.initializing }
    finally { this.initializing = undefined }
  }

  private async apply(command: Operation, request: Request) {
    const input = command.type === "settings" ? command.input : undefined
    if (this.busy) throw Error("正在更新供应商，请稍候")
    if (input?.action === "open") {
      if (!existsSync(this.file)) await this.write(this.config)
      if (await shell.openPath(this.file)) throw Error("无法打开 " + this.file)
      return ""
    }
    if (input?.action === "list") {
      const base = endpoint(input.connection)
      const previous = this.config.profiles.find(p => p.id === input.connection.id)
      const reuse = input.editing && previous && binding(previous) === binding({ ...input.connection, base })
      const key = input.anonymous ? "" : input.key || (reuse && previous?.key)
      if (!key && !input.anonymous) throw Error("请先输入 API 密钥")
      return JSON.stringify(await listModels({ ...input.connection, base }, key || "", net.fetch.bind(net)))
    }

    this.busy = true
    let created: string | undefined
    try {
      if (command.type === "init") {
        if (!this.loaded || command.reload) {
          if (command.reload) await request({ type: "checkSettings" })
          try { this.config = await this.load() }
          catch {
            // 人工编辑出错时继续显示原会话。绝不自动覆盖无法解析的文件。
            this.loaded = false
            await request({ type: "configure", config: this.config, invalid: true })
            return "invalid"
          }
          this.loaded = true
        }
        return await request({ type: "configure", config: this.config, initial: !command.reload })
      }
      if (!input || !this.loaded) throw Error("请先重新读取配置")
      await request({ type: "checkSettings" })
      const next = structuredClone(this.config)
      let activate: string | undefined
      if (input.action === "search") {
        const { auth, key } = input
        if (auth !== "off" && !key) throw Error("请输入 Tavily API 密钥")
        next.search = auth === "off" ? { auth } : { auth, key }
        if (auth === "saved") created = next.search.keyRef = await this.encrypt(searchBinding, key)
      }
      if (input.action === "agent") next.agent = input.agent
      if (input.action === "use") {
        const p = next.profiles.find(item => item.id === input.id)
        if (input.id !== "@local" && (!p || (!p.key && p.auth !== "none"))) throw Error("请先配置供应商密钥")
        activate = next.defaultId = input.id
      }
      if (input.action === "remove") {
        next.profiles = next.profiles.filter(p => p.id !== input.id)
        if (next.defaultId === input.id) next.defaultId = "@local"
      }
      if (input.action === "save") {
        const p: PrivateProfile = { ...input.profile, base: endpoint(input.profile) }
        const old = next.profiles.find(item => item.id === p.id)
        if (input.editing !== !!old) throw Error(old ? "Provider ID 已存在，请更换" : "供应商已被删除")
        if (new Set(p.models).size !== p.models.length) throw Error("请删除重复的模型 ID")
        if (p.auth !== "none") {
          p.key = input.key || (old && binding(old) === binding(p) ? old.key : undefined)
          if (!p.key) throw Error("请为当前 API 地址输入密钥")
        }
        if (p.auth === "saved") created = p.keyRef = await this.encrypt(binding(p), p.key!)
        if (old) next.profiles[next.profiles.indexOf(old)] = p
        else next.profiles.push(p)
        activate = next.defaultId = p.id
      }
      // 供应商改地址后即使模型同名，旧网关的价格也未必适用。删除模型时同步清理失效价格。
      if ((input.action === "remove" || input.action === "save") && next.agent.prices) {
        next.agent.prices = next.agent.prices.filter(({ providerId, model }) => {
          if (providerId === "@local") return true
          const before = this.config.profiles.find(p => p.id === providerId)
          const after = next.profiles.find(p => p.id === providerId)
          return before && after?.models.includes(model) && binding(before) === binding(after)
        })
      }
      await this.write(next)
      created = undefined
      const previous = this.config
      this.config = next
      // 先替换配置文件，确认新版本落盘后再回收不再引用的旧凭据。
      const oldSearch = previous.search?.keyRef
      if (oldSearch && oldSearch !== next.search?.keyRef) await unlink(join(this.home, oldSearch + ".key")).catch(() => {})
      for (const old of previous.profiles) {
        if (old.keyRef && !next.profiles.some(p => p.keyRef === old.keyRef)) {
          await unlink(join(this.home, old.keyRef + ".key")).catch(() => {})
        }
      }
      return await request({ type: "configure", config: next, activate })
    } finally {
      if (created) await unlink(join(this.home, created + ".key")).catch(() => {})
      this.busy = false
    }
  }
}
