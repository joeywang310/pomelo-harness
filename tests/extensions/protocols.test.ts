import { test, expect } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { Session, catalog, customProvider, extensionDefaults, extensionPrompt, workspace } from "../../src"
import { waitForMcp } from "../../src/extensions/mcp"

const name = "mcp_call", id = "test-1"
const args = { server:"demo",tool:"echo",arguments:{message:"跨协议回执"} }
const fn = {name,arguments:JSON.stringify(args)}

// 覆盖四种真实适配器序列化和回执转换。只有模型 HTTP 响应在进程内合成。
function response(protocol:string,first:boolean) {
  if (protocol==="anthropic") return first ?
    {stop_reason:"tool_use",content:[{type:"tool_use",id,name,input:args}]} :
    {stop_reason:"end_turn",content:[{type:"text",text:"ok"}]}
  if (protocol==="gemini") return {candidates:[{finishReason:"STOP",content:{parts:[
    first ? {functionCall:{name,args,id}} : {text:"ok"}
  ]}}]}
  if (protocol==="responses") return {status:"completed",output:[
    first ? {type:"function_call",call_id:id,...fn} : {type:"message",content:[{type:"output_text",text:"ok"}]}
  ]}
  return {choices:[{finish_reason:first?"tool_calls":"stop",message:first ?
    {role:"assistant",content:null,tool_calls:[{id,type:"function",function:fn}]} : {role:"assistant",content:"ok"}}]}
}

for (const protocol of ["openai","anthropic","responses","gemini"] as const) {
  test(protocol+" 传递 Skill 正文和 MCP 回执，不携带服务器配置",async()=>{
    const directory = await mkdtemp(join(tmpdir(),"pomelo-protocol-skill-"))
    await writeFile(join(directory,"SKILL.md"),"---\nname: guide\ndescription: review\n---\nSKILL_BODY_ONLY")
    const ext = await catalog({ ...extensionDefaults,disabled:[],local:[
      {id:"skill",kind:"skill",directory},
      {id:"mcp",kind:"mcp",name:"demo",json:JSON.stringify({command:"node",args:[join(import.meta.dir,"stdio.mjs")],env:{TEST_SECRET:"protected-configuration"}})}
    ] })
    const tools = await workspace(directory,{ approve:async()=>true },ext)
    const raw:string[] = []
    const source = customProvider({name:"fixture",protocol,key:"fixture",base:"http://127.0.0.1",models:["test"],stream:false},async(_,init)=>{
      raw.push(String(init.body))
      return Response.json(response(protocol,raw.length===1))
    })
    const session = new Session({ tools,model:source.create("test",tools) },extensionPrompt(ext,true))
    try {
      await session.submit("请用 $guide 和 demo")
      expect(raw).toHaveLength(2)
      for (const s of ["load_skill","mcp_list_tools","mcp_call","SKILL_BODY_ONLY"]) expect(raw[0]).toContain(s)
      expect(raw[1]).toContain("Echo: 跨协议回执")
      expect(raw.join("")).not.toContain("protected-configuration")
    } finally {
      session.dispose()
      await waitForMcp()
      await rm(directory,{recursive:true,force:true})
    }
  })
}
