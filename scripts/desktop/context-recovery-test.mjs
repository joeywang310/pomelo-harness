// 仅结束本脚本刚启动的隔离应用中名为 Pomelo Agent 的工作进程。
// HTTP 仅使用回环地址。验证突然退出与正常点击「取消」的区别。
import { _electron } from "playwright"
import { strict as assert } from "node:assert"
import { mkdir,mkdtemp,readFile,realpath,rm } from "node:fs/promises"
import { createServer } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"

const tmp=await mkdtemp(join(tmpdir(),"pomelo-recovery-"))
const home=join(tmp,"private")
const id=randomUUID()
const requests=[],errors=[]
const stable="LATEST-CHECKPOINT"
const notes={goal:stable,constraints:["禁止联网"],decisions:["批量为 693"],progress:[],verification:[],risks:[],next:[],files:[]}
let app,page,phase
const server=createServer(async (req,res)=>{
  let body=""
  for await(const buf of req.setEncoding("utf8")) body+=buf
  const input=JSON.parse(body)
  const summary=input.messages[0].content.startsWith("Write a Pomelo context checkpoint")
  requests.push({summary,text:JSON.stringify(input.messages)})
  if(phase===(summary?"auth-summary":"auth-main")){
    res.writeHead(401,{"content-type":"application/json"})
    return res.end(JSON.stringify({error:{message:"credential disabled, PRIVATE_ERROR_TEXT"}}))
  }
  res.writeHead(200,{"content-type":"application/json"})
  if((summary&&phase==="manual")||(!summary&&phase==="main")){
    res.write('{"choices":[{"message":{"role":"assistant","content":"UNFINISHED')
    return
  }
  const write=phase==="approve"&&!summary
  const record=phase==="auth-main"?{...notes,goal:"SAVED-BEFORE-401"}:notes
  const message=write?{role:"assistant",content:null,tool_calls:[{type:"function",id:"fixture",function:{name:"write_file",
    arguments:JSON.stringify({path:"pending.txt",content:"not-approved"})}}]}:{role:"assistant",content:summary?JSON.stringify(record):"RESUMED"}
  res.end(JSON.stringify({choices:[{message,finish_reason:write?"tool_calls":"stop"}],
    usage:{prompt_tokens:2300,completion_tokens:90,total_tokens:2390}}))
})
const dispatch=input=>page.evaluate(command=>window.pomelo.send(command),input)
const send=(type,opts={})=>dispatch({type,id,...opts})
const data=async(type)=>JSON.parse(await send(type))
const view=()=>page.evaluate(()=>window.view.chat)
async function launch(){
  const executablePath=process.env.POMELO_APP
  app=await _electron.launch({executablePath,args:executablePath?[]:["."],env:{...process.env,
    POMELO_TEST_HOME:home,POMELO_PROVIDER:"openai",OPENAI_MODEL:"primary",OPENAI_API_KEY:"only-this-test",
    OPENAI_BASE_URL:"http://127.0.0.1:"+server.address().port,TAVILY_API_KEY:""}})
  page=await app.firstWindow()
  page.setDefaultTimeout(15000)
  page.on("pageerror",e=>errors.push(e.message))
  // 等应用自己的首次初始化完成，再订阅供断言使用的第二份状态。
  await page.locator("#prompt").waitFor()
  await page.evaluate(async()=>{
    window.pomelo.watch(e=>{if(e.type==="state")window.view=e.view})
    await window.pomelo.send({type:"init"})
  })
  await page.waitForFunction(id=>window.view?.chat.id===id,id)
}
async function received(n){
  const end=Date.now()+15000
  while(requests.length<n&&Date.now()<end)await new Promise(resolve=>setTimeout(resolve,25))
  assert.equal(requests.length,n)
}
async function restart(){
  const before=requests.length
  const previous=await data("logs")
  assert.equal(previous.tasks[0]?.state,"active")
  const killed=await app.evaluate(({app},directory)=>{
    if(app.getPath("userData")!==directory)throw Error("应用目录不属于本次隔离测试")
    const agent=app.getAppMetrics().filter(p=>p.name==="Pomelo Agent"&&p.type==="Utility")
    if(agent.length!==1||agent[0].pid<=1||agent[0].pid===process.pid)throw Error("不能唯一确认测试工作进程")
    return process.kill(agent[0].pid,"SIGKILL")
  },home)
  assert.ok(killed)
  const button=page.getByRole("button",{name:"重新连接",exact:true})
  await button.waitFor()
  phase="resume"
  await button.click()
  await button.waitFor({state:"hidden"})
  await page.waitForFunction(id=>window.view?.chat.id===id&&window.view.chat.status==="idle",id)
  const chat=await view()
  assert.equal(chat.entries.at(-1)?.type,"note")
  assert.match(chat.entries.at(-1).text,/未自动重试/)
  assert.ok(!chat.pending&&!chat.streaming&&!chat.compressing)
  const logs=await data("logs")
  assert.equal(logs.tasks[0]?.run,previous.tasks[0].run)
  assert.equal(logs.tasks[0]?.state,"interrupted")
  assert.equal(logs.items.filter(i=>i.state==="active").length,0)
  for(const item of previous.items.filter(i=>i.state==="active")){
    assert.equal(logs.items.find(i=>i.id===item.id)?.state,"interrupted")
  }
  assert.equal(requests.length,before)
  return logs
}
async function resume(text){
  const at=requests.length
  const count=(await view()).entries.length
  await send("send",{text})
  await page.waitForFunction(n=>window.view.chat.status==="idle"&&window.view.chat.entries.length>n,count)
  assert.equal((await view()).entries.at(-1)?.text,"RESUMED")
  assert.equal(requests.length,at+1)
  const last=requests.at(-1)
  assert.ok(!last.summary&&last.text.includes(text))
  assert.doesNotMatch(last.text,/INTERRUPTED-|UNFINISHED|not-approved|pending.txt/)
  return last.text
}
async function expectAuthError(stage){
  const before=requests.length
  const entries=(await view()).entries.length
  phase=stage
  await send("send",{text:"INTERRUPTED-"+stage})
  await page.waitForFunction(n=>window.view.chat.status==="idle"&&window.view.chat.entries.length>n,entries)
  const last=(await view()).entries.at(-1)
  assert.equal(last.type,"error")
  assert.match(last.text,/401/)
  assert.doesNotMatch(last.text,/PRIVATE_ERROR_TEXT/)
  const logs=await data("logs")
  const calls=logs.items.filter(i=>i.kind==="http")
  assert.deepEqual(calls.map(i=>i.status),stage==="auth-summary"?[401]:[200,401])
  assert.equal(requests.length,before+calls.length)
  assert.ok(requests[before].summary&&requests[before].text.includes("BODY-KEEP"))
  assert.equal(logs.tasks[0].state,"error")
  assert.doesNotMatch(await send("logs",{entry:calls.at(-1).id}),/PRIVATE_ERROR_TEXT|only-this-test/)
}
try {
  await mkdir(home)
  const root=await realpath(await mkdir(join(tmp,"work"),{recursive:true}))
  const db=new DatabaseSync(join(home,"sessions.sqlite"))
  try{
    db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,body TEXT NOT NULL)")
    const entries=[
      {type:"user",turnId:randomUUID(),text:"请核对记录。"},
      {type:"assistant",text:"ORIGINAL-DATA 每批 693 行。禁止联网。"+"归档".repeat(2500)},
      {type:"user",turnId:randomUUID(),text:"记住约束。"},{type:"assistant",text:"收到。"}
    ]
    db.prepare("INSERT INTO threads VALUES (?,?)").run(id,JSON.stringify({id,root,entries,title:"中断恢复",status:"idle",step:0,
      providerId:"@local",model:"primary",mode:"ask",plan:"",updated:Date.now()}))
  }finally{ db.close() }
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
  await launch()
  phase="manual"
  await send("compact")
  await received(1)
  assert.ok(requests[0].summary)
  await restart()
  assert.equal((await data("checkpoints")).rows.length,0)
  assert.match(await resume("检查原文"),/ORIGINAL-DATA/)
  console.log("PASS · 手动摘要返回一半时意外退出，重新连接后保留原文、没有半份摘要、没有自动重试")

  await dispatch({type:"contextWindow",providerId:"@local",model:"primary",size:12000})
  await dispatch({type:"contextSettings",settings:{threshold:50,reserve:2048,keep:256,autoCompact:true}})
  phase="main"
  await send("send",{text:"INTERRUPTED-MAIN"})
  await received(4)
  assert.ok(requests[2].summary&&!requests[3].summary&&requests[3].text.includes(stable))
  const logs=await restart()
  assert.ok(logs.items.some(r=>r.compact&&r.state==="success"))
  const points=(await data("checkpoints")).rows
  assert.equal(points.length,1)
  assert.ok(points[0].active&&points[0].record.summary.goal===stable)
  await dispatch({type:"contextSettings",settings:{autoCompact:false}})
  const text=await resume("检查已提交摘要")
  assert.ok(text.includes(stable)&&!text.includes("ORIGINAL-DATA"))
  console.log("PASS · 自动压缩已经提交，主回答中断时只保留已提交的摘要，日志正确区分成功与中断")

  phase="approve"
  await send("send",{text:"INTERRUPTED-APPROVAL"})
  await page.locator(".approval").waitFor()
  const {token}=(await view()).pending
  await restart()
  // 尚无运行中的 Agent 时旧答复会被忽略。再开一项审批，检查旧答复也不能转移。
  await send("reply",{token,answer:true}).catch(e=>assert.match(e.message,/失效/))
  await assert.rejects(readFile(join(root,"pending.txt")),{code:"ENOENT"})
  assert.equal(await page.locator(".approval").count(),0)
  assert.equal(requests.length,6)
  phase="approve"
  await send("send",{text:"INTERRUPTED-SECOND"})
  await page.locator(".approval").waitFor()
  const current=(await view()).pending.token
  assert.notEqual(current,token)
  await assert.rejects(send("reply",{token,answer:true}),/失效/)
  assert.equal((await view()).pending.token,current)
  await send("cancel",{turnId:(await view()).activeTurn})
  await page.waitForFunction(()=>window.view.chat.status==="idle")
  phase="resume"
  await app.close()
  await launch()
  const last=await resume("完整重启后续聊")
  assert.ok(last.includes(stable)&&last.includes("检查已提交摘要"))
  await assert.rejects(readFile(join(root,"pending.txt")),{code:"ENOENT"})
  assert.deepEqual(errors,[])
  assert.equal(requests.length,8)
  console.log("PASS · 待审批时进程退出，旧许可失效、文件未写入，完整重启后没有重放")

  await dispatch({type:"contextWindow",providerId:"@local",model:"primary",size:14500})
  await dispatch({type:"contextSettings",settings:{reserve:2048,autoCompact:false}})
  await resume("BODY-KEEP "+"资料".repeat(2400))
  await resume("保留最近一轮。")
  await dispatch({type:"contextSettings",settings:{threshold:50,reserve:2048,keep:256,autoCompact:true}})
  await expectAuthError("auth-summary")
  assert.equal((await data("checkpoints")).rows.length,1)
  await app.close()
  await launch()
  phase="resume"
  await dispatch({type:"contextSettings",settings:{reserve:2048,autoCompact:false}})
  const original=await resume("摘要被拒后恢复")
  assert.ok(original.includes("BODY-KEEP")&&original.includes(stable))
  console.log("PASS · 摘要接口返回 401，不发主请求、不提交新检查点，重启后可用原文继续")

  await dispatch({type:"contextSettings",settings:{threshold:50,reserve:2048,keep:256,autoCompact:true}})
  await expectAuthError("auth-main")
  const saved=(await data("checkpoints")).rows
  assert.equal(saved.length,2)
  assert.equal(saved[0].record.summary.goal,"SAVED-BEFORE-401")
  await app.close()
  await launch()
  phase="resume"
  const recovered=await resume("主请求被拒后恢复")
  assert.ok(recovered.includes("SAVED-BEFORE-401")&&!recovered.includes("BODY-KEEP"))
  assert.equal(requests.length,15)
  assert.deepEqual(errors,[])
  console.log("PASS · 摘要成功后主请求 401，重启保留已完成摘要，恢复后不再发送旧材料或失败问题")
}finally{
  await app?.close().catch(()=>{})
  server.closeAllConnections()
  server.close()
  await rm(tmp,{recursive:true,force:true})
}
