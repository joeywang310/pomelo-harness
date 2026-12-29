import { TransientResponse, retrySeconds } from "./transient"
import { ContextOverflow, OutputLimit, rejectedContext } from "../runtime/context/overflow"
import { readStream, StreamError, type Delta, type Protocol } from "./stream"
import { outputCap, type Meter } from "../runtime/budget/meter"
import { z } from "zod"
import { traceRequest, type ObserveHttp } from "./trace"

/**
 * 四种模型协议共用的内部消息格式，字段沿用 OpenAI Chat Completions 的命名。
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

export type ToolCall = NonNullable<Reply["tool_calls"]>[number]
export type Lane = "read" | "search" | "network" | "exclusive"

// 后台命令启动后可能晚于工具返回才退出。完成度检查只持有状态引用，不保留日志或进程句柄。
export type CommandState = Readonly<{
  command:string; status:string; verification?:boolean; id?:string
  missingRunner?:boolean; lookupMiss?:boolean; failedTests?:boolean
  build?:import("../runtime/evidence").Observation
}>
export type TrackCommand = (state: CommandState) => void

// 仅供本地去重使用。每次读取单独记录版本，避免并行调用互相覆盖。
export type TrackRead = (identity: string) => void

export interface Tool {
  // 未声明的工具一律独占。路径等动态参数只能收紧权限，实际授权仍由工具自己执行。
  lane?: Lane | ((args: unknown) => Lane)
  description: string
  // 适配器把 input 转成 JSON Schema 发给模型。run 仍需在本地校验未经信任的参数。
  input: z.ZodObject
  run(args: unknown, signal: AbortSignal, track?: TrackCommand, read?: TrackRead, context?: import("../runtime/evidence").ToolContext): Promise<string>
}

export type Model = (history: readonly Message[], signal: AbortSignal, observe?: ObserveHttp, meter?: Meter, delta?: Delta) => Promise<Reply>
// CLI 使用原生 fetch，桌面端传入 Electron 的 net.fetch 以遵循系统代理。
export type Http = (url: string, init: RequestInit) => Promise<Response>

// 只显示合法的秒数或 HTTP 日期换算后的等待时间，避免把网关返回的原文带到界面。
function retryHint(header: string | null) {
  if (!header) return ""
  const seconds = retrySeconds(header)
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 7 * 86400) return ""
  const minutes = Math.ceil(seconds / 60)
  const wait = seconds < 60 ? seconds + " 秒"
    : minutes < 60 ? minutes + " 分钟"
    : Math.floor(minutes / 60) + " 小时" + (minutes % 60 ? " " + minutes % 60 + " 分钟" : "")
  return "服务建议等待 " + wait + "后再试。"
}

/**
 * 四种模型协议共用传输层。只显示错误分类，避免把请求地址、密钥或网关原文存进聊天记录。
 * 无法确定服务端是否已处理请求时交给用户决定是否重试，避免重复计费。
 */
export async function postModel(url: string, headers: Record<string, string>, payload: object, signal: AbortSignal, http: Http = fetch, observe?: ObserveHttp,
  meter?: Meter, protocol: Protocol = "openai", delta?: Delta) {
  if (delta) {
    if (protocol === "gemini") url = url.replace(/:generateContent$/, ":streamGenerateContent?alt=sse")
    else payload = { ...payload, stream: true, ...(protocol === "openai" && { stream_options: { include_usage: true } }) }
  }
  const available = await meter?.prepare(payload, signal)
  signal.throwIfAborted()
  if (available !== undefined) {
    // 额度过大时不主动抬高模型自身上限，避免兼容网关拒绝过大的 max_tokens。
    const cap = Math.min(available, meter?.maxOutput ?? outputCap)
    if (protocol === "gemini") payload = { ...payload, generationConfig: { maxOutputTokens: cap } }
    else if (protocol === "responses") payload = { ...payload, max_output_tokens: cap }
    else if (protocol === "openai" && new URL(url).hostname === "api.openai.com") {
      payload = { ...payload, max_completion_tokens: cap }
    } else payload = { ...payload, max_tokens: cap }
  }
  // 长推理的非流式请求可能要等到最后才有正文。给单次请求留出 5 分钟，
  // 流式请求额外检查连续 120 秒无数据。用户停止、任务预算始终优先，不自动重发。
  const idle = new AbortController()
  const deadline = AbortSignal.any([signal, idle.signal, AbortSignal.timeout(300_000)])
  const timer = delta ? setTimeout(()=>idle.abort(),120_000) : undefined
  const report = observe && traceRequest(observe, url, headers, payload)
  let response: Response | undefined
  let data: unknown
  let usage: ReturnType<Meter["record"]> = undefined
  let headersMs: number | undefined
  const start = performance.now()
  let requestMs: number | undefined
  try {
    response = await http(url, {
      method: "POST", redirect: "error", credentials: "omit", cache: "no-store", signal: deadline,
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(payload)
    })
    headersMs = Math.round(performance.now() - start)
    if (response.ok) {
      data = response.headers.get("content-type")?.includes("text/event-stream")
        ? await readStream(response, protocol, delta, ()=>timer?.refresh()) : await response.json()
      requestMs = Math.round(performance.now() - start)
      usage = meter?.record(data)
      return data
    }
  } catch (error) {
    signal.throwIfAborted()
    if (idle.signal.aborted) throw Error("模型连续 120 秒没有返回流式数据，请检查网络或稍后重试。")
    if (deadline.aborted) throw Error("模型请求超过 300 秒，请检查网络或稍后重试。")
    if (error instanceof StreamError) throw error
    if (error instanceof SyntaxError) throw Error("模型返回的内容不是有效 JSON，请检查服务地址和接口协议。")
    const failure = error as { code?: string; cause?: { code?: string } }
    const code = failure.cause?.code ?? failure.code
    if (error instanceof Error && error.message.includes("ERR_NAME_NOT_RESOLVED")) throw Error("模型域名解析失败，请检查服务地址或系统代理。")
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
      throw Error("无法解析模型服务域名（" + code + "），请检查服务地址和当前网络的 DNS。")
    }
    if (code === "ECONNREFUSED") throw Error("模型服务拒绝连接，请检查服务是否启动以及端口是否正确。")
    throw Error("无法连接模型服务，请检查网络、服务地址和证书。")
  } finally {
    clearTimeout(timer)
    report?.(response, data, signal.aborted, usage, headersMs, requestMs ?? Math.round(performance.now() - start))
  }
  const status = response.status
  // 只映射已知错误，网关原文可能回显请求或凭据。
  if ([400,403,413,422,429].includes(status)) {
    const body = await response.json().catch(() => null)
    signal.throwIfAborted()
    const { code, message } = body?.error ?? {}
    if (status === 429) {
      if (code === "free_token_daily_limit_reached") {
        throw Error("模型服务 HTTP 429。当前免费密钥已达每日限额。" +
          (retryHint(response.headers.get("retry-after")) || "请在额度重置后再试。"))
      }
      if (code === "key_concurrency_limit_exceeded") {
        throw new TransientResponse("模型服务 HTTP 429。当前密钥的并发请求已达上限，请等待其他请求结束后再试。",status,response.headers.get("retry-after"))
      }
      if (code === "insufficient_quota") throw Error("模型服务 HTTP 429。当前额度不足，请检查服务商账户的可用额度。")
      const hint = "模型服务 HTTP 429。请检查额度或稍后重试。"
      if (code === "rate_limit_exceeded" || (!code && response.headers.has("retry-after"))) {
        throw new TransientResponse(hint,status,response.headers.get("retry-after"))
      }
      throw Error(hint)
    }
    if (status === 403 && code === "free_token_model_not_free") {
      throw Error("模型服务 HTTP 403。当前免费密钥不支持该模型，请点击「获取可用模型」重新选择。")
    }
    if (rejectedContext(status, code, message)) throw new ContextOverflow()
    if (typeof message === "string") {
      if (message.includes("仅支持") && message.includes("客户端")) {
        throw Error("模型服务 HTTP " + status + "。该服务仅允许指定客户端，当前不支持 Pomelo。")
      }
      if (protocol === "openai" && message.includes("/v1/responses")) {
        throw Error("模型服务 HTTP " + status + "。请将 API 协议切换为 OpenAI Responses。")
      }
    }
  }
  const hint = status === 401 || status === 403 ? "请检查密钥和模型访问权限。" : "请检查服务地址、模型和请求配置。"
  if ((status === 502 || status === 503) && response.headers.has("retry-after")) {
    throw new TransientResponse("模型服务 HTTP " + status + "。服务暂时不可用。",status,response.headers.get("retry-after"))
  }
  throw Error("模型服务 HTTP " + status + "。" + hint)
}

// 已收到完整响应，但没有可交付文本，或网关把工具批次标为 stop。整批丢弃，不能推测执行。
export class InvalidStop extends Error {
  constructor() { super("模型以 stop 结束，但没有有效回答或工具结束标记不一致，未执行该批操作。") }
}

/** 创建模型调用函数时生成一次工具描述，之后每次调用只完成一轮 HTTP 请求。 */
export function chatModel(base: string, model: string, key: string, tools: Map<string, Tool>, http?: Http): Model {
  const definitions = Array.from(tools, ([name, tool]) => {
    // 省去每个工具重复的方言 URL，保留参数约束与运行时校验。
    const { $schema, ...parameters } = z.toJSONSchema(tool.input)
    return { type: "function", function: { name, description: tool.description, parameters } }
  })

  const url = base.replace(/\/+$/, "") + "/chat/completions"
  const response = z.object({ choices: z.array(z.object({ finish_reason: z.string(), message: assistant })).min(1) })
  return async (messages, signal, observe, meter, delta) => {
    const headers: Record<string, string> = key ? { Authorization: "Bearer " + key } : {}
    const data = await postModel(url, headers, { model, messages, tools: meter?.noTools || !definitions.length ? undefined : definitions }, signal, http, observe, meter, "openai", delta)
    const parsed = response.safeParse(data)
    if (!parsed.success) throw Error("模型返回格式异常，请检查是否支持 OpenAI Chat Completions。")
    const { finish_reason, message: reply } = parsed.data.choices[0]
    if (finish_reason === "length") throw new OutputLimit()
    const calls = reply.tool_calls ?? []
    // 结束原因要和内容一致。截断的参数不能执行，重复的 ID 也会让工具结果无法配对。
    if (finish_reason === "stop" && (!reply.content?.trim() || calls.length)) throw new InvalidStop()
    if (finish_reason !== (calls.length ? "tool_calls" : "stop") ||
        (!calls.length && !reply.content?.trim()) ||
        new Set(calls.map(c => c.id)).size !== calls.length) {
      throw Error("Incomplete or invalid model response: " + (["content_filter", "stop", "tool_calls"].includes(finish_reason) ? finish_reason : "unknown"))
    }
    return reply
  }
}
