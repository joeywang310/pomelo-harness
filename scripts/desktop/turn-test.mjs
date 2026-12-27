// 用回环模型控制请求返回的时机。复验真实桌面队列、过期指令和写入审批。
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { _electron } from "playwright"

const temp = await realpath(await mkdtemp(join(tmpdir(),"pomelo-turn-")))
const root = join(temp,"demo")
const file = join(root,"index.txt")
await mkdir(root)
await mkdir(join(temp,"data"))
await writeFile(file,"unchanged")
const calls = []
let gate
const server = createServer(async(req,res)=>{
  let data=""
  for await (const chunk of req) data+=chunk
  const body=JSON.parse(data)
  const last=body.messages.at(-1)
  calls.push(last.content)
  const message = last.content==="approve" || last.content==="hold-write" ?
    {role:"assistant",content:null,tool_calls:[{id:"t",type:"function",function:{
      name:"write_file",arguments:JSON.stringify({path:"index.txt",content:"changed"})}}]} :
    {role:"assistant",content:"answer-"+last.content}
  const reply = ()=>{
    res.writeHead(200,{"Content-Type":"application/json"})
    res.end(JSON.stringify({choices:[{finish_reason:message.tool_calls?"tool_calls":"stop",message}]}))
  }
  if (last.content.startsWith("hold")) gate=reply
  else reply()
})
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
const base = "http://127.0.0.1:"+server.address().port
const errors = []
let app,p
async function launch(){
  const executablePath=process.env.POMELO_APP
  app=await _electron.launch({executablePath,args:executablePath?[]:["."],env:{
    ...process.env,POMELO_TEST_HOME:join(temp,"data"),POMELO_PROVIDER:"openai",OPENAI_BASE_URL:base,
    OPENAI_MODEL:"local-model",OPENAI_API_KEY:"local-only",SHELL:"/bin/sh"}})
  await app.evaluate(({dialog},dir)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[dir]})
    dialog.showMessageBox=async()=>({response:0})
  },root)
  p=await app.firstWindow()
  p.on("pageerror",e=>errors.push(e.message))
  p.setDefaultTimeout(8000)
}
const exact = s=>p.getByText(s,{exact:true}).first()
const click = s=>exact(s).click()
const send = input=>p.evaluate(cmd=>window.pomelo.send(cmd),input)
const current = async()=>JSON.parse(await p.evaluate(async()=>{
  let done
  const result=new Promise(resolve=>done=resolve)
  const unwatch=window.pomelo.watch(event=>{if(event.view) done(JSON.stringify(event.view.chat))})
  await window.pomelo.send({type:"init"})
  const chat=await result
  unwatch()
  return chat
}))
const submit = async text=>{
  await p.locator("#prompt").fill(text)
  await p.locator("#prompt").press("Enter")
}
async function hold(prompt) {
  gate=undefined
  await submit(prompt)
  for (let i=0;i<100 && !gate;i++) await new Promise(resolve=>setTimeout(resolve,40))
  assert.ok(gate)
  return (await current()).activeTurn
}
const queue=async text=>{
  await p.locator("#prompt").fill(text)
  await click("加入队列")
  await p.locator(".task-queue").getByText(text,{exact:true}).waitFor()
}
try {
  await launch()
  await p.getByTitle("打开项目 ⌘ O").click()
  await p.locator("#prompt").waitFor()
  const id=(await current()).id
  const old=await hold("hold-write")
  await p.locator("#prompt").fill("next")
  await p.getByTitle("设置排队任务的验收命令").click()
  await p.locator(".check-command input").fill("printf verified")
  await click("加入队列")
  await p.locator(".task-queue").getByText("next",{exact:true}).waitFor()
  await p.locator("#prompt").fill("stop writing")
  if (process.env.POMELO_CAPTURE) await p.screenshot({path:"out/turn-queue.png",scale:"css"})
  await click("暂停重判")
  await exact("stop writing").waitFor()
  gate()
  await exact("允许运行验收命令？").waitFor()
  assert.equal((await current()).pending.request.command,"printf verified")
  await click("允许一次")
  await exact("answer-next").waitFor()
  assert.deepEqual(calls,["hold-write","stop writing","next"])
  assert.equal(await readFile(file,"utf8"),"unchanged")
  const chat=await current()
  assert.ok(chat.entries.find(e=>e.type==="tool" && e.skipped))
  const logs=JSON.parse(await send({type:"logs",id}))
  assert.equal(logs.items.filter(item=>item.kind==="result").length,1)
  const summary=JSON.parse(await send({type:"logs",id,entry:logs.tasks[0].id}))
  assert.equal(JSON.parse(summary.output).turn.status,"completed")
  assert.equal(JSON.parse(summary.output).turn.acceptance,"passed")

  await submit("approve")
  await exact("允许一次").waitFor()
  const before=await current()
  await assert.rejects(send({type:"steer",id,turnId:old,text:"stale",replan:false}),/原任务/)
  await assert.rejects(send({type:"cancel",id,turnId:old}),/原任务/)
  await click("暂停重判")
  await p.locator(".approval input").fill("do not write")
  await click("暂停重判")
  await exact("answer-do not write").waitFor()
  await assert.rejects(send({type:"reply",id,token:before.pending.token,answer:true}),/失效/)
  assert.equal(await readFile(file,"utf8"),"unchanged")

  const interrupted = await hold("hold-cancel")
  await queue("later")
  await queue("drop")
  await p.locator(".turn-actions").filter({hasText:"drop"}).getByTitle("移出队列").click()
  await p.getByTitle("停止任务").click()
  await exact("恢复队列").waitFor()
  assert.equal((await current()).queue.length,1)
  await app.close()
  await launch()
  await exact("恢复队列").waitFor()
  const point = (await current()).entries.find(e=>e.turnId===interrupted).checkpoint
  assert.equal(point.phase,"已取消")
  assert.equal(point.steps.main,1)
  assert.equal(point.goals[0].text,"hold-cancel")
  await click("核对并继续")
  await exact("任务检查点 · 已取消").waitFor()
  await p.keyboard.press("Escape")
  const draft=await send({type:"resumeDraft",id,turnId:interrupted})
  assert.match(draft,/上次检查点/)
  assert.match(draft,/不要直接重放/)
  assert.ok(!calls.includes("later"))
  await click("恢复队列")
  await exact("answer-later").waitFor()
  assert.equal(calls.filter(x=>x==="later").length,1)
  assert.ok(!calls.includes("drop"))
  assert.deepEqual(errors,[])
  console.log("PASS · 暂停重判、撤回审批、过期轮次、一次终态、队列移除与重启恢复")
}finally{
  await app?.close()
  server.closeAllConnections()
  server.close()
  await rm(temp,{recursive:true,force:true})
}
