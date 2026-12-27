import { z } from "zod"

// 仅含可以落入 providers.json 的字段。MCP 的命令、环境和地址整体加密，关联项不复制。
export const followSettings = z.strictObject({
  follow: z.boolean(), claude: z.boolean(), codex: z.boolean(), mcp: z.boolean(), skills: z.boolean()
})
export type FollowSettings = z.infer<typeof followSettings>
export const defaults: FollowSettings = { follow:false, claude:true, codex:true, mcp:true, skills:true }
export const extensionName = z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+$/)
const local = z.discriminatedUnion("kind", [
  z.strictObject({ id:z.uuid(), kind:z.literal("mcp"), name:extensionName, keyRef:z.uuid() }),
  z.strictObject({ id:z.uuid(), kind:z.literal("skill"), directory:z.string().min(1).max(4096) })
])
export const storedExtensions = followSettings.extend({
  disabled:z.array(z.string().max(160)).max(10000), local:z.array(local).max(500)
})
export type LocalExtension =
  | { id:string; kind:"mcp"; name:string; json?:string; keyRef?:string }
  | { id:string; kind:"skill"; directory:string }
export type ExtensionConfig = FollowSettings & { disabled:string[]; local:LocalExtension[] }

export interface ExtensionCard {
  id:string
  kind:"mcp" | "skill"
  name:string
  source:"cc" | "local"
  apps?:string[]
  description?:string
  target?:string
  transport?:"http" | "stdio"
  revision?:string
  alias?:string
  enabled:boolean
  error?:string
}

export type ExtensionView = { options:FollowSettings; cards:ExtensionCard[]; warnings:string[] }
