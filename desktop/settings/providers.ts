import { extensionName, followSettings, type ExtensionConfig } from "../../src/extensions/settings"
import { projectSettings } from "../../src/tools/project/config"
import { z } from "zod"
import { limitsSchema } from "../../src/runtime/budget/meter"
import { priceSchema } from "../../src/runtime/budget/usage"

// 预设和手动接入使用同一份表单。预设的地址在主进程再次校验，不能把官方密钥转向别处。
export const presets = [
  { id: "deepseek", name: "DeepSeek API", protocol: "openai", base: "https://api.deepseek.com",
    models: ["deepseek-flash", "deepseek-v4-pro"] },
  { id: "openai", name: "OpenAI", protocol: "openai", base: "https://api.openai.com/v1", models: [] },
  { id: "anthropic", name: "Anthropic", protocol: "anthropic", base: "https://api.anthropic.com/v1", models: [] },
  { id: "gemini", name: "Google Gemini", protocol: "gemini", base: "https://generativelanguage.googleapis.com/v1beta", models: [] }
] as const

export const protocols = {
  openai: "OpenAI Chat Completions", responses: "OpenAI Responses", anthropic: "Anthropic Messages", gemini: "Gemini GenerateContent"
}
const providerId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)
const modelId = z.string().trim().min(1).max(200).regex(/^[^\s\x00-\x1f\x7f]+$/)
export const permission = z.enum(["read", "ask", "full"])
// 新字段全部可选，旧版 providers.json 可以直接读取。单价按供应商和模型组合匹配。
export const agentPreset = z.strictObject({
  mode: permission,
  concurrency: z.int().min(1).max(16).optional(),
  retryTransient: z.boolean().optional(),
  javaProjects: z.array(projectSettings).max(128).optional(),
  limits: limitsSchema.optional(),
  prices: z.array(z.strictObject({
    providerId: z.union([providerId, z.literal("@local")]), model: modelId, price: priceSchema
  })).max(1000).optional()
})
export const searchProfile = z.strictObject({
  auth: z.enum(["session", "saved", "off"]), keyRef: z.string().uuid().optional()
})
// 只在载入旧文件时接受已移除的配置。保存时不再带回，新的设置请求仍严格校验。
export const storedAgent = agentPreset.extend({
  maxSteps: z.unknown().optional(), continuous: z.unknown().optional(), review: z.unknown().optional()
}).transform(({maxSteps,continuous,review,...agent})=>agent)
export const defaultAgent = { mode: "ask" } as const

const connection = z.strictObject({
  id: providerId, name: z.string().trim().min(1).max(64), protocol: z.enum(["openai", "responses", "anthropic", "gemini"]),
  stream: z.boolean().optional(), base: z.string().trim().min(1).max(2048), preset: z.boolean()
})
export const profile = connection.extend({
  models: z.array(modelId).min(1).max(500), auth: z.enum(["saved", "session", "none"])
})
export type Profile = z.infer<typeof profile>
export type Preset = z.infer<typeof agentPreset>
export type ProviderCard = Profile & { ready: boolean; linked?: boolean; local?: boolean }
export type PrivateProfile = Profile & { linked?: boolean; key?: string; keyRef?: string }

// 任何一次编辑都携带原 ID。新建时不能无意覆盖同名配置，编辑时不能借另一个 ID 读取密钥。
const credential = { editing: z.boolean(), key: z.string().trim().max(4096).regex(/^[^\r\n\x00]*$/) }
export const settingsCommand = z.discriminatedUnion("action", [
  z.strictObject({ action:z.literal("extensionList") }),
  z.strictObject({ action:z.literal("extensionFolder") }),
  z.strictObject({ action:z.literal("extensionTest"), id:z.string().max(160), revision:z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ action:z.literal("extensionFollow"), options:followSettings }),
  z.strictObject({ action:z.literal("extensionEnable"), id:z.string().max(160), enabled:z.boolean() }),
  z.strictObject({ action:z.literal("extensionRemove"), id:z.uuid() }),
  z.strictObject({ action:z.literal("extensionMcp"), id:z.uuid().optional(), name:extensionName, json:z.string().max(100000) }),
  z.strictObject({ action:z.literal("extensionSkill"), id:z.uuid().optional(), directory:z.string().min(1).max(4096) }),
  z.strictObject({ action: z.literal("ccList") }),
  z.strictObject({ action: z.literal("ccTest"), tools:z.boolean().optional(), id: providerId, stream: z.boolean() }),
  z.strictObject({ action: z.literal("ccLink"), ids: z.array(providerId).min(1).max(100), stream: z.boolean() }),
  z.strictObject({ action: z.literal("open") }),
  z.strictObject({ action: z.literal("test"), tools:z.boolean().optional(), connection, model: modelId, anonymous: z.boolean(), ...credential }),
  z.strictObject({ action: z.literal("list"), connection, anonymous: z.boolean(), ...credential }),
  z.strictObject({ action: z.literal("save"), profile, ...credential }),
  z.strictObject({ action: z.literal("remove"), id: providerId }),
  z.strictObject({ action: z.literal("use"), id: z.union([providerId, z.literal("@local")]) }),
  z.strictObject({ action: z.literal("search"), auth: searchProfile.shape.auth, key: credential.key }),
  z.strictObject({ action: z.literal("agent"), agent: agentPreset })
])
export type SettingsCommand = z.infer<typeof settingsCommand>
export type Config = {
  extensions?:ExtensionConfig
  search?: z.infer<typeof searchProfile> & { key?: string }
  profiles: PrivateProfile[]
  defaultId: string
  agent: Preset
}

// 列模型和发消息都从同一个规范化的根地址开始。仅本机调试可用明文 HTTP。
export function endpoint(input: z.infer<typeof connection>) {
  let url: URL
  try { url = new URL(input.base) } catch { throw Error("请输入完整的 API 地址") }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw Error("请使用 HTTPS，本机服务可用 HTTP")
  if (url.username || url.password || url.search || url.hash || /[?#]/.test(input.base)) {
    throw Error("API 地址不能包含账号、密码、查询参数或片段")
  }
  let base = url.href.replace(/\/+$/, "")
  if (input.protocol === "openai") base = base.replace(/\/chat\/completions$/, "")
  if (input.protocol === "anthropic") base = base.replace(/\/messages$/, "")
  if (input.protocol === "responses") {
    base = base.replace(/\/responses$/, "")
    if (base === url.origin) base += "/v1"
  }
  if (input.preset) {
    const preset = presets.find(p => p.id === input.id)
    if (!preset || preset.base !== base || preset.protocol !== input.protocol) throw Error("预设地址和协议必须使用官方配置")
  }
  return base
}
