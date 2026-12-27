import type { Message } from "../../providers/model"
import { renderOutput, estimate } from "../output/render"
import type { OutputStore } from "../output/store"

export interface Turn {
  id: string
  messages: Message[]
  prompts?: string[]
}
export type PruneMode = "duplicates" | "auto" | "manual"
export interface Pruned { count: number; saved: number }

const foldable = new Set(["read_file", "list_dir", "glob", "grep", "git_diff", "git_status", "web_fetch", "web_search",
  "mcp_list_tools", "mcp_call", "load_skill", "shell", "process_output", "process_list", "read_tool_output"])
const outputRef = /read_tool_output output_id=([a-f0-9-]{36})/
const folded = new WeakSet<Message>()
const readIdentities = new WeakMap<Message, string>()

export function toolMessage({callId,ok,output,readIdentity,skipped,interrupted}: {
  callId: string; ok: boolean; output: string; readIdentity?: string; skipped?: boolean; interrupted?: boolean
}): Message {
  const message: Message = { role:"tool", tool_call_id:callId, content:JSON.stringify({ok,output, ...(skipped ? {skipped:true} : interrupted ? {interrupted:true} : {})}) }
  if (readIdentity) readIdentities.set(message,readIdentity)
  return message
}

// 只改模型下一次看到的 tool.content。保留整个调用及其全部配对结果，
// 不复制 assistant 对象，Claude / Gemini 还要由它找回私有块或签名。
export function pruneTools(turns: Turn[], mode: PruneMode, store?: OutputStore, preview = false): Pruned {
  const rows: { owner: string; messages: Message[]; index: number; batch: number; name: string; args: string; output: string }[] = []
  let batch = 0
  for (const { id, messages } of turns) {
    // 调用 ID 可以在另一批重复，不能全会话按 ID 匹配。
    const calls = new Map<string, { name: string; arguments: string }>()
    for (const [index, message] of messages.entries()) {
      if (message.role === "assistant" && message.tool_calls?.length) {
        batch++
        calls.clear()
        for (const call of message.tool_calls) calls.set(call.id, call.function)
      }
      if (message.role !== "tool" || folded.has(message)) continue
      const call = calls.get(message.tool_call_id)
      if (!call || !foldable.has(call.name)) continue
      const { ok, output } = JSON.parse(message.content)
      if (ok && typeof output === "string") rows.push({ owner:id, messages, index, batch, name: call.name, args: call.arguments, output })
    }
  }
  const reads = new Set<string>()
  const protect = mode === "manual" ? 1 : 3
  const result = { count: 0, saved: 0 }
  for (const row of rows.reverse()) {
    const { messages, index, name, args, output } = row
    const original = messages[index]
    if (original.role !== "tool") continue
    // 内置文件工具核对规范路径、版本、范围和结果。第三方实现没有版本时保守地核对完整参数和正文。
    const fingerprint = name === "read_file" && !output.includes("[truncated ") && JSON.stringify([readIdentities.get(original) ?? args, output])
    const repeat = fingerprint && reads.has(fingerprint)
    if (fingerprint) reads.add(fingerprint)
    if (row.batch > batch - protect) continue
    if (!repeat && (mode === "duplicates" || estimate(output) < 460)) continue
    const prior = output.match(outputRef)?.[1]
    const retained = prior && store?.has(prior) ? prior : undefined
    const shorten = (id?: string) => {
      const brief = repeat ? "[Duplicate file read at cleanup time. Read the file again if needed.]" :
        renderOutput(name, output, 240, undefined, { retained:id })
      return JSON.stringify({ ok: true, output: brief })
    }
    const before = estimate(original.content)
    // 预览不能写入存储或挤掉已有的结果。
    const projected = shorten(store ? "00000000-0000-0000-0000-000000000000" : undefined)
    if (before <= estimate(projected)) continue
    let content = projected
    if (!preview) {
      if (!repeat) content = shorten(retained ?? store?.put(output,row.owner))
      const reduced = { ...original, content }
      folded.add(reduced)
      messages[index] = reduced
    }
    result.count++
    result.saved += before - estimate(content)
  }
  return result
}
