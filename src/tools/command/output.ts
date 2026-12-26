import { splitsPair } from "../../text"
import { clip } from "../shared"

/**
 * 子进程会分多次写入。只移除最旧的数据块，读取时再拼接所需的部分。
 * 若每次 data 事件都对完整日志拼接和切片，持续输出时会反复复制数 MiB 的字符串。
 */
export class RecentText {
  private chunks: string[] = []
  private size = 0
  private skipped = 0

  constructor(private readonly capacity: number) {}
  get start() { return this.skipped }
  get end() { return this.skipped + this.size }

  append(text: string) {
    if (!text) return
    const last = this.chunks.length - 1
    // 合并终端的短回显，避免每个字符单独占用一个数组元素。
    if (last >= 0 && this.chunks[last].length + text.length <= 8192) this.chunks[last] += text
    else this.chunks.push(text)
    this.size += text.length
    while (this.size > this.capacity) {
      const first = this.chunks[0]
      let excess = Math.min(first.length, this.size - this.capacity)
      if (splitsPair(first, excess)) excess++
      this.skipped += excess
      this.size -= excess
      if (first.length === excess) this.chunks.shift()
      else this.chunks[0] = first.slice(excess)
    }
  }

  // offset 始终是相对进程启动时的累计字符数，淘汰旧日志不会改变已有游标的含义。
  read(offset = this.start, limit = this.size) {
    let skip = offset - this.start
    let result = ""
    for (const chunk of this.chunks) {
      if (skip >= chunk.length) {
        skip -= chunk.length
        continue
      }
      if (splitsPair(chunk, skip)) throw Error("Offset splits a Unicode character. Use next_offset.")
      const end = skip + limit - result.length
      // 余量只有一个单元时留给下一页。若本页为空，至少读完首个码点。
      if (splitsPair(chunk, end)) {
        return result + chunk.slice(skip, end === skip + 1 && !result ? end + 1 : end - 1)
      }
      result += chunk.slice(skip, end)
      if (result.length >= limit) break
      skip = 0
    }
    return result
  }
}

// 前台命令还要保留开头的报错。尾部多留两个单元，确保淘汰整个码点后仍能区分刚好填满与截断。
export class CommandOutput {
  private head = ""
  private tail: RecentText

  constructor(private readonly limit: number) {
    this.tail = new RecentText(Math.ceil(limit / 2) + 2)
  }

  append(text: string) {
    let count = Math.max(0, Math.floor(this.limit / 2) - this.head.length)
    if (splitsPair(text, count)) count++
    this.head += text.slice(0, count)
    this.tail.append(text.slice(count))
  }

  value() { return clip(this.head + this.tail.read(), this.limit) }
}
