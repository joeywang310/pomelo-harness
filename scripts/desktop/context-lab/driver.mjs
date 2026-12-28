// 每次运行独立建库。付费入口只使用显式选择的已保存配置，本机回放使用无认证的独立端口。
import { _electron } from "playwright"
import { envelope,parse } from "./answer.mjs"
import { savedProfile, installFixture } from "../saved-profile.mjs"
import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"

export const serviceBlocked=r=>[401,402,403,429].includes(r.status)

export function turn(question,answer) {
  return [{type:"user",turnId:randomUUID(),text:question},{type:"assistant",text:answer}]
}

export async function isolated(cases, options, use) {
  const {stream,replay}=options
  if(replay&&(options.providerId||!Number.isInteger(replay.port)||replay.port<1||replay.port>65535))
    throw Error("本机回放需要独立端口，不能选择真实供应商")
  const providerId=replay?"local-replay":options.providerId
  const profile=replay?{id:providerId,name:"本机回放",protocol:"openai",auth:"none",models:[replay.model],
    base:"http://127.0.0.1:"+replay.port,preset:false}:await savedProfile(providerId)
  if(profile.protocol!=="openai") throw Error("批量回归需要 OpenAI Chat 兼容配置")
  if (stream!=null) profile.stream=stream
  const model = profile.models[0]
  const tmp = await mkdtemp(join(tmpdir(),"pomelo-context-lab-"))
  const host = join(tmp,"home")
  const executablePath = process.env.POMELO_APP
  let app, page
  async function start() {
    const env={...process.env,POMELO_TEST_HOME:host}
    if(replay) Object.assign(env,{POMELO_PROVIDER:"openai",OPENAI_API_KEY:"",DEEPSEEK_API_KEY:"",TAVILY_API_KEY:""})
    app=await _electron.launch({executablePath,args:executablePath?[]:["."],env})
    page=await app.firstWindow()
    page.setDefaultTimeout(20000)
    await page.locator("#prompt").waitFor()
    await page.evaluate(async()=>{
      window.changes=[]
      window.pomelo.watch(evt=>{
        if(evt.type!=="state") return
        window.view=evt.view
        const c=evt.view.chat
        window.changes.push({id:c?.id,status:c?.status,compressing:c?.compressing,step:c?.step,stream:!!c?.streaming})
      })
      await window.pomelo.send({type:"init"})
    })
    await page.waitForFunction(()=>!!window.view)
    const ready=await page.evaluate(id=>window.view.providers.find(p=>p.id===id)?.ready,providerId)
    if (!ready) throw Error("供应商在隔离应用中不可用，请检查保存配置。")
  }
  try {
    await mkdir(host,{mode:0o700})
    const agent={mode:"read",maxSteps:options.steps??12,review:options.review??false,limits:options.limits}
    if(replay) await writeFile(join(host,"providers.json"),JSON.stringify({profiles:[profile],defaultId:providerId,agent}),{mode:0o600,flag:"wx"})
    else await installFixture(host,profile,agent)
    const db=new DatabaseSync(join(host,"sessions.sqlite"))
    try {
      db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,body TEXT NOT NULL)")
      for (const [i,c] of cases.entries()) {
        c.id=randomUUID()
        const dir=join(tmp,"case-"+i)
        await mkdir(dir)
        for(const [file,body] of Object.entries(c.files??{})) {
          if (!/^[a-zA-Z0-9_./-]+$/.test(file)||file.includes("..")||file.startsWith("/")) throw Error("无效的测试文件名")
          await mkdir(dirname(join(dir,file)),{recursive:true})
          await writeFile(join(dir,file),body)
        }
        c.root=await realpath(dir)
        const chat={id:c.id,root:c.root,title:c.name,providerId,model,mode:c.interactive?"ask":"read",status:"idle",
          updated:cases.length-i,step:0,plan:"",entries:c.entries??[]}
        db.prepare("INSERT INTO threads VALUES(?,?)").run(c.id,JSON.stringify(chat))
        if(c.checkpoint) {
          db.exec("CREATE TABLE IF NOT EXISTS context_checkpoints(seq INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT NOT NULL, "+
            "id TEXT UNIQUE NOT NULL, through_turn TEXT NOT NULL, partial INTEGER NOT NULL, body TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1)")
          const record={id:randomUUID(),reason:"manual",created:Date.now(),duration:500,model:"fixture",partial:false,
            requests:1,tokens:800,estimated:false,before:4500,after:600,kept:1,quotes:[],...c.checkpoint}
          db.prepare("INSERT INTO context_checkpoints(chat,id,through_turn,partial,body) VALUES(?,?,?,?,?)")
            .run(c.id,record.id,record.through,Number(record.partial),JSON.stringify(record))
        }
      }
    } finally { db.close() }
    await start()
    const send=cmd=>page.evaluate(cmd=>window.pomelo.send(cmd),cmd)
    const select=async id=>{
      await send({type:"select",id})
      await page.waitForFunction(id=>window.view.chat?.id===id,id)
    }
    let artifact
    if(executablePath){
      const hash=createHash("sha256")
      const file=await app.evaluate(({app})=>app.getAppPath())
      if(file.endsWith(".asar")){
        for await(const chunk of createReadStream(file))hash.update(chunk)
        artifact=hash.digest("hex").slice(0,12)
      }
    }
    const env={providerId,model,artifact,review:options.review??false,steps:options.steps??12,maxTokens:options.limits?.maxTokens,stream:profile.stream!==false,version:await app.evaluate(({app})=>app.getVersion()),
      packaged:!!executablePath}
    await use({
      send,select,env,replay,get page(){return page},
      async restart(id) {
        await app.close()
        app=undefined
        await start()
        await select(id)
      },
      async configure({window=128000, own=false,...settings}={}) {
        await send({type:"contextWindow",providerId,model,size:window})
        if(own) settings.summary={providerId,model,protocol:profile.protocol,base:profile.base}
        await send({type:"contextSettings",settings})
      }
    })
  } finally {
    await app?.close().catch(()=>{})
    await rm(tmp,{force:true,recursive:true})
  }
}

// 仅提取判定所需的消息与用量，绝不将凭据、请求头或其他个人配置写入报告。
async function readHTTP(d,id,run) {
  const cmds=JSON.parse(await d.send({type:"logs",id,run}))
  const rows=[]
  for(const row of cmds.items.filter(i=>i.kind==="http")) {
    const raw=JSON.parse(await d.send({type:"logs",id,entry:row.id}))
    const input=JSON.parse(raw.input||"{}")
    const response=JSON.parse(raw.output||"{}")
    const body=input.body??{}
    const messages=body.messages??[]
    const tools=body.tools?.length??0
    const text=JSON.stringify(messages)
    const m=row.usage
    const pending=[]
    let paired=true
    for (const message of messages) {
      if (message.role==="tool") {
        if(pending.shift()!==message.tool_call_id) paired=false
      } else {
        if(pending.length) paired=false
        if (message.role==="assistant") pending.push(...(message.tool_calls??[]).map(t=>t.id))
      }
    }
    const ctx=row.context
    const info={estimatedInput:ctx?ctx.system+ctx.user+ctx.history+ctx.results+ctx.tools+(ctx.summary??0):undefined,
      summaryInput:ctx?.summary,reportedInput:ctx?.reported,paired:paired&&pending.length===0,id:row.id,kind:row.compact?"summary":row.review?"review":"main",state:row.state,status:row.status,
      step:row.step,ms:row.requestMs,headersMs:row.headersMs,outputCap:body.max_completion_tokens??body.max_tokens,
      contentType:response.headers?.["content-type"],stream:body.stream??false,model:body.model,
      chars:text.length,tools,reference:messages.some(m=>m.role==="user" && m.content?.startsWith("[Pomelo context] Historical reference")),
      callCount:messages.reduce((sum,m)=>sum+(m.tool_calls?.length??0),0),
      results:messages.filter(m=>m.role==="tool").length,
      tokens:m&&{input:m.input,output:m.output,read:m.cacheRead,write:m.cacheWrite,reasoning:m.reasoning,total:m.total,estimated:m.estimated}}
    // 临时库会在用例结束后删除。仅存终止原因、包装类型与工具调用数，不存推理或原始响应。
    const choice=response.body?.choices?.[0]
    if(row.state==="success"){
      info.finish=choice?.finish_reason
      info.requestedTools=choice?.message?.tool_calls?.length??0
    }
    if (row.compact && row.state==="success") {
      try {
        info.envelope=envelope(choice.message.content)
        const draft=parse(choice.message.content)
        const bad=[]
        if(Array.isArray(draft.next))info.nextTypes=draft.next.map(v=>typeof v!=="string"?"invalid":/^\[?L\d+\]?$/.test(v)?"id":"text")
        const valid=v=>typeof v==="string"&&v.trim().length>0&&v.trim().length<=4000
        if(!valid(draft.goal)) bad.push("goal")
        for(const name of ["constraints","decisions","progress","files","verification","next","risks"]){
          const list=draft[name]
          if(!Array.isArray(list)||list.length>80||!list.every(valid)) bad.push(name+":"+(Array.isArray(list)?"invalid-list":typeof list))
        }
        if(bad.length)info.format=bad.join(",")
      } catch { info.format="invalid-json" }
    }
    rows.push({messages,info,text})
  }
  return {rows,tools:cmds.items.filter(i=>i.kind==="tool").map(i=>({name:i.label,state:i.state,
    parallel:i.parallel,groupParallel:i.groupParallel,truncated:i.truncated,rawTokens:i.rawTokens,sentTokens:i.sentTokens})),
    run:cmds.tasks.find(t=>t.run===run)?.state}
}

export function session(d,fixture,report) {
  const {id}=fixture
  const check=(name,value,details,category="flow")=>{
    report.checks.push({name,category,ok:!!value,...(!value&&details!=null?{details}:{})})
  }
  const state=()=>d.page.evaluate(()=>window.view.chat)
  const checkpoints=async()=>{
    const rows=[]
    let before
    do {
      const page=JSON.parse(await d.send({type:"checkpoints",id,before}))
      rows.push(...page.rows)
      before=page.next
    } while(before)
    return rows
  }
  const cmd=async(type,opts)=>{
    if(type==="cancel"||type==="steer"){
      const chat=await state()
      if(chat.id!==id||!chat.activeTurn)throw Error("没有匹配的测试任务")
      return d.send({type,id,turnId:chat.activeTurn,...opts})
    }
    return d.send({type,id,...opts})
  }
  async function task(type,body,intervene) {
    const before=await checkpoints()
    const entryStart=(await state()).entries.length
    const oldRun=JSON.parse(await cmd("logs")).tasks[0]?.run
    const t=Date.now()
    const seq=await d.page.evaluate(()=>window.changes.length)
    d.replay?.beforeTask(fixture.name,type)
    await cmd(type,body)
    const wait=async test=>d.page.waitForFunction(({seq,id,test})=>{
      const seen=window.changes.slice(seq).filter(c=>c.id===id)
      const chat=window.view.chat
      const started=seen.some(v=>v.status!=="idle")
      if(test==="done")return started&&chat?.id===id&&["waiting","idle"].includes(chat.status)
      if(test==="summary"&&seen.some(v=>v.compressing&&v.step>0))return true
      if(test==="second-segment"&&seen.some(v=>v.compressing&&v.step===2))return true
      if(test==="after-summary"&&seen.some(v=>!v.compressing&&v.step>=2&&v.status==="busy"))return true
      if(test==="busy"&&seen.some(v=>v.status==="busy"))return true
      if(test==="pending"&&chat?.id===id&&chat.pending)return true
      if(started&&chat?.id===id&&chat.status==="idle")throw Error("任务已提前结束，未到达阶段 "+test)
      return false
    },{id,seq,test},{timeout:test==="done"?360000:150000})
    let failure
    try {
      if (intervene) await intervene({wait,cmd,state,driver:d})
      await wait("done")
      while((await state()).pending) {
        const {pending}=await state()
        if (!fixture.onPending) throw Error("测试意外出现审批，取消本次任务")
        await fixture.onPending({pending,cmd,check})
        await d.page.waitForFunction(token=>window.view.chat?.pending?.token!==token,pending.token)
        await wait("done")
      }
    } catch(e) {
      failure=e
      if ((await state()).status!=="idle") {
        await cmd("cancel")
        await d.page.waitForFunction(id=>window.view.chat?.id===id&&window.view.chat.status==="idle",id)
      }
    }
    const now=await state()
    const last=now.entries.at(-1)
    const run=JSON.parse(await cmd("logs")).tasks[0]?.run
    if(!run||run===oldRun) throw failure??Error("任务没有独立日志")
    const {rows,tools,run:status}=await readHTTP(d,id,run)
    const added=(await checkpoints()).filter(q=>!before.some(p=>p.record.id===q.record.id)).map(q=>q.record)
    const answer=type==="send" && last?.type==="assistant"?last.text:""
    const sequence=await d.page.evaluate(seq=>window.changes.slice(seq),seq)
    const meta={type,status,thread:fixture.name,elapsed:Date.now()-t,steps:now.step,notice:now.contextNotice?.text,
      error:last?.type==="error"?last.text:now.contextNotice?.error?now.contextNotice.text:undefined,
      warnings:now.entries.slice(entryStart).filter(e=>e.type==="warning").map(e=>e.text),
      pruned:now.context?.pruned??0,reclaimable:now.context?.reclaimable??0,
      streamed:sequence.some(e=>e.id===id&&e.stream),requests:rows.map(r=>r.info),tools,answer:answer.slice(0,3000),
      checkpoints:added.map(r=>({reason:r.reason,partial:r.partial,before:r.before,after:r.after,kept:r.kept,
        requests:r.requests,ms:r.duration,tokens:r.tokens,skippedNext:r.skippedNext??0,summary:r.summary}))}
    report.actions.push(meta)
    for(const {info} of rows) {
      if(info.kind!=="main") check("辅助请求禁用工具",info.tools===0,info.tools)
      check("协议配对数量及顺序",info.paired&&info.callCount===info.results,[info.callCount,info.results])
      check("目标模型一致",info.model===d.env.model,info.model)
      if(info.state==="success") check("传输模式",info.stream===d.env.stream && info.contentType?.includes(info.stream?"event-stream":"application/json"),info.contentType)
    }
    for(const record of added) check("压缩严格缩短",record.before>record.after,[record.before,record.after])
    if (rows.length&&rows.every(r=>r.info.tokens)&&now.stats) {
      const used=rows.reduce((n,r)=>n+r.info.tokens.total,0)
      check("任务累计包含所有请求且未重复计入推理",now.stats.total===used,[used,now.stats.total],"usage")
    }
    // 一条用例可能包含多次用户输入。保留本次日志后就停止，避免在同一用例继续请求。
    const blocked=rows.find(({info})=>serviceBlocked(info))
    if(blocked) throw Error("模型服务 HTTP "+blocked.info.status+"，中止当前用例")
    if(failure) throw failure
    return {rows,tools,added,answer,meta,now,main:rows.findLast(r=>r.info.kind==="main"),summary:rows.filter(r=>r.info.kind==="summary")}
  }
  return { id,check,cmd,state,checkpoints,report,select:()=>d.select(id),restart:()=>d.restart(id),
    peer:other=>session(d,other,report),
    configure:opts=>d.configure(opts),compact:(focus="",hook)=>task("compact",{focus},hook),
    ask:(text,hook)=>task("send",{text},hook),verify:(text,check)=>task("send",{text,check}) }
}
