import { useState } from "react"
import { protocols, type Profile } from "../../settings/providers"
import { send, toast, useUI } from "../store"

export function CCSwitch() {
  const [cards, show] = useState<Profile[]>()
  const [ids, select] = useState<string[]>([])
  const [stream, enable] = useState(true)
  const [busy, lock] = useState("")
  const [results, update] = useState<Record<string, { ok: boolean; text: string }>>({})
  const linked = useUI(s => s.view?.providers)
  async function test(id: string, tools = false) {
    lock(id)
    try {
      const result = await window.pomelo.send({ type: "settings", input: { action: "ccTest", id, stream, tools } })
      update(old => ({ ...old, [id]: { ok: true, text: "测试成功 · " + result } }))
    } catch (e) {
      update(old => ({ ...old, [id]: { ok: false, text: String(e).split("Error: ").at(-1) || "测试失败" } }))
    } finally { lock("") }
  }
  if (!cards) return <button className="add-provider" onClick={async () => {
    const raw = await send({ type: "settings", input: { action: "ccList" } })
    if (raw) show(JSON.parse(raw))
  }}>从 CC Switch 导入</button>
  return <fieldset className="cc-list" disabled={!!busy}>
    <h3>关联 CC Switch</h3>
    <p>仅读取本机配置，密钥随请求读取。首个模型的文本测试发送一次请求，工具检测最多两次，可能计费。</p>
    {!cards.length && <p>没有找到带密钥、地址和模型的 Claude 或 Codex 配置。</p>}
    {cards.map(p => <div className="provider-row" key={p.id}>
      <label><input type="checkbox" checked={ids.includes(p.id)}
        onChange={e => select(e.target.checked ? [...ids, p.id] : ids.filter(id => id !== p.id))}/>
        <span><b>{p.name}</b>{linked?.some(l => l.id === p.id) && " · 已关联"}
          <p>{p.base} · {protocols[p.protocol]}</p><p>{p.models.join("、")}</p>
          {results[p.id] && <p role={results[p.id].ok ? "status" : "alert"}>{results[p.id].text}</p>}
        </span></label>
      <button className="secondary" onClick={() => test(p.id)}>{busy === p.id ? "测试中…" : "测试"}</button>
      <button className="secondary" onClick={() => test(p.id,true)}>工具检测</button>
    </div>)}
    <div className="actions">
      <label><input type="checkbox" checked={stream} onChange={e => { enable(e.target.checked); update({}) }}/>流式输出</label>
      <span className="spacer"/>
      <button className="secondary" onClick={() => show(undefined)}>取消</button>
      <button className="primary" disabled={!ids.length} onClick={async () => {
        lock("save")
        const result = await send({ type: "settings", input: { action: "ccLink", ids, stream } })
        lock("")
        if (result !== undefined) { show(undefined); select([]); toast("已关联 " + ids.length + " 个配置") }
      }}>关联所选（{ids.length}）</button>
    </div>
  </fieldset>
}
