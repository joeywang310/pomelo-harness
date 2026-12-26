import { ContextDialog } from "./chat/Checkpoints"
import { useState } from "react"
import * as Dialog from "@radix-ui/react-dialog"
import * as Menu from "@radix-ui/react-dropdown-menu"
import { PanelLeft, PenSquare, Search, FolderPlus, ChevronDown, Folder, Settings2, Plus, Ellipsis, X,
  ChartNoAxesCombined, Trash2, Pencil, Check, MessageSquare } from "lucide-react"
import { nameOf, send, set, useUI } from "./store"
import { Settings } from "./settings/Settings"
import mark from "../../assets/mark.svg"

function age(updated: number) {
  const mins = Math.floor((Date.now() - updated) / 60000)
  if (mins < 1) return "刚刚"
  if (mins < 60) return mins + "分"
  if (mins < 1440) return Math.floor(mins / 60) + "时"
  return new Date(updated).toLocaleDateString("zh-CN", { day: "numeric", month: "numeric" })
}

export function Sidebar() {
  const view = useUI(s => s.view)
  const observing = useUI(s => s.observing)
  const [fold, collapse] = useState<string[]>([])
  const groups = Map.groupBy(view?.threads.filter(c=>!c.archived) ?? [], chat => chat.root)
  const selected = view?.chat
  function newChat(root?: string, id?: string) {
    collapse(fold.filter(v => v !== root))
    send(id ? { type: "new", id } : { type: "open" })
  }
  return <aside className="sidebar">
    <div className="side-title"><button title="收起侧栏 ⌘ B" className="icon" onClick={() => set({side:false})}><PanelLeft/></button></div>
    <nav>
      <button onClick={() => newChat(selected?.root, selected?.id)}><PenSquare/>新会话<kbd>⌘ N</kbd></button>
      <button onClick={() => set({ modal: "search" })}><Search/>搜索会话<kbd>⌘ K</kbd></button>
      <button aria-pressed={!!observing} onClick={() => set({ observing: !observing })}><ChartNoAxesCombined/>观测中心</button>
    </nav>
    <div className="section-label">项目<button title="打开项目 ⌘ O" className="icon" onClick={() => send({ type:"open" })}><FolderPlus/></button></div>
    <div className="history">
      {!groups.size && <button className="add-project" onClick={() => send({ type: "open" })}><Plus/>添加第一个项目</button>}
      {[...groups.entries()].map(([root, threads]) => <section key={root}>
        <div className="folder-line">
          <button title={root} className="folder-button" onClick={() => collapse(fold.includes(root) ? fold.filter(v => v !== root) : [...fold,root])}>
            <ChevronDown size={13} className={fold.includes(root) ? "-rotate-90" : ""}/><Folder size={16}/><span className="truncate">{nameOf(root)}{threads[0].isolation && " · "+threads[0].isolation.branch.slice(-6)}</span>
          </button>
          <button className="icon" title="在此项目新建会话" onClick={() => newChat(root, threads[0].id)}><Plus size={15}/></button>
        </div>
        {!fold.includes(root) && threads.map(t => <div className={"thread" + (!observing && t.id === selected?.id ? " selected" : "")} key={t.id}>
          <button title={t.title} className="thread-name" onClick={() => send({type:"select",id:t.id})}>
            {t.status !== "idle" && <i className={"dot " + t.status}/>}<span className="truncate">{t.title}</span>
          </button>
          <time>{age(t.updated)}</time>
          <Menu.Root><Menu.Trigger className="icon" title="会话操作"><Ellipsis size={15}/></Menu.Trigger>
            <Menu.Portal><Menu.Content className="menu" sideOffset={5} align="end">
              <Menu.Item onSelect={() => set({ modal:"rename", target:t.id })}><Pencil/>重命名</Menu.Item>
              <Menu.Item disabled={t.status !== "idle"} className="danger" onSelect={() => set({ modal:"delete", target:t.id })}><Trash2/>删除会话</Menu.Item>
            </Menu.Content></Menu.Portal>
          </Menu.Root>
        </div>)}
      </section>)}
    </div>
    <button className="account" title="设置 ⌘ ," onClick={() => set({ modal:"settings" })}>
      <img src={mark}/><b>Pomelo</b><span className="spacer"/><Settings2/>
    </button>
  </aside>
}

export function Dialogs() {
  const { view, modal, target } = useUI()
  const thread = view?.threads.find(t => t.id === target)
  const [text, change] = useState(modal === "rename" ? thread?.title ?? "" : "")
  if (modal === "compact" || modal === "checkpoints") return <ContextDialog/>
  if (modal === "settings") return <Settings/>
  const title = { search:"搜索会话", delete:"删除会话？", rename:"重命名会话", files:"选择文件" }[modal!]
  const close = () => set({ modal: undefined })
  const results = view?.threads.filter(t => !t.archived && (t.root + " " + t.title).toLowerCase().includes(text.trim().toLowerCase()))
  function select(id: string) { send({ type: "select", id }); close() }
  return <Dialog.Root open onOpenChange={close}>
    <Dialog.Portal><Dialog.Overlay className="overlay"/>
      <Dialog.Content className="dialog" aria-describedby={undefined}>
        <Dialog.Title>{title}</Dialog.Title>
        <Dialog.Close className="icon close" title="关闭"><X/></Dialog.Close>
        <form onSubmit={e => {
          e.preventDefault()
          if (modal === "search") { if (results?.length) select(results[0].id); return }
          if (thread) send(modal === "rename" ? {type:"rename",id:thread.id,text} : {type:"delete",id:thread.id})
          close()
        }}>
          {modal === "delete" ? <p>将删除「{thread?.title}」的聊天记录和执行日志，项目文件保持不变。</p> :
            <input autoFocus placeholder="输入项目或会话名称" className="field" value={text} onChange={e => change(e.target.value)} maxLength={100}/>}
          {modal === "search" ? <div className="search-results">
            {!results?.length && <p>没有找到会话</p>}
            {results?.map(t => <button key={t.id} type="button" onClick={() => select(t.id)}><MessageSquare/><span className="truncate">{t.title}</span>
              {t.id === view?.chat?.id && <Check/>}<small>{nameOf(t.root)}</small></button>)}
          </div> : <div className="actions"><button className="secondary" type="button" onClick={close}>取消</button>
            <button className={modal === "delete" ? "destructive" : "primary"} disabled={modal === "rename" && !text.trim()}>{modal === "delete" ? "删除" : "保存"}</button></div>}
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
