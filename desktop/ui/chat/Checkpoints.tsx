import { useEffect, useState } from "react"
import * as Dialog from "@radix-ui/react-dialog"
import { ChevronDown, History, X } from "lucide-react"
import type { CheckpointPage } from "../../agent/context-store"
import type { View } from "../../protocol"
import { reasons, type Summary } from "../../../src/runtime/context/summary"
import { send, set, toast, useUI } from "../store"

const count = (n:number) => n.toLocaleString("en-US")
const usd = (cost:number) => "$" + cost.toFixed(6)
const close = () => set({modal:undefined})
const fields: [Exclude<keyof Summary,"goal"|"identifiers">,string][] = [
  ["constraints","用户要求"], ["decisions","决策"], ["progress","进度"], ["files","相关文件"],
  ["verification","验证情况"], ["next","下一步原文"], ["risks","风险与待确认项"]
]

function Compact({ view }: { view: View }) {
  const chat = view.chat!
  const [focus, edit] = useState("")
  const [busy, lock] = useState(false)
  const target = view.contextSettings.summary
  const provider = view.providers.find(p=>p.id===(target?.providerId ?? view.activeId))
  const model = target?.model ?? (provider?.models.includes(chat.model) ? chat.model : provider?.models[0])
  const ready = provider?.ready && model && (!target ||
    (provider.base === target.base && provider.protocol === target.protocol && provider.models.includes(model)))

  return <form onSubmit={async e => {
    e.preventDefault()
    if (busy) return
    lock(true)
    const result = await send({type:"compact",id:chat.id,focus})
    lock(false)
    if (result !== undefined) close()
  }}>
    <Dialog.Title>压缩上下文</Dialog.Title>
    <p>将较早的对话与工具结果整理成摘要，保留近期原文。完整聊天记录不变，之后可以撤销压缩。</p>
    <div className="compact-target">
      <b>{ready ? provider?.name + " · " + model : "压缩模型不可用，请检查上下文管理设置。"}</b>
      {ready && <p>历史内容将发送到 {provider?.base || "当前本地配置的服务"}，会消耗模型额度。</p>}
    </div>
    <label>保留重点（可选）<textarea rows={3} maxLength={1000} className="field" value={focus}
      onChange={e=>edit(e.target.value)} placeholder="例如保留数据库设计决策和未修复的测试失败"/></label>
    <div className="actions"><Dialog.Close type="button" className="secondary">取消</Dialog.Close>
      <button disabled={busy || !ready || chat.status!=="idle"} className="primary">开始压缩</button></div>
  </form>
}

function HistoryList({ view }: { view: View }) {
  const {id,status} = view.chat!
  const info = view.checkpoints!
  const [data, display] = useState<CheckpointPage>()
  const [confirm, ask] = useState("")
  const [loading, lock] = useState(false)
  const [failed, fail] = useState(false)
  useEffect(()=>{
    let disposed = false
    send({ type:"checkpoints", id }).then(result=>{
      if (disposed) return
      if (result) display(JSON.parse(result))
      else fail(true)
    })
    return ()=>{ disposed=true }
  },[id,info.latestId,info.active])
  return <>
    <Dialog.Title>压缩历史</Dialog.Title>
    <p>共 {info.total} 次 · {count(info.tokens)} Token · 已计价 {usd(info.cost)}{info.unknown>0 && " · " + info.unknown + " 次单价未知"}</p>
    <p>前后数值按消息估算，不含工具定义。摘要由模型生成，可能遗漏细节。</p>
    {failed && <p className="danger">读取失败，请关闭后重新打开。</p>}
    {!!data?.skipped && <p className="danger">已跳过 {data.skipped} 条损坏的摘要，费用统计可能不完整。</p>}
    {data?.rows.map(({record:r,active},i)=><details className="checkpoint" key={r.id} open={i===0}>
      <summary>
        <div className="ctx-line">
          <b>{reasons[r.reason]} · {r.partial ? "任务内工具" : "早期对话"}{!active && " · 已撤销"}</b>
          <small>{new Date(r.created).toLocaleString()}</small><ChevronDown size={16}/>
        </div>
        <div className="ctx-line">
          <strong>{count(r.before)} → {count(r.after)} Token</strong>
          <span>减少 {Math.round((1-r.after/r.before)*100)}%</span>
        </div>
      </summary>
      <p>{r.model} · {r.requests} 次请求 · {(r.duration/1000).toFixed(1)} 秒</p>
      <p>{r.estimated && "约 "}{count(r.tokens)} Token · {r.costUSD==null ? "单价未知" : usd(r.costUSD)} · 保留 {r.kept} 轮</p>
      {!!r.skippedNext && <p>已略过 {r.skippedNext} 条无法核对或超出保留上限的待办，请以原始对话为准。</p>}
      <section><h4>目标</h4><div>{r.summary.goal}</div></section>
      {!!r.summary.identifiers?.length && <section><h4>标识原文</h4><div>
        <p>这些历史摘录用于核对编号。其他信息可能已经更正。</p>
        {r.summary.identifiers.map((line,index)=><blockquote key={index}>{line}</blockquote>)}</div></section>}
      {fields.map(([key,name])=>r.summary[key].length>0 && <section key={key}>
        <h4>{name}</h4><ul>{r.summary[key].map((s,index)=><li key={index}>{s}</li>)}</ul>
      </section>)}
      {r.quotes.length>0 && <section><h4>用户原文</h4><div>
        {r.quotes.map((q,index)=><blockquote key={index}>{q}</blockquote>)}</div></section>}
      {active && (confirm===r.id ? <>
        <p>将撤销本次及之后的压缩，按原始问答重新构建上下文。不会回滚文件，下一次请求可能再次触发自动压缩。</p>
        <div className="actions">
          <button className="secondary" onClick={()=>ask("")}>取消</button>
          <button disabled={loading || status!=="idle"} className="primary" onClick={async()=>{
            lock(true)
            const result = await send({type:"undoCompact",id,checkpoint:r.id})
            lock(false)
            if (result !== undefined) { close(); toast("已按剩余检查点和原始问答重建上下文") }
          }}>确认撤销</button>
        </div>
      </> : <div className="actions">
        <button className="secondary" disabled={status!=="idle"} onClick={()=>ask(r.id)}>撤销此次及后续压缩</button>
      </div>)}
    </details>)}
    {data?.next && <button className="secondary" disabled={loading} onClick={async()=>{
      lock(true)
      const raw = await send({type:"checkpoints",id,before:data.next})
      lock(false)
      if (raw) {
        const more: CheckpointPage = JSON.parse(raw)
        display({ rows:data.rows.concat(more.rows),next:more.next,skipped:data.skipped+more.skipped })
      }
    }}>加载更早记录</button>}
  </>
}

export function ContextDialog() {
  const {view,modal} = useUI()
  if (!view?.chat || !view.checkpoints) return null
  return <Dialog.Root open onOpenChange={close}>
    <Dialog.Portal><Dialog.Overlay className="overlay"/>
      <Dialog.Content className={"dialog ctx-dialog " + (modal==="checkpoints" ? "history-dialog" : "")} aria-describedby={undefined}>
        <Dialog.Close className="icon close" title="关闭"><X/></Dialog.Close>
        {modal==="compact" ? <Compact view={view}/> : <HistoryList view={view}/>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}

export function ContextNotice() {
  const notice = useUI(s=>s.view?.chat?.contextNotice)
  if (!notice) return null
  return <div className="ctx-notice" role={notice.error ? "alert" : "status"}>
    <span>{notice.text}</span>
    {!notice.error && <button onClick={()=>set({modal:"checkpoints"})}><History size={14}/>查看摘要</button>}
  </div>
}
