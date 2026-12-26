// 只使用合成 CC Switch 数据库，实际覆盖 SQLite 只读读取、批量关联、轮换与解除关联。
import { strict as assert } from "node:assert"
import { createServer } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { mkdir,mkdtemp,readFile,readdir,rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _electron } from "playwright"

const home=await mkdtemp(join(tmpdir(),"pomelo-cc-"))
const folder=join(home,".cc-switch")
const dbPath=join(folder,"cc-switch.db")
const file=join(home,"providers.json")
const requests=[],errors=[]
let app,p,db
const server=createServer(async(req,res)=>{
  let raw=""
  for await(const chunk of req.setEncoding("utf8"))raw+=chunk
  const {model,stream}=JSON.parse(raw)
  const auth=req.headers.authorization??req.headers["x-api-key"]
  requests.push({path:req.url,model,auth,stream:!!stream})
  const text="回复 "+model
  res.writeHead(200,{"content-type":"application/json"})
  if(req.url.endsWith("/messages"))res.end(JSON.stringify({stop_reason:"end_turn",content:[{type:"text",text}]}))
  else if(req.url.endsWith("/responses"))res.end(JSON.stringify({status:"completed",output:[{type:"message",content:[{type:"output_text",text}]}]}))
  else res.end(JSON.stringify({choices:[{finish_reason:"stop",message:{role:"assistant",content:text}}]}))
})
const click=s=>p.getByText(s,{exact:true}).first().click()
const open=()=>p.getByTitle("设置 ⌘ ,").click()
const close=()=>p.getByTitle("关闭",{exact:true}).click()
const config=async()=>JSON.parse(await readFile(file,"utf8"))
const settings=input=>p.evaluate(input=>window.pomelo.send({type:"settings",input}),input)
const count=(selector,n)=>p.waitForFunction(([s,n])=>document.querySelectorAll(s).length===n,[selector,n])
const cards=async()=>JSON.parse(await settings({action:"ccList"}))
const row=(name,inside=false)=>p.locator((inside?".cc-list ":"")+".provider-row").filter({hasText:name})
async function launch(){
  const executablePath=process.env.POMELO_APP
  app=await _electron.launch({executablePath,args:executablePath?[]:["."],env:{
    ...process.env,HOME:home,POMELO_TEST_HOME:home,POMELO_PROVIDER:"deepseek",DEEPSEEK_API_KEY:"",TAVILY_API_KEY:""}})
  p=await app.firstWindow()
  p.setDefaultTimeout(8500)
  p.on("pageerror",e=>errors.push(e.message))
  await p.locator(".sidebar").waitFor()
}
async function submit(message,expected){
  await p.locator("#prompt").fill(message)
  await p.locator("#prompt").press("Enter")
  await p.getByText(expected,{exact:true}).first().waitFor()
  await p.waitForFunction(()=>!document.querySelector(".thread.selected .dot"))
}
try{
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
  const base="http://127.0.0.1:"+server.address().port
  await launch()
  await click("试用示例项目")
  await p.locator("#prompt").waitFor()
  await assert.rejects(cards(),/CC Switch/)
  assert.ok(!(await readdir(home)).includes(".cc-switch"))
  await mkdir(folder)
  db=new DatabaseSync(dbPath)
  db.exec("CREATE TABLE providers(id TEXT,app_type TEXT,name TEXT,settings_config TEXT)")
  assert.deepEqual(await cards(),[])
  const insert=db.prepare("INSERT INTO providers VALUES(?,?,?,?)")
  const add=(id,type,name,body)=>insert.run(id,type,name,typeof body==="string"?body:JSON.stringify(body))
  const codex=(key,wire="responses",model="cx-code")=>({auth:{OPENAI_API_KEY:key},
    config:'model = "'+model+'"\nmodel_provider = "origin"\n[model_providers.origin]\nbase_url = "'+base+'/v1"\nwire_api = "'+wire+'"'})
  const claude=(key,model="cx-fast",bearer=false)=>({env:{
    [bearer?"ANTHROPIC_AUTH_TOKEN":"ANTHROPIC_API_KEY"]:key,ANTHROPIC_BASE_URL:base+"/claude/v1/messages",
    ANTHROPIC_MODEL:model+"[1m]",ANTHROPIC_DEFAULT_SONNET_MODEL:model,
    ANTHROPIC_DEFAULT_OPUS_MODEL:"cx-long[1M]",ANTHROPIC_DEFAULT_HAIKU_MODEL:"cx-small"
  }})
  add("missing","claude","缺少密钥",{env:{}})
  add("unsupported","gemini","未支持",codex("fixture-unused"))
  add("proxy","codex","托管占位",codex("PROXY_MANAGED"))
  add("proxy-spaces","codex","含空格的托管占位",codex("  PROXY_MANAGED "))
  add("proxy-claude","claude","Claude 托管占位",claude(" PROXY_MANAGED "))
  add("empty","claude","未选择模型",{env:{ANTHROPIC_API_KEY:"fixture-no-model",ANTHROPIC_BASE_URL:base}})
  add("invalid","codex","无效 JSON","not-json")
  add("invalidtoml","codex","无效 TOML",{auth:{OPENAI_API_KEY:"fixture-empty"},config:"["})
  add("secret","codex","fixture-hidden",codex("fixture-hidden"))
  add("addr","claude","非法地址",{env:{ANTHROPIC_API_KEY:"fixture-http",ANTHROPIC_BASE_URL:"http://example.com",ANTHROPIC_MODEL:"blocked"}})
  add("cx","codex","响应",codex("fixture-responses"))
  add("ch","codex","兼容",codex("fixture-chat","chat","cx-chat"))
  add("aa","claude","标准",claude("fixture-claude"))
  add("ab","claude","令牌",claude("fixture-bearer","cx-token",true))
  const raw=await readFile(dbPath)
  const options=await cards()
  assert.equal(options.length,4,options.map(c=>c.name).join(", "))
  assert.ok(!JSON.stringify(options).includes("fixture-"))
  assert.ok(options.every(c=>!Object.hasOwn(c,"key")&&c.id.startsWith("cc-")))
  assert.deepEqual(options.find(c=>c.name.startsWith("标准")).models,["cx-fast","cx-long","cx-small"])
  await open()
  await click("从 CC Switch 导入")
  await count(".cc-list .provider-row",4)
  await click("流式输出")
  const expected=[
    ["响应 · Codex","Bearer fixture-responses","/v1/responses","cx-code"],
    ["兼容 · Codex","Bearer fixture-chat","/v1/chat/completions","cx-chat"],
    ["标准 · Claude","fixture-claude","/claude/v1/messages","cx-fast"],
    ["令牌 · Claude","Bearer fixture-bearer","/claude/v1/messages","cx-token"]
  ]
  for(const [name,auth,path,model] of expected){
    const item=row(name,true)
    await item.getByRole("checkbox").check()
    await item.getByText("测试",{exact:true}).click()
    await item.getByText(/测试成功 · 普通/).waitFor()
    assert.deepEqual(requests.at(-1),{auth,path,model,stream:false})
  }
  await click("关联所选（4）")
  await count(".cc-list",0)
  await count(".provider-row",4)
  assert.ok(!(await readFile(file,"utf8")).includes("fixture-"))
  assert.ok((await config()).profiles.every(c=>c.linked&&!c.keyRef&&!c.stream))
  assert.deepEqual(await readFile(dbPath),raw)
  await row("标准 · Claude").getByText("使用",{exact:true}).click()
  await row("标准 · Claude").getByText("当前使用").waitFor()
  await close()
  await submit("a","回复 cx-fast")
  assert.equal(requests.at(-1).auth,"fixture-claude")
  console.log("PASS · 缺库和空库、跳过损坏与无效行、批量导入、Claude 双认证、Codex 双协议、模型去重和只读数据库")
  const rotate=(key,model)=>db.prepare("UPDATE providers SET settings_config=? WHERE id='aa'").run(JSON.stringify(claude(key,model)))
  rotate("fixture-new-key","cx-fast")
  await submit("b",/回复 cx-fast/)
  await p.waitForFunction(()=>document.querySelectorAll("article").length===2)
  assert.equal(requests.at(-1).auth,"fixture-new-key")
  rotate("fixture-new-key","cx-changed")
  const size=requests.length
  await submit("c",/CC Switch 模型已变化/)
  assert.equal(requests.length,size)
  await open()
  await click("通用设置")
  await click("重新读取")
  await p.getByText("已重新读取配置",{exact:true}).waitFor()
  await click("模型")
  await click("从 CC Switch 导入")
  await row("标准 · Claude",true).getByRole("checkbox").check()
  await click("关联所选（1）")
  await count(".cc-list",0)
  const list=(await config()).profiles
  assert.equal(list.length,4)
  const changed=list.find(c=>c.name==="标准 · Claude")
  assert.ok(changed.stream&&changed.models[0]==="cx-changed")
  await close()
  await app.close()
  await launch()
  await p.locator("#prompt").waitFor()
  await submit("d","回复 cx-changed")
  assert.ok(requests.at(-1).stream)
  assert.equal(requests.at(-1).auth,"fixture-new-key")
  db.prepare("DELETE FROM providers WHERE id='aa'").run()
  const left=await readFile(dbPath)
  await assert.rejects(settings({action:"ccTest",id:changed.id,stream:false}),/配置已删除|地址已变化/)
  await open()
  await row("标准 · Claude").getByText("解除关联").click()
  await row("标准 · Claude").waitFor({state:"hidden"})
  assert.equal((await config()).profiles.length,3)
  assert.deepEqual(await readFile(dbPath),left)
  assert.ok(!(await readFile(file,"utf8")).includes("fixture-"))
  assert.ok(!(await readdir(home)).some(f=>f.endsWith(".key")))
  assert.deepEqual(errors,[])
  console.log("PASS · 换密钥、变更模型、重新关联流式设置、重启、失效关联和解除关联")
} catch(e){
  if(p&&!p.isClosed())console.error((await p.locator("body").innerText()).slice(-640))
  throw e
} finally{
  await app?.close()
  db?.close()
  server.closeAllConnections()
  server.close()
  await rm(home,{recursive:true,force:true})
}
