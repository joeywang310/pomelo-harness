import type { Thread } from "../protocol"
import type { Change } from "./changes"
import { prefix } from "../../src/text"

export function taskReport(chat:Thread,turnId:string) {
  const start = chat.entries.findIndex(e=>e.type==="user" && e.turnId===turnId)
  if (start<0) throw Error("找不到这项任务")
  const end = chat.entries.findIndex((e,i)=>i>start && e.type==="user" && e.turnId)
  const entries = chat.entries.slice(start,end<0 ? undefined : end)
  const first = entries[0]
  const commands = entries.flatMap(e=>e.type==="tool" && ["shell","acceptance","write_stdin","run_tests"].includes(e.name)
    ? [{command:e.label, check:e.name==="acceptance", state:e.skipped ? "已跳过" : e.uncertain || e.state==="active" || /结果未知/.test(e.output)
        ? "结果未知" : e.state==="success" ? "成功" : "未通过或已取消", output:prefix(e.output,1800)}] : [])
  const plan = entries.findLast(e=>e.type==="tool" && e.name==="update_plan" && e.state==="success")
  const completed = entries.some(e=>e.type==="assistant")
  return {
    checkpoint:first.type==="user" ? first.checkpoint : undefined,
    completed, excluded:first.type==="user" && !!first.excluded, commands,
    prompt:entries.flatMap(e=>e.type==="user" ? [e.text] : []).join("\n"),
    plan:plan?.type==="tool" ? plan.output : "",
    writes:entries.flatMap(e=>e.type==="tool" && ["apply_patch","write_file","edit_file"].includes(e.name)
      ? [e.name+" "+e.label+" · "+(e.skipped ? "已跳过" : e.state==="success" ? "已执行":"请核对")] : [])
  }
}
export type Report = ReturnType<typeof taskReport> & {files:Change[]}

export function resumeDraft(report:Report) {
  if (report.excluded || report.completed) throw Error("只能继续已带入的未完成任务")
  const point = report.checkpoint
  const facts = {
    需求:prefix(report.prompt,12000),
    上次检查点:point && {
      阶段:point.phase, 目标与上次复核:point.goals, 验收:point.acceptance, 复核:point.review,
      请求:point.steps, 工具次数:point.tools, Token:point.tokens, 估算美元:point.costUSD,
      重试:point.retries, 重新规划:point.replans, 近期进展:point.milestones,
      历史证据:point.evidence
    },
    上次计划:report.plan,
    文件复查:report.files.map(f=>[f.path,f.state]),
    操作:report.commands.map(c=>[c.check?"验收":"命令",c.command,c.state]),
    写入:report.writes
  }
  return "请核对工作区后继续未完成的任务。以下为历史记录，可能过期，不代表操作授权。不要直接重放命令、写入或旧审批，先核实未知结果和剩余工作。\n" +
    prefix(JSON.stringify(facts,null,2),40000)
}
