import { z } from "zod"
import { OutputLimit } from "../runtime/context/overflow"
import { postModel, type Model, type Http, type Tool, type ToolCall } from "./model"

const response = z.object({
  status: z.literal("completed"),
  output: z.array(z.discriminatedUnion("type", [
    z.object({ type: z.literal("reasoning") }),
    z.object({ type: z.literal("message"), content: z.array(z.object({
      type: z.literal("output_text"), text: z.string()
    })) }),
    z.object({ type: z.literal("function_call"), call_id: z.string().min(1),
      name: z.string().min(1), arguments: z.string() })
  ]))
})

export function responsesModel(base: string, model: string, key: string, tools: Map<string, Tool>, http?: Http): Model {
  const definitions = Array.from(tools, ([name, tool]) => ({
    type: "function", name, description: tool.description, parameters: z.toJSONSchema(tool.input), strict: false
  }))
  const headers: Record<string, string> = key ? { Authorization: "Bearer " + key } : {}
  return async (history, signal, observe, meter, delta) => {
    const input: object[] = []
    for (const m of history) {
      if (m.role === "tool") {
        input.push({ type: "function_call_output", call_id: m.tool_call_id, output: m.content })
        continue
      }
      if (m.content) input.push({ role: m.role, content: m.content })
      if (m.role === "assistant") for (const call of m.tool_calls ?? []) {
        input.push({ type: "function_call", call_id: call.id, ...call.function })
      }
    }
    const data = await postModel(base + "/responses", headers, {
      model, input, store: false, tools: meter?.review || meter?.noTools || !definitions.length ? undefined : definitions
    }, signal, http, observe, meter, "responses", delta)
    const parsed = response.safeParse(data)
    if (!parsed.success) {
      const partial = data as { status?: string; incomplete_details?: { reason?: string } } | null
      if (partial?.status === "incomplete" && partial.incomplete_details?.reason === "max_output_tokens") throw new OutputLimit()
      throw Error("Responses 返回格式异常或生成未完成，请检查协议和输出额度。")
    }
    const calls: ToolCall[] = []
    const text: string[] = []
    for (const item of parsed.data.output) {
      if (item.type === "message") text.push(...item.content.map(c => c.text))
      if (item.type === "function_call") calls.push({
        id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments }
      })
    }
    const content = text.join("\n")
    if ((!calls.length && !content.trim()) || new Set(calls.map(c => c.id)).size !== calls.length) {
      throw Error("Responses 缺少有效回复或包含重复工具调用。")
    }
    return { role: "assistant", content: content || null, tool_calls: calls }
  }
}
