import { useEffect, useState } from "react"
import * as Dialog from "@radix-ui/react-dialog"
import { GitBranch, X } from "lucide-react"
import type { Origin, Preview } from "../../agent/isolation"
import type { Command, Thread } from "../../protocol"
import { send, toast, useUI } from "../store"
import { Patch } from "../chat/Markdown"

export function Isolation({chat}:{chat:Thread}) {
  const [open,show] = useState(false)
  return <Dialog.Root open={open} onOpenChange={show}>
    <Dialog.Trigger title={chat.isolation ? "审阅隔离工作区" : "新建隔离任务"} className="task-link">
      <GitBranch/>{chat.isolation ? chat.isolation.branch.slice(-6) : "隔离任务"}
    </Dialog.Trigger>
    <Dialog.Portal><Dialog.Overlay className="overlay"/>
      <Dialog.Content className="dialog review-sheet" aria-describedby={undefined}>
        <Dialog.Title>{chat.isolation ? "审阅隔离工作区" : "新建隔离任务"}</Dialog.Title>
        <Dialog.Close className="icon close" title="关闭"><X/></Dialog.Close>
        <Body chat={chat} close={()=>show(false)}/>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}

function Body({chat,close}:{chat:Thread;close:()=>void}) {
  const {id,isolation:source} = chat
  const threads = useUI(s=>s.view!.threads)
  const archives = [...new Map(threads.filter(c=>c.archived && c.isolation?.parent===chat.root).map(t=>[t.root,t])).values()]
  const [from,origin] = useState<Origin>()
  const [diff,preview] = useState<Preview>()
  const [busy,lock] = useState(true)
  const [error,report] = useState("")
  const disabled = chat.mode==="read" || chat.status!=="idle"
  async function refresh() {
    lock(true)
    preview(undefined)
    report("")
    try {
      const raw = await window.pomelo.send({type:source ? "previewMerge" : "origin",id})
      if (source) preview(JSON.parse(raw))
      else origin(JSON.parse(raw))
    } catch (error) { report(String(error).split("Error: ").at(-1) ?? "读取失败") }
    finally { lock(false) }
  }
  useEffect(()=>{ void refresh() },[])
  async function apply(input:Command,message:string) {
    lock(true)
    if (await send(input)!==undefined) {
      toast(message)
      close()
    } else lock(false)
  }
  return <fieldset disabled={busy}>
    <code>{chat.root}</code>
    {busy && <p>正在核对工作区…</p>}
    {error && <p role="alert"><span className="danger">{error}</span></p>}
    {disabled && <p>请在任务结束后切换到可写模式。</p>}
    {source ? <>
      <h4>{source.branch} → {source.target}</h4>
      <code>{source.parent}</code>
      <p>从 {source.base.slice(0,12)} 起的累计差异，含新文件和本地提交。合入只写原项目工作目录，不改暂存区。</p>
      {diff && <>
        <h4>待合入 · {diff.files.length} 个文件</h4>
        {diff.files.map(file=><div key={file}><code>{file}</code></div>)}
        {diff.patch ? <Patch value={diff.patch} batch/> : <p>暂无变更。</p>}
        {diff.conflict && <p role="alert"><span className="danger">{diff.conflict}</span></p>}
      </>}
      <div className="actions">
        <button className="secondary" onClick={refresh}>重新检查</button>
        <button className="primary" disabled={disabled || !diff?.patch || !!diff.conflict}
          onClick={()=>apply({type:"integrate",id,revision:diff!.revision},"已合入原工作目录，请在原项目复测")}>合入原项目</button>
      </div>
      <h4>结束隔离任务</h4>
      <p>归档会隐藏此工作区的所有会话，保留分支、目录和未提交内容。可从原项目的「隔离任务」恢复。</p>
      <div className="actions"><button className="secondary" onClick={()=>apply({type:"archive",id,archived:true},"已归档隔离工作区")}>归档并返回原项目</button></div>
    </> : <>
      {from && <>
        <h4>从 {from.branch} · {from.base.slice(0,12)} 创建独立分支</h4>
        <p>{from.dirty && "检测到本地改动。"}仅带入已提交的文件。未提交的内容、依赖目录和本地配置需要单独准备。</p>
        <p>不同任务可并行修改同一文件。工作区共享 Git 仓库，终端仍有系统权限。</p>
        <div className="actions">
          <button className="primary" disabled={disabled} onClick={()=>apply({type:"isolate",id,base:from.base,branch:from.branch},"已创建隔离会话")}>创建隔离会话</button>
        </div>
      </>}
      {!!archives.length && <><h4>已归档的工作区</h4>
        {archives.map(a=><button className="revision" key={a.root} onClick={()=>apply({type:"archive",id:a.id,archived:false},"已恢复工作区")}>
          {a.isolation?.branch} · {a.title}<small>恢复</small></button>)}</>}
    </>}
  </fieldset>
}
