import { useEffect, useState } from "react"
import { ChevronRight, FileText, Folder, FolderOpen, AtSign, RefreshCw, CheckCircle2, Circle, CircleDot, GitBranch, ListChecks } from "lucide-react"
import { Logs } from "../logs/Logs"
import type { Thread } from "../../protocol"
import { set, send, attach, nameOf, type Tab } from "../store"

interface FileRow { name: string; dir: boolean }
interface Change { path: string; status: string }

function Tree({ id, path = ".", depth = 0 }: { id: string; path?: string; depth?: number }) {
  const [files, load] = useState<FileRow[]>()
  const [open, expand] = useState<string[]>([])
  useEffect(() => {
    let live = true
    send({type:"inspect", kind:"list", id, path}).then(data => { if (live) load(data ? JSON.parse(data) : []) })
    return () => { live = false }
  }, [id,path])
  if (!files) return <div className="tiny">读取中…</div>
  if (!files.length) return <div className="tiny">空目录</div>
  return files.map(({name,dir}) => {
    const file = path === "." ? name : path + "/" + name
    const unfolded = open.includes(file)
    return <div key={file}>
      <div className="file" style={{paddingLeft: depth*14 + 6}}>
        <button title={file} className="basename" onClick={() => {
          if (dir) expand(unfolded ? open.filter(p => p !== file) : [...open,file])
          else set({ editor: {id,path:file,kind:"file"} })
        }}>
          {dir ? <><ChevronRight className={unfolded ? "rotate-90" : ""}/>{unfolded ? <FolderOpen/> : <Folder/>}</> :
            <FileText className={"file-symbol ext-" + name.split(".").pop()}/>}
          <span className="truncate">{name}</span>
        </button>
        <button className="icon" title="引用路径" onClick={() => attach(file)}><AtSign/></button>
      </div>
      {unfolded && <Tree id={id} path={file} depth={depth + 1}/>}
    </div>
  })
}

function Changes({id}: {id:string}) {
  const [rows, update] = useState<Change[]>()
  const [error, fail] = useState("")
  useEffect(() => {
    // 非 Git 项目也能正常聊天，仓库状态错误只显示在本面板。
    window.pomelo.send({type:"inspect", id, kind:"changes", path:"."}).then(r => update(JSON.parse(r))).catch(e => {
      fail(String(e).includes("not a git repository") ? "当前项目不是 Git 仓库" : "无法读取 Git 状态，请检查项目和 Git 环境。")
    })
  }, [id])
  if (!rows?.length) return <div className="blank"><GitBranch/>{error || (rows ? "工作区暂无改动" : "正在检查工作区…")}</div>
  return ["工作区变更","已暂存"].map((label, i) => {
    const list = rows.filter(r => i ? ![" ","?"].includes(r.status[0]) : r.status[1] !== " ")
    if (!list.length) return null
    return <section key={label}><h4>{label} · {list.length}</h4>
      {list.map(({path,status}) => <button key={path} className="change" title={path} onClick={() => {
        if (path.endsWith("/")) set({tab:"files"})
        else set({ editor: {id,path,kind: status === "??" ? "file" : i ? "staged" : "diff"} })
      }}>
        <FileText/><span className="truncate">{nameOf(path)}<small>{path.slice(0,-nameOf(path).length)}</small></span>
        <b>{status === "??" ? "U" : status[1-i]}</b>
      </button>)}
    </section>
  })
}

export function Project({chat, tab}: {chat: Thread; tab: Tab}) {
  const [revision, refresh] = useState(0)
  const [lastRun, finished] = useState(0)
  useEffect(() => { if (chat.status === "idle") finished(chat.updated) }, [chat.status,chat.updated])
  return <aside className={tab === "logs" ? "project with-logs" : "project"}>
    <div className="tabs">{(["files","changes","plan","logs"] as const).map((key,index) =>
      <button key={key} aria-pressed={tab===key} onClick={() => set({tab:key})}>{["文件","变更","计划","日志"][index]}</button>)}
      <span className="spacer"/>
      {(tab === "files" || tab === "changes") && <button className="icon" title="刷新" onClick={() => refresh(revision+1)}><RefreshCw size={14}/></button>}
    </div>
    {tab === "logs" ? <Logs id={chat.id}/> : <div className="tree" key={revision + ":" + lastRun}>
      {tab === "files" && <Tree id={chat.id}/>}
      {tab === "changes" && <Changes id={chat.id}/>}
      {tab === "plan" && (!chat.plan ? <div className="blank"><ListChecks/>模型制定计划后会在这里展示</div> :
        chat.plan.split("\n").map((line,i) => <div className={"plan " + (line.startsWith("[x]") ? "complete" : "")} key={i}>
          {line.startsWith("[x]") ? <CheckCircle2/> : line.startsWith("[>]") ? <CircleDot/> : <Circle/>}{line.startsWith("[?]") ? "未验证 · " : line.startsWith("[!]") ? "受阻 · " : line.startsWith("[i]") ? "说明 · " : ""}{line.slice(4)}
        </div>))}
    </div>}
  </aside>
}
