import { responsesModel } from "./responses"
import { anthropicModel } from "./anthropic"
import { chatModel, type Http, type Tool } from "./model"
import { geminiModel } from "./gemini"
import type { Provider } from "./config"

interface Endpoint {
  protocol: "openai" | "responses" | "anthropic" | "gemini"
  base: string
}
interface ModelPage {
  data?: { id: string }[]
  models?: { name: string; supportedGenerationMethods?: string[] }[]
  nextPageToken?: string
  has_more?: boolean
  last_id?: string
}

// 部分中转站只提供推理接口，获取失败时仍允许用户手动填写模型 ID。
export async function listModels({ protocol, base }: Endpoint, key: string, http: Http = fetch) {
  const headers: Record<string, string> = {}
  if (protocol === "anthropic") {
    headers["anthropic-version"] = "2023-06-01"
    if (key) headers["x-api-key"] = key
    if (!base.endsWith("/v1")) base += "/v1"
  } else if (protocol === "gemini") {
    if (key) headers["x-goog-api-key"] = key
  } else if (key) headers.Authorization = "Bearer " + key

  const url = new URL(base + "/models")
  const models = new Set<string>()
  const signal = AbortSignal.timeout(20_000)
  for (let page = 0; page < 10 && models.size < 500; page++) {
    const response = await http(url.href, { headers, signal, redirect: "error", credentials: "omit", cache: "no-store" }).catch(() => {
      throw Error(signal.aborted ? "获取模型超时，请重试或手动添加" : "连接失败，请检查 API 地址、网络和证书")
    })
    if (!response.ok) {
      const denied = [401, 403].includes(response.status)
      throw Error("HTTP " + response.status + (denied ? "，请检查密钥和账号权限" : "，可检查地址或手动添加模型"))
    }
    const data = await response.json().catch(() => null) as ModelPage | null
    let ids: string[]
    if (protocol === "gemini" && Array.isArray(data?.models)) {
      ids = data.models.filter(m => !m?.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent"))
        .map(m => m?.name?.replace(/^models\//, ""))
    } else if (Array.isArray(data?.data)) ids = data.data.map(m => m?.id)
    else throw Error("服务未返回模型清单，请确认协议或手动添加模型")
    for (const id of ids) {
      if (typeof id === "string" && /^[^\s\x00-\x1f\x7f]{1,200}$/.test(id) && (!key || !id.includes(key))) models.add(id)
    }
    // 仅接受游标，不能跟随供应商返回的任意下一页地址并向其发送密钥。
    if (protocol === "gemini" && data.nextPageToken) url.searchParams.set("pageToken", data.nextPageToken)
    else if (data.has_more && data.last_id) url.searchParams.set(protocol === "anthropic" ? "after_id" : "after", data.last_id)
    else break
  }
  if (!models.size) throw Error("没有可用模型，可以手动添加")
  return [...models].slice(0, 500)
}

/** 按供应商创建模型，ID 相同的模型允许出现在不同供应商中。凭据只交给对应协议。 */
export function customProvider(config: Endpoint & { name: string; models: string[]; key?: string; bearer?: boolean; stream?: boolean }, http?: Http): Provider {
  const { protocol, name, base, models, key = "" } = config
  return {
    name, choices: models,
    create(model: string, tools: Map<string, Tool>) {
      const run = build(model, tools)
      return (history, signal, observe, meter, delta) =>
        run(history, signal, observe, meter, config.stream === false ? undefined : delta)
    }
  }
  function build(model: string, tools: Map<string, Tool>) {
      if (protocol === "gemini") return geminiModel(base, model, key, tools, http)
      if (protocol === "anthropic") return anthropicModel(base, model, key ? config.bearer ? { Authorization: "Bearer " + key } : { "x-api-key": key } : {}, tools, http)
      if (protocol === "responses") return responsesModel(base, model, key, tools, http)
      return chatModel(base, model, key, tools, http)
  }
}
