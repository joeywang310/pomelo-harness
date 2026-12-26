import { checkpointSchema, type Checkpoint, type RecordInfo, type Seed } from "../../src/runtime/context/summary"
import type { DatabaseSync } from "node:sqlite"
import { contextBudget, contextSettings, defaults, windowKey, windowSize, type ContextSettings } from "../../src/runtime/context/policy"

// 本机上下文设置独立于供应商密钥。修改窗口不会销毁会话或终止后台命令。
export interface CheckpointOverview {
  total: number
  active: number
  latest?: RecordInfo
  latestId?: string
  tokens: number
  cost: number
  unknown: number
}
export interface CheckpointPage {
  rows: { record: Checkpoint; active: boolean }[]
  skipped: number
  next?: number
}

// JSON 与索引中的边界也必须一致。单条记录损坏时继续读取其他有效记录。
function decode(row: Record<string,unknown>) {
  try {
    const record = checkpointSchema.parse(JSON.parse(String(row.body)))
    if (record.id === row.id && record.through === row.through_turn && record.partial === !!row.partial) return record
  } catch { /* 跳过损坏的记录 */ }
}

function details(record: Checkpoint): RecordInfo {
  const { summary,quotes,...meta } = record
  return meta
}

export class ContextStore {
  private cache = new Map<string, CheckpointOverview>()
  settings = defaults
  windows: Record<string, number> = {}

  constructor(private db: DatabaseSync) {
    db.exec("CREATE TABLE IF NOT EXISTS context_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS context_checkpoints (seq INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT NOT NULL, " +
      "id TEXT UNIQUE NOT NULL, through_turn TEXT NOT NULL, partial INTEGER NOT NULL, body TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);" +
      "CREATE INDEX IF NOT EXISTS checkpoints_chat ON context_checkpoints(chat,seq)")
    for (const row of db.prepare("SELECT key,value FROM context_settings").all()) {
      try {
        if (row.key === "policy") this.settings = contextSettings.parse(JSON.parse(String(row.value)))
        else this.windows[String(row.key)] = windowSize.parse(Number(row.value))
      } catch { /* 跳过损坏的单项，仍可从界面重新设置。 */ }
    }
  }

  save(settings: ContextSettings) {
    this.db.prepare("INSERT OR REPLACE INTO context_settings VALUES ('policy',?)").run(JSON.stringify(settings))
    this.settings = settings
  }

  setWindow(providerId: string, model: string, size?: number) {
    const key = windowKey(providerId, model)
    if (size) {
      this.db.prepare("INSERT OR REPLACE INTO context_settings VALUES (?,?)").run(key,String(size))
      this.windows[key] = size
    } else {
      this.db.prepare("DELETE FROM context_settings WHERE key=?").run(key)
      delete this.windows[key]
    }
  }

  budget(providerId: string, model: string) {
    return contextBudget(model, this.windows[windowKey(providerId, model)], this.settings)
  }

  insert(chat: string, record: Checkpoint) {
    this.db.prepare("INSERT INTO context_checkpoints(chat,id,through_turn,partial,body) VALUES(?,?,?,?,?)")
      .run(chat,record.id,record.through,Number(record.partial),JSON.stringify(record))
    this.cache.delete(chat)
  }

  // 历史窗口只拉取当前页。长期驻留于界面的概览不含摘要或用户消息。
  page(chat: string, before = Number.MAX_SAFE_INTEGER): CheckpointPage {
    const rows = this.db.prepare("SELECT seq,id,through_turn,partial,active,body FROM context_checkpoints WHERE chat=? AND seq<? ORDER BY seq DESC LIMIT 11")
      .all(chat,before)
    const page: CheckpointPage = { rows:[], skipped:0, next:rows.length>10 ? Number(rows[9].seq) : undefined }
    for (const row of rows.slice(0,10)) {
      const record = decode(row)
      if (record) page.rows.push({ record,active:!!row.active })
      else page.skipped++
    }
    return page
  }

  overview(chat: string): CheckpointOverview {
    const cached = this.cache.get(chat)
    if (cached) return cached
    const info: CheckpointOverview = { total:0,active:0,tokens:0,cost:0,unknown:0 }
    for (const row of this.db.prepare("SELECT id,through_turn,partial,body,active FROM context_checkpoints WHERE chat=? ORDER BY seq DESC").iterate(chat)) {
      info.total++
      info.latestId ??= String(row.id)
      const record = decode(row)
      if (!record) { info.unknown++; continue }
      if (row.active) {
        info.active++
        info.latest ??= details(record)
      }
      info.tokens += record.tokens
      if (record.costUSD == null) info.unknown++
      else info.cost += record.costUSD
    }
    this.cache.set(chat,info)
    return info
  }

  seed(chat: string): Seed {
    const result: Seed = { partials:[] }
    const seen = new Set<string>()
    for (const row of this.db.prepare("SELECT id,through_turn,partial,body FROM context_checkpoints WHERE chat=? AND active=1 ORDER BY seq DESC")
      .iterate(chat)) {
      if (!row.partial && result.prefix) continue
      if (row.partial && seen.has(String(row.through_turn))) continue
      const record = decode(row)
      if (!record) continue
      if (record.partial) {
        seen.add(record.through)
        result.partials!.push(record)
      } else result.prefix = record
    }
    return result
  }

  // 中断的任务不会作为已完成问答恢复。它的轮内摘要只保留在历史与计费中。
  abandon(chat: string, turn: string) {
    const { changes } = this.db.prepare("UPDATE context_checkpoints SET active=0 WHERE chat=? AND through_turn=? AND partial=1 AND active=1")
      .run(chat,turn)
    if (changes) this.cache.delete(chat)
  }

  suspend(chat:string) {
    this.db.prepare("UPDATE context_checkpoints SET active=0 WHERE chat=? AND active=1").run(chat)
    this.cache.delete(chat)
  }

  undo(chat: string, id: string) {
    const { changes } = this.db.prepare("UPDATE context_checkpoints SET active=0 WHERE chat=? AND active=1 AND seq>=" +
      "(SELECT seq FROM context_checkpoints WHERE chat=? AND id=? AND active=1)").run(chat,chat,id)
    if (!changes) throw Error("该检查点不存在或已撤销")
    this.cache.delete(chat)
  }

  forget(chat: string, affected?: Set<string>) {
    if (!affected) this.db.prepare("DELETE FROM context_checkpoints WHERE chat=?").run(chat)
    else {
      // 摘要可能传递此前的结论。覆盖该轮或更晚轮次的记录（包括已撤销记录）一起清除。
      const drop = this.db.prepare("DELETE FROM context_checkpoints WHERE chat=? AND through_turn=?")
      for (const turn of affected) drop.run(chat,turn)
    }
    this.cache.delete(chat)
  }
}
