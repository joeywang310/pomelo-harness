import { take } from "./render"
import { splitsPair } from "../../text"
import { randomUUID } from "node:crypto"
import { z } from "zod"
import { tool } from "../../tools/shared"

// 截断的结果只驻留在本次工作区内。随机 ID 不接受文件路径，旧会话不能读取新会话的输出。
// 以 UTF-16 下标分页，和 JS 的 slice 以及返回的 next_offset 一致。
export class OutputStore {
  private values = new Map<string, { value: string; owner?: string }>()
  private size = 0

  constructor(private capacity = 16 * 1024 * 1024) {}

  clear() {
    this.values.clear()
    this.size = 0
  }

  has(id: string) { return this.values.has(id) }

  forget(owner: string) {
    for (const [id,item] of this.values) {
      if (item.owner !== owner) continue
      this.size -= item.value.length
      this.values.delete(id)
    }
  }

  put(value: string, owner?: string) {
    if (value.length > this.capacity) throw Error("Output exceeds store capacity")
    while (this.values.size >= 64 || this.size + value.length > this.capacity) {
      const oldest = this.values.keys().next().value!
      this.size -= this.values.get(oldest)!.value.length
      this.values.delete(oldest)
    }
    const id = randomUUID()
    this.values.set(id, { value, owner })
    this.size += value.length
    return id
  }

  readonly reader = tool(
    "Read retained output by output_id. offset is a zero-based UTF-16 index. limit is capped at 8000 UTF-16 units. Optional literal pattern finds the next match with surrounding text. Follow next_offset.",
    z.strictObject({
      output_id: z.string().uuid(), offset: z.int().nonnegative().optional(),
      limit: z.int().min(1).optional(), pattern: z.string().min(1).max(500).optional()
    }),
    async ({ output_id, offset = 0, limit:requested = 3000, pattern }, _signal, _track, _read, context) => {
      const limit = Math.min(requested,8000)
      const text = this.values.get(output_id)?.value
      if (text === undefined) throw Error("Output expired or unknown in this session.")
      if (offset > text.length) throw Error("Offset exceeds " + text.length)
      if (splitsPair(text, offset)) throw Error("Offset splits a Unicode character. Use next_offset.")
      const match = pattern ? text.indexOf(pattern, offset) : offset
      if (match < 0) return "No further matches"
      let start = pattern ? Math.max(offset, match - Math.floor(limit / 3)) : offset
      if (splitsPair(text, start)) start--
      // 即使 limit 比匹配串短，也要完整返回命中内容。前置上下文不能挤掉匹配串的结尾。
      let end = Math.min(text.length, Math.max(start + limit, match + (pattern?.length ?? 0)))
      if (splitsPair(text, end)) end+=end-start===1 || pattern && end===match+pattern.length ? 1 : -1
      if (context) {
        const budget=Math.max(2,context.tokens-38)
        if (pattern && take(text.slice(start,end),budget).length<match-start+pattern.length) start=match
        const page=take(text.slice(start,end),budget)
        if (pattern && page.length<pattern.length) throw Error("Pattern exceeds batch allowance. Use a shorter pattern or request separately.")
        end=start+page.length
      }
      return (requested>8000 ? "[limit capped at 8000 UTF-16 units] " : "")+"[offset=" + start + " total=" + text.length +
        (end < text.length ? " next_offset=" + end : "") + "]\n" + text.slice(start, end)
    })
}
