import { send, set, toast, useUI } from "../store"
import { contextBudget, windowHint, windowKey, windowSize } from "../../../src/runtime/context/policy"
import { useEffect, useId, useRef, useState } from "react"
import { ChevronLeft, ChevronRight, Settings2, X } from "lucide-react"
import { estimatedSize, inputSize, type ContextSnapshot } from "../../../src/runtime/context"
import { estimate } from "../../../src/runtime/output/estimate"
import type { LogItem, Thread } from "../../protocol"
import { useLogs } from "../logs/Logs"
import "./context.css"

const categories = [
  ["system","System Prompt","#6189cd"], ["tools","工具定义","#9b82cf"], ["user","用户消息","#d99b40"],
  ["history","历史对话","#46a38c"], ["results","工具返回结果","#ec7851"], ["summary","历史摘要","#688998"],
  ["replayedReasoning","回传推理","#be7997"]
] as const
const number = (n: number) => n.toLocaleString("en-US")
const fraction = (n: number, total: number) => total ? n / total : 0
function pct(n: number, total: number) {
  const value = 100 * fraction(n,total)
  if (value > 0 && value < 0.1) return "<0.1%"
  return Number(value.toFixed(1)) + "%"
}

function Breakdown({ row }: { row: Round }) {
  const c = row.context
  const local = estimatedSize(c), total = inputSize(c)
  const read = row.usage?.fields?.cacheRead ? row.usage.cacheRead : undefined
  const write = row.usage?.fields?.cacheWrite ? row.usage.cacheWrite : undefined
  // 累计取整，保证各项之和与上报输入一致。
  let sum = 0
  const parts = categories.filter(([key])=>(key!=="summary" && key!=="replayedReasoning") || c[key]).map(([key,label,color]) => {
    const start = Math.round(total * fraction(sum,local))
    sum += c[key] ?? 0
    return { key, label, color, value:Math.round(total * fraction(sum,local))-start, width:pct(c[key] ?? 0,local) }
  })
  const rankSize = (tokens: number) => number(Math.round(parts.find(p=>p.key==="results")!.value * fraction(tokens,c.results)))
  return <>
    <div className="ctx-line"><b>输入构成</b><span>{c.reported == null ? "估算" : "上报"} {number(total)} Token</span></div>
    <div className="ctx-strip">{parts.map(({ key,label,color })=>
      <i key={label} style={{background:color,flex: c[key]}}/>)}</div>
    {parts.map(({ label,color,value,width })=><div className="ctx-part" key={label}>
      <i style={{background:color}}/>{label}<span>{number(value)}</span><small>{width}</small>
    </div>)}
    {c.resultGroups && <p>工具结果中，文件与检索 {rankSize(c.resultGroups.reads)}，命令与测试 {rankSize(c.resultGroups.commands)}，其他 {rankSize(c.resultGroups.other)} Token。</p>}
    <p>分项按本地估算占比分摊。历史含往轮问答及本任务的模型回复，用户消息含本任务的运行提示。</p>
    <div className="ctx-line ctx-cache"><b>缓存命中</b>
      <span>{read == null ? "未上报" : number(read) + " Token" + (total ? " · "+pct(read,total) : "")}
        {write != null && " · 写入 "+number(write)}</span></div>
    <div className="ctx-line"><b>占用最大的文件和工具结果</b><small>估算 Token</small></div>
    {!c.largest.length && <p>这一轮没有回填工具结果</p>}
    {c.files.map(f=><div className="ctx-rank" key={f.path}>
      <small>文件</small><span className="truncate" title={f.path}>{f.path}</span>{rankSize(f.tokens)}</div>)}
    {c.largest.map(r=><div className="ctx-rank" key={r.index}>
      <small>#{r.index}</small><span className="truncate" title={r.path}>{r.name}{r.path && " · "+r.path}</span>{rankSize(r.tokens)}</div>)}
    {!!c.largest.length && <p>文件合并同一路径的 read_file 返回，结果按回填顺序编号。两榜各取前五，互有重叠。</p>}
  </>
}

type Round = LogItem & { context: ContextSnapshot }
function Rounds({ id }: { id: string }) {
  const [run, choose] = useState<string>()
  const [entry, pick] = useState<number>()
  const { task, data } = useLogs(id,run)
  if (!data) return <p>读取轮次…</p>
  if (!data.tasks.length) return <p>{data.warning || "发送消息后，这里将显示各轮输入构成和增长趋势。"}</p>
  const rounds = data.items.filter((r):r is Round=> r.kind === "http" && r.run === task?.run && !!r.context)
  const current = rounds.find(r=>r.id===entry) ?? rounds.findLast(r=>!r.review && !r.compact) ?? rounds.at(-1)
  const index = current ? rounds.indexOf(current) : -1
  const peak = Math.max(1,...rounds.map(r=>inputSize(r.context)))
  const delta = current && index > 0 ? inputSize(current.context)-inputSize(rounds[index-1].context) : undefined
  return <div className="ctx-rounds">
    <select aria-label="上下文任务" value={run ?? ""} onChange={e=>{choose(e.target.value || undefined);pick(undefined)}}>
      {data.tasks.map((t,i)=><option key={t.run} value={i ? t.run : ""}>
        {i ? new Date(t.started).toLocaleString() : "最新任务"} · {t.model} · {t.label}</option>)}
    </select>
    {data.warning && <p>{data.warning}</p>}
    {!current ? <p>{task?.state==="active" ? "等待本次模型请求…" : "本任务没有上下文快照，旧日志不补算。"}</p> : <>
      <div className="ctx-line"><b>上下文增长趋势</b>
        <div className="ctx-step">
          <button className="icon" title="上一轮" disabled={!index} onClick={()=>pick(rounds[index-1].id)}><ChevronLeft/></button>
          第 {current.step} 轮{current.compact ? " · 压缩" : current.review && " · 复核"}
          <button className="icon" title="下一轮" disabled={index===rounds.length-1} onClick={()=>pick(rounds[index+1].id)}><ChevronRight/></button>
        </div>
      </div>
      <div className="ctx-trend">{rounds.map(r=>{
        const label = "第 "+r.step+" 轮"+(r.compact?" · 压缩":r.review?" · 复核":"")+" · "+number(inputSize(r.context))+" Token"
        return <button key={r.id} title={label} aria-label={label} aria-pressed={r===current} onClick={()=>pick(r.id)}>
          <i style={{ height:Math.max(4,100*inputSize(r.context)/peak)+"%" }}/>
        </button>
      })}</div>
      <div className="ctx-line ctx-caption"><small>共 {rounds.length} 轮 · 点击柱形查看</small>
        <small>{delta != null && "较上轮 "+(delta>0?"+":"")+number(delta)+" Token"}</small></div>
      {current.compact && <p>压缩请求 · {current.provider} · {current.model}，不带工具定义。</p>}
      {current.review && <p>复核只携带当前任务，不含工具定义，不改变主会话占用。</p>}
      <Breakdown row={current}/>
    </>}
  </div>
}

export function Context({ chat, model, draft }: { chat: Thread; model: string; draft: string }) {
  const id = useId()
  const panel = useRef<HTMLDivElement>(null)
  const [open, show] = useState(false)
  const [editing, edit] = useState(false)
  const view = useUI(s=>s.view!)
  const providerId = chat.providerId ?? view.activeId
  const key = windowKey(providerId,model)
  const custom = view.windows[key]
  const hint = windowHint(model)
  const { window:limit, reserve, trigger } = contextBudget(model,custom,view.contextSettings)
  const save = async (size?: number) => {
    if (await send({type:"contextWindow",providerId,model,size}) !== undefined) edit(false)
  }
  useEffect(() => {
    // v0.7 保存在窗口中的覆盖值按模型迁移，失败时保留原值。
    const old = "contextWindow:"+key
    const legacy = windowSize.safeParse(Number(localStorage.getItem(old)))
    if (!custom && model && legacy.success) {
      send({type:"contextWindow",providerId,model,size:legacy.data}).then(result => {
        if (result !== undefined) localStorage.removeItem(old)
      })
    }
  }, [key,custom,providerId,model])
  const typed = draft.trim() ? estimate(JSON.stringify({role:"user",content:draft.trim()})) : 0
  const pins = chat.entries.flatMap(e=>e.type==="user" && e.decision && !e.excluded ? [e.decision] : [])
  const pinned = pins.length ? estimate(JSON.stringify(pins)) : 0
  const used = (chat.context?.tokens ?? 0) + typed + (chat.context?.restored || chat.context?.messagesOnly ? pinned : 0)
  const ratio = used/limit
  const label = pct(used,limit)
  const origin = custom ? "自定义" : hint ? "模型参考" : "暂按参考值"
  const title = "上下文占用约 "+label+" · "+number(used)+" / "+number(limit)+" Token（"+origin+"）"
  return <>
    <button className="ctx-trigger" popoverTarget={id} title={title} aria-label={title} aria-expanded={open}
      onClick={e=>{
        const rect = e.currentTarget.getBoundingClientRect()
        const style = panel.current!.style
        style.setProperty("--ctx-right", Math.max(12,innerWidth-rect.right)+"px")
        style.setProperty("--ctx-bottom",innerHeight-rect.top+7+"px")
      }}>
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" strokeWidth="2.5" aria-hidden="true">
        <circle cx="10" cy="10" r="8" stroke="currentColor" opacity=".2"/>
        {used>0 && <circle cx="10" cy="10" r="8" stroke={ratio>=.95?"var(--bad)":ratio>=.8?"var(--accent)":"var(--ok)"}
          pathLength="100" strokeDasharray={Math.min(100,100*ratio)+" 100"} strokeLinecap="round" transform="rotate(-90 10 10)"/>}
      </svg>{label}
    </button>
    <div id={id} ref={panel} className="ctx-panel" popover="auto" role="dialog" aria-label="上下文分析器"
      onToggle={e=>{show(e.newState==="open");edit(false)}}>
      {open && <>
        <div className="ctx-line"><strong>上下文分析器</strong>
          <button className="icon" title="关闭分析器" popoverTarget={id} popoverTargetAction="hide"><X/></button></div>
        <div className="ctx-line ctx-total"><strong>{label}</strong>
          <span>约 {number(used)} / {number(limit)} Token</span>
          <button className="icon" title="设置上下文窗口" aria-expanded={editing} onClick={()=>edit(!editing)}><Settings2/></button></div>
        <p>{model || "未选择模型"} · {origin}{!custom && !hint && "，请核对模型上限"}{typed>0 && " · 含草稿 "+number(typed)}</p>
        {!!pinned && <p>本会话固定 {pins.length} 项决定，正文约 {pinned} Token。</p>}
        <p>{chat.context?.restored ? "按摘要和完整问答估算，暂不含系统提示和工具定义。" :
          chat.context?.messagesOnly ? "按当前会话消息估算，暂不含工具定义。" :
          chat.context ? "按最近主请求输入与已完成的回答估算。" : "首次请求前仅估算草稿。"}</p>
        {editing && <form onSubmit={e=>{
          e.preventDefault()
          const n = Number(new FormData(e.currentTarget).get("limit"))
          save(n)
        }}>
          <label>窗口上限（Token）<input type="number" name="limit" min="1024" max="1000000000" required defaultValue={limit}/></label>
          <button type="submit" className="secondary">保存</button>
          <button type="button" className="secondary" onClick={()=>save()}>重置</button>
        </form>}
        <div className="ctx-manage">
          <div className="ctx-line"><b>上下文管理</b><small>预留输出 {number(reserve)} Token</small></div>
          <p>{view.contextSettings.autoCompact ? "自动压缩 · " + number(trigger) + " Token 触发" : "自动压缩已关闭"}</p>
          <p>可清理约 {number(chat.context?.reclaimable ?? 0)} Token
            {!!chat.context?.pruned && " · 已清理约 " + number(chat.context.pruned)}</p>
          <div className="ctx-actions">
            <button className="secondary" disabled={chat.status !== "idle" || !chat.context?.reclaimable}
              title="保留最近一批结果，不额外调用模型" onClick={async () => {
                const message = await send({ type:"prune", id:chat.id })
                if (message) toast(message)
              }}>清理工具结果</button>
            <button className="secondary" disabled={!model || chat.status !== "idle" || !chat.entries.some(e=>e.type==="assistant")}
              onClick={()=>{panel.current?.hidePopover(); set({modal:"compact"})}}>立即压缩</button>
          </div>
          {!!view.checkpoints?.total && <button className="link" style={{marginTop:10}} onClick={()=>{
            panel.current?.hidePopover()
            set({modal:"checkpoints"})
          }}>压缩历史 · {view.checkpoints.total} 次 <ChevronRight/></button>}
        </div>
        <Rounds id={chat.id}/>
      </>}
    </div>
  </>
}
