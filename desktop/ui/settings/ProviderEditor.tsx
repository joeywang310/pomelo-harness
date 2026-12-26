import { useRef, useState } from "react"
import { Check, ChevronDown, LoaderCircle, Plus, Trash2, X } from "lucide-react"
import { endpoint, presets, protocols, type ProviderCard, type Profile } from "../../settings/providers"
import { useUI, toast } from "../store"

type Props = { initial: ProviderCard | null; back: () => void }
function starter(id: string): Profile {
  const preset = presets.find(p => p.id === id)
  return preset ? { ...preset, models: [...preset.models], auth: "session", preset: true } :
    { id: "", name: "", protocol: "openai", base: "", models: [], auth: "session", preset: false }
}

export function ProviderEditor({ initial, back }: Props) {
  const cards = useUI(s => s.view!.providers)
  const first = presets.find(p => !cards.some(c => c.id === p.id))?.id ?? ""
  const [form, setForm] = useState<Profile>(initial ?? starter(first))
  const [loading, lock] = useState("")
  const [result, setResult] = useState("")
  const [error, report] = useState("")
  const [available, show] = useState<string[]>([])
  const [confirm, ask] = useState(false)
  const [typed, mark] = useState(false)
  const secret = useRef<HTMLInputElement>(null)
  const { id, name, protocol, base, preset, models, auth } = form
  const reuse = initial?.ready && initial.auth !== "none" && initial.base === base && initial.protocol === protocol
  function change(patch: Partial<Profile>) {
    // 改变目标或协议就丢弃密钥和上一次的远程清单，防止误用其他服务的凭据。
    if ("base" in patch || "protocol" in patch) {
      if (secret.current) secret.current.value = ""
      mark(false)
      show([])
    }
    setResult("")
    report("")
    ask(false)
    setForm({ ...form, ...patch })
  }

  async function submit(action: "list" | "save" | "remove" | "test", index = -1, tools = false) {
    if (loading) return
    if (action === "remove" && !confirm) { ask(true); return }
    lock(action === "test" ? "test"+index : action)
    setResult("")
    report("")
    try {
      if (action === "remove") {
        await window.pomelo.send({ type: "settings", input: { action, id } })
        back()
        return
      }
      const key = secret.current?.value.trim() || ""
      const connection = { id: id.trim(), name: name.trim(), base: base.trim(), protocol, preset, stream: form.stream !== false }
      connection.base = endpoint(connection)
      if (auth !== "none" && !key && !reuse) throw Error("请输入 API 密钥")
      if (action === "list" || action === "test") {
        // 自定义供应商可以先取清单，稍后再确定显示名称和 ID。
        if (!initial && !preset) { connection.id = "preview"; connection.name = "preview" }
        if (action === "test") {
          const model = models[index].trim()
          if (!model || /\s/.test(model)) throw Error("请填写有效的模型 ID")
          const ms = await window.pomelo.send({ type: "settings", input: {
            action, connection, key, model, tools, editing: !!initial, anonymous: auth === "none"
          } })
          setResult(model + " 测试成功 · " + ms)
          return
        }
        const json = await window.pomelo.send({ type: "settings", input: {
          action, connection, key, editing: !!initial, anonymous: auth === "none"
        } })
        show(JSON.parse(json))
        return
      }
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(connection.id)) throw Error("Provider ID 需以小写字母开头，仅支持小写字母、数字、下划线和短横线")
      if (!connection.name) throw Error("请填写显示名称")
      const ids = models.map(m => m.trim()).filter(Boolean)
      if (!ids.length) throw Error("至少添加一个模型，可手动填写模型 ID")
      if (ids.some(m => /\s/.test(m))) throw Error("模型 ID 不能包含空格")
      if (new Set(ids).size !== ids.length) throw Error("模型 ID 重复，请检查")
      const profile = { ...connection, auth, models: ids }
      await window.pomelo.send({ type: "settings", input: { action, profile, key, editing: !!initial } })
      if (secret.current) secret.current.value = ""
      toast("已使用 " + connection.name)
      back()
    } catch (e) { report(String(e).split("Error: ").at(-1) || "操作失败") }
    finally { lock("") }
  }

  return <form className="provider-form" onSubmit={e => { e.preventDefault(); submit("save") }}>
    <fieldset disabled={!!loading}>
      {!initial && <div className="segments">
        <button type="button" aria-pressed={preset} disabled={!first} onClick={() => !preset && change(starter(first))}>第三方模型提供商</button>
        <button type="button" aria-pressed={!preset} onClick={() => preset && change(starter(""))}>自定义模型 API</button>
      </div>}
      <p>{preset ? "选择提供商并填写 API 密钥，使用其官方接口。" :
        "连接中转站、自部署服务或其他兼容 OpenAI / Anthropic / Gemini 协议的接口，需填写 API 地址、协议和模型。"}</p>
      {preset ? <label>模型提供商
        <span className="pick"><select value={id} disabled={!!initial} onChange={e => change(starter(e.target.value))}>
          {presets.map(p => <option key={p.id} value={p.id} disabled={p.id !== id && cards.some(c => c.id === p.id)}>{p.name}</option>)}
        </select><ChevronDown/></span>
        <small>{base}</small>
      </label> : <div className="fields">
        <label>Provider ID<input className="field" value={id} placeholder="acme-gateway" disabled={!!initial}
          maxLength={64} onChange={e => change({ id: e.target.value })}/>
          <small>以小写字母开头，在请求中唯一标识该提供商。保存后不可修改。</small></label>
        <label>显示名称<input className="field" value={name} maxLength={64} placeholder="显示名称"
          onChange={e => change({ name: e.target.value })}/></label>
        <label>API 协议<span className="pick"><select value={protocol}
          onChange={e => change({ protocol: e.target.value as Profile["protocol"] })}>
          {Object.entries(protocols).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select><ChevronDown/></span></label>
        <label>API 地址<input className="field" value={base} placeholder={protocol === "gemini" ?
          "https://gateway.example/v1beta" : "https://gateway.example/v1"} maxLength={2048} onChange={e => change({ base: e.target.value })}/></label>
      </div>}
      {auth !== "none" && <label>API 密钥<input type="password" autoComplete="off" className="field" ref={secret} maxLength={4096}
        placeholder={reuse ? "已设置，留空保持不变" : "输入 API 密钥"}
        onChange={e => { setResult(""); mark(!!e.target.value.trim()); report(""); show([]) }}/></label>}
      <div className="key-options">
        <label><input type="checkbox" checked={form.stream !== false}
          onChange={e => change({ stream: e.target.checked })}/>流式输出</label>
        {auth !== "none" && <label><input type="checkbox" checked={auth === "saved"}
          onChange={e => change({ auth: e.target.checked ? "saved" : "session" })}/>在本机记住密钥</label>}
        {!preset && <label><input type="checkbox" checked={auth === "none"}
          onChange={e => { mark(false); show([]); change({ auth: e.target.checked ? "none" : "session" }) }}/>无需密钥</label>}
        {auth === "session" && <small>退出后需重新输入</small>}
      </div>
      <div className="model-heading">
        <strong>模型</strong><span className="spacer"/>
        <button type="button" className="secondary" disabled={!base.trim() || (!typed && !reuse && auth !== "none")} onClick={() => submit("list")}>
          {loading === "list" && <LoaderCircle className="spin"/>}获取可用模型
        </button>
      </div>
      {!!available.length && <div className="catalog">
        {available.map(m => <button type="button" key={m} aria-pressed={models.includes(m)} onClick={() =>
          change({ models: models.includes(m) ? models.filter(s => m !== s) : [...models.filter(Boolean), m] })}>
          <span className="truncate">{m}</span>{models.includes(m) ? <Check/> : <Plus/>}</button>)}
      </div>}
      <small>工具检测会发送最多两次合成请求，可能计费。不会访问项目文件。</small>
      {models.map((model, i) => <div className="model-line" key={i}>
        <input className="field" value={model} placeholder="输入模型 ID" aria-label={"模型 ID " + (i+1)}
          autoFocus={!model} maxLength={200} onChange={e => change({ models: models.with(i, e.target.value) })}/>
        <button type="button" className="secondary" disabled={!model.trim() || !base.trim() || (!typed && !reuse && auth !== "none")}
          title="发送一次简短请求，可能产生费用" onClick={() => submit("test", i)}>
          {loading === "test"+i ? <><LoaderCircle className="spin"/>测试中</> : "测试"}
        </button>
        <button type="button" className="secondary" disabled={!model.trim() || !base.trim() || (!typed && !reuse && auth !== "none")}
          onClick={() => submit("test",i,true)}>工具检测</button>
        <button type="button" className="icon" title="移除模型" onClick={() => change({models: models.filter((_, j) => j !== i)})}><X/></button>
      </div>)}
      <button type="button" className="secondary" disabled={models.length >= 500}
        onClick={() => change({ models: [...models, ""] })}><Plus/>添加模型</button>
    </fieldset>
    <footer>
      {result && <p role="status">{result}</p>}
      {error && <p role="alert">{error}</p>}
      {confirm && <p>确定删除此提供商和本机密钥？关联会话保留，需另选模型。</p>}
      <div className="actions">
        {initial && <button className="danger" disabled={!!loading} type="button" onClick={() => submit("remove")}>
          <Trash2/>{confirm ? "确认删除" : "删除"}</button>}
        {!confirm && <small>用于当前和新会话</small>}
        <span className="spacer"/>
        <button type="button" className="secondary" disabled={!!loading} onClick={() => confirm ? ask(false) : back()}>取消</button>
        <button className="primary" disabled={!!loading || confirm}>{loading === "save" ? "保存中…" : "保存并使用"}</button>
      </div>
    </footer>
  </form>
}
