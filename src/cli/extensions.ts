import { readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { z } from "zod"
import { catalog } from "../extensions/catalog"
import { defaults, extensionName, type LocalExtension } from "../extensions/settings"

const file = z.strictObject({
  mcpServers:z.record(extensionName,z.unknown()).optional(),
  skills:z.array(z.string().min(1)).max(500).optional()
})

// CLI 仅从显式选择的文件读取配置，避免进入陌生仓库就自动执行其服务。
export async function cliExtensions(path?:string,follow=false) {
  const local:LocalExtension[] = []
  if (path) {
    let parsed
    try { parsed = file.parse(JSON.parse(await readFile(path,"utf8"))) }
    catch { throw Error("无法读取 --extensions，请检查 JSON 文件的 mcpServers 和 skills 字段") }
    for (const [name,config] of Object.entries(parsed.mcpServers ?? {})) {
      local.push({ id:"mcp-"+local.length, kind:"mcp", name, json:JSON.stringify(config) })
    }
    for (const directory of parsed.skills ?? []) {
      local.push({ id:"skill-"+local.length, kind:"skill", directory:resolve(dirname(path),directory) })
    }
    if (local.length>500) throw Error("最多支持 500 项本地扩展")
  }
  return catalog({ ...defaults, follow, local, disabled:[] })
}
