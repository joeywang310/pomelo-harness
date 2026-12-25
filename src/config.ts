import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { anthropicModel } from "./anthropic"
import { listModels } from "./catalog"
import { chatModel, type Http, type Tool } from "./model"

export function claudeConfig(settings: { env?: Record<string, string>; model?: string }) {
  const env = settings.env ?? {}
  // 优先使用具体模型 ID。顶层若写的是 opus，则尝试读取 ANTHROPIC_DEFAULT_OPUS_MODEL。
  const alias = settings.model ?? ""
  const selected = env.ANTHROPIC_MODEL || env["ANTHROPIC_DEFAULT_" + alias.toUpperCase() + "_MODEL"] || alias
  // 这里只发送模型名，当前请求没有启用 Claude 客户端的扩展上下文选项。
  const model = selected.replace(/\[1m\]$/i, "")
  const base = env.ANTHROPIC_BASE_URL
  const auth: Record<string, string> = {}
  if (env.ANTHROPIC_AUTH_TOKEN) auth.Authorization = "Bearer " + env.ANTHROPIC_AUTH_TOKEN
  else if (env.ANTHROPIC_API_KEY) auth["x-api-key"] = env.ANTHROPIC_API_KEY
  if (!base || !model || !Object.keys(auth).length) throw Error("Claude 配置缺少地址、模型或密钥")
  return { base, model, auth }
}

const deepseek = "https://api.deepseek.com"

/** 一个模型来源对应一份配置。密钥只被 create 闭包持有，界面只接收名称和模型列表。 */
export async function provider(temporaryKey?: string, http?: Http) {
  const { OPENAI_BASE_URL, OPENAI_API_KEY, OPENAI_MODEL, POMELO_PROVIDER } = process.env
  const { DEEPSEEK_API_KEY, DEEPSEEK_MODEL } = process.env
  if (temporaryKey || POMELO_PROVIDER === "deepseek" || (!POMELO_PROVIDER && DEEPSEEK_API_KEY)) {
    const key = (temporaryKey || DEEPSEEK_API_KEY)?.trim()
    if (!key) throw Error("请设置 DEEPSEEK_API_KEY")
    // 官方密钥只发送到官方地址。即使同时设置了 OpenAI 兼容网关，也不能复用它的地址。
    let choices = ["deepseek-flash", "deepseek-v4-pro"]
    if (temporaryKey) {
      const available = new Set(await listModels({ protocol: "openai", base: deepseek }, key, http))
      choices = choices.filter(id => available.has(id))
      if (!choices.length) throw Error("当前账号没有可用的 DeepSeek 模型。")
    } else {
      if (DEEPSEEK_MODEL && !choices.includes(DEEPSEEK_MODEL)) throw Error("请检查 DEEPSEEK_MODEL")
      if (DEEPSEEK_MODEL === choices[1]) choices.reverse()
    }
    return {
      name: "DeepSeek", choices,
      create: (model: string, tools: Map<string, Tool>) => chatModel(deepseek, model, key, tools, http)
    }
  }
  if (POMELO_PROVIDER === "openai" || (!POMELO_PROVIDER && OPENAI_API_KEY && OPENAI_MODEL)) {
    if (!OPENAI_API_KEY || !OPENAI_MODEL) throw Error("请设置 OPENAI_API_KEY 和 OPENAI_MODEL")
    return {
      name: "OpenAI", choices: [OPENAI_MODEL],
      create: (model: string, tools: Map<string, Tool>) =>
        chatModel(OPENAI_BASE_URL || "https://api.openai.com/v1", model, OPENAI_API_KEY, tools, http)
    }
  }
  if (POMELO_PROVIDER && POMELO_PROVIDER !== "claude") throw Error("POMELO_PROVIDER 支持 deepseek、claude 或 openai")
  const raw = await readFile(join(homedir(), ".claude", "settings.json"), "utf8")
  let settings: { env?: Record<string, string>; model?: string }
  try { settings = JSON.parse(raw) } catch { throw Error("Claude settings.json 格式错误") }
  const { base, model, auth } = claudeConfig(settings)
  const aliases = Object.entries(settings.env ?? {}).filter(([key, value]) =>
    /^ANTHROPIC_DEFAULT_[A-Z]+_MODEL$/.test(key) && typeof value === "string" && value)
  return {
    name: "Claude", choices: [...new Set([model, ...aliases.map(([, id]) => id.replace(/\[1m\]$/i, ""))])],
    create: (id: string, tools: Map<string, Tool>) => anthropicModel(base, id, auth, tools, http)
  }
}

export type Provider = Awaited<ReturnType<typeof provider>>

export async function connect(tools: Map<string, Tool>, selected?: string, source?: Provider) {
  const { name, choices, create } = source ?? await provider()
  const id = selected || choices[0]
  if (!choices.includes(id)) throw Error("当前配置中找不到这个模型，请刷新配置后重新选择")
  return { label: name + " · " + id, model: create(id, tools) }
}
