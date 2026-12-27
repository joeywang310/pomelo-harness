import { useEffect, useState } from "react"
import { BookOpen, Cable, FolderOpen, Plus, RefreshCw } from "lucide-react"
import type { ExtensionCard, ExtensionView, FollowSettings } from "../../../src/extensions/settings"
import type { SettingsCommand } from "../../settings/providers"
import { send, toast } from "../store"
import "./extensions.css"

type Editor = { kind:ExtensionCard["kind"]; card?:ExtensionCard }
const request = (input:SettingsCommand)=>send({ type:"settings", input })

function EditorForm({ editor,save,cancel }:{
  editor:Editor; save:(command:SettingsCommand)=>Promise<void>; cancel:()=>void
}) {
  const { kind,card } = editor
  const [name,setName] = useState(card?.name ?? "")
  const [value,setValue] = useState(kind==="skill" ? card?.target ?? "" : "")
  const mcp = kind==="mcp"
  return <form className="extension-form" onSubmit={e=>{
    e.preventDefault()
    if (!mcp) return void save({ action:"extensionSkill", id:card?.id, directory:value.trim() })
    let json = value, label = name.trim()
    try {
      const parsed = JSON.parse(value)
      if (parsed?.mcpServers) {
        const entries = Object.entries(parsed.mcpServers)
        if (entries.length!==1) return toast("请一次添加一个服务")
        label ||= entries[0][0]
        json = JSON.stringify(entries[0][1])
      }
    } catch { return toast("请检查 JSON 格式") }
    if (!label) return toast("请填写服务名称")
    void save({ action:"extensionMcp", id:card?.id, name:label, json })
  }}>
    {mcp ? <>
      <label>服务名称<input className="field" autoFocus value={name} onChange={e=>setName(e.target.value)}
        placeholder="例如 docs" maxLength={100}/></label>
      <label>服务配置 · JSON<textarea className="field" value={value} maxLength={100000} autoComplete="off" spellCheck={false}
        onChange={e=>setValue(e.target.value)} placeholder={'{\n  "type": "http",\n  "url": "https://example.com/mcp"\n}'}/></label>
      <p>{card && "原配置不会回显，保存将替换整份配置。"}支持 stdio 的 command、args、env 和 Streamable HTTP 的 url、headers。也可粘贴包含一个服务的 mcpServers。配置在本机加密保存。</p>
    </> : <>
      <label>Skill 目录<input className="field" autoFocus value={value} onChange={e=>setValue(e.target.value)}
        placeholder="包含 SKILL.md 的目录绝对路径"/></label>
      <p>读取目录中的技能说明和文本参考。文件仍保留在原处，内容按需发给模型。</p>
    </>}
    <div className="actions">
      {!mcp && <button className="secondary" type="button" onClick={async()=>{
        const path = await request({ action:"extensionFolder" })
        if (path) setValue(path)
      }}><FolderOpen/>选择目录</button>}
      <span className="spacer"/>
      <button className="secondary" type="button" onClick={cancel}>取消</button>
      <button className="primary" disabled={!value.trim()}>{mcp ? "保存服务" : "保存技能"}</button>
    </div>
  </form>
}

function Switch({ label,checked,toggle }:{ label:string; checked:boolean; toggle:()=>void }) {
  return <button className="extension-switch" role="switch" aria-label={label} aria-checked={checked} onClick={toggle}><span/></button>
}

export function Extensions() {
  const [view,setView] = useState<ExtensionView>()
  const [busy,lock] = useState("")
  const [editor,edit] = useState<Editor>()
  const [remove,confirm] = useState("")
  const [result,show] = useState<{ id:string; text:string; ok:boolean }>()
  async function refresh() {
    const raw = await request({ action:"extensionList" })
    if (raw) { setView(JSON.parse(raw)); show(undefined) }
  }
  useEffect(()=>{ void refresh() },[])
  async function save(input:SettingsCommand) {
    lock("save")
    if (view && input.action==="extensionFollow") setView({ ...view, options:input.options })
    try {
      if (await request(input)===undefined) { setView(view); return }
      edit(undefined)
      confirm("")
      await refresh()
    } finally { lock("") }
  }
  async function test(card:ExtensionCard) {
    lock(card.id)
    show(undefined)
    try {
      const text = await window.pomelo.send({ type:"settings",input:{ action:"extensionTest", id:card.id, revision:card.revision! } })
      if (text) show({ id:card.id, text, ok:true })
    } catch (e) {
      show({ id:card.id, text:String(e).split("Error: ").at(-1) ?? "连接失败", ok:false })
    } finally { lock("") }
  }
  if (!view) return <button className="secondary" onClick={refresh}>读取扩展</button>
  const { options,cards } = view
  const toggle = (key:keyof FollowSettings)=>save({ action:"extensionFollow", options:{ ...options,[key]:!options[key] } })
  return <fieldset className="extensions" disabled={!!busy}>
    <div className="extension-heading"><h2>扩展</h2><span className="spacer"/>
      <button className="secondary" onClick={async()=>{ lock("refresh"); try { await refresh(); toast("已刷新扩展") } finally { lock("") } }}>
        <RefreshCw/>刷新配置</button>
    </div>
    <p className="intro">更改在下一任务生效。只启用可信来源，技能说明和工具结果会发给模型。</p>
    <div className="follow-switch">
      <div className="extension-heading">
        <b>跟随 CC Switch 的扩展</b><span className="spacer"/>
        <Switch label="跟随 CC Switch 的扩展" checked={options.follow} toggle={()=>toggle("follow")}/>
      </div>
      <p>只读关联本机已启用的扩展，独立于模型选择。关闭后保留 Pomelo 本地配置。</p>
      {options.follow && <div className="extension-filters">
        {([["claude","Claude Code"],["codex","Codex"],["mcp","MCP 服务"],["skills","Skills"]] as const).map(([key,label])=>
          <label key={key}><input type="checkbox" checked={options[key]} onChange={()=>toggle(key)}/>{label}</label>)}
      </div>}
      {view.warnings.map(w=><p role="alert" key={w}>{w}</p>)}
      {options.follow && !view.warnings.length && !cards.some(c=>c.source==="cc") && <p>当前选择下没有启用的 CC Switch 扩展。</p>}
    </div>
    {(["mcp","skill"] as const).map(kind=>{
      const items = cards.filter(c=>c.kind===kind)
      const mcp = kind==="mcp"
      return <section key={kind}>
        <div className="extension-heading">
          {mcp ? <Cable/> : <BookOpen/>}<h3>{mcp ? "MCP 服务" : "Skills"}</h3><small>{items.length}</small>
          <span className="spacer"/>
          <button className="secondary" onClick={()=>{ confirm(""); edit({ kind }) }}><Plus/>{mcp ? "添加服务" : "添加技能"}</button>
        </div>
        <p>{mcp ? "首次连接需要授权。只读模式禁用 MCP，逐次确认模式还会核对调用参数。" : "Agent 按任务匹配技能，也可输入 $技能名 指定使用。"}</p>
        {editor?.kind===kind && <EditorForm key={editor.card?.id ?? "new"} editor={editor} save={save} cancel={()=>edit(undefined)}/>}
        {!items.length && editor?.kind!==kind && <div className="extension-empty">{mcp ? "尚未添加 MCP 服务" : "尚未添加技能"}</div>}
        {items.map(card=><div className="extension-row" key={card.id}>
          <div className="extension-info">
            <div className="extension-heading"><b className="truncate" title={card.name}>{card.name}</b>
              <span>{card.source==="cc" ? "CC Switch" : "Pomelo"}</span>
              <small>{!card.enabled ? "已停用" : card.error ? "不可用" : mcp ? "按需连接" : "可用"}</small>
            </div>
            <p className="truncate" title={card.target}>{[card.apps?.join(" + "),card.transport,card.target].filter(Boolean).join(" · ")}</p>
            {card.alias && (!mcp || card.alias!==card.name) && <code>{mcp ? "" : "$"}{card.alias}</code>}
            {card.description && <p className="truncate" title={card.description}>{card.description}</p>}
            {card.error && <p role="alert">{card.error}</p>}
            {card.id===result?.id && <p role={result.ok ? "status" : "alert"}>{result.text}</p>}
          </div>
          {card.id===remove ? <>
            <button className="secondary" onClick={()=>confirm("")}>取消</button>
            <button className="secondary danger" onClick={()=>save({ action:"extensionRemove", id:card.id })}>确认移除</button>
          </> : <>
            {mcp && card.enabled && !card.error && <button className="secondary" onClick={()=>test(card)}>
              {busy===card.id ? "测试中…" : "测试连接"}</button>}
            {card.source==="local" && <>
              <button onClick={()=>edit({ kind,card })}>更换</button>
              <button onClick={()=>confirm(card.id)}>移除</button>
            </>}
            <Switch label={"启用 "+card.name} checked={card.enabled} toggle={()=>save({ action:"extensionEnable", id:card.id, enabled:!card.enabled })}/>
          </>}
        </div>)}
      </section>
    })}
  </fieldset>
}
