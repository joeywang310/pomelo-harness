import { verdicts } from "../verdicts"
import type { DatabaseSync } from "node:sqlite"
import type { Command, LogItem, Thread } from "../protocol"

export type Query = Extract<Command, { type: "metrics" }>
export type Dashboard = ReturnType<typeof metrics>
export interface Link {
  chat: string
  run: string
  started: number
  provider: string
  model: string
  version: string
  entry?: number
}
export interface Run extends Link {
  verdict?: LogItem["verdict"]
  label: string
  state: LogItem["state"]
  duration?: number
  steps: number
  calls: number
  check: string
  usage: ReturnType<typeof usage>
}

function usage() {
  return { requests: 0, errors: 0, reviews: 0, measured: 0, detailed: 0, estimated: 0, priced: 0,
    samples: { cacheRead: 0, cacheWrite: 0, reasoning: 0 }, estimatedTotals: 0, cacheInput: 0,
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, cost: 0 }
}

function addUsage(sum: ReturnType<typeof usage>, item: LogItem) {
  sum.requests++
  if (item.state === "error") sum.errors++
  if (item.review) sum.reviews++
  const u = item.usage
  const total = u?.total ?? item.tokens
  if (total !== undefined) { sum.total += total; sum.measured++ }
  if (!u) return
  sum.detailed++
  if (u.source === "estimated") sum.estimatedTotals++
  for (const key of ["cacheRead","cacheWrite","reasoning"] as const) {
    if (u.fields?.[key]) sum.samples[key]++
  }
  if (u.fields?.cacheRead) sum.cacheInput += u.input+u.cacheRead+u.cacheWrite
  if (u.estimated) sum.estimated++
  if (u.costUSD != null) { sum.priced++; sum.cost += u.costUSD }
  for (const k of ["input", "output", "cacheRead", "cacheWrite", "reasoning"] as const) sum[k] += u[k]
}

function timings(values: number[]) {
  values.sort((a,b) => a-b)
  const n = values.length
  return { samples: n, mean: n ? values.reduce((a,b) => a+b,0)/n : undefined,
    p50: values[Math.ceil(n*.5)-1], p95: values[Math.ceil(n*.95)-1] }
}

function toolStats(name: string, lane: LogItem["lane"]) {
  return { name, lane, peak: undefined as number | undefined, cancelled: 0, calls: 0, success: 0, errors: 0, refused: 0, truncated: 0, captured: 0,
    raw: 0, sent: 0, rawTokens: 0, sentTokens: 0, errorRun: undefined as Link | undefined, times: [] as number[], queue: [] as number[] }
}

function dayKey(ms: number) {
  const d = new Date(ms)
  return [d.getFullYear(), String(d.getMonth()+1).padStart(2,"0"), String(d.getDate()).padStart(2,"0")].join("-")
}

const pageSize = 25

// 只访问摘要列。按任务开始时间筛选，跨午夜的后续事件仍计入同一任务。
// 每次只保留一条任务的事件，IPC 仅返回聚合值及当前页的任务索引。
export function metrics(db: DatabaseSync, chats: ReadonlyMap<string, Pick<Thread,"root">>, query: Query, now = Date.now(), warning?: string) {
  const since = new Date(now)
  since.setHours(0,0,0,0)
  since.setDate(since.getDate() - query.days + 1)
  const tasks = db.prepare("SELECT chat,meta FROM logs WHERE kind='task' AND json_valid(meta) AND " +
    "json_extract(meta,'$.started') >= ? AND json_extract(meta,'$.started') < ? ORDER BY json_extract(meta,'$.started') DESC, id DESC")
  const from = query.range?.from ?? (query.days ? since.getTime() : 0)
  const to = query.range?.to ?? Number.MAX_SAFE_INTEGER
  const incomplete = "部分日志损坏，统计可能不完整。"
  if (db.prepare("SELECT 1 FROM logs WHERE kind='task' AND NOT json_valid(meta) LIMIT 1").get()) warning = incomplete
  const events = db.prepare("SELECT id,meta FROM logs WHERE chat=? AND run=? AND kind!='task' ORDER BY id")
  const providers = new Set<string>(), models = new Set<string>(), versions = new Set<string>()
  const states = { success: 0, error: 0, active: 0, cancelled: 0, interrupted: 0 }
  const totals = usage()
  const byDay = new Map<string, ReturnType<typeof usage> & { day: string; count: number; completed: number }>()
  const byModel = new Map<string, ReturnType<typeof usage> & { model: string; provider: string }>()
  const tools = new Map<string, ReturnType<typeof toolStats>>()
  const durations: number[] = [], latencies: number[] = [], headers: number[] = []
  let responseMs = 0, generated = 0
  const issues = new Map<string,number>()
  const issue = (name: string) => issues.set(name,(issues.get(name) ?? 0)+1)
  const runs: Run[] = []
  const report: object[] | undefined = query.exportReport ? [] : undefined
  const modelsById = new Map<string,number>()
  const projects = new Map<string,number>()
  function alias(map:Map<string,number>, key:string) {
    if (!map.has(key)) map.set(key,map.size+1)
    return map.get(key)
  }
  let count = 0, completedAndPassed = 0, occupied = 0, checked = 0, passed = 0, firstPassed = 0, retries = 0, steers = 0, peak: number | undefined
  for (const row of tasks.iterate(from,to)) {
    const chat = String(row.chat)
    const thread = chats.get(chat)
    if (!thread) continue
    const task: LogItem = JSON.parse(String(row.meta))
    if (!task || !Object.hasOwn(states, task.state) || typeof task.note !== "string" ||
        typeof task.label !== "string" || !Number.isSafeInteger(task.started)) { warning = incomplete; continue }
    const { run, state, label, started } = task
    const duration = state !== "active" && task.duration != null && Number.isFinite(task.duration) && task.duration >= 0 ? task.duration : undefined
    if (duration == null && state !== "active" && state !== "interrupted") warning = incomplete
    const [oldProvider, ...oldModel] = task.note.split(" · ")
    const provider = task.provider || oldProvider || "未知供应商"
    const model = task.model || oldModel.join(" · ") || "未知模型"
    const version = task.version ?? "旧版"
    providers.add(provider); models.add(model); versions.add(version)
    if ((query.state && query.state !== state) || (query.root && query.root !== thread.root) || (query.model && query.model !== model) ||
        (query.provider && query.provider !== provider) || (query.version && query.version !== version)) continue

    const day = dayKey(started)
    const daily = byDay.get(day) ?? { day, count: 0, completed: 0, ...usage() }
    byDay.set(day,daily)
    daily.count++
    states[state]++
    if (state === "success") daily.completed++
    if (duration != null) durations.push(duration)
    const key = JSON.stringify([provider,model])
    const group = byModel.get(key) ?? { provider, model, ...usage() }
    byModel.set(key,group)
    const current = usage()
    let failures = 0, refused = 0, skipped = 0, clipped = 0, interventions = 0, returns = 0, approvals = 0
    let steps = 0, calls = 0, attempts = 0
    let lastCheck: LogItem["state"] | undefined
    let denied = false, invalidated = false
    let busyUntil = started
    for (const event of events.iterate(chat,run)) {
      let item: LogItem
      try { item = JSON.parse(String(event.meta)) } catch { warning = incomplete; continue }
      if (!item || !Number.isSafeInteger(item.started) || !Number.isSafeInteger(item.step) ||
          !Object.hasOwn(states,item.state) || typeof item.label !== "string") { warning = incomplete; continue }
      if (item.duration != null && (!Number.isFinite(item.duration) || item.duration < 0)) {
        item.duration = undefined
        warning = incomplete
      }
      if (item.kind === "approval" && !item.automatic) approvals++
      if (item.kind === "steer") interventions++
      if (item.kind === "retry") returns++
      steps = Math.max(item.step,steps)
      if (item.kind === "http") {
        let charged = group
        if (item.compact && item.provider && item.model) {
          const k = JSON.stringify([item.provider,item.model])
          charged = byModel.get(k) ?? { provider:item.provider, model:item.model, ...usage() }
          byModel.set(k,charged)
        }
        for (const sum of [current, totals, daily, charged]) addUsage(sum,item)
        if (item.state === "error") issue(item.status ? "HTTP " + item.status : "请求异常")
        if (item.state === "success") {
          const ms = item.requestMs ?? item.duration
          if (ms != null && ms >= 0) latencies.push(ms)
          if (item.headersMs != null && item.headersMs >= 0) headers.push(item.headersMs)
          if (item.requestMs && item.requestMs > 0 && item.usage && !item.usage.estimated) {
            responseMs += item.requestMs
            generated += item.usage.output
          }
        }
      } else if (item.kind === "tool") {
        calls++
        if (item.refused) refused++
        if (item.executed === false) skipped++
        if (item.state === "error" && !item.refused && item.executed !== false) failures++
        if (item.truncated) clipped++
        const toolKey = JSON.stringify([item.label,item.lane])
        const t = tools.get(toolKey) ?? toolStats(item.label,item.lane)
        tools.set(toolKey,t)
        t.calls++
        if (item.state === "success") t.success++
        if (item.state === "cancelled") t.cancelled++
        if (item.state === "error") {
          t.errors++
          t.errorRun ??= { chat,run,started,provider,model,version,entry:Number(event.id) }
          issue(item.refused ? "工具被拒绝或禁用" : "工具执行异常")
        }
        if (item.refused) t.refused++
        // 工具按启动顺序入库，仅累加尚未覆盖的区间。
        if (item.duration != null && item.executed !== false) {
          t.times.push(item.duration)
          const end = item.started + item.duration
          occupied += Math.max(0,end - Math.max(busyUntil,item.started))
          busyUntil = Math.max(busyUntil,end)
        }
        if (item.queueMs != null) t.queue.push(item.queueMs)
        if (item.groupParallel != null) t.peak = Math.max(t.peak ?? 0,item.groupParallel)
        if (item.parallel != null) peak = Math.max(peak ?? 0,item.parallel)
        if (item.rawChars != null) {
          t.rawTokens += item.rawTokens ?? 0; t.sentTokens += item.sentTokens ?? 0
          t.captured++; t.raw += item.rawChars; t.sent += item.sentChars ?? 0
          if (item.truncated) t.truncated++
        }
      } else if (item.kind === "approval" && item.checkApproval) {
        denied = item.state === "error"
        if (denied || item.state === "cancelled") lastCheck = undefined
      } else if (item.kind === "check") {
        denied = invalidated = false
        lastCheck = item.state
        attempts++
        if (item.state === "error") issue("验收命令失败")
      } else if (item.kind === "retry" || item.kind === "steer") {
        if (item.kind === "retry") retries++
        else steers++
        if (lastCheck === "success" && (item.kind === "steer" || item.retrySource)) {
          lastCheck = undefined
          invalidated = true
        }
      }
    }
    // 执行结束与验收分开。没有实际验收结果的任务不参与通过率。
    const concluded = state !== "active" && (lastCheck === "success" || lastCheck === "error")
    if (concluded) {
      checked++
      if (lastCheck === "success") {
        passed++
        if (state === "success") completedAndPassed++
        if (attempts === 1) firstPassed++
      }
    }
    const check = lastCheck === "success" ? "已通过" : lastCheck === "error" ? "未通过" :
      lastCheck === "active" ? "验收中" : lastCheck === "cancelled" ? "已取消" : denied ? "已拒绝" :
      invalidated ? "待重新验收" : task.checkConfigured === false ? "未配置" : task.checkConfigured ? "未执行" : "未知"
    const verdict = task.verdict && verdicts.includes(task.verdict) ? task.verdict : "未评价"
    if (report) {
      // 仅投影统计字段。模型和项目只在本次导出内编号，不序列化原始日志或筛选条件。
      const d = task.diagnostics
      report.push({
        trace: /^[a-f0-9-]{36}$/i.test(run) ? run : undefined,
        version: /^\d+\.\d+\.\d+$/.test(version) ? version : undefined,
        project:alias(projects,thread.root), model:alias(modelsById,key),
        state, verdict, steps, durationMs:duration, usage:current,
        tools:{calls, failures, refused, skipped, clipped}, interventions, approvals, returns,
        acceptance:{attempts, result:check},
        diagnostics:d && { manual:d.manual, maxSteps:d.maxSteps, goals:d.goals, review:d.review,
          pendingJobs:d.pendingJobs, recoveries:d.recoveries, backoffMs:d.backoffMs,
          folded:d.folded, savedTokens:d.savedTokens, compactions:d.compactions }
      })
    }
    if (count >= query.page*pageSize && runs.length < pageSize) {
      runs.push({ chat, run, verdict, label, started, duration, state, provider, model, version, steps, calls, check, usage: current })
    }
    count++
  }

  const ranking = [...tools.values()].sort((a,b) => b.calls-a.calls).map(({ times,queue,...t }) =>
    ({ ...t, duration: timings(times), wait: timings(queue) }))
  return { report, warning, count, states, completedAndPassed, occupied, checked, passed, firstPassed, steers, retries, peak, totals,
    outputPerSecond: responseMs ? 1000*generated/responseMs : undefined,
    durations: timings(durations), latencies: timings(latencies), headers: timings(headers),
    providers: [...providers].sort(), models: [...models].sort(), versions: [...versions].sort(),
    days: [...byDay.values()].reverse(), groups: [...byModel.values()].sort((a,b) => b.total-a.total),
    issues: [...issues.entries()].sort((a,b) => b[1]-a[1]), ranking, pageSize, runs }
}
