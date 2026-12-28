import { useState, type ReactNode } from "react"
import { Activity, ChartColumn, Coins, Timer, Wrench } from "lucide-react"
import type { Dashboard, Query, Link } from "../../agent/metrics"
import { number, cost, tokens, usd, ms, pct } from "./format"

export function Stats({ rows }: { rows: [string,ReactNode,string][] }) {
  return <div className="mc-stats">{rows.map(([label,value,note]) =>
    <div key={label}><span>{label}</span><strong>{value}</strong><small>{note}</small></div>)}</div>
}

export function Strip({ parts }: { parts: [string,number,string][] }) {
  return <>
    <div className="mc-strip">{parts.map(([name,n],i) => n > 0 &&
      <i key={name} style={{flex:n,background:"var(--m"+i+")"}} title={name+" · "+parts[i][2]}/>)}</div>
    <div className="mc-legend">{parts.map(([name,,label],i) => <span key={name}>
      <i style={{background:"var(--m"+i+")"}}/>{name} <b>{label}</b></span>)}</div>
  </>
}

function Trend({ data, days, usage }: { data: Dashboard; days: Query["days"]; usage: boolean }) {
  const [mode, change] = useState(usage ? "Token" : "任务")
  const daily = new Map(data.days.map(d => [d.day,d]))
  const dates = days ? Array.from({length:days},(_,i) => {
    const d = new Date()
    d.setDate(d.getDate()-days+1+i)
    return d.toLocaleDateString("sv-SE")
  }) : [...daily.keys()]
  const bars = dates.map(day => {
    const d = daily.get(day)
    const value = !d ? 0 : mode === "任务" ? d.count : mode === "Token" ? d.total : d.cost
    const detail = !d ? "无任务" : mode === "任务" ? d.completed + " / " + d.count + " 已完成" :
      mode === "Token" ? tokens(d) + " Token" : cost(d)
    return { day, value, detail }
  })
  const max = bars.reduce((m,b) => Math.max(m,b.value),0)
  return <section className="mc-card">
    <div className="mc-head"><h3><ChartColumn/>每日趋势</h3>
      <div className="mc-switch">{["任务","Token","费用"].map(s =>
        <button key={s} aria-pressed={mode===s} onClick={()=>change(s)}>{s}</button>)}</div></div>
    {mode === "费用" && !data.totals.priced || mode === "Token" && !data.totals.measured ?
      <p className="mc-note">所选范围内暂无{mode}数据</p> :
      <div className="mc-chart">{bars.map(({day,value,detail},i) => <div key={day} title={day+" · "+detail}>
        <div><i style={{height:max && value ? Math.max(2,100*value/max)+"%" : "0"}}>
          {value > 0 && bars.length <= 7 && <b>{mode === "费用" ? usd(value) : number(value)}</b>}
        </i></div>
        <small>{bars.length <= 8 || i%5 === 0 ? day.slice(5).replace("-","/") : " "}</small>
      </div>)}</div>}
    <p className="mc-note">{days ? "按本地任务开始日统计" : "仅展示有任务的日期"} · {mode === "费用" ? "仅计已配置价格的请求" :
      mode === "Token" ? "含估算，缺失用量不计入" : "按当前执行状态筛选"}</p>
  </section>
}

type Props = { data: Dashboard; days: Query["days"] }

export function Overview({ data: d, days }: Props) {
  const { states: s, totals: u, latencies: l } = d
  const ended = d.count-s.active
  const calls = d.ranking.reduce((a,t)=>a+t.calls,0)
  return <>
    <Stats rows={[
      ["任务总数",number(d.count),u.requests+" 次请求 · "+calls+" 次工具调用"],
      ["验收通过率",pct(d.passed,d.checked),d.checked ? d.passed+" / "+d.checked+" 通过 · "+d.firstPassed+" 首次通过" : "暂无已结束的验收结果"],
      ["平均任务耗时",ms(d.durations.mean),"P95  "+ms(d.durations.p95)+" · "+d.durations.samples+" 次计时"],
      ["累计 Token",tokens(u),u.estimatedTotals+" 次估算 · "+(u.requests-u.measured)+" 次缺失"],
      ["预估费用 · USD",cost(u),u.priced+" / "+u.requests+" 次请求已计价"]
    ]}/>
    <div className="mc-grid">
      <Trend data={d} days={days} usage={false}/>
      <section className="mc-card">
        <h3><Activity/>任务状态</h3>
        <Strip parts={[["已完成",s.success,number(s.success)],["执行中",s.active,number(s.active)],
          ["已停止",s.cancelled,number(s.cancelled)],["失败",s.error,number(s.error)],["已中断",s.interrupted,number(s.interrupted)]]}/>
        <div className="mc-kv">
          <span>完成率 {s.success}/{ended} <b>{pct(s.success,ended)}</b></span>
          <span>完成且通过 <b>{d.completedAndPassed}</b></span>
          <span>补充指令 <b>{d.steers}</b></span><span>退回重试 <b>{d.retries}</b></span></div>
        <p className="mc-note">完成率只计已结束任务，其中 {ended-d.checked} 次无验收结论，未计入通过率。</p>
      </section>
    </div>
    <div className="mc-grid">
      <section className="mc-card">
        <h3><Timer/>模型响应 <small>{l.samples} 次成功请求</small></h3>
        <div className="mc-kv"><span>请求 P50 <b>{ms(l.p50)}</b></span><span>请求 P95 <b>{ms(l.p95)}</b></span>
          <span>响应头 P50 <b>{ms(d.headers.p50)}</b></span><span>响应头 P95 <b>{ms(d.headers.p95)}</b></span>
          <span title="已上报的输出 Token 除以对应请求的全程耗时，含网络等待">端到端输出 <b>{d.outputPerSecond == null ? "—" : d.outputPerSecond.toFixed(1)+" Token/s"}</b></span>
          <span>请求失败率 <b>{pct(u.errors,l.samples+u.errors)}</b></span></div>
        <p className="mc-note">{u.requests} 次请求{u.reviews>0 && " · "+u.reviews+" 次历史复核"} · {u.errors} 次请求失败 · 非流式，未采集首 Token</p>
      </section>
      <section className="mc-card">
        <h3>异常事件 <small>包括后续已恢复的异常</small></h3>
        {d.issues.length ? d.issues.map(([name,n]) => <div className="mc-issue" key={name}>
          {name}<span><i style={{width:100*n/d.issues[0][1]+"%"}}/></span><b>{number(n)}</b></div>) :
          <p className="mc-note">没有模型、工具或验收错误。</p>}
      </section>
    </div>
  </>
}

export function Usage({ data: d, days }: Props) {
  const u = d.totals
  const detail = (n: number, samples = u.detailed) => number(samples ? n : undefined)
  return <>
    <Stats rows={[
      ["累计 Token",tokens(u),u.measured+" / "+u.requests+" 次有用量"],
      ["预估费用 · USD",cost(u),u.priced+" 次已计价 · "+(u.requests-u.priced)+" 次未计价"],
      ["缓存读取占输入",pct(u.cacheRead,u.cacheInput),detail(u.cacheRead,u.samples.cacheRead)+" 缓存读取 Token"],
      ["推理 Token",detail(u.reasoning,u.samples.reasoning),"仅计上报值，包含在输出内"]
    ]}/>
    <div className="mc-grid">
      <Trend data={d} days={days} usage/>
      <section className="mc-card"><h3><Coins/>Token 构成</h3>
        <Strip parts={[["普通输入",u.input,detail(u.input)],["输出",u.output,detail(u.output)],
          ["缓存读",u.cacheRead,detail(u.cacheRead,u.samples.cacheRead)],["缓存写",u.cacheWrite,detail(u.cacheWrite,u.samples.cacheWrite)]]}/>
        <p className="mc-note">{u.detailed} 次请求有明细，其中 {u.estimated} 次含估算。缓存读、缓存写、推理分别有 {u.samples.cacheRead}、{u.samples.cacheWrite}、{u.samples.reasoning} 次上报。仅有总数的旧日志不参与拆分。</p>
      </section>
    </div>
    <section className="mc-card"><h3>按供应商和模型汇总</h3>
      <div className="mc-scroll"><table><thead><tr>{["供应商 / 模型","请求","普通输入","输出","缓存读","缓存写","推理","总 Token","费用"].map(k=><th key={k}>{k}</th>)}</tr></thead>
        <tbody>{d.groups.map(g=><tr key={JSON.stringify([g.provider,g.model])}>
          <td><b>{g.model}</b><small>{g.provider}</small></td><td>{g.requests}</td>
          <td>{detail(g.input,g.detailed)}</td><td>{detail(g.output,g.detailed)}</td>
          {(["cacheRead","cacheWrite","reasoning"] as const).map(k=>
            <td key={k} title={g.samples[k]+" 次上报"}>{detail(g[k],g.samples[k])}</td>)}
          <td>{tokens(g)}</td><td>{cost(g)}</td>
        </tr>)}</tbody>
      </table></div>
      <p className="mc-note">≈ 表示含估算，+ 表示仅有部分请求数据。费用按请求发生时的模型单价计算，可在「设置 → Agent 预设」配置。</p>
    </section>
  </>
}

export function Tools({ data: d, open }: { data: Dashboard; open: (link: Link)=>void }) {
  const tools = d.ranking
  const sum = (key: "success" | "errors" | "calls" | "truncated" | "captured" | "refused") => tools.reduce((a,t) => a+t[key],0)
  if (!tools.length) return <div className="mc-empty"><Wrench/>当前范围没有工具调用</div>
  const errors = sum("errors"), success = sum("success")
  return <>
    <Stats rows={[
      ["工具调用",number(sum("calls")),"任务内去重占用 "+ms(d.occupied)],
      ["调用成功率",pct(success,success+errors),errors+" 次失败 · "+sum("refused")+" 次拒绝或禁用"],
      ["峰值并发",number(d.peak),"单个任务内同时执行的工具数"],
      ["输出裁剪率",pct(sum("truncated"),sum("captured")),sum("truncated")+" / "+sum("captured")+" 次已记录"]
    ]}/>
    <section className="mc-card"><h3><Wrench/>工具调用排行</h3>
      <div className="mc-scroll"><table><thead><tr>{["工具 / 调度","调用","成功率","失败","取消","峰值","排队均值","耗时均值","P95","裁剪","字符 / 估算 Token"].map(k=><th key={k}>{k}</th>)}</tr></thead>
        <tbody>{tools.map(t=><tr key={JSON.stringify([t.name,t.lane])}>
          <td><code>{t.name}</code><small>{t.lane ?? "旧版"}</small><span className="mc-rank"><i style={{width:100*t.calls/tools[0].calls+"%"}}/></span></td>
          <td>{t.calls}</td><td>{pct(t.success,t.success+t.errors)}</td><td>{t.errorRun ? <button className="mc-error" title="查看最近失败" onClick={()=>open(t.errorRun!)}>{t.errors}</button> : 0}</td><td>{t.cancelled}</td>
          <td>{number(t.peak)}</td><td title={t.wait.samples+" 个样本"}>{ms(t.wait.mean)}</td><td title={t.duration.samples+" 个样本"}>{ms(t.duration.mean)}</td><td>{ms(t.duration.p95)}</td>
          <td>{t.captured ? t.truncated : "—"}</td><td>{t.captured ? number(t.raw)+" → "+number(t.sent) : "—"}
            <small>{t.captured ? number(t.rawTokens)+" → "+number(t.sentTokens) : "—"}</small></td>
        </tr>)}</tbody></table></div>
      <p className="mc-note">最后一列为裁剪前 → 回填后。点击失败次数查看最近一次异常。成功率只计成功和失败。排队包含等待并发名额与独占操作的时间，单次耗时从开始调用算起，包含审批等待。</p>
    </section>
  </>
}
