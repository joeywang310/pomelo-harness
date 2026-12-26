// 本机模型服务只给出固定的工具调用。真实 Electron、文件、Git worktree 与 SQLite 跨重启。
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { _electron } from "playwright"

const temp = await realpath(await mkdtemp(join(tmpdir(),"pomelo-delivery-")))
const root = join(temp,"demo")
const file = join(root,"index.txt")
await mkdir(root)
await mkdir(join(temp,"data"))
const git = (...args)=>execFileSync("git",["-c","core.hooksPath=/dev/null",...args],{cwd:root})
await writeFile(file,"original")
git("init","-q","--template=")
git("add",".")
git("-c","user.name=Test","-c","user.email=test@localhost","commit","-qm","baseline","--no-gpg-sign")
await writeFile(file,"user edits")
const calls = []
const server = createServer(async(req,res)=>{
  let data=""
  for await (const chunk of req) data+=chunk
  const body=JSON.parse(data)
  calls.push(body)
  const last=body.messages.at(-1)
  const probe=body.tools?.some(t=>t.function.name==="probe")
  const parallel=last.role==="user" && ["job-a","job-b"].includes(last.content)
  const write=parallel || last.role==="user" && ["write","stop"].includes(last.content)
  const tool = write || (probe && last.role==="user")
  const message = tool ? {role:"assistant",content:null,tool_calls:[{id:"t",type:"function",function:{
    name:probe?"probe":"write_file",arguments:JSON.stringify(probe?{value:"pomelo"}:parallel?
      {path:"feature.txt",content:last.content}:{path:"index.txt",content:"agent edits"})}}]}
    : {role:"assistant",content:probe ? last.content : "answer-"+calls.length}
  res.writeHead(200,{"Content-Type":"application/json"})
  res.end(JSON.stringify({choices:[{finish_reason:tool?"tool_calls":"stop",message}]}))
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
const review=async (text,context=false)=>{
  await p.locator(".turn-question").filter({hasText:text}).getByTitle("审阅任务与管理上下文").click()
  await click(context ? "上下文与固定决定" : "文件与验收")
  await exact(context ? "本轮上下文" : "重新核对磁盘").waitFor()
}
const close=()=>p.locator(".review-sheet").getByTitle("关闭").click()
try {
  await launch()
  await p.getByText("打开项目",{exact:false}).first().click()
  await p.locator("#prompt").waitFor()
  const first = await current()
  const id = first.id
  const test=await send({type:"settings",input:{action:"test",connection:{id:"preview",name:"preview",protocol:"openai",base,preset:false,stream:false},
    key:"local-only",model:"local-model",editing:false,anonymous:false,tools:true}})
  assert.match(test,/工具调用通过/)
  await submit("write")
  await click("允许一次")
  await exact("answer-4").waitFor()
  assert.equal(await readFile(file,"utf8"),"agent edits")
  await review("write")
  await p.locator(".revision").first().click()
  await click("预览撤销")
  await p.locator(".review-sheet pre.patch").filter({hasText:"+user edits"}).waitFor()
  if (process.env.POMELO_CAPTURE) await p.screenshot({path:"out/delivery-undo.png",scale:"css"})
  await click("确认撤销此文件")
  await exact("已撤销").waitFor()
  assert.equal(await readFile(file,"utf8"),"user edits")
  await close()
  await submit("off-topic-123")
  await exact("answer-5").waitFor()
  await review("off-topic",true)
  await click("暂不带入上下文")
  await exact("已排除").waitFor()
  await review("write",true)
  await p.locator(".review-sheet textarea").fill("confirmed-987")
  await click("固定决定")
  await exact("取消固定").waitFor()
  await close()
  await app.close()
  await launch()
  await exact("已排除").waitFor()
  await submit("followup")
  await exact("answer-6").waitFor()
  const payload=JSON.stringify(calls.at(-1).messages)
  assert.ok(payload.includes("confirmed-987") && !payload.includes("off-topic-123") && !payload.includes("answer-5"))
  await review("off-topic",true)
  await click("恢复带入")
  await review("write",true)
  await click("取消固定")
  await exact("固定决定").waitFor()
  await close()
  await submit("again")
  await exact("answer-7").waitFor()
  const restored=JSON.stringify(calls.at(-1).messages)
  assert.ok(!restored.includes("confirmed-987") && restored.includes("off-topic-123"))
  await submit("stop")
  await exact("允许一次").waitFor()
  await click("停止任务")
  await exact("核对并继续").waitFor()
  await review("stop")
  await click("核对并生成续办草稿")
  await p.locator(".review-sheet").waitFor({state:"hidden"})
  assert.match(await p.locator("#prompt").inputValue(),/不要直接重放/)
  assert.equal(calls.length,8)
  assert.equal(await readFile(file,"utf8"),"user edits")
  console.log("PASS · 工具回执、手改保护与撤销、排除/恢复、跨重启固定与取消、中断后仅生成草稿")
  await p.getByTitle("新建隔离任务").click()
  await click("创建隔离会话")
  await p.locator(".greeting").waitFor()
  const isolated=await current()
  assert.notEqual(isolated.id,id)
  assert.equal(await readFile(join(isolated.root,"index.txt"),"utf8"),"original")
  await writeFile(join(isolated.root,"new.txt"),"new")
  await p.getByTitle("审阅隔离工作区").click()
  await p.locator(".review-sheet pre.patch").waitFor()
  if (process.env.POMELO_CAPTURE) await p.screenshot({path:"out/delivery-merge.png",scale:"css"})
  await click("合入原项目")
  await p.locator(".review-sheet").waitFor({state:"hidden"})
  assert.equal(await readFile(join(root,"new.txt"),"utf8"),"new")
  assert.equal(await readFile(file,"utf8"),"user edits")
  await p.getByTitle("审阅隔离工作区").click()
  await click("归档并返回原项目")
  await p.getByTitle("新建隔离任务").click()
  await click("恢复")
  await p.getByTitle("审阅隔离工作区").waitFor()
  assert.equal((await current()).id,isolated.id)
  // 让两次真实工具调用同时等待审批，分别放行，确保没有共用文件或审批令牌。
  await submit("job-a")
  await exact("允许一次").waitFor()
  await send({type:"select",id})
  await p.getByTitle("新建隔离任务").click()
  await click("创建隔离会话")
  await p.locator(".greeting").waitFor()
  const second=await current()
  await submit("job-b")
  await exact("允许一次").waitFor()
  await click("允许一次")
  await p.locator(".submit").waitFor()
  await send({type:"select",id:isolated.id})
  await click("允许一次")
  await p.locator(".submit").waitFor()
  assert.equal(await readFile(join(isolated.root,"feature.txt"),"utf8"),"job-a")
  assert.equal(await readFile(join(second.root,"feature.txt"),"utf8"),"job-b")
  await assert.rejects(readFile(join(root,"feature.txt")))
  assert.deepEqual(errors,[])
  console.log("PASS · 隔离工作区基线、补丁合入、归档与恢复、并行审批与同路径写入")
} catch(error) {
  console.error(errors)
  if(p) console.error((await p.locator("body").innerText()).slice(-900))
  throw error
} finally {
  await app?.close()
  server.close()
  await rm(temp,{recursive:true,force:true})
}
