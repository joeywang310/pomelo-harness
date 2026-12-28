import { verdicts, type Verdict } from "./verdicts"
import { z } from "zod"
import type { CheckpointOverview } from "./agent/context-store"
import { contextSettings, windowSize, type ContextSettings } from "../src/runtime/context/policy"
import type { ContextSnapshot } from "../src/runtime/context"
import type { Lane } from "../src/providers/model"
import type { RequestUsage, Stats } from "../src/runtime/budget/meter"
import type { Request, TaskCheckpoint } from "../src"
import { permission, settingsCommand, type ProviderCard, type Preset, type Config } from "./settings/providers"

// 跨进程只传普通数据。UI 能引用会话 ID，工作目录由主进程的原生选择框决定。
const id = z.string().uuid()
const text = z.string().trim().min(1).max(100_000)
const path = z.string().min(1).max(4096)
export const command = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("init"), reload: z.boolean().optional() }),
  z.strictObject({ type: z.literal("settings"), input: settingsCommand }),
  z.strictObject({ type: z.literal("open") }),
  z.strictObject({ type: z.literal("example") }),
  z.strictObject({ type: z.literal("select"), id }),
  z.strictObject({ type: z.literal("new"), id }),
  z.strictObject({ type: z.literal("delete"), id }),
  z.strictObject({ type:z.literal("origin"), id }),
  z.strictObject({ type:z.literal("isolate"), id, base:z.string().regex(/^[a-f0-9]{40,64}$/), branch:text.max(1024) }),
  z.strictObject({ type:z.literal("previewMerge"), id }),
  z.strictObject({ type:z.literal("integrate"), id, revision:z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ type:z.literal("archive"), id, archived:z.boolean() }),
  z.strictObject({ type:z.literal("turnContext"), id, turnId:id, excluded:z.boolean() }),
  z.strictObject({ type:z.literal("pin"), id, turnId:id, decision:text.max(1500).optional() }),
  z.strictObject({ type:z.literal("taskFiles"), id, turnId:id, file:path.optional() }),
  z.strictObject({ type:z.literal("undoFile"), id, turnId:id, file:path, revision:id }),
  z.strictObject({ type:z.literal("clearFiles"), id, turnId:id }),
  z.strictObject({ type:z.literal("resumeDraft"), id, turnId:id }),
  z.strictObject({ type: z.literal("deleteTurn"), id, turnId: id }),
  z.strictObject({ type: z.literal("prune"), id }),
  z.strictObject({ type: z.literal("compact"), id, focus:z.string().trim().max(1000).optional() }),
  z.strictObject({ type: z.literal("checkpoints"), id, before:z.int().positive().optional() }),
  z.strictObject({ type: z.literal("undoCompact"), id, checkpoint:id }),
  z.strictObject({ type: z.literal("contextSettings"), settings: contextSettings }),
  z.strictObject({ type: z.literal("contextWindow"), providerId: text.max(64), model: text.max(200), size: windowSize.optional() }),
  z.strictObject({ type: z.literal("rename"), id, text: text.max(100) }),
  z.strictObject({ type: z.literal("send"), id, text, check: text.max(4096).optional() }),
  z.strictObject({ type: z.literal("cancel"), id, turnId: id }),
  z.strictObject({ type: z.literal("steer"), id, turnId: id, text, replan: z.boolean() }),
  z.strictObject({ type: z.literal("enqueue"), id, turnId: id, text, check: text.max(4096).optional() }),
  z.strictObject({ type: z.literal("resumeQueue"), id, first: id }),
  z.strictObject({ type: z.literal("dequeue"), id, item: id }),
  z.strictObject({ type: z.literal("stopProcess"), id, processId: id }),
  z.strictObject({ type: z.literal("reply"), id, token: id, answer: z.union([text, z.boolean()]) }),
  z.strictObject({ type: z.literal("mode"), id, mode: permission }),
  z.strictObject({ type: z.literal("model"), id, providerId: text.max(64), model: text.max(200) }),
  z.strictObject({ type:z.literal("rateRun"), id, run:id, verdict:z.enum(verdicts) }),
  z.strictObject({ type: z.literal("metrics"), exportReport:z.literal(true).optional(), days: z.union([z.literal(1), z.literal(7), z.literal(30), z.literal(0)]),
    root: path.optional(), provider: text.max(320).optional(), model: text.max(320).optional(),
    version: text.max(64).optional(), state: z.enum(["active","success","error","cancelled","interrupted"]).optional(),
    range: z.strictObject({ from:z.int().nonnegative(), to:z.int().positive() }).refine(v => v.from < v.to).optional(),
    page: z.int().min(0).max(1_000_000) }),
  z.strictObject({ type: z.literal("logs"), id, run: id.optional(), entry: z.int().positive().optional() }),
  z.strictObject({ type: z.literal("inspect"), id, kind: z.enum(["list", "file", "changes", "diff", "staged"]), path }),
  z.strictObject({ type: z.literal("save"), id, path, base: z.string().max(1_000_000), content: z.string().max(1_000_000) }),
  z.strictObject({ type: z.literal("terminal"), id, action: z.enum(["start", "input", "resize", "close"]),
    data: z.string().max(64_000).optional(), cols: z.int().min(2).max(1000).optional(), rows: z.int().min(1).max(500).optional() })
])
export type Command = z.infer<typeof command>
export type Input = Command | { type: "folder"; root: string } | { type: "shutdown" } | { type: "detach" }
  | { type: "tryManual"; command: Extract<Command, { type: "save" | "terminal" }> }
  | { type:"configureExtensions"; extensions:Config["extensions"] }
  | { type:"probeMcp"; id:string; revision:string }
  | { type: "checkSettings" } | { type: "configure"; config: Config; activate?: string; initial?: boolean; invalid?: boolean }
export type Entry =
  | { type: "user" | "assistant" | "note" | "error" | "warning"; text: string; turnId?: string; excluded?: boolean; decision?: string; checkpoint?: TaskCheckpoint; draft?:string; elapsedMs?:number }
  | { type: "tool"; observation?:Pick<import("../src/runtime/evidence").Observation,"status"|"summary"|"runId">; name: string; label: string; output: string; state: "active" | "success" | "error"; diff?: string; skipped?:boolean; uncertain?:boolean }
export type Pending = { token: string; request: Request | { action: "ask"; question: string } }

export interface Thread {
  activeTurn?: string
  verifying?: number
  queue?: { id: string; text: string; check?: string }[]
  queuePaused?: boolean
  isolation?: import("./agent/isolation").Isolation
  archived?: boolean
  progress?: string
  streaming?: string
  compressing?: "manual" | "auto"
  contextNotice?: { text:string; error?:boolean }
  id: string
  root: string
  title: string
  renamed?: boolean
  updated: number
  mode: Preset["mode"]
  model: string
  providerId?: string
  context?: { tokens: number; restored?: boolean; messagesOnly?: boolean; reclaimable?: number; pruned?: number }
  stats?: Stats
  running?: { id: string; command: string; tty: boolean }[]
  entries: Entry[]
  plan: string
  step: number
  status: "idle" | "busy" | "waiting"
  pending?: Pending
}
export interface View {
  runtimeVersion: string
  checkpoints?: CheckpointOverview
  contextSettings: ContextSettings
  windows: Record<string, number>
  chat?: Thread
  threads: Pick<Thread, "id" | "root" | "title" | "updated" | "status" | "isolation" | "archived">[]
  providers: ProviderCard[]
  defaultId: string
  activeId: string
  search: { ready: boolean; auth?: "session" | "saved" | "off" }
  agent: Preset
  warning?: string
}
// 列表只含时间线摘要，大段 HTTP 和工具参数按会话与记录 ID 单独读取。
export interface LogItem {
  id: number
  run: string
  step: number
  kind: "task" | "http" | "tool" | "check" | "approval" | "steer" | "retry" | "result"
  state: "active" | "success" | "error" | "cancelled" | "interrupted"
  label: string
  note: string
  started: number
  duration?: number
  status?: number
  tokens?: number
  // 所有新增字段均可缺省，旧版摘要不要求解压或重写。
  context?: ContextSnapshot
  provider?: string
  model?: string
  version?: string
  verdict?: Verdict
  diagnostics?: {
    manual: boolean; maxSteps: number; recoveries: number; backoffMs: number
    folded: number; savedTokens: number; compactions: number; goals?: number
    review?: "none" | "pending" | "passed" | "failed"
    pendingJobs?: number
  }
  checkConfigured?: boolean
  review?: boolean
  compact?: boolean
  usage?: RequestUsage
  headersMs?: number
  requestMs?: number
  lane?: Lane
  queueMs?: number
  parallel?: number
  groupParallel?: number
  position?: number
  executed?: boolean
  rawTokens?: number
  sentTokens?: number
  captureClipped?: boolean
  outputClipped?: boolean
  checkApproval?: boolean
  rawChars?: number
  sentChars?: number
  truncated?: boolean
  refused?: boolean
  automatic?: boolean
  retrySource?: "completion" | "check" | "review"
}
export interface LogList { tasks: LogItem[]; items: LogItem[]; warning?: string }
export interface LogDetail { input: string; output: string }
export type Update = { type: "offline" } | { type: "logs"; id: string } | { type: "state"; view: View } | { type: "terminal"; id: string; data: string; exit?: boolean }
export type Result = { serial: number; error?: string; data?: string } | Update
export interface Bridge {
  send(input: Command): Promise<string>
  watch(fn: (event: Update) => void): () => void
}
declare global { interface Window { pomelo: Bridge } }
