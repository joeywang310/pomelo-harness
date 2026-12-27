// 运行真正的 CLI，模型只在回环地址模拟。设置 POMELO_EXTENSION_FIXTURES 可切换到公开的 SDK 测试服务。
import assert from "node:assert/strict"
import { execFile, fork } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"

const root = await mkdtemp(join(tmpdir(),"pomelo-cli-ext-"))
const cc = join(root,".cc-switch"), dir = join(cc,"skills","frontend-design")
const fixtures = process.env.POMELO_EXTENSION_FIXTURES
const secret = "pomelo-cli-demo-fixture-key"
const records = []
let http, plan
const model = createServer(async(req,res)=>{
  let raw=""
  for await (const chunk of req.setEncoding("utf8")) raw+=chunk
  records.push(JSON.parse(raw))
  const item = plan.shift()
  const message = item ? { role:"assistant",content:null,tool_calls:[
    {type:"function",id:"id-"+records.length,function:{ name:item[0],arguments:JSON.stringify(item[1]) }}
  ] } : { role:"assistant",content:"完成" }
  res.writeHead(200,{"Content-Type":"application/json"})
  res.end(JSON.stringify({choices:[{finish_reason:item?"tool_calls":"stop",message}]}))
})
const file = join(root,"extensions.json")
async function run(options,calls) {
  plan = calls
  records.length = 0
  const {stdout,stderr} = await promisify(execFile)(resolve("node_modules/.bin/bun"),[
    resolve("src/cli.ts"),"--extensions",file,"--cc-switch",...options,"-p","请使用 $frontend-design 验证配置"
  ],{ cwd:root,timeout:18000,env:{
    HOME:root,PATH:process.env.PATH,POMELO_PROVIDER:"openai",OPENAI_BASE_URL:"http://127.0.0.1:"+model.address().port,
    OPENAI_API_KEY:"fixture",OPENAI_MODEL:"test"
  } })
  assert.equal(stdout.trim(),"完成")
  assert.equal(plan.length,0)
  assert.ok(records[0].messages.at(-1).content.includes("SKILL.md"))
  assert.ok(!JSON.stringify(records).includes(secret))
  assert.ok(!stderr.includes(secret))
}
try {
  await mkdir(dir,{recursive:true})
  await writeFile(join(dir,"SKILL.md"),fixtures ? await readFile(join(fixtures,"frontend-design","SKILL.md")) :
    "---\nname: frontend-design\ndescription: test\n---\nSample content")
  const stdio = { command:process.execPath, args:[fixtures ? join(fixtures,"node_modules/@modelcontextprotocol/server-everything/dist/index.js") :
    resolve("tests/extensions/stdio.mjs")],env:{TEST_SECRET:secret} }
  let linked = stdio
  if (fixtures) {
    const dist = join(fixtures,"node_modules/@modelcontextprotocol/server-everything/dist/transports/streamableHttp.js")
    const helper = join(root,"http.mjs")
    await writeFile(helper,'import {createApp} from '+JSON.stringify(pathToFileURL(dist).href)+'\n'+
      'const {app,shutdown}=createApp(); const s=app.listen(0,"127.0.0.1",()=>process.send(s.address().port)); process.on("message",shutdown)')
    http = fork(helper,[],{cwd:root,env:{PATH:process.env.PATH,HOME:root,MCP_AUTH_TOKENS:"test:"+secret},silent:true})
    const [port] = await once(http,"message",{signal:AbortSignal.timeout(10000)})
    linked = {type:"http",url:"http://127.0.0.1:"+port+"/mcp",headers:{Authorization:"Bearer "+secret}}
  }
  await writeFile(file,JSON.stringify({mcpServers:{native:stdio}}))
  const db = new DatabaseSync(join(cc,"cc-switch.db"))
  db.exec(fixtures ? await readFile(join(fixtures,"cc-schema.sql"),"utf8") :
    "CREATE TABLE mcp_servers(id,name,server_config,enabled_claude,enabled_codex); CREATE TABLE skills(id,name,directory,enabled_claude,enabled_codex)")
  db.prepare("INSERT INTO mcp_servers(id,name,server_config,enabled_claude,enabled_codex) VALUES (?,?,?,?,?)")
    .run("m","linked",JSON.stringify(linked),0,1)
  db.prepare("INSERT INTO skills(id,name,directory,enabled_claude,enabled_codex) VALUES (?,?,?,?,?)")
    .run("s","design","frontend-design",1,0)
  db.close()
  await new Promise(resolve=>model.listen(0,"127.0.0.1",resolve))
  await run(["--read-only"],[])
  assert.ok(!records[0].tools.some(t=>t.function.name.startsWith("mcp_")))
  await run(["--full-access"],["native","linked"].flatMap(server=>[
    ["mcp_list_tools",{server,tool:"echo"}],["mcp_call",{server,tool:"echo",arguments:{message:"你好 "+server}}]
  ]))
  assert.equal(records.length,5)
  for (const [i,name] of [[2,"native"],[4,"linked"]]) {
    const list = JSON.parse(records[i-1].messages.at(-1).content)
    assert.equal(list.ok,true,list.output)
    assert.equal(JSON.parse(list.output).tools[0].name,"echo")
    const result = JSON.parse(records[i].messages.at(-1).content)
    assert.equal(result.output,"Echo: 你好 "+name)
    console.log("PASS ·",name,name==="linked"&&fixtures?"Streamable HTTP + Bearer":"stdio",JSON.parse(list.output).total,"个工具，中文 echo")
  }
  console.log("PASS · CLI 只读、原生与 CC Switch 混合配置、显式 Skill 和本地模拟模型回执")
} finally {
  model.closeAllConnections()
  model.close()
  if (http && http.exitCode===null) {
    http.send("stop")
    await once(http,"exit",{signal:AbortSignal.timeout(3000)}).catch(()=>http.kill())
  }
  await rm(root,{recursive:true,force:true})
}
