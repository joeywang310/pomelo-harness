import { profiles, stageSize } from "../../../src/runtime/budget/profiles"
import { useState } from "react"
import type { View } from "../../protocol"
import type { Preset } from "../../settings/providers"
import { send, toast, modes, modeKeys } from "../store"

const limitFields = [
  ["maxTokens", "累计 Token", "整数"],
  ["maxToolCalls", "工具调用次数", "整数"],
  ["maxCostUSD", "模型费用（美元）", "需配置单价"],
  ["maxDurationMs", "最长时长（秒）", "含等待时间"]
] as const
const rateFields = [
  ["input", "普通输入"], ["output", "输出"], ["cacheRead", "缓存读取"], ["cacheWrite", "缓存写入"]
] as const
type PriceDraft = Partial<Record<typeof rateFields[number][0], string>>
const priceKey = (provider: string, model: string) => JSON.stringify([provider, model])

function rates(drafts: Record<string, PriceDraft>) {
  const rows: NonNullable<Preset["prices"]> = []
  for (const [key, draft] of Object.entries(drafts)) {
    if (!Object.values(draft).some(Boolean)) continue
    const [providerId, model] = JSON.parse(key)
    if (!draft.input || !draft.output) throw Error("请为 " + model + " 同时填写输入和输出单价")
    rows.push({ providerId, model, price: {
      input: Number(draft.input), output: Number(draft.output),
      cacheRead: draft.cacheRead ? Number(draft.cacheRead) : undefined,
      cacheWrite: draft.cacheWrite ? Number(draft.cacheWrite) : undefined
    } })
  }
  return rows
}

export function AgentPreset({ view }: { view: View }) {
  const initial = view.agent
  const [mode, change] = useState(initial.mode)
  const [steps, edit] = useState(String(initial.maxSteps))
  const [parallel, setParallel] = useState(String(initial.concurrency ?? 4))
  const [continuous, setContinuous] = useState(!!initial.continuous)
  const [retry, setRetry] = useState(!!initial.retryTransient)
  const [review, setReview] = useState(!!initial.review)
  const [limits, setLimits] = useState(() => Object.fromEntries(limitFields.map(([key]) => {
    const value = initial.limits?.[key]
    return [key, value ? String(key === "maxDurationMs" ? value / 1000 : value) : ""]
  })))
  const models = view.providers.flatMap(p => p.models.map(model => ({
    key: priceKey(p.id, model), name: p.name + " · " + model
  })))
  const [selected, select] = useState(() => {
    const active = view.providers.find(p => p.id === view.activeId)
    const model = active?.models.find(id => id === view.chat?.model) ?? active?.models[0]
    return active && model ? priceKey(active.id, model) : models[0]?.key
  })
  const [drafts, setDrafts] = useState<Record<string, PriceDraft>>(() => Object.fromEntries(
    (initial.prices ?? []).map(p => [priceKey(p.providerId, p.model), Object.fromEntries(
      rateFields.map(([k]) => [k, p.price[k] == null ? "" : String(p.price[k])]))])))
  const [error, fail] = useState("")

  async function save() {
    fail("")
    try {
      const prices = rates(drafts)
      const values = Object.fromEntries(limitFields.filter(([key]) => limits[key]).map(([key]) =>
        [key, Number(limits[key]) * (key === "maxDurationMs" ? 1000 : 1)]))
      if (limits.maxCostUSD && !prices.length) throw Error("请先设置模型单价")
      const agent = {
        mode, maxSteps: Number(steps), concurrency: Number(parallel) === 4 ? undefined : Number(parallel),
        continuous: continuous || undefined, retryTransient: retry || undefined,
        review: review || undefined, limits: Object.keys(values).length ? values : undefined,
        prices: prices.length ? prices : undefined
      }
      if (await send({ type: "settings", input: { action: "agent", agent } }) !== undefined) toast("已保存 Agent 预设")
    } catch (e) { fail((e as Error).message) }
  }

  return <form className="agent-preset" onSubmit={e => { e.preventDefault(); save() }}>
    <h2>Agent 预设</h2>
    <p className="intro">权限只用于新会话。执行参数和预算从下一项任务开始生效。</p>
    <h3>新会话权限</h3>
    <div className="theme-options">
      {modeKeys.map(value => <button key={value} type="button" aria-pressed={mode === value}
        onClick={() => change(value)}>{modes[value].label}</button>)}
    </div>
    {mode === "full" && <p className="danger">新会话可直接联网、读写项目内外的文件、执行本机命令和验收。请仅用于可信项目。</p>}
    <h3>执行与验收</h3>
    <div className="theme-options">
      {Object.values(profiles).map(p => <button key={p.label} type="button"
        aria-pressed={Number(steps) === p.maxSteps && continuous === p.continuous && review === p.review}
        onClick={() => { edit(String(p.maxSteps)); setReview(p.review); setContinuous(p.continuous) }}>
        {p.label} · {p.maxSteps} 步</button>)}
    </div>
    {continuous && <p>每 {stageSize} 步确认是否继续，达到最大推理步数后停止。</p>}
    <div className="budget-grid">
      <label>最大推理步数<input id="limit" className="field" value={steps} onChange={e => edit(e.target.value)}
        required type="number" min={1} max={128}/></label>
      <label>只读工具并发数<input className="field" value={parallel} onChange={e => setParallel(e.target.value)}
        required type="number" min={1} max={16}/></label>
    </div>
    <label className="choice"><input type="checkbox" checked={review} onChange={e => setReview(e.target.checked)}/>
      复杂任务交付前让模型复核（额外消耗推理步数和费用）</label>
    <label className="choice"><input type="checkbox" checked={retry} onChange={e => setRetry(e.target.checked)}/>
      短期限流或服务暂不可用时重试模型请求（每任务最多两次，可能额外计费）</label>
    <h3>每项任务的预算</h3>
    <div className="budget-grid">
      {limitFields.map(([key, name, hint]) => <label key={key}>{name}
        <input className="field" type="number" min={key === "maxCostUSD" ? 0.000001 : 1}
          max={key === "maxDurationMs" ? 86400 : undefined} step={key === "maxCostUSD" ? "any" : 1}
          placeholder={"不限 · " + hint} value={limits[key]} onChange={e => setLimits({ ...limits, [key]: e.target.value })}/>
      </label>)}
    </div>
    <p>留空表示不限。Token、工具次数和费用不足时会询问是否追加，超时则停止。供应商分词和计费可能不同，费用仅供估算。</p>
    <h3>模型单价 · 美元 / 百万 Token</h3>
    {!models.length ? <p>请先添加模型提供商。</p> : <>
      <select aria-label="计价模型" className="field" value={selected} onChange={e => select(e.target.value)}>
        {models.map(m => <option value={m.key} key={m.key}>{m.name}</option>)}
      </select>
      <div className="budget-grid rates">
        {rateFields.map(([key, name]) => <label key={key}>{name}
          <input className="field" type="number" step="any" min={0} max={1000000} placeholder={key.startsWith("cache") ? "同输入" : "未设置"}
            value={drafts[selected]?.[key] ?? ""} onChange={e =>
              setDrafts({ ...drafts, [selected]: { ...drafts[selected], [key]: e.target.value } })}/>
        </label>)}
      </div>
      <p>可切换模型逐个填写，保存时一起生效。启用费用上限后，未配置单价的模型会在请求前停止。</p>
    </>}
    <footer className="actions">
      {error && <span role="alert" className="danger">{error}</span>}
      <button className="primary">保存预设</button>
    </footer>
  </form>
}
