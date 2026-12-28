import { VisibleReads, type Coverage, type SearchLine } from "../../tools/files/sections"
import type { Message } from "../../providers/model"
import { renderOutput, estimate } from "../output/render"
import type { OutputStore } from "../output/store"

export interface Turn {
  id: string
  messages: Message[]
  prompts?: string[]
}
export type PruneMode = "duplicates" | "auto" | "manual" | "long"
export interface Pruned { count: number; saved: number }

const foldable = new Set(["project_info","review_context","code_nav","diagnostics","repo_map","test_results","Read","read_file","list_dir", "glob", "grep", "git_diff", "git_status", "web_fetch", "web_search",
  "mcp_list_tools", "mcp_call", "load_skill", "shell", "process_output", "process_list", "read_tool_output"])
const readsOnly=new Set(["read_file","Read","repo_map","code_nav","list_dir","glob","grep","git_diff","git_status"])
function earlyRead(name:string,args:string) {
  if (name!=="shell") return readsOnly.has(name)
  try {
    const {command,background,verification}=JSON.parse(args)
    return typeof command==="string" && !background && !verification &&
      /^(?:cat|head|tail|ls|grep|rg|wc)\s/.test(command) &&
      !/[;&|\n<>$`()]/.test(command) && !/--(?:pre|hostname-bin)\b/.test(command)
  } catch {return false}
}
const outputRef = /read_tool_output output_id=([a-f0-9-]{36})/
const folded = new WeakSet<Message>()
const readIdentities = new WeakMap<Message, string>()

const receipts=new WeakMap<Message,Coverage>()
const searchReceipts=new WeakMap<Message,SearchLine[]>()
export function visibleReads(turn:Turn) {
  const result=new VisibleReads()
  for (const m of turn.messages) {
    for (const line of searchReceipts.get(m)??[]) {
      const rows=result.matches.get(line.identity)??[]
      rows.push(line)
      result.matches.set(line.identity,rows)
    }
    const read=receipts.get(m)
    if (!read?.lines.length) continue
    const spans=result.get(read.key)??[]
    spans.push(...read.lines)
    result.set(read.key,spans)
  }
  return result
}

export function toolMessage({callId,ok,output,readIdentity,skipped,interrupted,coverage,matches}: {
  coverage?:Coverage
  matches?:SearchLine[]
  callId: string; ok: boolean; output: string; readIdentity?: string; skipped?: boolean; interrupted?: boolean
}): Message {
  const message: Message = { role:"tool", tool_call_id:callId, content:JSON.stringify({ok,output, ...(skipped ? {skipped:true} : interrupted ? {interrupted:true} : {})}) }
  if (readIdentity) readIdentities.set(message,readIdentity)
  if (ok && coverage) receipts.set(message,coverage)
  if (ok && matches) searchReceipts.set(message,matches)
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
      if (mode==="long" && !earlyRead(call.name,call.arguments)) continue
      const { ok, output } = JSON.parse(message.content)
      if (ok && typeof output === "string") rows.push({ owner:id, messages, index, batch, name: call.name, args: call.arguments, output })
    }
  }
  // 大窗口只处理成功的只读工具。批次保护之外按 Token 保留最近的检索内容。
  // 12k 对应两批满额并行输出；达不到相同量级的净收益时不改写前缀。
  if (mode==="long" && (batch<12 || rows.reduce((total,row)=>total+estimate(row.output),0)<32000))
    return {count:0,saved:0}
  const reads = new Set<string>()
  const protect = mode === "manual" ? 1 : mode==="long" ? 4 : 3
  const result = { count: 0, saved: 0 }
  let recentTokens = 0
  const pending: Array<() => void> = []
  for (const row of rows.reverse()) {
    const { messages, index, name, args, output } = row
    const original = messages[index]
    if (original.role !== "tool") continue
    // 内置文件工具核对规范路径、版本、范围和结果。第三方实现没有版本时保守地核对完整参数和正文。
    const fingerprint = name === "read_file" && !output.includes("[truncated ") && JSON.stringify([readIdentities.get(original) ?? args, output])
    const repeat = fingerprint && reads.has(fingerprint)
    if (fingerprint) reads.add(fingerprint)
    const recent = mode === "long" && recentTokens < 12_000
    recentTokens += estimate(output)
    if (recent || row.batch > batch - protect) continue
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
    const projected = shorten(retained ?? (store ? "00000000-0000-0000-0000-000000000000" : undefined))
    if (before <= estimate(projected)) continue
    if (!preview) pending.push(() => {
      const content = repeat ? projected : shorten(retained ?? store?.put(output,row.owner))
      const reduced = { ...original, content }
      folded.add(reduced)
      messages[index] = reduced
    })
    result.count++
    result.saved += before - estimate(projected)
  }
  if (mode === "long" && result.saved < 12_000) return { count:0, saved:0 }
  for (const apply of pending) apply()
  return result
}
