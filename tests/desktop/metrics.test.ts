import { afterEach, expect, test } from "bun:test"
import { DatabaseSync } from "node:sqlite"
import { LogStore, RunLog } from "../../desktop/agent/logs"
import { metrics, type Query } from "../../desktop/agent/metrics"
import { command, type LogItem } from "../../desktop/protocol"
import { breakdown } from "../../desktop/ui/metrics/phases"
import { tokens, cost } from "../../desktop/ui/metrics/format"
import { TaskMeter } from "../../src/runtime/budget/meter"
import { schedule } from "../../src/runtime/scheduler"
import { z } from "zod"

const now = new Date(2026,11,26,12).getTime()
const chats = new Map([["a",{root:"/a/src"}],["b",{root:"/b/src"}],["c",{root:"/a/src"}]])
const dbs: DatabaseSync[] = []
afterEach(()=>{ for (const db of dbs.splice(0)) db.close() })
function fixture() {
  const db = new DatabaseSync(":memory:")
  dbs.push(db)
  const store = new LogStore(db,()=>{})
  const write = (chat: string, run: string, kind: LogItem["kind"], props: Partial<LogItem> = {}) => {
    const item: LogItem = { id:0, run, kind, label:kind, step:1, note:"P · M", started:now, state:"success", duration:10, ...props }
    store.save(chat,item,"")
    return item
  }
  const read = (q: Partial<Query> = {}) => metrics(db,chats,{type:"metrics",days:0,page:0,...q},now)
  return { db, store, write, read }
}

test("filters intersect on historical task dimensions, time windows keep whole runs, and pagination never changes totals",()=>{
  const {write,read,store} = fixture()
  write("a","first","task",{started:now-1000})
  write("a","first","http",{tokens:100,started:now+4000})
  write("b","second","task",{provider:"Q",model:"M",version:"0.6.0",state:"error"})
  write("b","second","http",{tokens:50})
  write("c","third","task",{model:"N",started:now-86400000})
  expect(read().count).toBe(3)
  expect(read({days:1}).count).toBe(2)
  expect(read({root:"/a/src",provider:"P",model:"M",range:{from:now-1000,to:now}}).totals.total).toBe(100)
  expect(read({state:"error",version:"0.6.0"}).runs.map(t=>t.run)).toEqual(["second"])
  expect(read({root:"/b/src",provider:"P"}).count).toBe(0)
  store.remove("a")
  expect(read().totals.total).toBe(50)
  for (let i=0;i<25;i++) write("b","row"+i,"task")
  expect(read({page:1})).toMatchObject({count:27,totals:{total:50}})
  expect(read({page:1}).runs).toHaveLength(2)
})

test("only effective final checks count, separate from delivery and review",()=>{
  const {write,read} = fixture()
  for (const run of ["plain","fixed","blocked","refused","stale","failed","running"]) {
    write("a",run,"task",{checkConfigured:run!=="plain",state:run==="running"?"active":
      ["refused","failed","blocked"].includes(run)?"error":"success"})
  }
  write("a","plain","tool",{label:"shell"})
  write("a","plain","http",{review:true})
  write("a","fixed","check",{state:"error"})
  write("a","fixed","retry",{retrySource:"check"})
  write("a","fixed","check")
  write("a","blocked","check")
  write("a","refused","approval",{checkApproval:true,state:"error"})
  write("a","stale","check")
  write("a","stale","steer")
  write("a","failed","check",{state:"error"})
  write("a","running","check")
  const result = read()
  expect(result).toMatchObject({count:7, checked:3, passed:2, completedAndPassed:1, firstPassed:1, retries:1, steers:1})
  expect(result.runs.find(r=>r.run==="refused")?.check).toBe("已拒绝")
  expect(result.runs.find(r=>r.run==="plain")?.check).toBe("未配置")
  expect(result.ranking).toHaveLength(1)
})

test("single settlement, known zero, missing dimensions, partial prices and estimates stay distinct",async()=>{
  const {write,read} = fixture()
  const meter = new TaskMeter({}, {input:2,output:4,cacheRead:1})
  const usage = meter.record({usage:{prompt_tokens:100,completion_tokens:50,prompt_tokens_details:{cached_tokens:75},
    completion_tokens_details:{reasoning_tokens:10}}})
  expect(usage).toMatchObject({input:25,cacheRead:75,reasoning:10,source:"derived",costUSD:0.000325})
  expect(usage.fields.cacheWrite).toBeFalse()
  const zero = new TaskMeter({}, {input:0,output:0}).record({usage:{input_tokens:0,output_tokens:0,cache_creation_input_tokens:0}})
  expect(zero.costUSD).toBe(0)
  expect(zero.fields.cacheWrite).toBeTrue()
  const unknown = new TaskMeter({})
  await unknown.prepare({message:"test"},AbortSignal.timeout(1000))
  const estimate = unknown.record({answer:"ok"})
  expect(estimate.source).toBe("estimated")
  const onlyTotal = unknown.record({usage:{total_tokens:99}})
  expect(onlyTotal).toMatchObject({source:"reported",total:99,estimated:true})
  write("a","one","task")
  write("a","one","http",{usage,tokens:150})
  write("a","one","http",{usage:estimate})
  write("a","one","http",{state:"error",status:429})
  write("a","one","result",{usage})
  const {totals} = read()
  expect(totals).toMatchObject({requests:3,errors:1,total:150+estimate.total,measured:2,priced:1,cost:0.000325,
    samples:{cacheRead:1,cacheWrite:0,reasoning:1}})
  expect(cost(totals)).toBe("$0.000325+")
  expect(tokens(totals)).toBe("≈"+totals.total+"+")
})

test("legacy totals, percentiles and incomplete logs need no payload decoding",()=>{
  const {db,write,read} = fixture()
  write("a","old","task")
  for (const duration of [10,20,30,40,100]) write("a","old","http",{duration,tokens:212})
  write("a","old","http",{state:"error",duration:300,status:429})
  write("a","old","http",{state:"active",duration:undefined})
  write("a","old","tool",{label:"grep"})
  db.exec("UPDATE logs SET input=x'00ff',output=x'ffff'; INSERT INTO logs(chat,run,kind,meta) VALUES ('a','old','http','{')")
  const dashboard = read()
  expect(dashboard.warning).toBeTruthy()
  expect(dashboard.latencies).toMatchObject({p50:30,p95:100,samples:5})
  expect(dashboard.totals).toMatchObject({total:1060,detailed:0,priced:0})
  expect(dashboard.ranking[0].wait.samples).toBe(0)
  expect(dashboard.peak).toBeUndefined()
  expect(cost(dashboard.totals)).toBe("—")
})

test("parallel tool spans and nested approvals partition elapsed time once",()=>{
  const {write,read} = fixture()
  const task = write("a","run","task",{started:0,duration:300})
  const spans = [
    write("a","run","http",{started:0,duration:80}),
    write("a","run","tool",{label:"read",started:80,duration:100,parallel:1}),
    write("a","run","tool",{label:"read",started:80,duration:60,parallel:2}),
    write("a","run","tool",{label:"edit",started:180,duration:60,parallel:1,queueMs:100}),
    write("a","run","approval",{started:190,duration:40}),
    write("a","run","http",{started:240,duration:50})
  ]
  expect(breakdown(task,spans,now)).toEqual({total:300,values:[40,0,0,130,120,10]})
  expect(read()).toMatchObject({occupied:160,peak:2})
  expect(read().ranking[0].duration.mean).toBe(80)
  expect(read().ranking[1].wait.mean).toBe(100)
})

test("scheduler reports true clipping and excludes cancelled queued calls from execution time",async()=>{
  const {store,read} = fixture()
  const log = new RunLog(store,"a")
  log.start("fixture","P","M","read",5)
  const abort = new AbortController()
  let count = 0
  const tools = new Map([["read",{description:"fixture",input:z.object({}),lane:"read" as const,run:async()=>{
    count++
    if (count===2) { abort.abort(); throw Error("cancel") }
    return "x".repeat(15000)
  }}]])
  const calls = ["a","b","c"].map(id=>({id,type:"function" as const,function:{name:"read",arguments:"{}"}}))
  await schedule(calls,tools,abort.signal,e=>log.record(e),1)
  log.finish("cancelled","fixture")
  expect(count).toBe(2)
  expect(read().ranking[0]).toMatchObject({calls:3,success:1,cancelled:2,captured:2,truncated:1,duration:{samples:2}})
})

test("metrics queries reject invalid ranges, states and extra keys",()=>{
  const base = {type:"metrics",days:7,page:0}
  for (const props of [{page:-1},{state:"other"},{path:"/tmp"},{range:{from:5,to:5}},{range:{from:9,to:1}}]) {
    expect(command.safeParse({...base,...props}).success).toBeFalse()
  }
})

test("跨供应商摘要与复核归属正确，主请求上下文和累计用量互不覆盖",async()=>{
  const {store,read}=fixture()
  const {logEncoder}=await import("../../src/providers/trace")
  const {eventInfo}=await import("../../desktop/ui/metrics/format")
  const sizes:number[]=[]
  const log=new RunLog(store,"a",n=>sizes.push(n))
  const run=log.start("job","main","primary","ask",12)
  const t=new TaskMeter({}, {input:1,output:2})
  const encode=logEncoder(["fixture-only"])
  for(const [i,input] of [123,777,250].entries()){
    log.record({type:"step",number:i+1,review:i===2,summary:i===0?{provider:"notes",model:"compact"}:undefined})
    log.http({type:"request",encode,url:"https://example.org",input:encode({data:"fixture-only"}),
      context:{tools:50,system:20,user:10,history:8,summary:42,results:4,files:[],largest:[]}})
    log.http({type:"response",status:200,ok:true,output:encode({text:"ok"}),requestMs:100+i,headersMs:20+i,
      reportedInput:input,usage:t.record({usage:{prompt_tokens:input,completion_tokens:10,total_tokens:input+10}})})
  }
  log.record({type:"done",answer:"done"})
  log.record({type:"turn_ended",result:{turnId:run,status:"completed",pendingJobs:0,
    steps:{main:1,summary:1,review:1},review:"passed",acceptance:"none"}})
  log.finish("error","stale")
  expect(sizes).toEqual([134,777])
  const report=read()
  expect(report).toMatchObject({count:1,states:{success:1},totals:{total:1180,requests:3,reviews:1},latencies:{samples:3,p50:101,p95:102}})
  expect(report.groups.map(g=>[g.provider,g.model,g.requests,g.total])).toEqual([["main","primary",2,1047],["notes","compact",1,133]])
  expect(read({provider:"main"}).totals.total).toBe(1180)
  const rows=store.read({type:"logs",id:"a",run})
  if(!("items" in rows))throw Error("缺少运行日志")
  const http=rows.items.filter(i=>i.kind==="http")
  expect(http.map(r=>r.compact??false)).toEqual([true,false,false])
  expect(http.map(r=>r.context?.reported)).toEqual([123,777,250])
  expect(eventInfo(http[2])).toContain("复核 · 请求 102 ms · 响应头 22 ms · 260 Token")
  expect(rows.items.filter(i=>i.kind==="result")).toHaveLength(1)
  const detail=store.read({type:"logs",id:"a",entry:http[0].id})
  expect(JSON.stringify(detail)).not.toContain("fixture-only")
})

test("日志收尾关闭未结束的请求与工具，拒绝、取消和审批答复互相独立",()=>{
  const {store,read}=fixture()
  const log=new RunLog(store,"a")
  const id=log.start("检查","p","m","ask",10)
  log.record({type:"step",number:1})
  log.approval({action:"ask",question:"颜色？"},false)("蓝色")
  log.approval({action:"write",target:"a.txt",diff:"example"},false)(false)
  log.approval({action:"web",target:"https://example.com/"},false)()
  log.approval({action:"shell",target:"/a",command:"echo ok",timeout:1000},true)(true)
  log.record({type:"retry",reason:"retry required",source:"review"})
  log.record({type:"notice",text:"pause"})
  log.record({type:"call",callId:"tool1",name:"read_file",args:{path:"large.txt"}})
  log.finish("cancelled","stopped")
  const rows=store.read({type:"logs",id:"a",run:id})
  if(!("items" in rows))throw Error("缺少运行日志")
  expect(rows.items.filter(i=>i.kind==="approval").map(i=>[i.label,i.state])).toEqual([
    ["用户答复","success"],["用户拒绝","error"],["操作审批","cancelled"],["自动允许","success"]
  ])
  expect(rows.items.some(i=>i.state==="active")).toBeFalse()
  expect(rows.items.find(i=>i.kind==="tool")?.state).toBe("cancelled")
  expect(read()).toMatchObject({states:{cancelled:1},retries:1})
  const view=store.read({type:"logs",id:"a",entry:rows.tasks[0].id})
  expect(JSON.stringify(view)).toContain("pause")
  log.start("新任务","p","m","read",10)
  log.record({type:"step",number:1})
  log.http({type:"request",url:"https://example.org",input:"{}",encode:JSON.stringify})
  log.finish("interrupted","interrupted")
  expect(read()).toMatchObject({count:2,states:{cancelled:1,interrupted:1},totals:{requests:1,measured:0}})
})

test("观测中心分辨零、缺失、极小费用、耗时和被裁剪的并行工具",async()=>{
  const {ms,number,pct,time,stamp,usd,eventInfo}=await import("../../desktop/ui/metrics/format")
  expect([number(),number(0),pct(1,0),pct(1,3)]).toEqual(["—","0","—","33.3%"])
  expect([ms(),time(-3),time(999),time(1000),time(125000)]).toEqual(["—","0 ms","999 ms","1.0 s","2分5秒"])
  expect([usd(),usd(0),usd(1e-8),usd(0.000002),usd(1.5)]).toEqual(["—","$0.0000","<$0.000001","$0.000002","$1.5000"])
  expect(stamp(now)).toMatch(/12:00/)
  const {write}=fixture()
  const tool=write("a","r","tool",{lane:"read",position:2,queueMs:0,parallel:3,executed:false,rawChars:2000,
    sentChars:600,truncated:true,refused:true,captureClipped:true,outputClipped:true})
  const info=eventInfo(tool)
  for(const field of ["批内第 2 项","read","未启动","排队 0 ms","启动时并发 3","2,000 → 600","采集截短","回填截短","拒绝或禁用"])expect(info).toContain(field)
  expect(eventInfo(write("a","r","http",{tokens:0}))).toBe("0 Token")
  expect(eventInfo(write("a","r","task"))).toBe("")
})

test("实战评价仅绑定已结束的指定任务，诊断按任务重置，导出不含日志正文",()=>{
  const {db,store,read} = fixture()
  const log = new RunLog(store,"a")
  const run = log.start("private prompt","private provider","private model","read",32)
  const rating = {type:"rateRun",id:"a",run,verdict:"需要返工"} as const
  expect(()=>store.rate(rating)).toThrow()
  log.record({type:"recovering",attempt:1,status:429,delay:500})
  log.record({type:"prune",result:{count:2,saved:800}})
  log.record({type:"call",callId:"t",name:"private tool",args:{command:"private command"}})
  log.record({type:"tool",callId:"t",name:"private tool",ok:false,output:"private data",truncated:true})
  log.finish("error","private error")
  expect(()=>store.rate({...rating,id:"b"})).toThrow()
  store.rate(rating)
  log.start("private next","private provider","private model","read",32)
  log.finish("success","private response")
  const next = new LogStore(db,()=>{})
  const list = next.read({type:"logs",id:"a",run})
  expect(list).toMatchObject({tasks:[{diagnostics:{recoveries:0}},{verdict:"需要返工"}]})
  const {report} = read({exportReport:true})
  expect(report?.find(v=>Object.hasOwn(v,"trace") && "trace" in v && v.trace===run)).toMatchObject({
    verdict:"需要返工", diagnostics:{recoveries:1,backoffMs:500,folded:2,savedTokens:800},
    tools:{calls:1,failures:1,clipped:1}
  })
  expect(JSON.stringify(report)).not.toContain("private")
  expect(read().report).toBeUndefined()
})

test("实战导出遵循项目筛选，包含分页外的任务，旧版诊断缺失保留未知",()=>{
  const {write,read} = fixture()
  for(let i=0;i<31;i++) write("a","task"+i,"task")
  write("b","other","task")
  const result = read({page:1,root:"/a/src",exportReport:true})
  expect(result.runs).toHaveLength(6)
  expect(result.report).toHaveLength(31)
  expect(JSON.stringify(result.report)).not.toContain("/a/src")
  expect(JSON.stringify(result.report)).not.toContain("diagnostics")
})
