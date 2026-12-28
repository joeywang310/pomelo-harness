import { clip } from "../tools/shared"

export interface Goal {
  text: string
}

// 只从用户原文提取，计划、工具输出和验收日志均不能增加或删除目标。
// 不猜测代码块内的列表。过长的要求仍由原始消息提供，清单仅作索引。
function checklist(text: string) {
  const items:string[] = []
  let fence = ""
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    const marker = line.match(/^(`{3,}|~{3,})/)?.[1]
    if (marker) {
      if (!fence) fence = marker
      else if (marker.startsWith(fence)) fence = ""
      continue
    }
    if (fence) continue
    const match = line.match(/^(?:[-*+]\s+|\d{1,3}[.)、]\s*)(?:\[ \]\s*)?(.+)$/)
    if (match && !/^\[[xX]\]/.test(match[1])) items.push(match[1])
  }
  return items
}

export class TaskGoal {
  private items: Goal[] = []

  constructor(prompt:string) { this.add(prompt) }

  add(text:string) {
    const list = checklist(text)
    // 仅在明确的并列请求中分段。其余自然语言保留原文。
    const parts = list.length >= 2 ? list :
      /(?:实现|增加|添加|修复|完成|支持|开发|编写|优化|修改)/.test(text) && !text.includes("\n")
        ? text.split(/、|[，,]\s*(?:并且?|再|同时|还要)/).filter(Boolean) : [text]
    for (const part of parts) {
      const label = clip(part.trim(),240)
      if (this.items.length > 12) break
      if (label && !this.items.some(item=>item.text===label)) this.items.push({text:label})
    }
    if (this.items.length > 12) this.items.splice(11, this.items.length-11, { text:"其余要求见用户原文 / Remaining requirements in the user messages" })
  }

  snapshot() { return this.items.map(item=>({...item})) }
}
