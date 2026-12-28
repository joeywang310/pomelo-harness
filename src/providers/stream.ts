export type Protocol = "openai" | "responses" | "anthropic" | "gemini"
export type Delta = (text: string) => void
export class StreamError extends Error {
  constructor() { super("模型流式响应中断或格式异常，请检查服务或关闭流式输出后重试。") }
}

// UTF-8 字符、换行和 SSE 帧都可能跨越网络分片。
async function* frames(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let buffer = "", afterCR = false
  const fields: string[] = []
  try {
    while (true) {
      const { done, value } = await reader.read()
      // CR、LF、CRLF 都可作行尾。若 CRLF 横跨两片，只记一次换行。
      // 只扫描新增的片段，避免大工具参数分批返回时反复扫描整帧。
      const chunk = decoder.decode(value, { stream: !done }) + (done ? "\n\n" : "")
      if (!chunk) continue
      const lines = (afterCR && chunk[0] === "\n" ? chunk.slice(1) : chunk).split(/\r\n|[\r\n]/)
      afterCR = chunk.endsWith("\r")
      lines[0] = buffer + lines[0]
      buffer = lines.pop()!
      for (const line of lines) {
        if (line.startsWith("data:")) fields.push(line.slice(5).trimStart())
        if (!line && fields.length) {
          const data = fields.join("\n")
          fields.length = 0
          if (data) yield data
        }
      }
      if (done) break
    }
  } finally { await reader.cancel().catch(() => {}) }
}

export async function readStream(response: Response, protocol: Protocol, emit?: Delta, activity?:()=>void) {
  let text = "", reasoning = "", finish = "", usage
  const calls = new Map<number, { id: string; type: "function"; function: { name: string; arguments: string } }>()
  const parts: object[] = []
  type Block = { type: string; text?: string; thinking?: string; signature?: string; input?: unknown }
  const blocks: Block[] = []
  const inputs = new Map<number, string>()
  const open = new Set<number>()
  function visible(value: unknown) {
    if (typeof value !== "string" || !value) return
    text += value
    emit?.(value)
  }
  try {
    for await (const data of frames(response.body!)) {
      if (data === "[DONE]") break
      const event = JSON.parse(data)
      activity?.()
      if (event.error || event.type === "error") throw new StreamError()
      if (protocol === "responses") {
        if (event.type === "response.output_text.delta") visible(event.delta)
        if (event.type === "response.completed") return event.response
        if (event.type === "response.incomplete" && event.response?.status === "incomplete" &&
            event.response.incomplete_details?.reason === "max_output_tokens") return event.response
        if (["response.failed","response.incomplete"].includes(event.type)) throw new StreamError()
      } else if (protocol === "openai") {
        usage = event.usage ?? usage
        const choice = event.choices?.[0]
        if (!choice) continue
        finish = choice.finish_reason || finish
        const delta = choice.delta
        visible(delta?.content)
        reasoning += delta?.reasoning_content ?? ""
        for (const [position,fragment] of (delta?.tool_calls ?? []).entries()) {
          const index = fragment.index === undefined ? position : fragment.index
          if (!Number.isSafeInteger(index) || index < 0) throw new StreamError()
          const call = calls.get(index) ?? { id: "", type: "function", function: { name: "", arguments: "" } }
          call.id += fragment.id ?? ""
          call.function.name += fragment.function?.name ?? ""
          call.function.arguments += fragment.function?.arguments ?? ""
          calls.set(index, call)
        }
      } else if (protocol === "anthropic") {
        const { type, index, delta } = event
        if (type === "message_start") usage = event.message.usage
        if (type === "content_block_start") {
          if (index !== blocks.length) throw new StreamError()
          open.add(index)
          blocks.push(event.content_block)
          if (blocks[index].type === "text") visible(blocks[index].text)
        }
        if (type === "content_block_delta") {
          if (!open.has(index)) throw new StreamError()
          const block = blocks[index]
          if (delta.type === "text_delta") { block.text = (block.text ?? "") + delta.text; visible(delta.text) }
          if (delta.type === "thinking_delta") block.thinking = (block.thinking ?? "") + delta.thinking
          if (delta.type === "signature_delta") block.signature = (block.signature ?? "") + delta.signature
          if (delta.type === "input_json_delta") inputs.set(index, (inputs.get(index) ?? "") + delta.partial_json)
        }
        if (type === "content_block_stop") {
          if (!open.delete(index)) throw new StreamError()
          if (inputs.has(index)) {
            blocks[index].input = JSON.parse(inputs.get(index)!)
            inputs.delete(index)
          }
        }
        if (type === "message_delta") {
          finish = delta.stop_reason ?? finish
          usage = { ...usage, ...event.usage }
        }
        if (type === "message_stop") {
          // 没收到完整的参数块时不能把初始的 {} 当成一次可执行调用。
          // 明确达到输出上限时保留原因，由协议适配器阻止交付。
          if (!finish || (open.size && finish !== "max_tokens")) throw new StreamError()
          return { content: blocks, stop_reason: finish, usage }
        }
      } else {
        usage = event.usageMetadata ?? usage
        const candidate = event.candidates?.[0]
        finish = candidate?.finishReason ?? finish
        for (const part of candidate?.content?.parts ?? []) {
          parts.push(part)
          if (!part.thought) visible(part.text)
        }
      }
    }
    if (protocol === "openai" && finish) {
      const message = { role: "assistant", content: text || null, reasoning_content: reasoning || undefined,
        // 并行工具的首个分片可能乱序，后续调度和写入屏障按模型给的序号执行。
        tool_calls: calls.size ? [...calls].sort(([a],[b])=>a-b).map(([,call])=>call) : undefined }
      return { choices: [{ message, finish_reason: finish }], usage }
    }
    if (protocol === "gemini" && finish) return { candidates: [{ finishReason: finish, content: { parts } }], usageMetadata: usage }
  } catch { throw new StreamError() }
  throw new StreamError()
}
