import type { LogItem } from "../../protocol"

export const phases = ["等待用户","验收命令","模型复核","模型请求","工具执行","其他"] as const

// 时间区间按起止点切片。审批在工具内部，优先归到等待；并行工具共享同一段墙钟时间。
export function breakdown(task: LogItem, items: LogItem[], now: number) {
  const total = task.duration ?? (task.state === "active" ? Math.max(0,now-task.started) : 0)
  const edges: { at: number; phase: number; delta: number }[] = []
  for (const i of items) {
    const phase = i.kind === "approval" && !(i.automatic ?? i.label === "自动允许") ? 0 :
      i.kind === "check" ? 1 : i.kind === "http" ? i.review ? 2 : 3 : i.kind === "tool" ? 4 : -1
    if (phase < 0) continue
    const start = Math.max(0,i.started-task.started)
    const end = Math.min(total,i.started-task.started+(i.duration ?? (i.state === "active" ? now-i.started : 0)))
    if (end <= start) continue
    edges.push({ at:start,phase,delta:1 }, { at:end,phase,delta:-1 })
  }
  const values = phases.map(() => 0), active = phases.map(() => 0)
  active[5] = 1
  let prev = 0
  for (const e of edges.sort((a,b) => a.at-b.at)) {
    values[active.findIndex(n => n > 0)] += e.at-prev
    active[e.phase] += e.delta
    prev = e.at
  }
  values[5] += total-prev
  return { total, values }
}
