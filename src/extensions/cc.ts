import { readFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { FollowSettings } from "./settings"

export interface Imported {
  kind:"mcp" | "skill"
  id:string
  name:string
  apps:string[]
  value:string
  base?:string
}

// 每次只读一个短事务。独立读取两张表，旧版本缺表时保留另一类扩展。
export function ccExtensions(home:string, options:FollowSettings, warnings:string[]):Imported[] {
  if (!options.follow || (!options.mcp && !options.skills)) return []
  if (!options.claude && !options.codex) {
    warnings.push("请选择至少一个 CC Switch 来源")
    return []
  }
  const folder = join(home,".cc-switch")
  const rows:Imported[] = []
  let db:DatabaseSync | undefined
  try {
    db = new DatabaseSync(join(folder,"cc-switch.db"),{ readOnly:true })
    db.exec("BEGIN")
    for (const kind of ["mcp","skill"] as const) {
      const mcp = kind==="mcp"
      if (mcp ? !options.mcp : !options.skills) continue
      try {
        let base:string | undefined
        if (!mcp) {
          let location
          try { location = JSON.parse(readFileSync(join(folder,"settings.json"),"utf8")).skillStorageLocation }
          catch (error) { if ((error as NodeJS.ErrnoException).code!=="ENOENT") throw error }
          if (location && !["cc_switch","unified"].includes(location)) throw Error()
          base = join(location==="unified" ? join(home,".agents") : folder,"skills")
        }
        const sql = mcp ? "server_config AS value, enabled_claude, enabled_codex FROM mcp_servers" :
          "directory AS value, enabled_claude, enabled_codex FROM skills"
        const selected = db.prepare("SELECT id, name, " + sql +
          " WHERE (enabled_claude=1 AND ?=1) OR (enabled_codex=1 AND ?=1) ORDER BY id LIMIT 501")
          .all(Number(options.claude),Number(options.codex))
        if (selected.length > 500) warnings.push("CC Switch 每类最多载入 500 项")
        for (const row of selected.slice(0,500)) {
          const apps = []
          if (row.enabled_claude && options.claude) apps.push("Claude Code")
          if (row.enabled_codex && options.codex) apps.push("Codex")
          rows.push({ kind, id:String(row.id), name:String(row.name), value:String(row.value), apps, base })
        }
      } catch { warnings.push("无法读取 CC Switch " + (mcp ? "MCP" : "Skills") + "，请检查版本与存储设置") }
    }
  } catch { warnings.push("无法读取本机 CC Switch 数据库，请检查安装和文件权限") }
  finally { db?.close() }
  return rows
}
