// 原生设置和 CC Switch 共用同一条 Electron → Agent → MCP 路径，模型只连接回环服务。
// 可选 POMELO_EXTENSION_FIXTURES 指向隔离的 Everything npm 安装与公开 frontend-design 目录。
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { _electron } from "playwright"

const fixtures = process.env.POMELO_EXTENSION_FIXTURES
const temp = await realpath(await mkdtemp(join(tmpdir(),"pomelo-extensions-")))
const data = join(temp,"data"), root = join(temp,"project"), folder = join(temp,".cc-switch")
const local = join(temp,"native-skill"), linked = join(folder,"skills","frontend-design")
for (const dir of [data,root,local,linked]) await mkdir(dir,{recursive:true})
const skill = fixtures ? await readFile(join(fixtures,"frontend-design","SKILL.md"),"utf8") :
  "---\nname: frontend-design\ndescription: A design test\n---\nUse a readable type scale"
await writeFile(join(local,"SKILL.md"),skill)
await writeFile(join(linked,"SKILL.md"),skill)
const secret = "pomelo-fixture-private-token"
const script = fixtures ? join(fixtures,"node_modules/@modelcontextprotocol/server-everything/dist/index.js") :
  resolve("tests/extensions/stdio.mjs")
const config = { command:process.execPath, args:[script], env:{ TEST_SECRET:secret } }
const dbFile = join(folder,"cc-switch.db")
const db = new DatabaseSync(dbFile)
db.exec(fixtures ? await readFile(join(fixtures,"cc-schema.sql"),"utf8") :
  "CREATE TABLE mcp_servers(id PRIMARY KEY,name,server_config,enabled_claude,enabled_codex);"+
  "CREATE TABLE skills(id PRIMARY KEY,name,directory,enabled_claude,enabled_codex)")
db.prepare("INSERT INTO mcp_servers (id,name,server_config,enabled_claude,enabled_codex) VALUES (?,?,?,?,?)")
  .run("m1","everything-cc",JSON.stringify(config),1,1)
db.prepare("INSERT INTO skills (id,name,directory,enabled_claude,enabled_codex) VALUES (?,?,?,?,?)")
  .run("s1","frontend-design","frontend-design",1,0)
const records = [], errors = []
let plan = [], app,p
const model = createServer(async(req,res)=>{
  let raw=""
  for await (const chunk of req.setEncoding("utf8")) raw+=chunk
  const body = JSON.parse(raw)
  records.push(body)
  const next = plan.shift()
  const message = next ? { role:"assistant", content:null,tool_calls:[
    { id:"call-"+records.length,type:"function",function:{name:next[0],arguments:JSON.stringify(next[1])} }
  ] } : { role:"assistant",content:"已处理 "+records.length }
  res.writeHead(200,{"Content-Type":"application/json"})
  res.end(JSON.stringify({choices:[{finish_reason:next?"tool_calls":"stop",message}]}))
})
const send = input=>p.evaluate(input=>window.pomelo.send(input),input)
const settings = input=>send({type:"settings",input})
const list = async()=>JSON.parse(await settings({action:"extensionList"}))
const click = name=>p.getByText(name,{exact:true}).first().click()
const row = name=>p.locator(".extension-row").filter({hasText:name}).first()
const sw = name=>p.getByRole("switch",{name,exact:true})
const wait = ()=>p.locator("fieldset.extensions:enabled").waitFor()
async function open() {
  await p.getByTitle("设置 ⌘ ,").click()
  await click("扩展")
  await wait()
}
const close = ()=>p.getByTitle("关闭",{exact:true}).click()
const chat = ()=>p.evaluate(()=>window.view.chat)
const shot = async name=>{
  if (process.env.POMELO_CAPTURE) await p.locator(".settings").screenshot({ path:"out/extensions-"+name+".png",scale:"css" })
}
async function launch() {
  const executablePath = process.env.POMELO_APP
  app = await _electron.launch({executablePath,args:executablePath?[]:["."],env:{
    ...process.env,HOME:temp,POMELO_TEST_HOME:data,TAVILY_API_KEY:"",POMELO_PROVIDER:"openai",
    OPENAI_API_KEY:"fixture",OPENAI_MODEL:"local-test",OPENAI_BASE_URL:"http://127.0.0.1:"+model.address().port
  }})
  await app.evaluate(({dialog},dirs)=>{
    dialog.showOpenDialog=async options=>({canceled:false,filePaths:[options.title?.includes("SKILL")?dirs.local:dirs.root]})
    dialog.showMessageBox=async()=>({response:0})
  },{local,root})
  p = await app.firstWindow()
  p.setDefaultTimeout(9000)
  p.on("pageerror",e=>errors.push(e.message))
  await p.locator(".sidebar").waitFor()
  await p.evaluate(async()=>{
    window.pomelo.watch(e=>{if (e.type==="state") window.view=e.view})
    await window.pomelo.send({type:"init"})
  })
}
async function run(message,calls=[],approvals=[]) {
  const from = records.length
  plan = [...calls]
  await p.locator("#prompt").fill(message)
  await p.locator("#prompt").press("Enter")
  await p.waitForFunction(text=>window.view.chat.entries.some(e=>e.type==="user" && e.text===text),message)
  for (const action of approvals) {
    await p.waitForFunction(a=>window.view.chat.pending?.request.action===a,action.replace("!",""))
    await p.locator(".approval").getByText(action.startsWith("!")?"拒绝":"允许一次",{exact:true}).click()
  }
  await p.waitForFunction(()=>window.view.chat.status==="idle")
  assert.equal(plan.length,0)
  assert.ok(records.length>from)
  assert.ok(!(await chat()).entries.some(e=>e.type==="error"))
  return records.slice(from)
}
const call = (server,message)=>["mcp_call",{ server,tool:"echo",arguments:{message} }]
const discover = server=>["mcp_list_tools",{server,tool:"echo"}]
const output = record=>JSON.parse(record.messages.at(-1).content)
const has = (record,name)=>record.tools.some(t=>t.function.name===name)
const persisted = async()=>JSON.parse(await readFile(join(data,"providers.json"),"utf8"))

try {
  await new Promise(resolve=>model.listen(0,"127.0.0.1",resolve))
  const initial = await readFile(dbFile)
  await launch()
  await p.getByTitle("打开项目 ⌘ O").click()
  await p.locator("#prompt").waitFor()
  await open()
  assert.equal(await sw("跟随 CC Switch 的扩展").getAttribute("aria-checked"),"false")
  assert.deepEqual((await list()).cards,[])
  await shot("empty")
  await click("添加服务")
  await p.locator(".extension-form textarea").fill(JSON.stringify({mcpServers:{everything:config}}))
  await click("保存服务")
  await row("everything").waitFor()
  await row("everything").getByText("测试连接").click()
  await row("everything").getByText(/连接成功 · \d+ 个工具/).waitFor()
  await click("添加技能")
  await click("选择目录")
  await click("保存技能")
  await row("frontend-design").waitFor()
  await wait()
  assert.equal((await list()).cards.length,2)
  assert.ok(!JSON.stringify(await list()).includes(secret))
  assert.ok(!JSON.stringify(await persisted()).includes(secret))
  assert.equal((await readdir(data)).filter(f=>f.endsWith(".key")).length,1)
  await close()
  await app.close()
  await launch()
  const native = await run("请使用 $frontend-design 做设计检查",[discover("everything"),call("everything","Pomelo 本地")],["mcp_connect","mcp_call"])
  assert.equal(native.length,3)
  assert.ok(native[0].messages.at(-1).content.includes("SKILL.md"))
  assert.equal(JSON.parse(output(native[1]).output).tools[0].name,"echo")
  assert.equal(output(native[2]).output,"Echo: Pomelo 本地")
  assert.ok(!JSON.stringify(native).includes(secret))
  const denied = await run("拒绝第二次调用",[call("everything","不可执行")],["!mcp_call"])
  assert.equal(output(denied[1]).ok,false)
  console.log("PASS · 本地 MCP 设置、测试连接、加密重启、显式技能、服务发现、独立批准和拒绝")
  await run("保留后台进程",[["shell",{ command:"cat",background:true,yield_ms:50 }]],["shell"])
  const processId = (await chat()).running[0].id
  await open()
  await sw("跟随 CC Switch 的扩展").click()
  await row("everything-cc").waitFor()
  await wait()
  assert.equal((await list()).cards.length,4)
  assert.deepEqual((await list()).cards.find(c=>c.name==="everything-cc").apps,["Claude Code","Codex"])
  await shot("both")
  await p.setViewportSize({width:900,height:620})
  assert.ok(await p.locator(".settings-page").evaluate(e=>e.scrollWidth===e.clientWidth))
  await shot("compact")
  await p.setViewportSize({width:1360,height:870})
  await p.getByLabel("Claude Code",{exact:true}).uncheck()
  await wait()
  assert.equal((await list()).cards.length,3)
  await p.getByLabel("Claude Code",{exact:true}).check()
  await wait()
  await p.getByLabel("MCP 服务",{exact:true}).uncheck()
  await wait()
  assert.equal((await list()).cards.length,3)
  await p.getByLabel("MCP 服务",{exact:true}).check()
  await wait()
  await sw("启用 everything-cc").click()
  await wait()
  assert.equal((await list()).cards.find(c=>c.name==="everything-cc").enabled,false)
  await sw("启用 everything-cc").click()
  await wait()
  const card = (await list()).cards.find(c=>c.name==="everything-cc")
  await row("everything-cc").getByText("测试连接").click()
  await row("everything-cc").getByText(/连接成功 · \d+ 个工具/).waitFor()
  assert.deepEqual(await readFile(dbFile),initial)
  await close()
  const cc = await run("按需读取另一份设计指南",[["load_skill",{skill:"cc:frontend-design"}],call("everything-cc","Pomelo 关联")],["mcp_connect","mcp_call"])
  assert.ok(output(cc[1]).output.includes(linked))
  assert.equal(output(cc[2]).output,"Echo: Pomelo 关联")
  assert.ok(!JSON.stringify(cc).includes(secret))
  assert.ok(!JSON.stringify(await persisted()).includes("everything-cc"))
  console.log("PASS · CC Switch 开关、来源合并、分项过滤、单项停用、同名技能、服务调用、原库不变")
  db.prepare("UPDATE mcp_servers SET server_config=?").run(JSON.stringify({...config,env:{ TEST_SECRET:secret+"-rotated" }}))
  await assert.rejects(settings({action:"extensionTest",id:card.id,revision:card.revision}),/已变化/)
  const rotated = await run("测试换密钥",[call("everything-cc","再试")],["mcp_connect","mcp_call"])
  assert.equal(output(rotated[1]).output,"Echo: 再试")
  db.exec("UPDATE mcp_servers SET enabled_codex=0,enabled_claude=0; DELETE FROM skills")
  const removed = await run("刷新后目录")
  assert.ok(!removed[0].messages[0].content.includes("everything-cc"))
  assert.ok(!removed[0].messages[0].content.includes("cc:frontend-design"))
  assert.ok(removed[0].messages.some(m=>m.content?.trim()==="测试换密钥"))
  db.exec("UPDATE mcp_servers SET enabled_codex=1")
  const added = await run("重新启用")
  assert.ok(added[0].messages[0].content.includes("everything-cc"))
  assert.equal((await chat()).running[0].id,processId)
  await send({type:"stopProcess",id:(await chat()).id,processId})
  console.log("PASS · 切换扩展和刷新 CC Switch 不误停项目后台命令")
  await send({type:"mode",id:(await chat()).id,mode:"read"})
  const ro = await run("验证只读")
  assert.ok(!has(ro[0],"mcp_call")&&!has(ro[0],"mcp_list_tools")&&has(ro[0],"load_skill"))
  await send({type:"mode",id:(await chat()).id,mode:"full"})
  const full = await run("完全权限首次仍需连接授权",[call("everything-cc","full")],["mcp_connect"])
  assert.equal(output(full[1]).output,"Echo: full")
  await open()
  await sw("跟随 CC Switch 的扩展").click()
  await wait()
  assert.equal((await list()).cards.length,2)
  for (const label of ["everything","frontend-design"]) {
    await row(label).getByText("移除").click()
    await click("确认移除")
    await wait()
  }
  assert.equal((await readdir(data)).filter(f=>f.endsWith(".key")).length,0)
  assert.equal(await readFile(join(local,"SKILL.md"),"utf8"),skill)
  await close()
  const plain = await run("全部移除")
  assert.ok(!has(plain[0],"load_skill")&&!has(plain[0],"mcp_call"))
  assert.ok(!JSON.stringify(await chat()).includes(secret))
  assert.deepEqual(errors,[])
  console.log("PASS · 同会话轮换与重新授权、增删、只读和完全权限、关闭联动、移除本地配置")
} catch (e) {
  if (p&&!p.isClosed()) {
    console.error((await p.locator("body").innerText()).slice(-680))
    if (process.env.POMELO_CAPTURE) await p.screenshot({path:"out/extensions-error.png"})
  }
  throw e
} finally {
  await app?.close()
  db.close()
  model.closeAllConnections()
  model.close()
  await rm(temp,{recursive:true,force:true})
}
