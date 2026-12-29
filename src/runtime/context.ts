import { prefix } from "../text"
import type { Message } from "../providers/model"
import type { Encode } from "../providers/trace"
import { isReference } from "./context/summary"
import { estimate } from "./output/estimate"

export interface ContextSnapshot {
  system: number
  tools: number
  user: number
  history: number
  replayedReasoning?: number
  resultGroups?: { reads:number; commands:number; other:number }
  summary?: number
  results: number
  files: { path: string; tokens: number }[]
  largest: { name: string; path?: string; tokens: number; index: number }[]
  // 供应商只上报输入总量。各组成部分始终是本地估值。
  reported?: number
}

export function estimatedSize(c: ContextSnapshot) {
  return c.system + c.tools + c.user + c.history + c.results + (c.summary ?? 0) + (c.replayedReasoning ?? 0)
}

export function inputSize(c: ContextSnapshot) {
  return c.reported ?? estimatedSize(c)
}

// 基于协议转换前的消息归类，避免把 Claude/Gemini 的工具返回算作用户输入。
// 只留下数字、工具名和脱敏后的读取路径，不复制正文或私有推理。
export function analyzeContext(messages: readonly Message[], start: number, tools: number, encode: Encode) {
  const c: ContextSnapshot = { system:0, tools, user:0, history:0, results:0, files:[], largest:[] }
  const files = new Map<string, number>()
  const calls = new Map<string, {name: string; path?: string}>()
  const clean = (value: string) => prefix(String(JSON.parse(encode(value))),320)
  let index = 0
  for (const [i,m] of messages.entries()) {
    if (m.role === "assistant") {
      // Chat Completions 会回传推理字段。只统计长度，不交给日志编码器。
      if (m.reasoning_content) c.replayedReasoning=(c.replayedReasoning ?? 0)+estimate(m.reasoning_content)
      c.history += estimate(JSON.stringify({role:m.role, content:m.content, tool_calls:m.tool_calls}))
      for (const call of m.tool_calls ?? []) {
        const { name, arguments: args } = call.function
        let path: string | undefined
        if (name === "read_file") {
          try {
            const value = JSON.parse(args)?.path
            if (typeof value === "string") path = clean(value)
          } catch { /* 参数错误时仍统计返回结果。 */ }
        }
        calls.set(call.id, { name: clean(name), path })
      }
      continue
    }
    const tokens = estimate(JSON.stringify(m))
    if (isReference(m)) c.summary = (c.summary ?? 0) + tokens
    else if (m.role === "tool") {
      c.results += tokens
      const { name, path } = calls.get(m.tool_call_id) ?? {name:"未知工具"}
      const groups=c.resultGroups ??= { reads:0, commands:0, other:0 }
      if (["read_file","Read","grep","glob","list_dir","repo_map","code_nav"].includes(name)) groups.reads+=tokens
      else if (["shell","process_output","run_tests","test_results"].includes(name)) groups.commands+=tokens
      else groups.other+=tokens
      if (path) files.set(path,(files.get(path) ?? 0)+tokens)
      c.largest.push({ name, path, tokens, index: ++index })
      calls.delete(m.tool_call_id)
    } else if (m.role === "system") c.system += tokens
    else if (i < start) c.history += tokens
    else c.user += tokens
  }
  c.files = [...files].map(([path,tokens])=>({path,tokens})).sort((a,b)=>b.tokens-a.tokens).slice(0,5)
  c.largest = c.largest.sort((a,b)=>b.tokens-a.tokens).slice(0,5)
  return c
}
