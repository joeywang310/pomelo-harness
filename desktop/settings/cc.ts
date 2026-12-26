import { prefix } from "../../src/text"
import { DatabaseSync } from "node:sqlite"
import { homedir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { parse } from "smol-toml"
import { endpoint, profile, type Profile } from "./providers"

type Row = { id: string; app_type: string; name: string; settings_config: string }
function decode(row: Row) {
  const claude = row.app_type === "claude"
  const settings = JSON.parse(row.settings_config)
  const env = settings.env
  const raw = claude ? env?.ANTHROPIC_AUTH_TOKEN || env?.ANTHROPIC_API_KEY : settings.auth?.OPENAI_API_KEY
  if (typeof raw !== "string" || /[\r\n\0]/.test(raw)) return
  const key = raw.trim()
  if (!key || key === "PROXY_MANAGED") return
  let protocol: Profile["protocol"], base: string, models: string[]
  if (claude) {
    protocol = "anthropic"
    base = env.ANTHROPIC_BASE_URL
    models = [env.ANTHROPIC_MODEL, env.ANTHROPIC_DEFAULT_OPUS_MODEL, env.ANTHROPIC_DEFAULT_SONNET_MODEL,
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL].filter(Boolean).map(m => m.replace(/\[1m\]$/i, ""))
  } else {
    const config = parse(settings.config) as { model: string; model_provider: string;
      model_providers: Record<string, { base_url: string; wire_api?: string }> }
    const source = config.model_providers[config.model_provider]
    base = source.base_url
    protocol = source.wire_api === "chat" ? "openai" : "responses"
    models = [config.model]
  }
  const name = prefix(row.name,50) + (claude ? " · Claude" : " · Codex")
  const target = endpoint({ base, protocol, preset: false, name, id: "preview" })
  const bearer = claude && !!env.ANTHROPIC_AUTH_TOKEN
  const id = "cc-" + createHash("sha256").update(JSON.stringify([row.app_type, row.id, target, protocol, bearer])).digest("hex").slice(0,32)
  const card = profile.parse({ id, name, models: [...new Set(models)], protocol, base: target, auth: "session", preset: false })
  if (JSON.stringify(card).includes(key)) return
  return { card, key, bearer }
}

export function ccProfiles() {
  try {
    const db = new DatabaseSync(join(homedir(), ".cc-switch", "cc-switch.db"), { readOnly: true })
    try {
      const rows = db.prepare("SELECT id, app_type, name, settings_config FROM providers WHERE app_type IN ('claude','codex')").all()
      return rows.flatMap(row => {
        try {
          const item = decode(row as Row)
          return item ? [item] : []
        } catch { return [] }
      })
    } finally { db.close() }
  } catch { throw Error("无法读取本机 CC Switch 数据库，请检查安装和文件权限。") }
}

export function ccSource(id: string) {
  const item = ccProfiles().find(item => item.card.id === id)
  if (!item) throw Error("CC Switch 配置已删除或地址已变化，请重新关联。")
  return item
}
