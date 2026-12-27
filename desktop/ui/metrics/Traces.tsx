import { useState } from "react"
import { verdicts, type Verdict } from "../../verdicts"
import { ArrowLeft, ChevronLeft, ChevronRight, GitBranch } from "lucide-react"
import type { Dashboard, Run, Link } from "../../agent/metrics"
import { Timeline, states, useLogs } from "../logs/Logs"
import { LogDetail } from "../logs/LogDetail"
import { useUI, nameOf } from "../store"
import { cost, ms, number, pct, stamp, tokens, usd } from "./format"
import { Strip } from "./Panels"
import { breakdown, phases } from "./phases"

export function Runs({ data, page, go, open, recent }: {
  data: Dashboard; page: number; go: (page: number) => void; open: (r: Run) => void; recent: boolean
}) {
  const threads = useUI(s => s.view?.threads)
  const pages = Math.ceil(data.count/data.pageSize)
  return <section className="mc-card">
    <div className="mc-head"><h3><GitBranch/>{recent ? "最近任务" : "执行链路"}<small>{data.count} 次任务</small></h3>
      {recent ? <button onClick={() => go(0)}>查看全部<ChevronRight size={14}/></button> :
        pages > 1 && <div className="mc-pages">
          <button className="icon" title="上一页" disabled={!page} onClick={()=>go(page-1)}><ChevronLeft/></button>
          {page+1} / {pages}
          <button className="icon" title="下一页" disabled={page+1>=pages} onClick={()=>go(page+1)}><ChevronRight/></button>
        </div>}</div>
    <div className="mc-scroll"><table className="mc-runs"><thead><tr>
      {["任务 / 项目","模型","执行状态","实际效果","验收","请求 / 工具","轮次","耗时","Token","费用"].map(k=><th key={k}>{k}</th>)}
    </tr></thead><tbody>
      {data.runs.slice(0,recent ? 5 : undefined).map(r => {
        const thread = threads?.find(t=>t.id===r.chat)
        const root = thread?.root
        return <tr key={r.run} onClick={()=>open(r)}>
          <td><button title={r.label}>{r.label}</button><small title={root}>{stamp(r.started)} · {root && nameOf(root)} · {thread?.title}</small></td>
          <td title={r.model}>{r.model}<small>{r.provider}</small></td>
          <td><span className={"log-state "+r.state}>{states[r.state]}</span></td>
          <td>{r.verdict}</td><td>{r.check}</td><td>{r.usage.requests} / {r.calls}</td><td>{r.steps}</td><td>{ms(r.duration)}</td><td>{tokens(r.usage)}</td><td>{cost(r.usage)}</td>
        </tr>
      })}
    </tbody></table></div>
  </section>
}

export function Trace({ run, back }: { run: Link; back: () => void }) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  async function rate(verdict: Verdict) {
    setSaving(true)
    setError(false)
    try { await window.pomelo.send({type:"rateRun",id:run.chat,run:run.run,verdict}) }
    catch { setError(true) }
    finally { setSaving(false) }
  }
  const { task, data, now, selected, open } = useLogs(run.chat,run.run,run.entry)
  if (!task || !data) return <button onClick={back}><ArrowLeft/>{data ? (data.warning || "未找到记录") + " · 返回列表" : "正在读取链路…"}</button>
  const d = task.diagnostics
  const { items } = data
  const rows = [task,...items]
  const entry = rows.find(i => i.id === selected)
  const { values, total } = breakdown(task,items,now)
  const requests = items.filter(i => i.kind === "http")
  return <>
    <div className="mc-head mc-back">
      <button onClick={back}><ArrowLeft/>返回列表</button>
      <span className="muted">{stamp(run.started)} · {run.provider} · {run.model} · {run.version}</span>
    </div>
    <section className="mc-card">
      <div className="mc-head"><button className="mc-task" onClick={()=>open(task.id)} title={task.label}>{task.label}</button>
        <span className={"log-state "+task.state}>{states[task.state]}</span></div>
      <p className="mc-note selectable">Trace ID　{run.run}</p>
      {task.state !== "active" && !d?.manual && <div className="mc-filters">
        <span>实际效果</span>
        <select aria-label="实际效果" disabled={saving} value={task.verdict ?? "未评价"}
          onChange={e=>rate(e.target.value as Verdict)}>
          {verdicts.map(v=><option key={v}>{v}</option>)}
        </select>
        {error && <span role="alert">评价保存失败，请重试</span>}
      </div>}
      {d && <p className="mc-note">
        {d.manual ? "手动压缩" : "目标 "+number(d.goals)+" · 步数上限 "+d.maxSteps+" · 复核 "+
          (d.review ? {none:"未执行",pending:"待定",failed:"未通过",passed:"通过"}[d.review] : "—")}
        {" · 网络重试 "+d.recoveries+" 次（计划等待 "+ms(d.backoffMs)+"） · 压缩 "+d.compactions+
          " 次 · 折叠 "+d.folded+" 条工具结果（估算减少 "+number(d.savedTokens)+" Token）"}
      </p>}
      {total > 0 && <>
        <h3>耗时分布 <small>共 {ms(total)} · 并发区间去重，审批单独计时</small></h3>
        <Strip parts={phases.map((p,i)=>[p,values[i],ms(values[i])+" · "+pct(values[i],total)])}/>
      </>}
    </section>
    {!!requests.length && <section className="mc-card">
      <h3>逐轮用量 <small>点击轮次查看请求与响应</small></h3>
      <div className="mc-scroll"><table><thead><tr>
        {["轮次","响应头","请求耗时","普通输入","输出","缓存读","缓存写","推理","总 Token","费用"].map(k=><th key={k}>{k}</th>)}
      </tr></thead><tbody>{requests.map(r => {
        const u = r.usage
        return <tr key={r.id}><td><button onClick={()=>open(r.id)}>第 {r.step} 轮{r.review && " · 复核"}</button></td>
          <td>{ms(r.headersMs)}</td><td>{ms(r.requestMs ?? r.duration)}</td>
          <td>{u?.estimated && "≈"}{number(u?.input)}</td><td>{u?.estimated && "≈"}{number(u?.output)}</td>
          {(["cacheRead","cacheWrite","reasoning"] as const).map(k=>
            <td key={k}>{number(u?.fields?.[k] ? u[k] : undefined)}</td>)}
          <td>{u?.source === "estimated" && "≈"}{number(u?.total ?? r.tokens)}
            <small>{u ? { reported:"上报",derived:"合计",estimated:"估算" }[u.source] : r.tokens != null ? "旧版" : "未知"}</small></td><td>{usd(u?.costUSD)}</td>
        </tr>
      })}</tbody></table></div>
    </section>}
    <section className="mc-card mc-timeline">
      <h3>事件时间线 <small>点击事件查看脱敏详情</small></h3>
      <Timeline task={task} items={items} now={now} open={open}/>
    </section>
    {entry && <LogDetail id={run.chat} rows={rows} item={entry} open={open}/>}
  </>
}
