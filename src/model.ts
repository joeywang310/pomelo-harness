import { z } from "zod"
import { traceRequest, type ObserveHttp } from "./trace"

/**
 * 三种模型协议共用的内部消息格式，字段沿用 OpenAI Chat Completions 的命名。
 * 一次工具往返在 history 里会留下两类消息：
 *   assistant.tool_calls[i]  记录调用 ID、工具名和 JSON 参数
 *   tool.tool_call_id        用同一个 ID 关联执行结果
 * Claude 的内容块由 anthropic.ts 转成这里的结构，Session 无需判断模型厂商。
 */
const assistant = z.object({
  role: z.literal("assistant"),
  content: z.string().nullable().default(null),
  // DeepSeek 带工具的多轮请求需要原样回传此字段。它只留在 Session 内存中，不发给界面。
  reasoning_content: z.string().nullish(),
  tool_calls: z.array(z.object({
    id: z.string().min(1),
    type: z.literal("function"),
    function: z.object({ name: z.string(), arguments: z.string() })
  })).nullish()
})

export type Reply = z.infer<typeof assistant>
export type Message =
  | { role: "system" | "user"; content: string }
  | Reply
  | { role: "tool"; tool_call_id: string; content: string }

export interface Tool {
  description: string
  // 适配器把 input 转成 JSON Schema 发给模型。run 仍需在本地校验未经信任的参数。
  input: z.ZodObject
  run(args: unknown, signal: AbortSignal): Promise<string>
}

export type Model = (history: readonly Message[], signal: AbortSignal, observe?: ObserveHttp) => Promise<Reply>
// CLI 使用原生 fetch，桌面端传入 Electron 的 net.fetch 以遵循系统代理。
export type Http = (url: string, init: RequestInit) => Promise<Response>

/**
 * 三种模型协议共用传输层。只显示错误分类，避免把请求地址、密钥或网关原文存进聊天记录。
 * 无法确定服务端是否已处理请求时交给用户决定是否重试，避免重复计费。
 */
export async function postModel(url: string, headers: Record<string, string>, payload: object, signal: AbortSignal, http: Http = fetch, observe?: ObserveHttp) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)])
  const report = observe && traceRequest(observe, url, headers, payload)
  let response: Response | undefined
  let data: unknown
  try {
    response = await http(url, {
      method: "POST", redirect: "error", credentials: "omit", cache: "no-store", signal: deadline,
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(payload)
    })
    if (response.ok) {
      data = await response.json()
      return data
    }
  } catch (error) {
    signal.throwIfAborted()
    if (deadline.aborted) throw Error("模型请求超过 120 秒，请检查网络或稍后重试。")
    if (error instanceof SyntaxError) throw Error("模型返回的内容不是有效 JSON，请检查服务地址和接口协议。")
    const failure = error as { code?: string; cause?: { code?: string } }
    const code = failure.cause?.code ?? failure.code
    if (error instanceof Error && error.message.includes("ERR_NAME_NOT_RESOLVED")) throw Error("模型域名解析失败，请检查服务地址或系统代理。")
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
      throw Error("无法解析模型服务域名（" + code + "），请检查服务地址和当前网络的 DNS。")
    }
    if (code === "ECONNREFUSED") throw Error("模型服务拒绝连接，请检查服务是否启动以及端口是否正确。")
    throw Error("无法连接模型服务，请检查网络、服务地址和证书。")
  } finally { report?.(response, data, signal.aborted) }
  const status = response.status
  const hint = status === 401 || status === 403 ? "请检查密钥和模型访问权限。"
    : status === 429 ? "请检查额度或稍后重试。" : "请检查服务地址、模型和请求配置。"
  throw Error("模型服务 HTTP " + status + "。" + hint)
}

/** 创建模型调用函数时生成一次工具描述，之后每次调用只完成一轮 HTTP 请求。 */
export function chatModel(base: string, model: string, key: string, tools: Map<string, Tool>, http?: Http): Model {
  const definitions = Array.from(tools, ([name, tool]) => ({
    type: "function",
    function: { name, description: tool.description, parameters: z.toJSONSchema(tool.input) }
  }))

  const url = base.replace(/\/+$/, "") + "/chat/completions"
  const response = z.object({ choices: z.array(z.object({ finish_reason: z.string(), message: assistant })).min(1) })
  return async (messages, signal, observe) => {
    const headers: Record<string, string> = key ? { Authorization: "Bearer " + key } : {}
    const data = await postModel(url, headers, { model, messages, tools: definitions }, signal, http, observe)
    const parsed = response.safeParse(data)
    if (!parsed.success) throw Error("模型返回格式异常，请检查是否支持 OpenAI Chat Completions。")
    const { finish_reason, message: reply } = parsed.data.choices[0]
    const calls = reply.tool_calls ?? []
    // 结束原因要和内容一致。截断的参数不能执行，重复的 ID 也会让工具结果无法配对。
    if (finish_reason !== (calls.length ? "tool_calls" : "stop") ||
        (!calls.length && !reply.content?.trim()) ||
        new Set(calls.map(c => c.id)).size !== calls.length) {
      throw Error("Incomplete or invalid model response: " + finish_reason)
    }
    return reply
  }
}
