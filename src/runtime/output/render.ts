import { splitsPair } from "../../text"
import { clip } from "../../tools/shared"
import type { OutputStore } from "./store"

import { estimate } from "./estimate"
export { estimate }

export function take(text: string, tokens: number, reverse = false) {
  let budget = tokens * 3
  let i = reverse ? text.length : 0
  while (reverse ? i > 0 : i < text.length) {
    const code = text.charCodeAt(reverse ? i - 1 : i)
    budget -= code < 128 ? 1 : 3
    if (budget < 0) break
    i += reverse ? -1 : 1
  }
  // 截点正好在代理对中间时，舍弃半个字符。
  if (splitsPair(text,i)) i += reverse ? 1 : -1
  return reverse ? text.slice(i) : text.slice(0, i)
}

function highlights(name: string, text: string) {
  const matcher = name === "git_diff" ? /^(diff --git |@@ )/ :
    name === "shell" || name === "process_output" || name === "acceptance"
      ? /\b(error|fail(?:ed|ure)?|exception|panic|fatal|TS\d{4})\b/i : undefined
  if (!matcher) return ""
  const lines: string[] = []
  for (const match of text.matchAll(/[^\r\n]+/g)) {
    if (matcher.test(match[0])) lines.push(clip(match[0], 320))
    if (lines.length >= 12) break
  }
  return lines.length ? "\n[highlights]\n" + lines.join("\n") : ""
}

/**
 * 每个调用提前分配等额预算，让异步完成顺序不会决定谁拿到更长的结果。
 * 标识和取回指令放在正文内，Claude 转换 tool_result 时也能看到。
 */
export function renderOutput(name: string, text: string, tokens: number, store?: OutputStore, options?: { retained?: string; owner?: string }) {
  if (estimate(text) <= tokens) return text
  const id = options?.retained ?? store?.put(text,options?.owner)
  const marker = "\n[truncated " + text.length + " chars" + (id ? " · read_tool_output output_id=" + id : "") + "]\n"
  const available = Math.max(0, tokens - estimate(marker))
  const summary = take(highlights(name, text), Math.floor(available / 3))
  const side = Math.floor((available - estimate(summary)) / 2)
  return take(text, side) + summary + marker + take(text, side, true)
}
