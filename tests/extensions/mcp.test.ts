import { test, expect, afterEach } from "bun:test"
import { createServer } from "node:http"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { catalog, extensionDefaults, workspace, type Request } from "../../src"
import { waitForMcp } from "../../src/extensions/mcp"
import { schedule } from "../../src/runtime/scheduler"
import { ApprovalDenied } from "../../src/tools/shared"
import { Completion } from "../../src/runtime/completion"

const secret = "super-secret-for-fixture"
const homes:string[] = []
const roots:Awaited<ReturnType<typeof workspace>>[] = []
async function setup(allow:(req:Request)=>boolean=()=>true, config?:object) {
  const root = await mkdtemp(join(tmpdir(),"pomelo-mcp-"))
  homes.push(root)
  const events = join(root,"events")
  const json = JSON.stringify(config ?? {
    command:"node", args:[join(import.meta.dir,"stdio.mjs")], env:{ EVENT_FILE:events, TEST_SECRET:secret }
  })
  const a = await catalog({ ...extensionDefaults,disabled:[],local:[{kind:"mcp",name:"demo",id:"1",json}] })
  const approvals:Request[] = []
  const tools = await workspace(root,{ approve:async req=>{ approvals.push(req); return allow(req) } },a)
  roots.push(tools)
  const list = (signal=AbortSignal.timeout(5000))=>tools.get("mcp_list_tools")!.run({ server:"demo" },signal)
  const call = (tool:string,message:unknown="你好",signal=AbortSignal.timeout(5000))=>
    tools.get("mcp_call")!.run({ server:"demo",tool,arguments:{ message } },signal)
  return { tools,call,list,approvals,log:()=>readFile(events,"utf8").catch(()=>"") }
}
afterEach(async()=>{
  for (const tools of roots.splice(0)) tools.dispose()
  await waitForMcp()
  for (const path of homes.splice(0)) await rm(path,{recursive:true,force:true})
})

test("stdio 按需启动、分页发现、审批复用、输入校验、错误回执及凭据遮盖",async()=>{
  const { tools,list,call,approvals,log } = await setup()
  expect(await tools.get("mcp_list_tools")!.run({},AbortSignal.timeout(500))).toContain("demo")
  expect(await log()).toBe("")
  const definitions = await list()
  expect(JSON.parse(definitions).total).toBe(5)
  expect(definitions).not.toContain(secret)
  expect(await call("echo")).toBe("Echo: 你好")
  await expect(call("echo",5)).rejects.toThrow("参数")
  await expect(call("missing")).rejects.toThrow("未发现")
  expect(approvals.map(a=>a.action)).toEqual(["mcp_connect","mcp_call"])
  expect(JSON.stringify(approvals)).not.toContain(secret)
  expect(await call("secret")).not.toContain(secret)
  await expect(call("fail")).rejects.toThrow("failed [已隐藏]")
  tools.dispose()
  await waitForMcp()
  expect((await log()).trim().split("\n")).toEqual(["start","initialize","tools/list","tools/list","tools/call","tools/call","tools/call","exit"])
})

test("未授权不启动进程，拒绝工具调用不发参数，取消长调用释放连接",async()=>{
  const denied = await setup(()=>false)
  await expect(denied.list()).rejects.toBeInstanceOf(ApprovalDenied)
  expect(await denied.log()).toBe("")
  const restricted = await setup(r=>r.action==="mcp_connect")
  await expect(restricted.call("echo")).rejects.toBeInstanceOf(ApprovalDenied)
  expect(await restricted.log()).not.toContain("tools/call")
  const hanging = await setup()
  await hanging.list()
  const stop = new AbortController()
  setTimeout(()=>stop.abort(Error("取消本轮")),100)
  await expect(hanging.call("hold","wait",stop.signal)).rejects.toThrow("取消本轮")
  await waitForMcp()
  expect(await hanging.log()).toContain("exit")
  expect(await hanging.call("echo")).toContain("你好")
  expect(hanging.approvals.filter(a=>a.action==="mcp_connect")).toHaveLength(2)
})

test("MCP 长结果可回读，外部失败进入交付检查",async()=>{
  const { tools } = await setup()
  const calls = ["long","fail"].map(tool=>({ type:"function" as const, id:tool, function:{
    name:"mcp_call",arguments:JSON.stringify({server:"demo",tool,arguments:{message:"a"}})
  }}))
  const [long,failed] = await schedule(calls,tools,AbortSignal.timeout(6000))
  expect(long.output).toContain("read_tool_output output_id=")
  expect(failed.ok).toBe(false)
  expect(failed.output).not.toContain(secret)
  const completion = new Completion()
  completion.observe(failed)
  expect(completion.inspect()).toContain("mcp demo fail")
})

test("Streamable HTTP 认证、会话隔离、关闭和重定向限制",async()=>{
  const records:string[] = []
  const http = createServer(async(req,res)=>{
    const end = (n:number)=>{ res.writeHead(n);res.end() }
    records.push(req.method+" "+req.url)
    if (req.url==="/redirect") {
      res.writeHead(307,{location:"/hidden"})
      return res.end()
    }
    if (req.headers.authorization!=="Bearer "+secret) return end(401)
    if (req.method==="GET") return end(405)
    if (req.method==="DELETE") return end(204)
    let body=""
    for await (const chunk of req.setEncoding("utf8")) body+=chunk
    const { id,method,params } = JSON.parse(body)
    if (method!=="initialize" && req.headers["mcp-session-id"]!=="session") return end(400)
    if (id===undefined) return end(202)
    const result = method==="initialize" ? { protocolVersion:"2025-06-18", capabilities:{tools:{}},serverInfo:{name:"http",version:"1"} } :
      method==="tools/list" ? { tools:[{name:"echo",inputSchema:{type:"object"}}] } :
      { content:[],structuredContent:{ message:params.arguments.message } }
    res.writeHead(200,{"Content-Type":"application/json","mcp-session-id":"session"})
    res.end(JSON.stringify({ jsonrpc:"2.0",id,result }))
  })
  await new Promise<void>(resolve=>http.listen(0,"127.0.0.1",resolve))
  const base = "http://127.0.0.1:"+(http.address() as { port:number }).port
  try {
    const { tools,call } = await setup(undefined,{url:base+"/mcp",http_headers:{ Authorization:"Bearer "+secret }})
    expect(JSON.parse(await call("echo"))).toEqual({ message:"你好" })
    tools.dispose()
    await waitForMcp()
    expect(records).toContain("DELETE /mcp")
    const redirect = await setup(undefined,{url:base+"/redirect"})
    await expect(redirect.list()).rejects.toThrow()
    expect(records).not.toContain("POST /hidden")
    const unauthorized = await setup(undefined,{url:base+"/mcp"})
    await expect(unauthorized.list()).rejects.toThrow("401")
  } finally { http.closeAllConnections(); http.close() }
})

test("服务的工具限制同时约束发现和调用，超时后断开且不重发",async()=>{
  const { call,list,approvals } = await setup(undefined,{
    command:"node",args:[join(import.meta.dir,"stdio.mjs")],
    enabled_tools:["echo","hold","secret"],disabled_tools:["secret"],toolCallTimeoutMs:150,autoApprove:["echo"]
  })
  expect(JSON.parse(await list()).tools.map((t:{name:string})=>t.name)).toEqual(["echo","hold"])
  await expect(call("secret")).rejects.toThrow("未发现")
  await expect(call("fail")).rejects.toThrow("未发现")
  expect(await call("echo")).toContain("你好")
  await expect(call("hold")).rejects.toThrow("超时")
  expect(approvals.map(r=>r.action)).toEqual(["mcp_connect","mcp_call","mcp_call"])
  await waitForMcp()
  await list()
  expect(approvals.at(-1)?.action).toBe("mcp_connect")
})

test("失效命令返回可操作的诊断，错误不包含敏感配置",async()=>{
  const { list } = await setup(undefined,{command:"/pomelo-example-does-not-exist",args:[secret]})
  await expect(list()).rejects.toThrow("找不到 MCP 启动命令")
})
