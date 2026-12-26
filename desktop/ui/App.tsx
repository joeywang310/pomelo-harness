import { Isolation } from "./project/Isolation"
import welcome from "../../assets/welcome.svg"
import { createRoot } from "react-dom/client"
import { lazy, Suspense, useEffect } from "react"
import { ChevronRight, FolderOpen, PanelLeft, PanelRight, SquareTerminal, X, ArrowUpRight, CircleAlert, Leaf, Activity } from "lucide-react"
import { useUI, set, send, nameOf, draft } from "./store"
import { Sidebar, Dialogs } from "./Sidebar"
import { Chat } from "./chat/Chat"
import { Project } from "./project/Project"
import "./base.css"
import "./chat/chat.css"
import "./project/project.css"

const Metrics = lazy(() => import("./metrics/Metrics"))
const Editor = lazy(() => import("./project/Editor"))
const Console = lazy(() => import("./project/Console"))

function Welcome() {
  async function tryExample() {
    // 只填入可修改的任务，按下发送后才调用真实模型。
    const id = await send({ type: "example" })
    if (id) draft(id, "修复满 50 元免运费的边界问题。先复现，再做最小修改，运行 node verify.mjs 并核对 Git 差异。")
  }
  return <div className="welcome">
    <img className="brand-art" src={welcome}/>
    <h1>欢迎使用 Pomelo</h1>
    <p>打开一个本地项目，或从示例开始一次代码修复。</p>
    <div className="welcome-actions">
      <button className="primary" onClick={() => send({ type: "open" })}><FolderOpen/>打开项目<kbd>⌘ O</kbd></button>
      <button className="secondary" onClick={tryExample}><Leaf/>试用示例项目<ArrowUpRight size={15}/></button>
    </div>
  </div>
}

function App() {
  const { view, theme, side, tab, term, modal, editor, toast, offline, observing } = useUI()
  const chat = view?.chat
  useEffect(() => {
    // 先订阅，再请求首个快照。切换会话时关闭与旧项目绑定的工作区。
    const unsubscribe = window.pomelo.watch(msg => {
      if (msg.type === "offline") set({ offline: true })
      if (msg.type !== "state") return
      const prev = useUI.getState().view?.chat?.id
      const next = msg.view.chat?.id
      // 设置属于整个应用。即使一个项目刚刚加载完成，也不能丢掉正在填写的供应商表单。
      if (prev !== next) set(s => ({ editor: undefined, term: false, modal: s.modal === "settings" ? s.modal : undefined }))
      set({ view: msg.view, offline: false })
    })
    send({ type: "init" }).then(result => { if (result === undefined) set({ offline: true }) })
    return unsubscribe
  }, [])
  useEffect(() => {
    const device = matchMedia("(prefers-color-scheme: dark)")
    const apply = () => document.documentElement.dataset.theme = theme === "auto" ? (device.matches ? "dark" : "light") : theme
    apply()
    localStorage.setItem("theme", theme)
    device.addEventListener("change", apply)
    return () => device.removeEventListener("change", apply)
  }, [theme])

  useEffect(() => {
    function keys(e: KeyboardEvent) {
      if (modal || editor) return
      if (!e.metaKey && !e.ctrlKey) return
      const key = e.key.toLowerCase()
      if (!["o", "n", "k", "b", ",", "`"].includes(key)) return
      e.preventDefault()
      if (key === "o") send({ type: "open" })
      if (key === "n") send(chat ? { type: "new", id: chat.id } : { type: "open" })
      if (key === "k") set({ modal: "search" })
      if (key === ",") set({ modal: "settings" })
      if (key === "b") set({ side: !side })
      if (key === "`" && chat && chat.mode !== "read") set({ term: !term, observing: false })
    }
    window.addEventListener("keydown", keys)
    return () => window.removeEventListener("keydown", keys)
  }, [modal, editor, chat, side, term])

  return <div className={"layout" + (side ? "" : " no-side")}>
    {side && <Sidebar/>}
    <main>
      <header className="titlebar">
        {!side && <button className="icon" title="展开侧栏" onClick={() => set({ side: true })}><PanelLeft/></button>}
        {observing ? <strong>观测中心</strong> : chat ? <>
          <span title={chat.root} className="truncate muted">{nameOf(chat.root)}</span><ChevronRight size={14} className="muted"/>
          <strong className="truncate">{chat.title}</strong>
        </> : <strong>工作区</strong>}
        <div className="spacer"/>
        {observing ? <button onClick={() => set({ observing: false })} className="secondary">
          {chat?.pending ? "返回处理请求" : "返回工作区"}</button> : chat && <>
          <Isolation key={chat.id} chat={chat}/>
          <button className="icon" title="执行日志" aria-pressed={tab === "logs"} onClick={() => set({ tab: tab === "logs" ? undefined : "logs" })}><Activity/></button>
          <button className="icon" aria-pressed={term} disabled={chat.mode === "read"} title="终端 ⌘ `" onClick={() => set({ term: !term, observing: false })}><SquareTerminal/></button>
          <button className="icon" aria-pressed={!!tab} title="项目面板" onClick={() => set({ tab: tab ? undefined : "files" })}><PanelRight/></button>
        </>}
      </header>
      {(offline || view?.warning) && <div className="warning"><CircleAlert/>{offline ? "后台进程已退出" : view?.warning}
        <button onClick={() => offline ? send({ type: "init" }) : set({ modal: "settings" })}>
          {offline ? "重新连接" : "模型设置"}
        </button></div>}
      {observing && <Suspense fallback={<div className="welcome muted">正在加载观测中心…</div>}><Metrics/></Suspense>}
      <div className="work" style={observing ? { display: "none" } : undefined}>
        <div className="center">
          {chat ? <Chat key={chat.id} chat={chat}/> : view ? <Welcome/> : <div className="welcome muted">正在连接本地运行时…</div>}
          {chat && term && <Suspense fallback={null}><Console key={chat.id} id={chat.id}/></Suspense>}
        </div>
        {chat && tab && <Project key={chat.id} chat={chat} tab={tab}/>}
      </div>
    </main>
    {modal && <Dialogs key={modal}/>}
    {editor && <Suspense fallback={<div className="toast">加载编辑器…</div>}><Editor file={editor}/></Suspense>}
    {toast && modal !== "settings" && <div className="toast" role="status">{toast}
      <button title="关闭提示" onClick={() => set({ toast: undefined })}><X size={14}/></button>
    </div>}
  </div>
}

createRoot(document.getElementById("root")!).render(<App/>)
