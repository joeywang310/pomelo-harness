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
  const root=view.chat?.root
  const project=initial.javaProjects?.find(p=>p.root===root)
  const [java,setJava]=useState({maven:project?.maven ?? "",mavenSettings:project?.mavenSettings ?? "",javaHome:project?.javaHome ?? "",
    jdtlsHome:project?.jdtlsHome ?? "",jdtlsJavaHome:project?.jdtlsJavaHome ?? "",
    disablePreload:!!project?.disablePreload,online:!!project?.online,disableIndex:!!project?.disableIndex})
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
      const javaProjects=(initial.javaProjects??[]).filter(p=>p.root!==root)
      if (root && Object.values(java).some(Boolean)) {
        const {maven,mavenSettings,javaHome,online,disablePreload,disableIndex,jdtlsHome,jdtlsJavaHome}=java
        const paths=[maven,javaHome,jdtlsHome,jdtlsJavaHome,mavenSettings].map(s=>s.trim())
        if (paths.some(s=>s && !s.startsWith("/"))) throw Error("请填写 Java 工具的绝对路径")
        if (!!jdtlsHome.trim()!==!!jdtlsJavaHome.trim()) throw Error("请同时填写 JDT LS 和语言服务 JDK 目录")
        javaProjects.push({root,mavenSettings:paths[4]||undefined,maven:paths[0]||undefined,javaHome:paths[1]||undefined,
          jdtlsHome:paths[2]||undefined,jdtlsJavaHome:paths[3]||undefined,online,disablePreload,disableIndex})
      }
      const agent = {
        javaProjects: javaProjects.length ? javaProjects : undefined,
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
    <p>多模块开发建议选深入 80 步。最后一次请求用于交付，模型复核需单独勾选。预算不足时保留阶段结果。</p>
    <div className="theme-options">
      {Object.values(profiles).map(p => <button key={p.label} type="button"
        aria-pressed={Number(steps) === p.maxSteps && continuous === p.continuous}
        onClick={() => { edit(String(p.maxSteps)); setContinuous(p.continuous) }}>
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
      复杂任务交付前让模型复核（可选，额外计费）</label>
    {review && <p>多个目标、两项以上计划或至少两次工具操作会触发复核。复核期间暂存答复，通过后显示。关闭后仍会检查完成度和指定验收命令。</p>}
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
    {root && <details>
      <summary>当前项目 · Java 与 Maven</summary>
      <p style={{overflowWrap:"anywhere"}}>{root}</p>
      <p>留空时优先项目 mvnw，再查 PATH 和常用安装目录。构建按 POM 选择本机 JDK，仅影响子进程。Wrapper 和插件可执行项目代码。</p>
      {([["maven","Maven 可执行文件（如 /opt/maven/bin/mvn）"],["mavenSettings","Maven settings.xml（可选，绝对路径）"],["javaHome","项目编译 JDK 目录"],
        ["jdtlsHome","JDT LS 安装目录（留空关闭）"],["jdtlsJavaHome","语言服务 JDK 目录"]] as const).map(([key,label])=>
        <label key={key}>{label}<input className="field" value={java[key]} placeholder="绝对路径"
          onChange={e=>setJava({...java,[key]:e.target.value})}/></label>)}
      <label className="choice"><input type="checkbox" checked={java.online}
        onChange={e=>setJava({...java,online:e.target.checked})}/>允许 Maven 解析远程依赖（默认使用 -o 离线模式）</label>
      <label className="choice"><input type="checkbox" checked={java.disablePreload || java.disableIndex} disabled={java.disableIndex}
        onChange={e=>setJava({...java,disablePreload:e.target.checked})}/>关闭 Java 工程自动预读</label>
      <p>开发任务开始时自动读取工程和代码地图，命中符号时查找引用。摘要会随请求发送给模型，计入工具次数和输入用量。</p>
      <label className="choice"><input type="checkbox" checked={java.disableIndex}
        onChange={e=>setJava({...java,disableIndex:e.target.checked})}/>停用代码索引和语言服务</label>
      <p>仅在可信项目填写 JDT LS。查询会按命令权限启动服务，导入项目可能写入 IDE 元数据。只读模式仅使用语法索引。离线参数不提供系统级网络隔离。</p>
    </details>}
    <footer className="actions">
      {error && <span role="alert" className="danger">{error}</span>}
      <button className="primary">保存预设</button>
    </footer>
  </form>
}
