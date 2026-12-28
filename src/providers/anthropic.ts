import { z } from "zod"
import { OutputLimit } from "../runtime/context/overflow"
import { postModel, type Http, type Message, type Model, type Reply, type Tool } from "./model"

const response = z.object({
  stop_reason: z.string(),
  content: z.array(z.discriminatedUnion("type", [
    z.object({ type: z.literal("thinking"), thinking: z.string(), signature: z.string() }),
    z.object({ type: z.literal("redacted_thinking"), data: z.string() }),
    z.object({ type: z.literal("text"), text: z.string() }),
    z.object({ type: z.literal("tool_use"), id: z.string().min(1), name: z.string().min(1), input: z.record(z.string(), z.unknown()) })
  ]))
})

/**
 * 把 Session 历史翻译成 Claude Messages 请求。system 单独放在顶层。
 * 例如模型一次调用 A 和 B，内部会记录 assistant、tool(A)、tool(B) 三条消息。
 * Claude 需要 assistant 中的两个 tool_use，以及紧随其后的同一条 user 消息中的
 * 两个 tool_result。下面通过合并相邻的同角色内容块完成这种转换。
 */
function encode(history: readonly Message[], originals: WeakMap<Reply, object[]>) {
  const messages: { role: "assistant" | "user"; content: object[] }[] = []
  const system: string[] = []
  for (const m of history) {
    if (m.role === "system") { system.push(m.content); continue }
    const role = m.role === "assistant" ? "assistant" : "user"
    if (messages.at(-1)?.role !== role) messages.push({ role, content: [] })
    const blocks = messages.at(-1)!.content
    if (m.role === "tool") {
      // Session 统一写入 { ok, output }。这里保留调用 ID，再把失败标记映射到 is_error。
      const { ok, output, runtime } = JSON.parse(m.content)
      blocks.push({ type: "tool_result", tool_use_id: m.tool_call_id, content: runtime ? output+"\n"+runtime : output, is_error: !ok })
      continue
    }
    const original = m.role === "assistant" && originals.get(m)
    if (original) {
      // 优先回传原块，保留思考签名以及文字和工具调用的原始顺序。
      blocks.push(...original)
      continue
    }
    // 用户消息和没有原始块的历史消息按通用字段重建。仅凭这些字段无法恢复思考签名。
    if (m.content) blocks.push({ type: "text", text: m.content })
    if (m.role === "assistant") {
      for (const call of m.tool_calls ?? []) {
        blocks.push({ type: "tool_use", id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments) })
      }
    }
  }
  return { system: system.join("\n"), messages }
}

export function anthropicModel(base: string, model: string, auth: Record<string, string>, tools: Map<string, Tool>, http?: Http): Model {
  // WeakMap 以 Reply 对象本身为键。Session 每轮浅拷贝历史数组，仍复用同一批消息对象。
  // 清空会话后缓存可随消息释放。若以后把历史存盘，需要另行保存恢复所需的原始块。
  const originals = new WeakMap<Reply, object[]>()
  const url = base.replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1/messages"
  const definitions = Array.from(tools, ([name, tool]) => ({
    name, description: tool.description, input_schema: z.toJSONSchema(tool.input)
  }))
  return async (history, signal, observe, meter, delta) => {
    const data = await postModel(url, { ...auth, "anthropic-version": "2023-06-01" }, {
      model, max_tokens: 4096, ...encode(history, originals), tools: meter?.review || meter?.noTools || !definitions.length ? undefined : definitions
    }, signal, http, observe, meter, "anthropic", delta)
    const parsed = response.safeParse(data)
    if (!parsed.success) throw Error("模型返回格式异常，请检查是否支持 Claude Messages。")
    const { content, stop_reason } = parsed.data
    if (stop_reason === "max_tokens") throw new OutputLimit()
    // 会话只消费可见文字和工具请求。把结构化 input 序列化，和 OpenAI 的 arguments 对齐。
    const text = content.filter(b => b.type === "text").map(b => b.text).join("\n")
    const calls = content.filter(b => b.type === "tool_use").map(b => ({
      id: b.id, type: "function" as const, function: { name: b.name, arguments: JSON.stringify(b.input) }
    }))
    if (stop_reason !== (calls.length ? "tool_use" : "end_turn") ||
        (!calls.length && !text.trim()) || new Set(calls.map(c => c.id)).size !== calls.length) {
      throw Error("Incomplete Anthropic response: " + stop_reason)
    }
    const reply: Reply = { role: "assistant", content: text || null, tool_calls: calls }
    originals.set(reply, content)
    return reply
  }
}
