import { isAbsolute } from "node:path"
import { z } from "zod"

const value = z.string().max(16384).regex(/^[^\0]*$/)
const pairs = z.record(z.string().min(1).max(256).regex(/^[^\0=]+$/),value)
const variableName = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/)
const duration = z.number().positive().optional()
const toolNames = z.array(z.string().min(1).max(256)).max(1000).optional()
const spec = z.object({
  type:z.string().optional(), command:value.optional(), args:z.array(value).max(512).optional(),
  cwd:value.optional(), env:pairs.optional(), url:value.optional(),
  headers:pairs.optional(), http_headers:pairs.optional(), httpHeaders:pairs.optional(),
  bearer_token_env_var:z.string().optional(), bearerTokenEnvVar:z.string().optional(),
  env_http_headers:pairs.optional(), oauth:z.unknown().optional(), disabled:z.boolean().optional(),
  enabled:z.boolean().optional(), enabled_tools:toolNames, disabled_tools:toolNames,
  env_vars:z.array(variableName).max(256).optional(), http_headers_helper:z.unknown().optional(),
  startup_timeout_sec:duration, startup_timeout_ms:duration, tool_timeout_sec:duration, toolCallTimeoutMs:duration
})

export type ServerConfig = {
  startupMs:number; callMs:number; include?:string[]; exclude?:string[]
} & (
  | { type:"stdio"; command:string; args:string[]; env:Record<string,string>; cwd?:string }
  | { type:"http"; url:string; headers:Record<string,string> }
)

function variable(name:string) {
  if (!variableName.safeParse(name).success || !process.env[name]) throw Error("缺少服务指定的环境变量")
  return process.env[name]!
}

export function parseServer(json:string):ServerConfig {
  let raw
  try { raw = JSON.parse(json) } catch { throw Error("MCP 配置不是有效的 JSON") }
  const result = spec.safeParse(raw)
  if (!result.success) throw Error("请检查 MCP 配置类型、args、env 或 headers")
  const s = result.data
  if (s.disabled || s.enabled === false) throw Error("服务配置已停用")
  if (s.type === "sse") throw Error("暂不支持旧式 SSE，请使用 Streamable HTTP")
  if (s.oauth) throw Error("暂不支持 OAuth 登录")
  if (s.type && !["stdio","http","streamable-http","streamableHttp","streamable_http"].includes(s.type)) throw Error("不支持此传输方式")
  if (s.http_headers_helper) throw Error("暂不执行外部请求头助手")
  // 仅接受单位明确的超时字段，保留 Pomelo 的任务时长上限和调用审批。
  const bound = (ms:number)=>Math.min(300_000,Math.max(100,Math.ceil(ms)))
  const limits = {
    startupMs:bound(s.startup_timeout_sec ? s.startup_timeout_sec*1000 : s.startup_timeout_ms ?? 30_000),
    callMs:bound(s.tool_timeout_sec ? s.tool_timeout_sec*1000 : s.toolCallTimeoutMs ?? 60_000),
    include:s.enabled_tools, exclude:s.disabled_tools
  }
  if (s.command && !s.url && (!s.type || s.type === "stdio")) {
    if (!s.command.trim() || /[\r\n]/.test(s.command) || (s.cwd !== undefined && !isAbsolute(s.cwd))) {
      throw Error("请检查 command，cwd 需为绝对路径")
    }
    const env = { ...s.env }
    for (const name of s.env_vars ?? []) if (!Object.hasOwn(env,name)) env[name] = variable(name)
    return { ...limits, type:"stdio", command:s.command, args:s.args ?? [], env, cwd:s.cwd }
  }
  if (!s.url || s.command || s.type === "stdio") throw Error("请填写单个服务的 command 或 url")
  let url:URL
  try { url = new URL(s.url) } catch { throw Error("MCP 地址无效") }
  if (url.username || url.password || url.hash ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost","127.0.0.1","[::1]"].includes(url.hostname)))) {
    throw Error("请使用 HTTPS 或本机 HTTP，地址不能包含账号、密码或片段")
  }
  const headers = { ...s.http_headers, ...s.httpHeaders, ...s.headers }
  const bearer = s.bearer_token_env_var ?? s.bearerTokenEnvVar
  if (bearer) headers.Authorization = "Bearer " + variable(bearer)
  for (const [key,name] of Object.entries(s.env_http_headers ?? {})) headers[key] = variable(name)
  try {
    for (const key of Object.keys(headers)) {
      if (/^(host|content-length|connection|transfer-encoding|mcp-session-id|mcp-protocol-version)$/i.test(key)) throw Error()
    }
    return { ...limits, type:"http", url:url.href, headers:Object.fromEntries(new Headers(headers)) }
  } catch { throw Error("MCP 请求头无效或使用了保留字段") }
}

// 只显示可审核的启动目标，URL 路径、查询、环境变量和凭据不进入设置列表。
export function targetOf(server:ServerConfig) {
  if (server.type === "http") return new URL(server.url).origin
  const args = server.args.map((arg,index) => {
    if (/token|password|secret|api[-_]?key|authorization|bearer/i.test(server.args[index-1] ?? "")) return "***"
    return /^(?:-[-\w]+|@?[\w.-]+\/[\w.@-]+|[\w.-]+\.(?:m?js|py|cjs))$/.test(arg) ? arg : "…"
  })
  return [server.command, ...args.slice(0,10), ...(args.length > 10 ? ["…"] : [])].join(" ").slice(0,400)
}

export function maskServerText(server:ServerConfig, text:string) {
  const secrets:string[] = []
  const sensitive = /token|password|secret|key|auth|cookie|credential/i
  if (server.type==="stdio") {
    for (const [key,value] of Object.entries(server.env)) if (sensitive.test(key) || value.length>=12) secrets.push(value)
    server.args.forEach((arg,i)=>{
      if (sensitive.test(server.args[i-1] ?? "")) secrets.push(arg)
      if (arg.includes("=") && sensitive.test(arg.split("=",1)[0])) secrets.push(arg.slice(arg.indexOf("=")+1))
      if (arg.length>=12) secrets.push(arg)
    })
  } else {
    for (const [key,value] of Object.entries(server.headers)) {
      if (sensitive.test(key) || value.length>=12) secrets.push(value,value.replace(/^(Basic|Bearer) /i,""))
    }
    for (const [key,value] of new URL(server.url).searchParams) if (sensitive.test(key) || value.length>=12) secrets.push(value)
  }
  for (const value of new Set(secrets)) if (value) {
    for (const token of new Set([value,JSON.stringify(value).slice(1,-1)])) {
      if (text.includes(token)) text = text.replaceAll(token,"[已隐藏]")
    }
  }
  return text.replace(/\b(Bearer|Basic)\s+[^\s"',;\\]+/gi, "$1 [已隐藏]")
}
