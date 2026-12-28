import { z } from "zod"
import { OutputLimit } from "../runtime/context/overflow"
import { randomUUID } from "node:crypto"
import { postModel, type Http, type Model, type Reply, type Tool } from "./model"

const part = z.looseObject({
  text: z.string().optional(), thought: z.boolean().optional(),
  functionCall: z.object({
    name: z.string().min(1), id: z.string().optional(),
    args: z.record(z.string(), z.unknown()).optional()
  }).optional()
})
const result = z.object({ candidates: z.array(z.object({
  finishReason: z.string(), content: z.object({ parts: z.array(part) })
})).min(1) })

/** 每次请求保留 Gemini 原始 parts 的顺序、签名和调用 ID。只有可见文字才会进入会话记录。 */
export function geminiModel(base: string, model: string, key: string, tools: Map<string, Tool>, http?: Http): Model {
  const originals = new WeakMap<Reply, z.infer<typeof part>[]>()
  const id = model.replace(/^models\//, "")
  if (!/^[\w.-]+$/.test(id) || id === "." || id === "..") throw Error("Gemini 模型 ID 格式不正确")
  const url = base + "/models/" + id + ":generateContent"
  const functions = Array.from(tools, ([name, tool]) => {
    const { $schema, ...parametersJsonSchema } = z.toJSONSchema(tool.input)
    return { name, description: tool.description, parametersJsonSchema }
  })

  return async (history, signal, observe, meter, delta) => {
    const system: { text: string }[] = []
    const contents: { role: "model" | "user"; parts: object[] }[] = []
    const calls = new Map<string, { name: string; id?: string }>()
    for (const message of history) {
      if (message.role === "system") { system.push({ text: message.content }); continue }
      if (message.role === "assistant") {
        const parts = originals.get(message) ?? [{ text: message.content ?? "" }]
        contents.push({ role: "model", parts })
        // 老模型可能只回函数名。此时内部使用生成的 ID 配对，但不能把生成的 ID 发给模型。
        const requested = parts.flatMap(p => p.functionCall ? [p.functionCall] : [])
        message.tool_calls?.forEach((call, index) => {
          calls.set(call.id, { name: call.function.name, id: requested[index]?.id })
        })
        continue
      }
      if (contents.at(-1)?.role !== "user") contents.push({ role: "user", parts: [] })
      const parts = contents.at(-1)!.parts
      if (message.role === "tool") {
        const call = calls.get(message.tool_call_id)
        if (!call) throw Error("Gemini 工具结果缺少对应的调用")
        const response = JSON.parse(message.content)
        parts.push({ functionResponse: { ...call, response } })
      } else parts.push({ text: message.content })
    }

    const headers: Record<string, string> = key ? { "x-goog-api-key": key } : {}
    const data = await postModel(url, headers, {
      systemInstruction: { parts: system }, contents, tools: meter?.review || meter?.noTools || !functions.length ? undefined : [{ functionDeclarations: functions }]
    }, signal, http, observe, meter, "gemini", delta)
    const parsed = result.safeParse(data)
    if (!parsed.success) throw Error("Gemini 响应格式异常，请检查模型或服务配置。")
    const candidate = parsed.data.candidates[0]
    if (candidate.finishReason === "MAX_TOKENS") throw new OutputLimit()
    const parts = candidate.content.parts
    const text = parts.filter(p => !p.thought && p.text).map(p => p.text).join("")
    const requests = parts.flatMap(p => p.functionCall ? [{
      id: p.functionCall.id || randomUUID(), type: "function" as const,
      function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) }
    }] : [])
    if (candidate.finishReason !== "STOP" || (!requests.length && !text.trim()) ||
      new Set(requests.map(r => r.id)).size !== requests.length) throw Error("Gemini 未返回完整结果")
    const reply: Reply = { role: "assistant", content: text || null, tool_calls: requests }
    originals.set(reply, parts)
    return reply
  }
}
