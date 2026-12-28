import { useState } from "react"
import * as Dialog from "@radix-ui/react-dialog"
import { Puzzle, Settings2, DatabaseZap, Workflow, Globe, X, Sun, Moon, Monitor, Plus, RefreshCw, ArrowLeft } from "lucide-react"
import { send, set, toast, useUI } from "../store"
import { ContextSettings } from "./ContextSettings"
import { Layers } from "lucide-react"
import { AgentPreset } from "./AgentPreset"
import { Extensions } from "./Extensions"
import { SearchSettings } from "./SearchSettings"
import type { ProviderCard } from "../../settings/providers"
import { CCSwitch } from "./CCSwitch"
import { ProviderEditor } from "./ProviderEditor"
import "./settings.css"

const sections = [
  ["通用设置", Settings2], ["模型", DatabaseZap], ["Agent 预设", Workflow], ["上下文管理", Layers], ["联网工具", Globe], ["扩展", Puzzle]
] as const

function General() {
  const theme = useUI(s => s.theme)
  return <>
    <h2>通用设置</h2>
    <p className="intro">调整外观，管理本机配置和会话数据。</p>
    <h3>外观</h3>
    <div className="theme-options">
      {([["light","浅色",Sun], ["dark","深色",Moon], ["auto","跟随系统",Monitor]] as const).map(([id, name, Icon]) =>
        <button key={id} aria-pressed={theme === id} onClick={() => set({ theme: id })}><Icon/>{name}</button>)}
    </div>
    <h3>本地配置</h3>
    <p>修改 providers.json、环境配置或 ~/.claude/settings.json 后，重新读取以应用更改。</p>
    <button className="secondary reload" onClick={async () => {
      const result = await send({ type: "init", reload: true })
      if (result !== undefined) toast(result === "invalid" ? "请检查 providers.json 的格式" : "已重新读取配置")
    }}><RefreshCw/>重新读取</button>
    <h3>会话数据</h3>
    <p>聊天、工具输出、差异和执行日志保存在本机 SQLite 数据库。日志可能含代码与对话。删除会话会同时删除日志，项目文件保留。</p>
  </>
}

export function Settings() {
  const view = useUI(s => s.view)
  const notice = useUI(s => s.toast)
  const [page, select] = useState("模型")
  // undefined 表示列表，null 表示新建，已有卡片表示编辑。
  const [editing, edit] = useState<ProviderCard | null>()
  const back = () => edit(undefined)
  const close = () => set({ modal: undefined, toast: undefined })
  if (!view) return null
  return <Dialog.Root open onOpenChange={close}>
    <Dialog.Portal><Dialog.Overlay className="overlay settings-overlay"/>
      <Dialog.Content className="settings" aria-describedby={undefined} onEscapeKeyDown={e => {
        if (editing !== undefined) { e.preventDefault(); back() }
      }} onPointerDownOutside={e => { if (editing !== undefined) e.preventDefault() }}>
        <header>
          <Dialog.Title>设置</Dialog.Title>
          <small className="muted" title="当前运行的 Agent 版本">Pomelo v{view.runtimeVersion}</small>
          <span className="spacer"/>
          <button className="secondary" onClick={() => send({ type: "settings", input: { action: "open" } })}>打开配置文件</button>
          <Dialog.Close className="icon" title="关闭"><X/></Dialog.Close>
        </header>
        <div className="settings-nav">
          {sections.map(([name, Icon]) => <button key={name} aria-pressed={page === name}
            onClick={() => { back(); select(name) }}><Icon/>{name}</button>)}
        </div>
        <section key={page + (editing === undefined ? "list" : "editor")} className="settings-page">
          {page === "扩展" ? <Extensions/> : page === "上下文管理" ? <ContextSettings view={view}/> : page === "联网工具" ? <SearchSettings search={view.search}/> : page === "通用设置" ? <General/> : page === "Agent 预设" ? <AgentPreset view={view}/> : editing !== undefined ? <>
            <button className="back" onClick={back}><ArrowLeft/>模型</button>
            <h2>{editing ? "编辑模型提供商" : "添加模型提供商"}</h2>
            <ProviderEditor initial={editing} back={back}/>
          </> : <>
            <h2>模型</h2>
            <p className="intro">填入各提供商的 API 密钥，即可使用其模型。</p>
            {view.warning?.includes("providers.json") && <p role="alert">{view.warning}</p>}
            {view.providers.map(p => <div key={p.id} className="provider-row">
              <b className="truncate" title={p.name}>{p.name}</b>
              <i className={p.ready ? "ready" : ""} title={p.ready ? "已配置" : "需要密钥"}/>
              {!p.ready ? <small>需要密钥</small> : view.providers.length > 1 && p.id === view.activeId && <small>当前使用</small>}
              <span className="spacer"/>
              {p.ready && (p.id !== view.activeId || p.id !== view.defaultId) &&
                <button className="secondary" onClick={() => send({type:"settings", input: { action: "use", id: p.id }})}>使用</button>}
              {p.linked ? <><small>CC Switch</small>
                <button className="secondary" onClick={() => send({type:"settings",input:{action:"remove",id:p.id}})}>解除关联</button>
              </> : p.local ? <button className="secondary" onClick={() => send({ type:"init", reload:true })}>重新读取</button> :
                <button className="secondary" onClick={() => edit(p)}>编辑</button>}
            </div>)}
            <button className="add-provider" onClick={() => edit(null)}><Plus/>添加模型提供商</button>
            <CCSwitch/>
            {view.providers.length > 1 && <p className="switch-hint">使用后将应用到当前会话和新会话。继续对话会向所选提供商发送最近的问答。</p>}
          </>}
        </section>
        {notice && <div className="toast" role="status">{notice}
          <button title="关闭提示" onClick={() => set({ toast: undefined })}><X size={14}/></button>
        </div>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
