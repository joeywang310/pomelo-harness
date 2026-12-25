import { net, safeStorage, shell } from "electron"
import { existsSync } from "node:fs"
import { readFile, writeFile, rename, unlink } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { z } from "zod"
import { listModels } from "../src/catalog"
import { defaultAgent, agentPreset, endpoint, profile, type Config, type PrivateProfile } from "./providers"
import type { Input } from "./protocol"

const schema = z.strictObject({
  profiles: z.array(profile.extend({ keyRef: z.string().uuid().optional() })),
  defaultId: z.string(), agent: agentPreset
})
type Operation = Extract<Input, { type: "init" | "settings" }>
type Request = (input: Input) => Promise<string>

// 密钥和目标地址一起加密，手动修改 providers.json 的地址也不能把原密钥转发给其他服务。
function binding(p: Pick<PrivateProfile, "id" | "protocol" | "base">) {
  return JSON.stringify([p.id, p.protocol, p.base])
}

export class Settings {
  private config: Config = { profiles: [], defaultId: "@local", agent: defaultAgent }
  private file: string
  private loaded = false
  busy = false

  constructor(private home: string) { this.file = join(home, "providers.json") }

  private async load(): Promise<Config> {
    if (!existsSync(this.file)) return this.config
    const raw = await readFile(this.file, "utf8")
    const config: Config = schema.parse(JSON.parse(raw))
    const ids = new Set<string>()
    for (const p of config.profiles) {
      if (ids.has(p.id)) throw Error("供应商 ID 重复")
      ids.add(p.id)
      p.base = endpoint(p)
      if (p.auth === "session") {
        p.key = this.config.profiles.find(old => old.auth === "session" && binding(old) === binding(p))?.key
      }
      if (p.auth === "saved" && p.keyRef) {
        try {
          const encrypted = await readFile(join(this.home, p.keyRef + ".key"))
          const data = JSON.parse((await safeStorage.decryptStringAsync(encrypted)).result)
          if (data.binding === binding(p) && typeof data.key === "string") p.key = data.key
        } catch { /* 钥匙串不可用时只标记此项待配置，其他供应商仍可使用。 */ }
      }
    }
    return config
  }

  private async write(config: Config) {
    const profiles = config.profiles.map(({ key, ...publicFields }) => publicFields)
    const temp = this.file + "." + randomUUID()
    try {
      await writeFile(temp, JSON.stringify({ ...config, profiles }, null, 2) + "\n", { flag: "wx", mode: 0o600 })
      await rename(temp, this.file)
    } finally { await unlink(temp).catch(() => {}) }
  }

  /** 只允许主进程打开固定配置文件、解密或落盘。获取模型清单与保存表单共用地址及密钥检查。 */
  async handle(command: Operation, request: Request) {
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
        if (p.auth === "saved") {
          if (!await safeStorage.isAsyncEncryptionAvailable()) throw Error("系统加密不可用，请取消勾选记住密钥")
          const bytes = await safeStorage.encryptStringAsync(JSON.stringify({ binding: binding(p), key: p.key }))
          created = p.keyRef = randomUUID()
          await writeFile(join(this.home, created + ".key"), bytes, { flag: "wx", mode: 0o600 })
        }
        if (old) next.profiles[next.profiles.indexOf(old)] = p
        else next.profiles.push(p)
        activate = next.defaultId = p.id
      }
      await this.write(next)
      created = undefined
      const previous = this.config
      this.config = next
      // 先替换配置文件，确认新版本落盘后再回收不再引用的旧凭据。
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
