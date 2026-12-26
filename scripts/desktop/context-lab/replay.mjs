// 仅验证应用行为。回放的回答和统计不参与真实接口的成功率、用量、时延。
import { strict as assert } from "node:assert"
import { createServer } from "node:http"
import { mkdir,readFile,writeFile,appendFile } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { isolated,session } from "./driver.mjs"
import { recallCases,data } from "./recall.mjs"
import { plannedCalls,replaySample } from "./replay-tools.mjs"

const [batch,filter=".",mode="stream",permission]=process.argv.slice(2)
const pattern=new RegExp(filter)
if(!batch||!/^[a-zA-Z0-9_-]+$/.test(batch)||!["stream","json"].includes(mode)||
    (permission&&permission!=="--public-web"))throw Error("回放需要批次名、可选用例正则、传输模式 stream 或 json、可选 --public-web")
const source=JSON.parse(await readFile("out/context-lab/results.json","utf8"))
const folder="out/context-replay",dest=folder+"/"+batch+".jsonl"
await mkdir(folder,{recursive:true})
await writeFile(dest,"",{mode:0o600,flag:"wx"})

const baseline=new Map()
const suites=["legacy","recall","flow","boundary","budget","lifecycle","long","quality","dialog","tools","work","operations"]
const groups=[]
for(const suite of suites) {
  const group=suite==="recall"?{cases:recallCases}:await import("./"+suite+".mjs")
  const cases=group.cases(1).filter(c=>pattern.test(suite+"/"+c.name)&&(permission||c.name!=="public-web-fetch"))
  if(!cases.length)continue
  for(const c of cases){
    const sample=replaySample(source,suite,c.name,group.options)
    if(!sample)throw Error("缺少与当前设置匹配的首轮回放材料 "+suite+"/"+c.name)
    baseline.set(suite+"/"+c.name,sample)
  }
  // 同组的最新通过样本可能来自不同模型。应按模型隔离临时应用，否则窗口
  // 计算、摘要输出上限和主请求中的 model 都可能错误地沿用该组第一条。
  for(const [model,items] of Map.groupBy(cases,c=>baseline.get(suite+"/"+c.name).environment.model))
    groups.push({suite,options:group.options,cases:items,model})
}
if(!groups.length)throw Error("未选择可回放的用例")

function response(res,body,text,calls,usage){
  const tokens=usage??{input:200,read:0,output:40,total:240}
  const stats={prompt_tokens:tokens.input+tokens.read+(tokens.write??0),completion_tokens:tokens.output,total_tokens:tokens.total,
    prompt_tokens_details:{cached_tokens:tokens.read},completion_tokens_details:{reasoning_tokens:tokens.reasoning??0}}
  const items=calls?.map((fn,i)=>({id:"call-"+body.messages.length+"-"+i,type:"function",function:fn}))
  const finish_reason=calls?"tool_calls":"stop"
  if(!body.stream){
    res.writeHead(200,{"Content-Type":"application/json"})
    return res.end(JSON.stringify({choices:[{message:{role:"assistant",content:calls?null:text,tool_calls:items},finish_reason}],usage:stats}))
  }
  res.writeHead(200,{"Content-Type":"text/event-stream; charset=utf-8"})
  const event=(delta,reason)=>res.write("data: "+JSON.stringify({choices:[{index:0,delta,finish_reason:reason}]})+"\r\n\r\n")
  if(items) {
    // 首段按逆序抵达，第二段正序补完，实际执行顺序仍由 index 决定。
    event({role:"assistant",tool_calls:items.map((t,index)=>({...t,index,function:{name:t.function.name,arguments:t.function.arguments.slice(0,1)}})).reverse()})
    event({tool_calls:items.map((t,index)=>({index,function:{arguments:t.function.arguments.slice(1)}}))})
  } else {
    const chars=Array.from(text)
    event({role:"assistant",content:chars.slice(0,3).join("")})
    event({content:chars.slice(3).join("")})
  }
  event({},finish_reason)
  res.end("data: "+JSON.stringify({choices:[],usage:stats})+"\n\ndata: [DONE]\n\n")
}
const empty={goal:"中间段",constraints:[],decisions:[],files:[],verification:[],next:[],progress:[],risks:[]}
let current
async function serve(req,res) {
  assert.equal(req.url,"/chat/completions")
  assert.equal(req.method,"POST")
  assert.ok(!req.headers.authorization&&!req.headers.cookie)
  let raw=""
  for await (const block of req.setEncoding("utf8")) raw+=block
  const body=JSON.parse(raw)
  const state=current
  const {record}=state
  assert.equal(!!body.stream,mode==="stream")
  assert.equal(body.model,record.environment.model)
  const peer=record.name==="two-active-chats"
  const thread=peer?(raw.includes("threadB-")||raw.includes(data(86).project)?"peer-B":record.name):record.name
  const step=state.threads.get(thread)
  if(!step?.action)throw Error("没有对应的历史操作")
  const {action,turn}=step
  const summary=body.messages[0].content.startsWith("Write a Pomelo context checkpoint")
  const type=summary?"summary":"main"
  const index=step[type]++
  const sequence=action.requests.filter(r=>r.kind===type)
  const request=sequence[Math.min(index,sequence.length-1)]
  if(!request)throw Error("用例出现未记录的请求类型 "+type)
  if(request.state==="cancelled"){
    // 等应用取消连接，不伪造一次成功完成。
    res.writeHead(200,{"Content-Type":body.stream?"text/event-stream":"application/json"})
    res.write(body.stream?": pending\n\n":" ")
    res.setTimeout(5000,()=>res.destroy())
    return
  }
  if(summary){
    assert.ok(!body.tools?.length)
    const pause=["manual-busy-guard","auto-steer","live-two-corrections"].includes(record.name)
    if(pause||peer)await delay(peer&&thread===record.name?380:180)
    // 日志只保存落盘后的摘要。多段使用相同的固定摘要，中断前没有成品时用最小中间摘要。
    const points=action.checkpoints.slice().reverse()
    const point=points[Math.min(index,points.length-1)]
    const note={...(point?.summary??empty)}
    delete note.identifiers
    return response(res,body,JSON.stringify(note),null,request.tokens)
  }
  const calls=plannedCalls(record.name,turn,index,body.messages)
  if(!calls&&!action.answer)throw Error("没有可用的最终回答")
  response(res,body,action.answer,calls,request.tokens)
}
const server=createServer((req,res)=>serve(req,res).catch(e=>{
  current?.errors.push(e.message.slice(0,140))
  res.writeHead(500)
  res.end("{}")
}))
let total=0,failed=0
try{
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
  for(const {suite,options,cases,model} of groups){
    const replay={port:server.address().port,model,
      beforeTask(thread,type){
        const state=current
        const key=thread+"/"+type
        const turn=state.count.get(key)??0
        state.count.set(key,turn+1)
        const action=state.record.actions.filter(a=>(a.thread??state.record.name)===thread&&a.type===type)[turn]
        state.threads.set(thread,{action,turn,summary:0,main:0})
      }}
    const opts={...options,replay,stream:mode==="stream"}
    await isolated(cases.flatMap(c=>[c,...c.peers??[]]),opts,async d=>{
      for(const c of cases){
        const record=baseline.get(suite+"/"+c.name)
        current={record,errors:[],count:new Map(),threads:new Map()}
        const report={suite,name:c.name,actions:[],checks:[],environment:d.env}
        const s=session(d,c,report)
        try{
          await s.select()
          await c.run(s)
        }catch(e){current.errors.push(String(e.message).split("\n")[0].slice(0,140))}
        const checks=report.checks.filter(c=>c.category!=="fact"&&c.category!=="format")
        const issues=[...current.errors,...report.checks.filter(c=>!c.ok).map(c=>c.name)]
        if(!checks.length)issues.push("没有流程断言")
        const result={suite,name:c.name,source:record.batch,model,mode,artifact:d.env.artifact,checks:checks.length,
          issues,requests:report.actions.flatMap(a=>a.requests).length,tools:report.actions.flatMap(a=>a.tools).map(t=>[t.name,t.state])}
        await appendFile(dest,JSON.stringify(result)+"\n")
        console.log(issues.length?"FAIL":"PASS",suite,c.name,checks.length,...issues.slice(0,5))
        total++
        if(issues.length)failed++
      }
    })
  }
}finally{
  server.closeAllConnections()
  server.close()
}
console.log("本机回放",mode,total,"个场景，未通过",failed,"结果",dest)
if(failed)process.exitCode=1
