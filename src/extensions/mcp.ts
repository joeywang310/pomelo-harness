import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import Ajv from "ajv"
import Ajv2020 from "ajv/dist/2020.js"
import addFormats from "ajv-formats"
import { z } from "zod"
import { version } from "../../package.json"
import { authorize, clip, tool, type Policy } from "../tools/shared"
import type { ToolSet } from "../tools/registry"
import type { Server } from "./catalog"
import { maskServerText } from "./config"

type Definition = Awaited<ReturnType<Client["listTools"]>>["tools"][number]
const closing = new Set<Promise<void>>()
export async function waitForMcp() { await Promise.allSettled(closing) }

function check(schema:Definition["inputSchema"], args:Record<string,unknown>) {
  let validate
  try {
    const Engine = String(schema.$schema).includes("2020-12") ? Ajv2020 : Ajv
    const ajv = new Engine({ strict:false, ownProperties:true })
    addFormats(ajv)
    validate = ajv.compile(schema)
    if (schema.$async) throw Error()
  } catch { throw Error("此工具参数定义不兼容，未发送调用") }
  if (!validate(args)) throw Error("MCP 参数不符合定义，未发送调用：" + clip(validate.errors?.[0]?.message ?? "请核对参数",300))
}

// SDK 的 request 超时不覆盖启动过程及 initialized 通知。额外的截止信号覆盖整个操作。
async function limited<T>(signal:AbortSignal, ms:number, run:(deadline:AbortSignal)=>Promise<T>) {
  signal.throwIfAborted()
  const deadline = AbortSignal.any([signal,AbortSignal.timeout(ms)])
  const { promise, reject } = Promise.withResolvers<never>()
  const abort = () => reject(deadline.reason)
  deadline.addEventListener("abort",abort,{ once:true })
  try { return await Promise.race([run(deadline),promise]) }
  catch (e) {
    signal.throwIfAborted()
    if (deadline.aborted) throw Error("MCP 超时，请核对服务状态和可能已发生的操作")
    if ((e as NodeJS.ErrnoException)?.code==="ENOENT") throw Error("找不到 MCP 启动命令或工作目录，请检查路径")
    if ((e as NodeJS.ErrnoException)?.code==="EACCES") throw Error("没有启动 MCP 服务的执行权限")
    if (e instanceof StreamableHTTPError && e.code) throw Error("MCP HTTP " + e.code + "，请检查服务地址或认证")
    throw Error("MCP 通信失败，请检查命令、依赖、网络或协议。调用结果未知，请勿自动重试")
  } finally { deadline.removeEventListener("abort",abort) }
}

class Connection {
  private client = new Client({ name:"pomelo-harness", version })
  private transport:StdioClientTransport | StreamableHTTPClientTransport
  private closed?:Promise<void>
  readonly definitions = new Map<string,Definition>()

  constructor(private server:Server, root:string, onClose:()=>void) {
    const config = server.config
    this.transport = config.type==="stdio"
      ? new StdioClientTransport({ ...config, cwd:config.cwd ?? root, stderr:"ignore" })
      : new StreamableHTTPClientTransport(new URL(config.url), {
          requestInit:{ headers:config.headers, redirect:"error" },
          fetch:(url,init)=>fetch(url,{ ...init, redirect:"error", credentials:"omit" })
        })
    this.client.onclose = onClose
  }

  async start(signal:AbortSignal) {
    const { startupMs,include,exclude } = this.server.config
    await limited(signal,startupMs, async deadline=>{
      const options = { signal:deadline, timeout:startupMs + 500 }
      await this.client.connect(this.transport,options)
      let cursor:string | undefined
      let bytes = 0
      for (let page=0;page<32;page++) {
        const result = await this.client.listTools(cursor ? { cursor } : {},options)
        for (const definition of result.tools) {
          bytes += JSON.stringify(definition).length
          if (bytes > 2_000_000 || this.definitions.size>=1000 || this.definitions.has(definition.name)) throw Error()
          if (exclude?.includes(definition.name) || (include && !include.includes(definition.name))) continue
          this.definitions.set(definition.name,definition)
        }
        cursor = result.nextCursor
        if (!cursor) return
      }
      throw Error()
    })
  }

  describe(offset:number, name?:string) {
    const all = [...this.definitions.values()]
    const list = name ? all.filter(d=>d.name===name) : all.slice(offset,offset+10)
    const tools = list.map(({ name,description,inputSchema })=>({ name,description,inputSchema }))
    const nextOffset = !name && offset+list.length<all.length ? offset+list.length : undefined
    return maskServerText(this.server.config,JSON.stringify({ total:all.length, nextOffset, tools }))
  }

  async call(name:string,args:Record<string,unknown>,signal:AbortSignal) {
    const timeout = this.server.config.callMs
    const result = await limited(signal,timeout,async deadline=>CallToolResultSchema.parse(
      await this.client.callTool({ name, arguments:args },undefined,{ signal:deadline, timeout:timeout + 500 })))
    const parts = result.content.map(part=>{
      if (part.type==="text") return part.text
      if (part.type==="resource" && "text" in part.resource) return part.resource.text
      if (part.type==="resource_link") return part.uri
      return "[省略非文本内容 " + part.type + "]"
    })
    if (result.structuredContent) parts.push(JSON.stringify(result.structuredContent))
    const text = maskServerText(this.server.config,parts.join("\n"))
    if (result.isError) throw new ToolError("MCP 工具返回错误：" + clip(text,1800))
    return text || "[MCP 调用成功，无文本结果]"
  }

  close() {
    if (this.closed) return this.closed
    const t = this.transport
    const done = this.closed = (async()=>{
      if (t instanceof StreamableHTTPClientTransport && t.sessionId) {
        await limited(new AbortController().signal,800,()=>t.terminateSession()).catch(()=>{})
      }
      await this.client.close().catch(()=>{})
    })()
    closing.add(done)
    void done.then(()=>closing.delete(done))
    return done
  }
}
class ToolError extends Error {}

export async function probeServer(server:Server,root:string,signal:AbortSignal) {
  const client = new Connection(server,root,()=>{})
  try {
    await client.start(signal)
    return "连接成功 · " + client.definitions.size + " 个工具"
  } finally { await client.close() }
}

// 仅注册两个固定入口，真实 schema 在用户批准连接后按页提供。服务、调用和连接都不能跨工作区复用。
export function mcpTools(tools:ToolSet, servers:Map<string,Server>, root:string, policy:Policy) {
  if (!servers.size || !policy.approve) return
  const pool = new Map<string,Connection>()
  tools.onDispose(()=>{
    for (const conn of pool.values()) void conn.close()
    pool.clear()
  })
  async function connect(alias:string, signal:AbortSignal) {
    const server = servers.get(alias)
    if (!server) throw Error("MCP 服务未启用，请使用 mcp_list_tools 查看服务列表")
    const cached = pool.get(alias)
    if (cached) return cached
    const { card,config } = server
    await authorize(policy,{ action:"mcp_connect", target:alias, transport:config.type,
      endpoint:card.target!, source:card.source, cwd:config.type==="stdio" ? config.cwd ?? root : undefined },signal)
    const conn = new Connection(server,root,()=>{ if (pool.get(alias)===conn) pool.delete(alias) })
    pool.set(alias,conn)
    try { await conn.start(signal) }
    catch (error) {
      pool.delete(alias)
      void conn.close()
      throw error
    }
    return conn
  }
  const name = z.string().min(1).max(256)
  tools.set("mcp_list_tools",tool(
    "List configured MCP servers with no arguments. Supply server to connect and discover tools, then use nextOffset as offset or give tool for one schema.",
    z.strictObject({ server:name.optional(), tool:name.optional(), offset:z.int().min(0).max(1000).optional() }),
    async ({server,offset,tool},signal)=>{
      if (!server) return JSON.stringify([...servers.keys()])
      return (await connect(server,signal)).describe(offset ?? 0,tool)
    }))
  tools.set("mcp_call",tool(
    "Execute one discovered MCP tool. Pass arguments as a JSON object matching inputSchema. May have external effects. Never retry an uncertain result.",
    z.strictObject({ server:name, tool:name, arguments:z.record(z.string(),z.unknown()) }),
    async ({server,tool,arguments:args},signal)=>{
      const conn = await connect(server,signal)
      const def = conn.definitions.get(tool)
      if (!def) throw Error("未发现该工具，请先查询 mcp_list_tools")
      if (def.execution?.taskSupport==="required") throw Error("此工具要求异步任务协议，暂不支持")
      check(def.inputSchema,args)
      await authorize(policy,{ action:"mcp_call", target:server+" · "+tool, arguments:JSON.stringify(args) },signal)
      try { return await conn.call(tool,args,signal) }
      catch (e) {
        if (!(e instanceof ToolError)) { pool.delete(server); void conn.close() }
        throw e
      }
    }))
}
