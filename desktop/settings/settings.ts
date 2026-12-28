import { catalog } from "../../src/extensions/catalog"
import { parseServer } from "../../src/extensions/config"
import { inspectSkill } from "../../src/extensions/skills"
import { defaults, storedExtensions } from "../../src/extensions/settings"
import { probeTools } from "./probe"
import { ccProfiles, ccSource } from "./cc"
import { dialog, net, shell } from "electron"
import { existsSync } from "node:fs"
import { readFile, writeFile, rename, unlink } from "node:fs/promises"
import { randomBytes, randomUUID, subtle } from "node:crypto"
import { join } from "node:path"
import { z } from "zod"
import { customProvider, listModels } from "../../src/providers/catalog"
import { defaultAgent, storedAgent, endpoint, profile, searchProfile, type Config, type PrivateProfile } from "./providers"
import type { Input } from "../protocol"

const schema = z.strictObject({
  extensions: storedExtensions.optional(),
  search: searchProfile.optional(),
  profiles: z.array(profile.extend({ linked: z.boolean().optional(), keyRef: z.string().uuid().optional() })),
  defaultId: z.string(), agent: storedAgent
})
type Operation = Extract<Input, { type: "init" | "settings" }>
type Request = (input: Input) => Promise<string>

// 将目标作为 AES-GCM 附加认证数据，单改 providers.json 的地址不能转发原密钥。
function binding(p: Pick<PrivateProfile, "id" | "protocol" | "base">) {
  return JSON.stringify([p.id, p.protocol, p.base])
}

const searchBinding = "Tavily · https://api.tavily.com/search"
const mcpBinding = (id:string,name:string) => JSON.stringify(["mcp",id,name])
const keyHeader = Buffer.from("pomelo-v1:")
const ivLength = 12

export class Settings {
  private config: Config = { profiles: [], defaultId: "@local", agent: defaultAgent }
  private file: string
  private loaded = false
  private initializing?: Promise<string>
  busy = false

  constructor(private home: string) { this.file = join(home, "providers.json") }

  // 仅在用户选择记住密钥时创建。能读取整个用户数据目录的进程也能解密。
  private async localKey(usage: "encrypt" | "decrypt") {
    const path = join(this.home, "credentials.bin")
    if (usage === "encrypt" && !existsSync(path)) {
      await writeFile(path, randomBytes(32), { flag: "wx", mode: 0o600 })
    }
    return subtle.importKey("raw", await readFile(path), "AES-GCM", false, [usage])
  }

  private async decrypt(ref: string, expected: string) {
    try {
      const bytes = await readFile(join(this.home, ref + ".key"))
      // 旧格式需要系统授权，保留配置并等待用户重新输入。
      if (!bytes.subarray(0, keyHeader.length).equals(keyHeader)) return
      const end = keyHeader.length + ivLength
      const iv = bytes.subarray(keyHeader.length, end)
      const plain = await subtle.decrypt({ name: "AES-GCM", iv, additionalData: Buffer.from(expected) },
        await this.localKey("decrypt"), bytes.subarray(end))
      return Buffer.from(plain).toString("utf8")
    } catch { /* 文件缺失、损坏或目标不匹配时只标记此项待配置。 */ }
  }

  private async encrypt(binding: string, key: string) {
    const iv = randomBytes(ivLength)
    const encrypted = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: Buffer.from(binding) },
      await this.localKey("encrypt"), Buffer.from(key))
    const bytes = Buffer.concat([keyHeader, iv, Buffer.from(encrypted)])
    const ref = randomUUID()
    await writeFile(join(this.home, ref + ".key"), bytes, { flag: "wx", mode: 0o600 })
    return ref
  }

  private async load(): Promise<Config> {
    if (!existsSync(this.file)) return this.config
    const raw = await readFile(this.file, "utf8")
    const config: Config = schema.parse(JSON.parse(raw))
    for (const item of config.extensions?.local ?? []) {
      if (item.kind==="mcp" && item.keyRef) item.json = await this.decrypt(item.keyRef,mcpBinding(item.id,item.name))
    }
    const search = config.search
    if (search?.auth === "saved" && search.keyRef) search.key = await this.decrypt(search.keyRef, searchBinding)
    if (search?.auth === "session" && this.config.search?.auth === "session") search.key = this.config.search.key
    const ids = new Set<string>()
    for (const p of config.profiles) {
      if (ids.has(p.id)) throw Error("供应商 ID 重复")
      ids.add(p.id)
      p.base = endpoint(p)
      if (p.linked) {
        try { Object.assign(p, ccSource(p.id).card) } catch { /* 保留失效关联供用户删除 */ }
        continue
      }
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
    const extensions = config.extensions && storedExtensions.parse({ ...config.extensions,
      local:config.extensions.local.map(item=>item.kind==="mcp" ? { id:item.id, name:item.name, kind:item.kind, keyRef:item.keyRef } : item) })
    const temp = this.file + "." + randomUUID()
    try {
      await writeFile(temp, JSON.stringify({ ...config, profiles, search, extensions }, null, 2) + "\n", { flag: "wx", mode: 0o600 })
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
    if (input?.action === "extensionList") return JSON.stringify((await catalog(this.config.extensions)).view)
    if (input?.action === "extensionFolder") {
      const result = await dialog.showOpenDialog({ title:"选择包含 SKILL.md 的目录", properties:["openDirectory"] })
      return result.canceled ? "" : result.filePaths[0]
    }
    if (input?.action === "extensionTest") {
      const snapshot = await catalog(this.config.extensions)
      const server = [...snapshot.servers.values()].find(s=>s.card.id===input.id && s.card.revision===input.revision)
      if (!server) throw Error("服务已变化或停用，请刷新后再试")
      const { card,config } = server
      const result = await dialog.showMessageBox({
        message:"测试 MCP 服务「" + card.name + "」？",
        detail:(card.source==="cc" ? "CC Switch" : "Pomelo") + " · " + card.target + "\n" +
          (config.type==="stdio" ? "按配置启动本机进程（无沙箱，部分参数隐藏），请确认来源可信。" : "将向此服务发起网络请求。") +
          "仅查询工具清单，测试结束后断开。",
        buttons:["测试连接","取消"], defaultId:1, cancelId:1
      })
      if (result.response!==0) return ""
      return request({ type:"probeMcp", id:input.id, revision:input.revision })
    }
    if (input?.action === "ccList") return JSON.stringify(ccProfiles().map(item => item.card))
    if (input?.action === "ccTest") {
      const { card, key, bearer } = ccSource(input.id)
      return testModel({ ...card, key, bearer, stream: input.stream }, card.models[0], input.tools)
    }
    if (input?.action === "list" || input?.action === "test") {
      const base = endpoint(input.connection)
      const previous = this.config.profiles.find(p => p.id === input.connection.id)
      const reuse = input.editing && previous && binding(previous) === binding({ ...input.connection, base })
      const key = input.anonymous ? "" : input.key || (reuse && previous?.key)
      if (!key && !input.anonymous) throw Error("请先输入 API 密钥")
      if (input.action === "test") {
        return testModel({ ...input.connection, base, models: [input.model], key: key || "" }, input.model, input.tools)
      }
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
      if (input.action.startsWith("extension")) {
        const ext = next.extensions ??= { ...defaults, disabled:[], local:[] }
        if (input.action==="extensionFollow") Object.assign(ext,input.options)
        if (input.action==="extensionEnable") {
          const snapshot = await catalog(ext)
          if (!snapshot.view.cards.some(c=>c.id===input.id)) throw Error("扩展已变化，请刷新")
          ext.disabled = ext.disabled.filter(id=>id!==input.id)
          if (!input.enabled) ext.disabled.push(input.id)
        }
        if (input.action==="extensionRemove") {
          ext.local = ext.local.filter(item=>item.id!==input.id)
          ext.disabled = ext.disabled.filter(id=>id!==input.id)
        }
        if (input.action==="extensionMcp" || input.action==="extensionSkill") {
          const id = input.id ?? randomUUID()
          const index = ext.local.findIndex(item=>item.id===id)
          const kind = input.action==="extensionMcp" ? "mcp" : "skill"
          if (input.id && ext.local[index]?.kind!==kind) throw Error("扩展已变化，请刷新")
          if (index<0 && ext.local.length>=500) throw Error("最多添加 500 个本地扩展")
          const position = index<0 ? ext.local.length : index
          if (input.action==="extensionMcp") {
            parseServer(input.json)
            if (ext.local.some(e=>e.kind==="mcp" && e.id!==id && e.name===input.name)) throw Error("此本地服务名称已存在")
            created = await this.encrypt(mcpBinding(id,input.name),input.json)
            ext.local[position] = { id, kind:"mcp", name:input.name, json:input.json, keyRef:created }
          } else {
            const skill = await inspectSkill(input.directory).catch(()=>{ throw Error("请检查目录、SKILL.md 及元数据格式，不能使用文件链接") })
            if (ext.local.some(e=>e.kind==="skill" && e.id!==id && e.directory===skill.root)) throw Error("此目录已添加")
            ext.local[position] = { id, kind:"skill", directory:skill.root }
          }
        }
      }
      if (input.action === "ccLink") {
        for (const id of new Set(input.ids)) {
          const { card } = ccSource(id)
          const old = next.profiles.find(p => p.id === id)
          if (old && !old.linked) throw Error("供应商 ID 冲突")
          const linked = { ...card, linked: true, stream: input.stream }
          if (old) Object.assign(old, linked)
          else next.profiles.push(linked)
        }
      }
      if (input.action === "search") {
        const { auth, key } = input
        if (auth !== "off" && !key) throw Error("请输入 Tavily API 密钥")
        next.search = auth === "off" ? { auth } : { auth, key }
        if (auth === "saved") created = next.search.keyRef = await this.encrypt(searchBinding, key)
      }
      if (input.action === "agent") next.agent = input.agent
      if (input.action === "use") {
        const p = next.profiles.find(item => item.id === input.id)
        if (input.id !== "@local" && (!p || (!p.linked && !p.key && p.auth !== "none"))) throw Error("请先配置供应商密钥")
        if (p?.linked) ccSource(p.id)
        activate = next.defaultId = input.id
      }
      if (input.action === "remove") {
        next.profiles = next.profiles.filter(p => p.id !== input.id)
        if (next.defaultId === input.id) next.defaultId = "@local"
      }
      if (input.action === "save") {
        const p: PrivateProfile = { ...input.profile, base: endpoint(input.profile) }
        const old = next.profiles.find(item => item.id === p.id)
        if (old?.linked) throw Error("请在 CC Switch 中编辑关联配置")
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
      for (const item of previous.extensions?.local ?? []) {
        if (item.kind==="mcp" && item.keyRef && !next.extensions?.local.some(e=>e.kind==="mcp" && e.keyRef===item.keyRef)) {
          await unlink(join(this.home,item.keyRef+".key")).catch(()=>{})
        }
      }
      const oldSearch = previous.search?.keyRef
      if (oldSearch && oldSearch !== next.search?.keyRef) await unlink(join(this.home, oldSearch + ".key")).catch(() => {})
      for (const old of previous.profiles) {
        if (old.keyRef && !next.profiles.some(p => p.keyRef === old.keyRef)) {
          await unlink(join(this.home, old.keyRef + ".key")).catch(() => {})
        }
      }
      if (input.action.startsWith("extension")) return await request({ type:"configureExtensions", extensions:next.extensions })
      return await request({ type: "configure", config: next, activate })
    } finally {
      if (created) await unlink(join(this.home, created + ".key")).catch(() => {})
      this.busy = false
    }
  }
}


async function testModel(config: Parameters<typeof customProvider>[0], id: string, tools = false) {
  let sse = false
  const source = customProvider(config, async (url, init) => {
    const response = await net.fetch(url, init)
    sse = !!response.headers.get("content-type")?.includes("text/event-stream")
    return response
  })
  const model = source.create(id, new Map())
  const signal = AbortSignal.timeout(30_000)
  const start = performance.now()
  try {
    if (tools) {
      await probeTools(map => source.create(id,map), signal, config.stream !== false)
      return "工具调用通过 · " + Math.round(performance.now() - start) + " ms"
    }
    const reply = await model([{ role: "user", content: "Reply only OK." }], signal, undefined, undefined, config.stream === false ? undefined : () => {})
    if (!reply.content?.trim() || reply.tool_calls?.length) throw Error("模型未返回有效文本")
    return (sse ? "流式" : "普通") + " · " + Math.round(performance.now() - start) + " ms"
  } catch (error) {
    if (signal.aborted) throw Error("测试超过 30 秒，请检查网络或稍后重试")
    if (error instanceof Error && /^(模型|无法|连接|Responses )/.test(error.message)) throw error
    throw Error("模型未返回完整回复，请检查协议和模型 ID")
  }
}
