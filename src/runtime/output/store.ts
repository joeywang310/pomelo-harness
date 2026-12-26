import { randomUUID } from "node:crypto"
import { z } from "zod"
import { tool } from "../../tools/shared"

// 截断的结果只驻留在本次工作区内。随机 ID 不接受文件路径，旧会话不能读取新会话的输出。
// 以 UTF-16 下标分页，和 JS 的 slice 以及返回的 next_offset 一致。
export class OutputStore {
  private values = new Map<string, string>()
  private size = 0

  constructor(private capacity = 16 * 1024 * 1024) {}

  clear() {
    this.values.clear()
    this.size = 0
  }

  put(value: string) {
    if (value.length > this.capacity) throw Error("Output exceeds store capacity")
    while (this.values.size >= 64 || this.size + value.length > this.capacity) {
      const oldest = this.values.keys().next().value!
      this.size -= this.values.get(oldest)!.length
      this.values.delete(oldest)
    }
    const id = randomUUID()
    this.values.set(id, value)
    this.size += value.length
    return id
  }

  readonly reader = tool(
    "Read retained output by output_id. offset is a zero-based character index. Optional literal pattern finds the next match with surrounding text. Follow next_offset.",
    z.strictObject({
      output_id: z.string().uuid(), offset: z.int().nonnegative().optional(),
      limit: z.int().min(1).max(8000).optional(), pattern: z.string().min(1).max(500).optional()
    }),
    async ({ output_id, offset = 0, limit = 3000, pattern }) => {
      const text = this.values.get(output_id)
      if (!text) throw Error("Output expired or unknown in this session.")
      if (offset > text.length) throw Error("Offset exceeds " + text.length)
      const match = pattern ? text.indexOf(pattern, offset) : offset
      if (match < 0) return "No further matches"
      const start = pattern ? Math.max(offset, match - Math.floor(limit / 3)) : offset
      // 即使 limit 比匹配串短，也要完整返回命中内容。前置上下文不能挤掉匹配串的结尾。
      let end = Math.min(text.length, Math.max(start + limit, match + (pattern?.length ?? 0)))
      if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? "") && end < text.length) end++
      return "[offset=" + start + " total=" + text.length +
        (end < text.length ? " next_offset=" + end : "") + "]\n" + text.slice(start, end)
    })
}
