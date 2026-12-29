import { logEncoder } from "../providers/trace"
import { clip } from "../tools/shared"
import type { Outcome } from "./scheduler"
import type { TurnResult } from "./turn"

// Only built-in tools can supply these observations. Do not infer a passing check
// from model text, a retained output page, or a tool response containing JSON.
export interface Observation {
  status: "observed" | "passed" | "failed" | "unverified" | "stale" | "partial" | "denied"
  summary: string
  snapshotId?: string
  runId?: string
  target?: string
  shellBuild?:boolean
  location?: string
  requirements?: string[]
}
export interface ToolContext {
  // 只接受本地子进程 close 事件，不能从日志正文推断退出码。
  exited?: (code:number|null,signal:NodeJS.Signals|null)=>void
  testFailure?: ()=>void
  appliedPatch?: (targets:import("../tools/patch/parse").PatchTarget[])=>void
  pendingReads?: Map<string,Promise<string>>
  visibleReads?: import("../tools/files/sections").VisibleReads
  match?: (line:import("../tools/files/sections").SearchLine)=>void
  cover?: (read:import("../tools/files/sections").Coverage)=>void
  tokens: number
  observe: (value: Observation) => void
}
export interface Evidence extends Observation {
  callId: string
  name: string
  step: number
  requestedName?: string
}

const mask=logEncoder([],false)
export function wroteFiles(result:Outcome) {
  if (!result.ok || result.skipped || result.interrupted) return false
  if (result.name==="apply_patch") return result.appliedPatch ? result.appliedPatch.length>0 : result.output!=="No changes"
  return (result.name==="edit_file" || result.name==="write_file") && !result.output.startsWith("Unchanged ")
}

export function safeExcerpt(value:string, max=320) {
  const masked:string=JSON.parse(mask(value))
  return clip(masked.replace(/\btoken\s*[:=]\s*[^\s,]+/gi,"token=[redacted]")
    .replace(/\x1b\[[\d;]*m/g,"").replace(/[\x00-\x1f\x7f]/g," "),max)
}

// 模型的计划和工具实测分开保存。只带短摘要进入检查点和续办草稿。
export class EvidenceLog {
  private rows: Evidence[] = []
  private pending: string[] = []
  private failures = 0
  private changes = 0

  observe(result:Outcome,step:number) {
    const {name, requestedName, callId, output, ok, observation, args} = result
    if (result.skipped) return
    if (!ok) this.failures++
    if (name==="update_plan" && ok) {
      this.pending = output.split("\n").filter(line=>/^\[[ >!?]\]/.test(line)).map(line=>safeExcerpt(line,140))
    }
    const changed = wroteFiles(result)
    if (changed) this.changes++
    const path = (args as {path?:unknown} | null)?.path
    const row: Observation = observation ?? {
      status:result.refused ? "denied" : ok ? "observed" : "failed",
      summary: changed ? "已写入，须核对当前版本" : ok ? "已取得结果" : result.refused ? "未获授权" : "未执行成功，请核对工具记录",
      location: typeof path==="string" ? path : undefined
    }
    this.rows.push({...row, step, callId:safeExcerpt(callId,100), name:safeExcerpt(name,60), requestedName,
      summary:safeExcerpt(row.summary), location:row.location && safeExcerpt(row.location,220),
      target:row.target && safeExcerpt(row.target,200), requirements:row.requirements?.slice(0,12).map(x=>safeExcerpt(x,100))})
    // 长任务优先保留验证、写入和失败。不能让最后几次搜索淹没编译错误。
    if (this.rows.length>32) {
      const i=this.rows.findIndex(e=>e.status==="observed" && !e.requirements && !/write|edit|patch/.test(e.name))
      this.rows.splice(Math.max(0,i),1)
    }
  }

  invalidate(ids:string[]) {
    if (!ids.length) return
    this.rows=this.rows.map(e=>e.runId && ids.includes(e.runId) && e.status==="passed" ?
      {...e,status:"stale",summary:"验证已过期 · "+e.summary}:e)
  }

  snapshot() {
    return {version:1 as const, observations:[...this.rows], pending:[...this.pending]}
  }

  describe() {
    const relevant=this.rows.filter(e=>e.status!=="observed" || e.requirements?.length || e.runId)
    const checks=relevant.filter(e=>e.runId || e.name==="shell" && /Maven|javac/.test(e.summary))
    const samples = checks.length ? checks.slice(-4) : relevant.length ? relevant.slice(-4) : this.rows.slice(-2)
    return [
      ...samples.map(e=>(e.step?"第 "+e.step+" 步 ":"工程预读 ")+e.name+" · "+[e.location,e.summary].filter(Boolean).join(" ")),
      ...(this.pending.length ? ["待核对计划 · "+this.pending.slice(0,5).join("、")] : [])
    ].join("\n")
  }

  report(result:TurnResult, tools:number) {
    const {steps, acceptance} = result
    return [
      "阶段结果 · 尚未确认完成",
      "已用 "+(steps.main+steps.summary)+" 步，申请 "+tools+" 次工具调用，"+this.failures+" 次未成功，"+this.changes+" 次文件写入操作。",
      this.describe(),
      acceptance==="failed" ? "指定验收失败。" : acceptance==="pending" ? "指定验收未完成。" : "",
      "继续前请核对工作区和上述记录。未列出的要求仍需验证，不要直接重放操作。"
    ].filter(Boolean).join("\n")
  }
}
