import { ChevronDown, Square } from "lucide-react"
import type { Thread } from "../../protocol"
import { send } from "../store"

const count = (value: number, max?: number) => value.toLocaleString() + (max ? " / " + max.toLocaleString() : "")

/** 统计随任务保存，进程句柄只存在于当前会话，不从历史记录恢复控制权。 */
export function Activity({ chat }: { chat: Thread }) {
  const { running, stats: s } = chat
  if (!s && !running?.length) return null
  const task=chat.entries.findLast(e=>e.type==="user" && e.turnId)
  const limit=task?.type==="user" ? task.checkpoint?.stepLimit : undefined
  return <div className="activity">
    {!!running?.length && <div className="running-commands">
      {running.map(job => <div key={job.id}>
        <span>{job.tty ? "TTY" : "后台"}</span>
        <code className="truncate" title={job.command}>{job.command}</code>
        <button title="停止后台进程" onClick={() => send({ type: "stopProcess", id: chat.id, processId: job.id })}>
          <Square size={10} fill="currentColor"/>停止</button>
      </div>)}
    </div>}
    {s && <details className="meter">
      <summary>
        {limit && <span className="truncate">步数 {count(chat.step,limit)}</span>}
        <span className="truncate">{s.estimated ? "约 " : ""}{count(s.total, s.limits.maxTokens)} Tokens</span>
        <span className="truncate">{s.costUSD === undefined ? "费用未知" : "≈ $" + Number(s.costUSD.toFixed(6)) +
          (s.limits.maxCostUSD ? " / $" + s.limits.maxCostUSD : "")}</span>
        <span className="truncate">工具 {count(s.toolCalls, s.limits.maxToolCalls)}</span>
        <ChevronDown size={12}/>
      </summary>
      <div>输入 {count(s.input)} · 输出 {count(s.output)}（含推理 {count(s.reasoning)}） · 缓存读取 {count(s.cacheRead)} · 缓存写入 {count(s.cacheWrite)}</div>
      <div>{s.estimated ? "部分用量由本机估算。" : ""}{s.costUSD === undefined ? "在 Agent 预设填写模型单价可估算费用。" : "仅估算模型费用，以供应商账单为准。"}</div>
    </details>}
    {s?.warning && <small>{s.warning}</small>}
  </div>
}
