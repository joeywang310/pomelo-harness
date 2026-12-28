// 真正的交互终端测试。只有模型使用本地固定应答，Shell、进程组、审批、输入与退出都走 CLI。
import { strict as assert } from "node:assert"
import { mkdtemp,writeFile,readFile,rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join,resolve } from "node:path"
import { stripVTControlCharacters } from "node:util"
import { setTimeout as pause } from "node:timers/promises"
import { spawn } from "node-pty"

const root=await mkdtemp(join(tmpdir(),"pomelo-cli-tty-"))
const calls=[]
const notes={goal:"保存标记",constraints:[],decisions:[],progress:["代号 CEDAR-089"],files:[],verification:[],next:[],risks:[]}
const cases={
  plan:[["update_plan",{steps:[{text:"检查入口",status:"completed"}]}]],
  ask:[["ask_user",{question:"选择哪个编号？"}]],
  allow:[["write_file",{path:"ok.txt",content:"approved"}]],
  refuse:[["write_file",{path:"no.txt",content:"never"}]],
  quitask:[["write_file",{path:"cancelled.txt",content:"never"}]],
  search:[["web_search",{query:"public demo"}]],
  job:[["shell",{command:"printf STARTED && cat",background:true,yield_ms:50}]],
  big:[["read_file",{path:"big.txt"}]],
  small:[["read_file",{path:"small.txt"}]],
  batch:[["read_file",{path:"big.txt"}],["read_file",{path:"small.txt"}]]
}
let gate
const server=createServer(async(req,res)=>{
  let raw=""
  for await(const part of req.setEncoding("utf8"))raw+=part
  const {messages,tools}=JSON.parse(raw)
  const last=messages.at(-1)
  const summary=messages[0].content.startsWith("Write a Pomelo context checkpoint")
  const question=messages.findLast(m=>m.role==="user"&&!m.content.startsWith("[Runtime]")).content
  calls.push({messages,tools,question,summary})
  function send(content,items=[]){
    const tool_calls=items.map(([name,args],i)=>({type:"function",id:"task"+calls.length+"-"+i,
      function:{name,arguments:JSON.stringify(args)}}))
    const message=items.length?{role:"assistant",content:null,tool_calls}:{role:"assistant",content}
    res.writeHead(200,{"content-type":"application/json"})
    res.end(JSON.stringify({choices:[{message,finish_reason:items.length?"tool_calls":"stop"}],
      usage:{prompt_tokens:90,completion_tokens:10,total_tokens:100}}))
  }
  if(summary||question==="hold"){
    const release=()=>send(summary?JSON.stringify(notes):"DISCARD_THIS")
    gate=release
    res.on("close",()=>{if(gate===release)gate=undefined})
    return
  }
  if(last.role==="user"&&last.content===question&&Object.hasOwn(cases,question))return send(null,cases[question])
  return send("DONE("+question+")")
})
let child,closed,log="",pos=0
function line(s){child.write(s+"\r")}
async function until(predicate,label){
  for(let i=0;i<600;i++){
    if(predicate())return
    await pause(10)
  }
  throw Error("等待超时 "+label+"\n"+log.slice(-750))
}
async function wait(text){
  await until(()=>log.includes(text,pos),text)
  const end=log.indexOf(text,pos)+text.length
  const result=log.slice(pos,end)
  pos=end
  return result
}
async function command(input,match){
  line(input)
  return await wait(match)
}
async function start(args=[]){
  log="";pos=0
  child=spawn(resolve("node_modules/.bin/bun"),[resolve("src/cli.ts"),"--cwd",root,...args],{
    cwd:root,name:"xterm-256color",cols:240,rows:60,
    env:{PATH:process.env.PATH,HOME:root,TERM:"xterm-256color",LANG:"en_US.UTF-8",NO_COLOR:"1",
      POMELO_PROVIDER:"openai",OPENAI_MODEL:"tty-test",OPENAI_API_KEY:"local-only",TAVILY_API_KEY:"local-only",
      OPENAI_BASE_URL:"http://127.0.0.1:"+server.address().port}
  })
  closed=undefined
  child.onData(s=>{log+=stripVTControlCharacters(s).replaceAll("\r","")})
  child.onExit(event=>{closed=event})
  await wait("/exit 退出")
}
async function stop(bytes="/exit\r"){
  child.write(bytes)
  await until(()=>closed,"CLI 退出")
  assert.equal(closed.exitCode,0)
  child=undefined
}
const absent=async path=>await assert.rejects(readFile(join(root,path)),{code:"ENOENT"})
try{
  await writeFile(join(root,"big.txt"),"archive 0123456789 ABC\n".repeat(170))
  await writeFile(join(root,"small.txt"),"123")
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
  await start()
  await command("/help","/steer <补充指令>")
  const list=await command("/tools","Ask the user")
  for (const name of ["list_dir","glob","grep","read_file","write_file","edit_file","apply_patch","shell",
    "process_list","process_output","process_stop","write_stdin","git_status","git_diff","web_fetch","web_search",
    "project_info","review_context","read_tool_output","update_plan","ask_user"]) assert.ok(list.includes(name+" ·"),name)
  await command("/context","自动压缩阈值")
  await command("/steer idle","当前没有任务")
  await command("/plan","暂无计划")
  await command("plan","DONE(plan)")
  await command("/plan","[x] 检查入口")
  await command("ask","模型提问 · 选择哪个编号？")
  await command("PLUM-459","DONE(ask)")
  assert.equal(JSON.parse(calls.at(-1).messages.at(-1).content).output,"PLUM-459")
  await command("allow","仅允许本次操作？")
  await command("yes","DONE(allow)")
  assert.equal(await readFile(join(root,"ok.txt"),"utf8"),"approved")
  await command("refuse","仅允许本次操作？")
  await command("","DONE(refuse)")
  await absent("no.txt")
  await command("search","结果将发送给模型")
  await command("n","DONE(search)")
  assert.equal(JSON.parse(calls.at(-1).messages.at(-1).content).ok,false)
  await command("quitask","仅允许本次操作？")
  await command("/cancel","队列已清空")
  await absent("cancelled.txt")
  await command("/absolute/example","DONE(/absolute/example)")
  console.log("PASS · 21 个工具可见、计划、审批、拒绝、提问、取消与绝对路径")
  await command("job","仅允许本次操作？")
  await command("y","DONE(job)")
  const jobs=await command("/processes",'"status":"running"')
  const id=jobs.match(/"process_id":"([a-f0-9-]{36})"/)?.[1]
  assert.ok(id,jobs)
  await command("/stop "+id,'"status":"stopped"')
  await command("/processes",'"status":"stopped"')
  await command("/clear","已清空会话")
  await command("/processes","[]")
  await command("/plan","暂无计划")
  await command("big","DONE(big)")
  assert.equal(calls.at(-2).messages.length,2)
  await command("small","DONE(small)")
  await command("/prune","清理 1 项")
  await command("/prune","清理 0 项")
  line("/compact 保留编号")
  await until(()=>gate,"启动压缩")
  assert.ok(calls.at(-1).summary&&!calls.at(-1).tools)
  assert.ok(calls.at(-1).messages.at(-1).content.includes("保留编号"))
  await command("/steer no","正在手动压缩")
  const blocked = await command("no-queue","正在手动压缩")
  assert.doesNotMatch(blocked,/已排队|队列已清空/)
  await command("/compact","请等待当前任务结束")
  await command("/prune","请等待当前任务结束")
  gate()
  await wait("已压缩上下文")
  await command("after","DONE(after)")
  assert.ok(calls.every(c=>c.question!=="no-queue"))
  assert.ok(calls.at(-1).messages.some(m=>m.content?.startsWith("[Pomelo context]")&&m.content.includes("CEDAR-089")))
  await command("/clear","已清空会话")
  await command("/compact","可压缩的历史较短")
  console.log("PASS · 后台进程管理、清空、清理、压缩与恢复")
  line("hold")
  await until(()=>gate,"等待插话")
  await command("/clear","请先 /cancel")
  line("/steer revised")
  await command("queued","已排队")
  gate()
  const first=await wait("DONE(revised)")
  assert.ok(!first.includes("DISCARD_THIS"))
  await wait("DONE(queued)")
  assert.ok(calls.at(-1).messages.some(m=>m.content==="revised"))
  line("hold")
  await until(()=>gate,"等待中断")
  await command("never-run","已排队")
  child.write("\u0003")
  await wait("队列已暂停")
  await command("/queue","1. never-run")
  await command("/clear-queue","已清空队列")
  await command("recovered","DONE(recovered)")
  await command("quitask","仅允许本次操作？")
  await command("/replan not-now","DONE(not-now)")
  await absent("cancelled.txt")
  line("hold")
  await until(()=>gate,"暂停并恢复")
  await command("later","已排队")
  await command("/cancel","队列已暂停")
  await command("/resume","DONE(later)")
  assert.equal(calls.filter(c=>c.question==="later").length,1)
  assert.ok(calls.every(c=>c.question!=="never-run"))
  await stop()
  console.log("PASS · 任务排队、插话、暂停重判、Ctrl+C、清空队列和恢复运行")
  await start(["--max-tools","1"])
  await command("batch","追加本次预算")
  await command("n","队列已清空")
  assert.equal(calls.at(-1).question,"batch")
  await command("batch","追加本次预算")
  await command("y","DONE(batch)")
  assert.ok(calls.at(-1).messages.at(-1).content.includes("预算即将用完"))
  assert.ok(calls.at(-1).messages.slice(-3,-1).every(m=>m.role==="tool"&&JSON.parse(m.content).ok))
  await stop()
  await start(["--read-only"])
  await command("/processes","此模式没有后台进程")
  await command("normal","DONE(normal)")
  assert.ok(calls.at(-1).tools.every(t=>!["shell","write_file","web_fetch","web_search","ask_user"].includes(t.function.name)))
  await stop("\u0004")
  console.log("PASS · 工具预算拒绝与追加、只读模式、EOF 退出")
} catch(e){
  console.error(log.slice(-930))
  throw e
} finally{
  if(child&&!closed)child.kill()
  server.closeAllConnections()
  server.close()
  await rm(root,{recursive:true,force:true})
}
