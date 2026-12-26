import { eventInfo, time } from "../metrics/format"
import { Fragment, useEffect, useRef, useState } from "react"
import { Activity, ArrowDownLeft, ArrowUpRight, ChevronDown, ChevronRight, CircleStop, ClipboardCheck,
  CheckCircle2, CircleAlert, Globe, Maximize2, RotateCcw, ShieldCheck, Wrench, LoaderCircle } from "lucide-react"
import type { LogItem, LogList } from "../../protocol"
import { send } from "../store"
import { LogDetail } from "./LogDetail"
import "./logs.css"

const icons = { task: ArrowUpRight, http: Globe, tool: Wrench, check: ClipboardCheck, approval: ShieldCheck,
  steer: ArrowUpRight, retry: RotateCcw, result: ArrowDownLeft }
export const states = { active: "执行中", success: "已完成", error: "失败", cancelled: "已停止", interrupted: "已中断" }
const filters = ["全部", "HTTP", "工具", "异常"]
export function Timeline({ task, items, open, now }: {
  task: LogItem; items: LogItem[]; open: (id: number) => void; now: number
}) {
  const [filter, select] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useEffect(() => {
    const el = list.current
    if (el && follow.current) el.scrollTop = task.state === "active" ? el.scrollHeight : 0
  }, [items.length, task.state])

  const rows = items.filter(i => !filter || (filter === 1 ? i.kind === "http" :
    filter === 2 ? ["tool","check"].includes(i.kind) : ["error","cancelled","interrupted"].includes(i.state)))
  const duration = task.duration ?? Math.max(1, now - task.started)
  return <>
    <div className="log-filters">{filters.map((label,i) => <button key={label} aria-pressed={i === filter}
      onClick={() => { select(i); list.current?.scrollTo(0,0) }}>{label}</button>)}</div>
    <div className="log-list" ref={list} onScroll={e => {
      const el = e.currentTarget
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 30
    }}>
      {rows.map((item, i) => {
        const active = item.state === "active"
        const failed = item.state === "error"
        const info = eventInfo(item)
        const Icon = active ? LoaderCircle : failed ? CircleAlert :
          item.state === "cancelled" || item.state === "interrupted" ? CircleStop : icons[item.kind]
        const ms = item.duration ?? (active ? Math.max(0, now - item.started) : 0)
        const offset = Math.max(0, item.started - task.started)
        // 各色条共用任务起点与总时长。审批嵌在工具执行里，时间范围也允许重叠。
        const span = Math.max(1, duration, offset + ms)
        return <Fragment key={item.id}>
          {rows[i-1]?.step !== item.step && <h4 className="log-round">
            {item.step ? "第 " + item.step + " 轮" : "准备任务"}<span/>+{time(offset)}</h4>}
          <button className={"log-row kind-" + item.kind + " state-" + item.state} onClick={() => open(item.id)}
            title={states[item.state] + " · " + new Date(item.started).toLocaleTimeString() + "\n" + item.note + "\n" + info}>
            <span className="log-icon"><Icon className={active ? "spin" : ""}/></span>
            <span className="log-row-text">
              <span><b className="truncate">{item.label}</b>
                {item.status && <em>HTTP {item.status}</em>}
                <small>{item.executed === false ? "未启动" : active ? "执行中" : item.state === "interrupted" ? "已中断" : time(ms)}</small>
              </span>
              <span className="truncate">{item.note || states[item.state]}</span>
              {info && <small className="log-metrics">{info}</small>}
              <span className="log-bar"><i style={{left:100*offset/span+"%",width:100*ms/span+"%"}}/></span>
            </span>
            <ChevronRight/>
          </button>
        </Fragment>
      })}
      {!rows.length && <p className="log-none">{filter === 3 ? "本次任务暂无异常" : "暂无匹配记录"}</p>}
    </div>
  </>
}

export function useLogs(id: string, run?: string, entry?: number) {
  const [data, update] = useState<LogList>()
  const [selected, open] = useState<number | undefined>(entry)
  const [now, tick] = useState(Date.now)
  const task = run ? data?.tasks.find(t => t.run === run) : data?.tasks[0]
  useEffect(() => {
    // 只在日志面板可见时订阅。合并同一批工具事件，丢弃切换会话或任务前的迟到响应。
    let live = true, seq = 0, timer: ReturnType<typeof setTimeout> | undefined
    async function load() {
      timer = undefined
      const n = ++seq
      const result = await send({ type: "logs", id, run })
      if (live && n === seq) {
        update(result ? JSON.parse(result) : { tasks:[], items:[], warning:"日志读取失败" })
        tick(Date.now())
      }
    }
    const stop = window.pomelo.watch(e => {
      if (e.type === "logs" && e.id === id && !timer) timer = setTimeout(load, 45)
    })
    load()
    return () => { live = false; stop(); clearTimeout(timer) }
  }, [id,run])
  useEffect(() => {
    if (task?.state !== "active") return
    const t = setInterval(() => tick(Date.now()), 500)
    return () => clearInterval(t)
  }, [task?.state])
  return { task, data, now, selected, open }
}

export function Logs({ id }: { id: string }) {
  const [run, pick] = useState<string>()
  const { task, data, now, selected, open } = useLogs(id,run)
  if (!data || !task) return <div className="blank log-empty"><Activity/>
    <b>{data ? "暂无执行日志" : "正在读取日志…"}</b>
    {data && <span>{data.warning || "发送任务后，在这里逐轮查看模型请求、工具调用和验收结果。"}</span>}
  </div>
  const { tasks } = data
  const items = data.items.filter(item => item.run === task.run)
  const requests = items.filter(i => i.kind === "http")
  const counts = requests.flatMap(i => i.usage?.total ?? i.tokens ?? [])
  const rows = [task,...items]
  const current = rows.find(i => i.id === selected)
  return <section className="run-log">
    <div className="log-pick">
      <label><select aria-label="选择任务日志" value={run === tasks[0]?.run ? "" : run ?? ""} onChange={e => {
        open(undefined); pick(e.target.value || undefined)
      }}>{tasks.map((t,i) => <option key={t.id} value={i ? t.run : ""}>
        {i ? "第 " + (tasks.length-i) + " 次" : "最新"} · {t.label}
      </option>)}</select><ChevronDown/></label>
      <button className="icon" title="展开执行日志" onClick={() => open(task.id)}><Maximize2/></button>
    </div>
    <div className="log-overview">
      <div className="log-model"><span className="truncate" title={task.note}>{task.note}</span>
        <span className={"log-state " + task.state}>{task.state === "success" ? <CheckCircle2/> : <i/>}{states[task.state]}</span></div>
      <div className="log-stats">
        <span><b>{requests.length}</b>模型请求</span>
        <span><b>{items.filter(i => i.kind === "tool").length}</b>工具调用</span>
        <span><b>{task.state === "interrupted" ? "—" : time(task.duration ?? now - task.started)}</b>总耗时</span>
        <span title="含预算计量器估算，缺失的轮次不计入"><b>{requests.some(i => i.usage?.source === "estimated") && "≈"}{counts.length ?
          counts.reduce((a,b) => a+b,0).toLocaleString() + (counts.length < requests.length ? "+" : "") : "—"}</b>Tokens</span>
      </div>
    </div>
    <Timeline key={task.id} task={task} items={items} open={open} now={now}/>
    <div className="log-footer">{data.warning || "本机记录 · 已隐藏认证信息与私有推理"}</div>
    {current && <LogDetail id={id} rows={rows} item={current} open={open}/>}
  </section>
}
