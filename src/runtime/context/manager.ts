import { randomUUID } from "node:crypto"
import type { Message } from "../../providers/model"
import type { OutputStore } from "../output/store"
import { estimate } from "../output/estimate"
import type { ContextBudget } from "./policy"
import { pruneTools, type PruneMode, type Turn } from "./prune"
import { clean, messageSize, reference, type Checkpoint, type Reason, type Seed, type Summary } from "./summary"
import { prefixCount, splitActive } from "./cut"

export interface PreviousTurn { id?: string; prompt: string; answer: string }
export class RebuildContext extends Error {}
export class NeedsCompaction extends Error {
  constructor(readonly input: number) { super("上下文需要压缩") }
}

function quotes(previous: string[], turns: Turn[], budget: number) {
  const result: string[] = []
  const current = turns.flatMap(t=>t.prompts ?? [])
  for (const question of [...previous,...current].reverse()) {
    if (budget <= 0 || result.length === 12) break
    if (estimate(question) > budget) continue
    const text = clean(question)
    result.unshift(text)
    budget -= estimate(text)
  }
  return result
}

// 恢复和运行时使用同一投影。整轮摘要替代前缀，轮内摘要只缩短所属任务的工具链。
export class ContextManager {
  readonly turns: Turn[] = []
  private nextReadCleanup=32000
  private prefix?: Checkpoint
  private partials = new Map<string, { checkpoint: Checkpoint; message: Message }>()

  constructor(private system: string, private store?: OutputStore, previous: PreviousTurn[] = [], seed: Seed = {}) {
    const boundary = previous.findIndex(t=>t.id && t.id === seed.prefix?.through)
    if (boundary >= 0) this.prefix = seed.prefix
    const partials = new Map(seed.partials?.map(p=>[p.through,p]))
    for (const t of previous.slice(boundary+1)) {
      const turn = this.begin(t.prompt, t.id ?? randomUUID())
      const partial = partials.get(turn.id)
      if (partial) this.attach(turn,partial,"restored")
      turn.messages.push({ role:"assistant", content:t.answer })
    }
  }

  // 删除一轮后，由持久层重新确定可用的摘要。未受影响的原始工具链和
  // 助手消息对象仍旧有效，避免删除题外话导致其他轮次丢失工具结果或签名。
  without(id: string, previous: PreviousTurn[], seed?: Seed) {
    const next = new ContextManager(this.system,this.store,previous,seed)
    const live = new Map(this.turns.map(t=>[t.id,t]))
    for (const [index,turn] of next.turns.entries()) {
      const existing = live.get(turn.id)
      if (!existing || turn.id === id) continue
      const partial = this.partials.get(turn.id)
      if (partial?.checkpoint.id !== next.partials.get(turn.id)?.checkpoint.id) continue
      next.turns[index] = existing
      if (partial) next.partials.set(turn.id,partial)
    }
    this.store?.forget(id)
    return next
  }

  private attach(turn: Turn, checkpoint: Checkpoint, state: "live" | "restored") {
    const message = reference(checkpoint,state)
    turn.messages.splice(1,0,message)
    this.partials.set(turn.id,{ checkpoint, message })
  }

  begin(prompt: string, id: string) {
    const turn: Turn = { id, prompts:[prompt], messages: [{ role:"user", content:prompt }] }
    this.turns.push(turn)
    return turn
  }

  // 保留已闭合的工具回执，标清未交付候选，避免摘要把它识别成已交付文本。
  interrupt(id: string) {
    const turn = this.turns.at(-1)
    if (turn?.id !== id) return
    turn.messages.push({ role:"user", content:"[Runtime] This task ended without delivery. Treat prior drafts as unverified. Recheck effects before continuing." })
  }

  project(turn?: Turn) {
    const messages: Message[] = [{ role:"system", content:this.system }]
    if (this.prefix) messages.push(reference(this.prefix))
    for (const entry of this.turns) {
      if (entry === turn) break
      messages.push(...entry.messages)
    }
    const start = messages.length
    return { messages: turn ? messages.concat(turn.messages) : messages, start }
  }

  prune(mode: PruneMode, preview = false) {
    const result=pruneTools(this.turns, mode, this.store, preview)
    if (!preview && result.saved) this.nextReadCleanup=32000
    return result
  }

  // 判定点位于适配器完成协议转换之后、发送 HTTP 与申请累计额度之前。
  stage(input: number, policy: ContextBudget, warmPrefix = false, lastReported?:number) {
    const trigger = policy.autoCompact ? policy.trigger : policy.inputLimit
    if (!policy.autoPrune) return
    if (input < Math.min(trigger, policy.window * 0.60)) {
      // 上次实际命中至少八成时，合并早期清理，避免频繁改写长前缀。
      // 达到窗口压力线后仍按原策略清理。任务累计 Token 限额始终按完整输入计算。
      // 代码的本地估算可能高于实际分词。热缓存下再核对上一轮实测，最多推迟到
      // 估算 120k。窗口压力、压缩和模型输入限制仍按保守估算独立执行。
      if (input<this.nextReadCleanup) return
      if (warmPrefix && (input<80_000 || lastReported!=null && lastReported<80_000 && input<120_000)) return
      this.nextReadCleanup=input+8000
      return "long"
    }
    return input >= Math.min(trigger, policy.window * 0.75) ? "auto" : "duplicates"
  }

  // 先规划，生成并验证成功、持久化成功后才能调用 apply。期间插话停在 Session 的队列。
  plan(policy: ContextBudget, reason: Reason, active?: Turn) {
    const completed = active ? this.turns.slice(0,-1) : this.turns
    const count = prefixCount(completed,policy,reason)
    const covered = completed.slice(0,count)
    const prior = active && this.partials.get(active.id)
    const split = active && splitActive(active,reason === "overflow" ? 0 : Math.min(policy.keep, Math.floor(policy.trigger / 3)),prior?.message)
    const partial = !!split && messageSize(split.removed) > messageSize(covered.flatMap(t=>t.messages))
    const through = partial ? active!.id : covered.at(-1)?.id
    if (!through) return
    const previous = partial ? prior?.checkpoint : this.prefix
    const removed = partial ? split!.removed : covered.flatMap(t=>t.messages)
    const size = messageSize(removed)
    if (size < 180) return
    const protectedQuotes = partial ? [] : quotes(previous?.quotes ?? [],covered,Math.min(2048,Math.floor(size/5)))
    const before = messageSize(this.project().messages)
    const replaced = size + (previous ? messageSize([reference(previous)]) : 0)
    const after = (summary: Summary) => before - replaced + messageSize([reference({ summary, quotes:protectedQuotes, partial })])
    const apply = (record: Checkpoint) => {
      if (partial) {
        active!.messages.splice(0,active!.messages.length,...split!.tail)
        this.attach(active!,record,"live")
      } else {
        this.prefix = record
        for (const t of covered) this.partials.delete(t.id)
        this.turns.splice(0,count)
      }
    }
    // 只有完整问答的最终回复才是已交付文本。候选回答、反馈和工具输出都不能冒充它。
    const delivered = partial ? [] : covered.flatMap(t=>{
      const last = t.messages.at(-1)
      return last?.role==="assistant" && !last.tool_calls?.length ? [last] : []
    })
    return { through, partial, previous, removed, delivered, quotes: protectedQuotes, before, after, apply,
      kept: this.turns.length - (partial ? 0 : count) }
  }
}
