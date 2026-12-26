import { clip } from "../../tools/shared"
import type { OutputStore } from "./store"

// 作为工具输出和请求预估的统一近似值。代码、英文每 3 个 ASCII 字符计 1，
// 其他字符按 UTF-16 单元计 1。实际计费优先取供应商响应，不以此代替分词器。
export function estimate(text: string) {
  let units = 0
  for (let i = 0; i < text.length; i++) units += text.charCodeAt(i) < 128 ? 1 : 3
  return Math.ceil(units / 3)
}

function take(text: string, tokens: number, reverse = false) {
  let budget = tokens * 3
  let i = reverse ? text.length : 0
  while (reverse ? i > 0 : i < text.length) {
    const code = text.charCodeAt(reverse ? i - 1 : i)
    budget -= code < 128 ? 1 : 3
    if (budget < 0) break
    i += reverse ? -1 : 1
  }
  // 截点正好在代理对中间时，舍弃半个字符。
  if (i > 0 && /[\uD800-\uDBFF]/.test(text[i - 1])) i += reverse ? 1 : -1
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
export function renderOutput(name: string, text: string, tokens: number, store?: OutputStore) {
  if (estimate(text) <= tokens) return text
  const id = store?.put(text)
  const marker = "\n[truncated " + text.length + " chars" + (id ? " · read_tool_output output_id=" + id : "") + "]\n"
  const available = Math.max(0, tokens - estimate(marker))
  const summary = take(highlights(name, text), Math.floor(available / 3))
  const side = Math.floor((available - estimate(summary)) / 2)
  return take(text, side) + summary + marker + take(text, side, true)
}
