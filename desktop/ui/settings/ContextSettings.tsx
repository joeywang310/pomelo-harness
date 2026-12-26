import { useState } from "react"
import { defaults } from "../../../src/runtime/context/policy"
import { send, toast } from "../store"
import type { View } from "../../protocol"

export function ContextSettings({ view }: { view: View }) {
  const [form, setForm] = useState(view.contextSettings)
  const targets = view.providers.filter(p=>p.ready && !p.local).flatMap(p=>p.models.map(model=>({
    name:p.name+" · "+model, value:{ providerId:p.id,model,base:p.base,protocol:p.protocol }
  })))
  const index = targets.findIndex(t=>form.summary && t.value.providerId===form.summary.providerId &&
    t.value.model===form.summary.model && t.value.base===form.summary.base && t.value.protocol===form.summary.protocol)
  return <form className="agent-preset context-settings" onSubmit={async e => {
    e.preventDefault()
    if (await send({ type:"contextSettings", settings:form }) !== undefined) toast("已保存上下文设置")
  }}>
    <h2>上下文管理</h2>
    <p className="intro">设置从下一项任务生效。点击聊天输入框旁的占用圆环，可单独修改当前模型的窗口上限。</p>
    <h3>工具结果</h3>
    <label className="choice"><input type="checkbox" checked={form.autoPrune}
      onChange={e => setForm({ ...form, autoPrune:e.target.checked })}/>自动清理历史工具结果</label>
    <p>窗口占用达到 60% 时合并重复的文件读取，达到 75% 时折叠较早的大段输出。保留最近三批工具结果和所有错误，不额外调用模型。</p>
    <h3>上下文预算</h3>
    <div className="budget-grid">
      <label>预留输出（Token）<input className="field" type="number" min={256} max={1000000} required
        value={form.reserve || ""} onChange={e => setForm({ ...form, reserve: Number(e.target.value) })}/></label>
    </div>
    <p>为主回答预留空间，最多占模型窗口的四分之一。摘要单独分配输出空间，每段最多 4,096 Token。两者都受任务预算限制。</p>
    <h3>历史摘要</h3>
    <label className="choice"><input type="checkbox" checked={form.autoCompact}
      onChange={e=>setForm({...form,autoCompact:e.target.checked})}/>接近窗口上限时自动压缩</label>
    <p>先清理工具结果，再根据剩余空间决定是否生成摘要。压缩需要调用模型，计入当前任务的费用、Token 和推理步数。</p>
    <div className="budget-grid">
      <label>触发占用率（%）<input className="field" type="number" min={50} max={95} required
        value={form.threshold || ""} onChange={e=>setForm({...form,threshold:Number(e.target.value)})}/></label>
      <label>保留近期原文（Token）<input className="field" type="number" min={256} max={1000000} required
        value={form.keep || ""} onChange={e=>setForm({...form,keep:Number(e.target.value)})}/></label>
    </div>
    <p>按完整问答保留近期内容。小窗口、单轮过长或实际可用空间较少时会调整保留量，提前压缩。</p>
    <label className="choice"><input type="checkbox" checked={form.recover} disabled={!form.autoCompact}
      onChange={e=>setForm({...form,recover:e.target.checked})}/>服务明确拒绝过长输入时，压缩后重试一次</label>
    <h3>压缩模型</h3>
    <select className="field" aria-label="压缩模型" value={form.summary ? index : -2}
      onChange={e=>setForm({...form,summary:targets[Number(e.target.value)]?.value})}>
      <option value={-2}>跟随当前模型</option>
      {form.summary && index===-1 && <option disabled value={-1}>原模型已失效，请重新选择</option>}
      {targets.map((t,i)=><option key={i} value={i}>{t.name}</option>)}
    </select>
    {form.summary ? <p className="danger">所有会话的待压缩内容（可能含代码和工具输出）将发送到 {form.summary.base}。仅选择可信服务。</p> :
      <p>默认只发给当前会话的服务。也可以选择已配置的独立模型。</p>}
    <footer className="actions">
      <button type="button" className="secondary" onClick={() => setForm(defaults)}>恢复默认</button>
      <button className="primary">保存上下文设置</button>
    </footer>
  </form>
}
