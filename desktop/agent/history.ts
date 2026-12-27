import { prefix } from "../../src/text"
import { randomUUID } from "node:crypto"
import type { Entry, Thread } from "../protocol"
import { ContextManager, type PreviousTurn } from "../../src/runtime/context/manager"
import { clean, messageSize, type Seed } from "../../src/runtime/context/summary"

export function titleOf(prompt: string) {
  const first = prompt.split(/[。！？\n]/, 1)[0].trim() || prompt
  const chars = Array.from(first)
  return chars.length > 32 ? chars.slice(0, 32).join("") + "…" : first
}

// 旧版聊天记录 没有轮次 ID。任务结束前追加的 user 是插话，不能把工具链截成两半。
export function identifyTurns(entries: Entry[]) {
  let open = false, changed = false
  for (const entry of entries) {
    if (entry.type === "user") {
      if (!open && !entry.turnId) {
        entry.turnId = randomUUID()
        changed = true
      }
      open = true
    }
    if (entry.type === "assistant" || entry.type === "note" || entry.type === "error") open = false
  }
  return changed
}

// 只重建完成的问答和简短、可核对的操作记录。没有签名的工具调用不能重放。
// 工具记录属于历史参考，不构成新的权限、验收结果或持续有效的文件版本。
export function previousTurns(entries: Entry[]): PreviousTurn[] {
  const previous: PreviousTurn[] = []
  let excluded = false
  let prompt = "", id: string | undefined
  let evidence: string[] = []
  for (const entry of entries) {
    if (entry.type === "user") {
      if (entry.turnId) { excluded = !!entry.excluded; id = entry.turnId; prompt = ""; evidence = [] }
      prompt += entry.text + "\n"
    }
    if (entry.type === "tool" && prompt && entry.state !== "active") {
      const content = ["ask_user","update_plan"].includes(entry.name) ? entry.output : ""
      evidence.push(prefix(clean([entry.name, entry.skipped ? "skipped" : entry.state, entry.label, content].join(" ").trim()),360))
    }
    if (entry.type === "assistant" && prompt && !excluded) {
      const notes = evidence.length ? "\n[Historical actions only, recheck before use] " + JSON.stringify(evidence.slice(-8)) : ""
      previous.push({ id, prompt, answer:entry.text + notes })
    }
    if (entry.type === "assistant" || entry.type === "note" || entry.type === "error") {
      prompt = ""
      id = undefined
      evidence = []
    }
  }
  return previous
}

export function restoredSize(entries: Entry[], seed?: Seed) {
  const memory = new ContextManager("",undefined,previousTurns(entries),seed)
  return messageSize(memory.project().messages.slice(1))
}

export function withoutTurn(chat: Thread, turnId: string): Thread {
  if (chat.status !== "idle") throw Error("任务进行中，请在结束后删除对话轮次")
  const start = chat.entries.findIndex(e => e.type === "user" && e.turnId === turnId)
  const user = chat.entries[start]
  if (user?.type !== "user") throw Error("找不到这轮对话，请刷新后重试")
  const end = chat.entries.findIndex((e,i) => i > start && e.type === "user" && e.turnId)
  const entries = chat.entries.slice(0,start).concat(end < 0 ? [] : chat.entries.slice(end))
  let title = chat.title
  if (!chat.renamed && start === 0 && title === titleOf(user.text)) {
    const first = entries.find(e => e.type === "user")
    title = first?.type === "user" ? titleOf(first.text) : "新会话"
  }
  return { ...chat, title, entries, context: undefined, updated: Date.now(),
    ...(end < 0 && { plan: "", step: 0, stats: undefined }) }
}
