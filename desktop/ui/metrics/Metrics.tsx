import { useEffect, useState } from "react"
import { ChartNoAxesCombined, RefreshCw } from "lucide-react"
import { states } from "../logs/Logs"
import type { Dashboard, Query, Link } from "../../agent/metrics"
import { nameOf, useUI } from "../store"
import { Overview, Tools, Usage } from "./Panels"
import { Runs, Trace } from "./Traces"
import "./metrics.css"

const tabs = ["概览","执行链路","Token 与成本","工具分析"] as const
const initial: Query = { type:"metrics", days:0, page:0 }

export default function Metrics() {
  const threads = useUI(s=>s.view?.threads)
  const [tab, choose] = useState<typeof tabs[number]>("概览")
  const [query, setQuery] = useState(initial)
  const [snapshot, update] = useState<{ query: Query; data: Dashboard }>()
  const data = snapshot?.query === query ? snapshot.data : undefined
  const [error, fail] = useState("")
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState("")
  async function save() {
    setSaving(true)
    setMessage("")
    try {
      setMessage(await window.pomelo.send({...query, exportReport:true, ...(custom && {range:{from,to}})}))
    } catch { setMessage("导出失败，请检查保存位置和后台连接") }
    finally { setSaving(false) }
  }
  const [revision, refresh] = useState(0)
  const [run, open] = useState<Link>()
  const [custom, customize] = useState(false)
  const [start, begin] = useState("")
  const [end, finish] = useState("")
  const from = Date.parse(start), to = Date.parse(end)
  const invalid = custom && !(from < to)
  const offline = useUI(s=>s.offline)
  function reset() {
    customize(false)
    begin("")
    finish("")
    setQuery(initial)
  }
  const roots = [...new Set(threads?.map(t => t.root))]

  useEffect(() => {
    if (run || invalid || offline) return
    let live = true, timer: ReturnType<typeof setTimeout> | undefined, seq = 0
    async function load() {
      timer = undefined
      const ticket = ++seq
      try {
        const result: Dashboard = JSON.parse(await window.pomelo.send(custom ? {...query,range:{from,to}} : query))
        if (!live || ticket !== seq) return
        if (query.page && !result.runs.length) { setQuery({ ...query, page:0 }); return }
        update({query,data:result})
        fail("")
      } catch {
        if (live && ticket === seq) fail("读取观测数据失败，请检查后台连接并刷新。")
      }
    }
    const stop = window.pomelo.watch(e => {
      if (e.type === "logs" && !timer) timer = setTimeout(load,600)
    })
    load()
    return () => { live = false; stop(); clearTimeout(timer) }
  },[query,revision,threads?.length,run,custom,invalid,from,to,offline])

  function navigate(next: typeof tab, page = 0) {
    open(undefined)
    choose(next)
    if (page !== query.page) setQuery({ ...query, page })
  }
  function filter(key: "root" | "model" | "version" | "provider", label: string, values: string[]) {
    const value = query[key] ?? ""
    return <select aria-label={label} value={value} title={value || label}
      onChange={e=>setQuery({ ...query,page:0,[key]:e.target.value || undefined })}>
      <option value="">全部{label}</option>
      {[...new Set([...values,...(value ? [value] : [])])].map(v=>
        <option value={v} key={v} title={v}>{key === "root" && roots.filter(r=>nameOf(r)===nameOf(v)).length===1 ? nameOf(v) : v}</option>)}
    </select>
  }
  return <div className="mc">
    <div className="mc-tabs">{tabs.map(t =>
      <button key={t} aria-pressed={run ? t === "执行链路" : t===tab} onClick={()=>navigate(t)}>{t}</button>)}
      <span className="spacer"/>
      {!run && <button className="icon" title="刷新观测数据" onClick={()=>refresh(n=>n+1)}><RefreshCw size={15}/></button>}
    </div>
    <div className="mc-body" key={run?.run ?? tab+query.page}>
      <div className="mc-content">
        {run ? <Trace run={run} back={()=>open(undefined)}/> : <>
          <div className="mc-filters">
            <select aria-label="时间范围" value={custom ? "custom" : query.days}
              onChange={e=>{
                customize(e.target.value === "custom")
                setQuery({...query,page:0,days:(Number(e.target.value)||0) as Query["days"]})
              }}>
              <option value={1}>今天</option><option value={7}>近 7 天</option>
              <option value={30}>近 30 天</option><option value={0}>全部时间</option><option value="custom">自定义</option>
            </select>
            {filter("root","项目",roots)}
            {filter("provider","供应商",snapshot?.data.providers ?? [])}
            {filter("model","模型",snapshot?.data.models ?? [])}
            {filter("version","版本",snapshot?.data.versions ?? [])}
            <select aria-label="执行状态" value={query.state ?? ""} onChange={e=>setQuery({
              ...query,page:0,state:e.target.value as Query["state"] || undefined
            })}><option value="">全部状态</option>
              {Object.entries(states).map(([key,label])=><option key={key} value={key}>{label}</option>)}
            </select>
            <button onClick={reset}>重置</button>
            <button disabled={saving || invalid || offline || !data?.count || !!error} onClick={save}
              title="保存全部匹配任务的 JSON 统计，项目和模型以编号表示，不含对话和文件内容">{saving ? "正在导出…" : "导出统计"}</button>
            <span role="status" className="muted">{message}</span>
            {custom && <div className="mc-range">
              <input type="datetime-local" aria-label="开始时间" value={start} onChange={e=>{begin(e.target.value);setQuery({...query,page:0})}}/>
              至 <input type="datetime-local" aria-label="结束时间" value={end} onChange={e=>{finish(e.target.value);setQuery({...query,page:0})}}/>
              <span>不含结束时刻</span>
            </div>}
          </div>
          {data?.warning && <p className="warning">{data.warning}</p>}
          {invalid ? <div className="mc-empty">请填写有效的时间范围，结束时间应晚于开始时间。</div> :
            offline ? <div className="mc-empty">后台已离线，请重新连接。</div> :
            error ? <div className="mc-empty">{error}</div> : !data ? <div className="mc-empty">正在读取本地日志…</div> :
            !data.count ? <div className="mc-empty"><ChartNoAxesCombined/><b>没有匹配的任务</b>
              <span>调整筛选范围，或在工作区发送一次任务。</span>
              <button className="secondary" onClick={reset}>查看全部时间</button></div> : <>
              {tab === "概览" && <Overview data={data} days={query.days}/>}
              {tab === "Token 与成本" && <Usage data={data} days={query.days}/>}
              {tab === "工具分析" && <Tools data={data} open={open}/>}
              {tab !== "工具分析" && <Runs data={data} page={query.page} recent={tab!=="执行链路"}
                go={page=>navigate("执行链路",page)} open={open}/>}
              <footer>本机 SQLite · 仅统计桌面任务 · 未采集的指标显示为 —</footer>
            </>}
        </>}
      </div>
    </div>
  </div>
}
