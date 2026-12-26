import type { Message } from "../../providers/model"
import type { Turn } from "./prune"
import type { ContextBudget } from "./policy"
import { messageSize, type Reason } from "./summary"

// 末尾完整轮次优先。手动压缩小会话时也留出约 1/3 的近期对话。
export function prefixCount(turns: Turn[], policy: ContextBudget, reason: Reason) {
  const sizes = turns.map(t=>messageSize(t.messages))
  const total = sizes.reduce((n,size)=>n+size,0)
  const fraction = Math.floor(total / (reason === "overflow" ? 5 : 3))
  const keep = Math.min(policy.keep, reason === "overflow" ? fraction : Math.max(fraction, sizes.at(-1) ?? 0))
  let left = keep
  let cut = turns.length
  while (cut > 1 && sizes[cut-1] <= left) left -= sizes[--cut]
  return cut
}

// 单项任务也可能执行几十次工具。仅移走已闭合的完整批次，最近一批、
// 当前请求及插话、审批拒绝、错误、提问答复、最新计划仍以原始形式保留。
export function splitActive(turn: Turn, keep: number, prior?: Message) {
  const groups: Message[][] = []
  for (const message of turn.messages) {
    if (message === prior) continue
    if (message.role === "tool") groups.at(-1)!.push(message)
    else groups.push([message])
  }
  const lastPlan = groups.findLastIndex(([m]) => m.role === "assistant" && m.tool_calls?.some(c=>c.function.name === "update_plan"))
  const latest = groups.findLastIndex(([m]) => m.role === "assistant" && m.tool_calls?.length)
  let budget = keep
  const retained = new Set<number>()
  for (let i = groups.length - 1; i >= 0; i--) {
    const [reply, ...results] = groups[i]
    const calls = reply.role === "assistant" && reply.tool_calls
    if (!calls || !calls.length || i === latest || i === lastPlan || budget > 0 ||
      calls.some(c=>c.function.name === "ask_user") || calls.length !== results.length ||
      results.some((m,j)=>m.role !== "tool" || m.tool_call_id !== calls[j].id || !JSON.parse(m.content).ok)) {
      retained.add(i)
    }
    budget -= messageSize(groups[i])
  }
  const removed: Message[] = [], tail: Message[] = []
  groups.forEach((group,i)=>(retained.has(i)?tail:removed).push(...group))
  return { removed, tail }
}
