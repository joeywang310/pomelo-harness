import * as Dialog from "@radix-ui/react-dialog"
import { useEffect, useState } from "react"
import { FileDiff, Pin, RotateCcw, X } from "lucide-react"
import { estimate } from "../../../src/runtime/output/estimate"
import type { Report } from "../../agent/recovery"
import type { Change } from "../../agent/changes"
import { draft, send, toast, useUI } from "../store"
import { Patch } from "./Markdown"

type Props = {id:string;turnId:string;busy:boolean;excluded?:boolean;decision?:string;interrupted?:boolean}

export function Task(props:Props) {
  const [open,show] = useState(false)
  return <Dialog.Root open={open} onOpenChange={show}>
    <Dialog.Trigger disabled={props.busy} className={"task-link"+(props.decision || props.excluded || props.interrupted ? " marked":"")}
      title="审阅任务与管理上下文">
      {props.decision ? <Pin size={15}/> : <FileDiff size={15}/>}
      {props.excluded ? "已排除" : props.interrupted ? "核对并继续" : props.decision ? "已固定" : "任务"}
    </Dialog.Trigger>
    {open && <Dialog.Portal><Dialog.Overlay className="overlay"/>
      <Panel {...props} close={()=>show(false)}/>
    </Dialog.Portal>}
  </Dialog.Root>
}

const outcomes = { none:"未启用", pending:"待确认", passed:"已通过", failed:"未通过" }

function Checkpoint({point}:{point:NonNullable<Report["checkpoint"]>}) {
  const { steps, goals, milestones } = point
  return <>
    <h4>任务检查点 · {point.phase}</h4>
    {point.stepLimit && <p>已用 {steps.main+steps.review+steps.summary} / {point.stepLimit} 步</p>}
    <p>主请求 {steps.main} · 压缩 {steps.summary} · 复核 {steps.review} · 工具 {point.tools} · {point.tokens.toLocaleString()} Token
      {point.costUSD !== undefined && " · 约 $"+point.costUSD.toFixed(4)}</p>
    <p>验收{outcomes[point.acceptance]} · 复核{outcomes[point.review]} · 重试 {point.retries} · 调整方案 {point.replans}</p>
    {point.evidence && point.evidence.observations.length>0 && <details><summary>工具证据 · 最近 {point.evidence.observations.length} 项</summary>
      {point.evidence.observations.map((e,i)=><p key={i}>
        第 {e.step} 步 · {e.requestedName && e.requestedName+" → "}{e.name} · {e.location} {e.summary}
        {e.target && <><br/>范围 {e.target}</>}
        {e.runId && <><br/>运行编号 {e.runId}</>}
      </p>)}
      {!!point.evidence.pending.length && <pre>{point.evidence.pending.join("\n")}</pre>}
    </details>}
    {goals.length > 1 && <details open><summary>用户目标 · {goals.length}</summary>
      {goals.map((goal,i)=><p key={i}><strong>{goal.status==="verified" ? "已复核" :
        goal.status==="superseded" ? "已变更" : goal.evidence ? "待完成" : "未复核"}</strong> · {goal.text}
        {goal.evidence && <><br/>{goal.evidence}</>}</p>)}
    </details>}
    {!!milestones.length && <details><summary>近期进展</summary><pre>{milestones.join("\n")}</pre></details>}
  </>
}

function Panel({id,turnId,excluded,decision,close}:Props & {close:()=>void}) {
  const mode = useUI(s=>s.view?.chat?.mode)
  const [report,show] = useState<Report>()
  const [selected,select] = useState<Change>()
  const [reverse,flip] = useState(false)
  const [clear,confirmClear] = useState(false)
  const [text,edit] = useState(decision ?? "")
  const [pending,lock] = useState(false)
  const [context,manage] = useState(!!excluded || !!decision)
  const ref = {id,turnId}
  async function refresh(file?:string) {
    lock(true)
    flip(false)
    select(undefined)
    const raw = await send({type:"taskFiles",...ref,file})
    if (raw) {
      const next:Report = JSON.parse(raw)
      if (file) select(next.files[0])
      else show(next)
    }
    lock(false)
  }
  useEffect(()=>{ void refresh() },[])
  async function pin(value?:string) {
    if (await send({type:"pin",...ref,decision:value})!==undefined) {
      edit(value ?? "")
      toast(value ? "已固定到当前会话" : "已取消固定")
    }
  }
  return <Dialog.Content className="dialog review-sheet" aria-describedby={undefined}>
    <Dialog.Title>任务审阅</Dialog.Title>
    <Dialog.Close className="icon close" title="关闭"><X/></Dialog.Close>
    <div className="review-switch">
      <button aria-pressed={!context} onClick={()=>manage(false)}>文件与验收</button>
      <button aria-pressed={context} onClick={()=>manage(true)}>上下文与固定决定</button>
    </div>
    <fieldset disabled={pending}>
      {report && <blockquote>{report.prompt}</blockquote>}
      {pending && <p>正在核对磁盘…</p>}
      {!context && report && <>
        {report.checkpoint && <Checkpoint point={report.checkpoint}/>}
        <h4>文件变更 · {report.files.length}</h4>
        {report.files.map(f=><button className="revision" key={f.path} aria-pressed={selected?.path===f.path}
          onClick={()=>refresh(f.path)}>
          <span>{f.operation}</span><code>{f.path}</code><small>{f.state}</small>
        </button>)}
        {!report.files.length && <p>没有可用的文件快照。旧版记录、外部文件和已清理的快照不会出现在这里。</p>}
        {selected && <section>
          <h4>{selected.path} · {selected.state}</h4>
          {reverse ? <><p>即将恢复本次任务首次写入前的版本。以下为反向差异。</p>
            <Patch value={selected.reverse!} batch/>
            <div className="actions">
              <button className="secondary" onClick={()=>flip(false)}>返回</button>
              <button className="destructive" onClick={async()=>{
                lock(true)
                const result = await send({type:"undoFile",...ref,file:selected.path,revision:selected.revision})
                if (result!==undefined) toast("已撤销该文件的修改")
                await refresh()
              }}>确认撤销此文件</button>
            </div></> :
            <>{selected.diff ? <Patch value={selected.diff} batch/> : <p>差异过大，请手动核对。</p>}
              {selected.current && <><p>写入结果与当前磁盘的差异</p><Patch value={selected.current} batch/></>}
              {selected.undoable && <div className="actions"><button className="secondary" disabled={mode==="read"}
                onClick={()=>flip(true)}><RotateCcw/>预览撤销</button></div>}
            </>}
        </section>}
        {!!report.writes.length && <details><summary>全部写入尝试 · {report.writes.length}</summary>
          <pre>{report.writes.join("\n")}</pre></details>}
        <p>快照保存在本机，最长 30 天，共 128 MiB。移动需分别核对新旧路径，先恢复原文件。</p>
        <div className="actions">
          {!!report.files.length && <button className="danger" onClick={async()=>{
            if (!clear) return confirmClear(true)
            await send({type:"clearFiles",...ref})
            confirmClear(false)
            await refresh()
          }}>{clear ? "确认永久清除本轮快照" : "清除本轮快照"}</button>}
          <span className="spacer"/><button className="secondary" onClick={()=>refresh()}>重新核对磁盘</button>
        </div>
        <h4>验收与命令</h4>
        {!report.commands.some(c=>c.check) && <p>没有执行验收命令。</p>}
        {report.commands.map((c,i)=><details key={i}><summary>{c.check ? "验收" : "待核对"} · {c.state} · {c.command}</summary>
          <pre>{c.output}</pre></details>)}
        <p>命令及后台进程可能另有改动，请对照 Git 差异。文件撤销不包含这些改动。</p>
        {report.plan && <><h4>上次计划</h4><pre>{report.plan}</pre></>}
        {!report.completed && !excluded && <div className="actions">
          <span>只生成可编辑的草稿，不重放命令或审批。</span>
          <button className="primary" onClick={async()=>{
            const next = await send({type:"resumeDraft",...ref})
            if (next) {
              const current = useUI.getState().draft[id]
              draft(id,current ? current+"\n\n"+next : next)
              close()
            }
          }}>核对并生成续办草稿</button>
        </div>}
      </>}
      {context && <>
      <h4>本轮上下文</h4>
      <p>排除后保留原文，暂停本轮固定项。其他回答中的引用仍然保留。调整后将停用旧摘要，按有效问答重建。</p>
      <div className="actions"><button className="secondary" onClick={async()=>{
        if (await send({type:"turnContext",...ref,excluded:!excluded})!==undefined) close()
      }}>{excluded ? "恢复带入" : "暂不带入上下文"}</button></div>
      <h4>固定决定 · 仅当前会话 · 约 {estimate(text.trim())} Token</h4>
      <textarea className="field" disabled={excluded} placeholder="记录本轮确认的项目约定，后续请求会持续带入" maxLength={1500} value={text}
        onChange={e=>edit(e.target.value)}/>
      <div className="actions">
        {decision && <button className="secondary" onClick={()=>pin()}>取消固定</button>}
        <button className="primary" disabled={excluded || !text.trim() || text.trim()===decision}
          onClick={()=>pin(text.trim())}>{decision ? "更新决定" : "固定决定"}</button>
      </div>
      </>}
    </fieldset>
  </Dialog.Content>
}
