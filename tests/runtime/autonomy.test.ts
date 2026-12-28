import { test, expect } from "bun:test"
import { z } from "zod"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Session, workspace, type Event } from "../../src"
import { chatModel, type Reply, type Tool } from "../../src/providers/model"
import { ApprovalDenied } from "../../src/tools/shared"
import { TaskGoal } from "../../src/runtime/goals"

const answer = (content:string):Reply => ({role:"assistant",content})
const call = (name:string,args:object={}):Reply => ({role:"assistant",content:null,tool_calls:[
  {id:"1",type:"function",function:{name,arguments:JSON.stringify(args)}}
]})
const toolsFor = (name:string,run:()=>Promise<string>) =>
  new Map([[name,{description:name,input:z.object({}),run}]])
const latest = (events:Event[]) => events.filter(e=>e.type==="task_checkpoint").at(-1)!.checkpoint

test("多目标只作为任务索引，忽略代码块，回答后直接交付",async()=>{
  const goals=new TaskGoal("- 修复\n- 验证\n~~~\n- 示例\n~~~")
  expect(goals.snapshot()).toEqual([{text:"修复"},{text:"验证"}])
  const events:Event[]=[]
  let count=0
  const session=new Session({tools:new Map(),emit:e=>events.push(e),model:async()=>{
    expect(++count).toBe(1)
    return answer("ok")
  }},"sys")
  await session.submit("1. 检查源码\n2. 给出方案")
  expect(latest(events).goals).toHaveLength(2)
  expect(events.filter(e=>e.type==="done")).toEqual([{type:"done",answer:"ok"}])
})

test("相同结果触发一次重判，始终无进展时停止，不能污染用户目标",async()=>{
  const events:Event[] = []
  let hints = 0
  const session = new Session({tools:toolsFor("read_file",async()=>"same"),emit:e=>events.push(e),
    model:async messages=>{
      if (messages.at(-1)?.content?.includes("Change approach")) hints++
      expect(messages.filter(m=>m.role==="user")).toHaveLength(1)
      return call("read_file")
    }},"system")
  await expect(session.submit("read")).rejects.toThrow("无进展")
  expect(hints).toBe(1)
  expect(latest(events).replans).toBe(1)
  expect(latest(events).steps.main).toBe(5)
})

test("相同拒绝只执行一次，连续失败至多三次，跳过仍产生配对回执",async()=>{
  for (const denied of [true,false]) {
    const events:Event[] = []
    let count = 0
    const session = new Session({tools:toolsFor("write_file",async()=>{
      count++
      throw denied ? new ApprovalDenied("no") : Error("bad")
    }),emit:e=>events.push(e),model:async messages=>{
      expect(messages.filter(m=>m.role==="tool").length).toBe(messages.filter(m=>m.role==="assistant").length)
      return call("write_file",messages.length%4===1 ? {path:"a",data:"b"} : {data:"b",path:"a"})
    }},"system")
    await expect(session.submit("write")).rejects.toThrow("无进展")
    expect(count).toBe(denied?1:3)
    expect(events.some(e=>e.type==="tool" && e.skipped)).toBe(true)
  }
})

test("长任务越过 32、80 和 128 次请求，仍可调用工具且不询问追加步数",async()=>{
  let n = 0
  const approved:number[] = []
  const events:Event[] = []
  const session = new Session({tools:toolsFor("read_file",async()=>"same"),
    extend:async()=>{approved.push(n);return true}, emit:e=>events.push(e),
    model:async(_,__,___,meter)=>{
      n++
      expect(meter?.noTools).toBe(false)
      return n===150 ? answer("ok") : call("read_file",{offset:n})
    }},"system")
  await session.submit("read")
  expect(n).toBe(150)
  expect(approved).toEqual([])
  expect(latest(events)).toMatchObject({steps:{main:150,summary:0},replans:0,tools:149})
  expect(latest(events).milestones).toHaveLength(8)
})

const failure = (status:number,code?:string,delay="0") => Response.json({error:{code}}, {status,headers:{"retry-after":delay}})
const response = (message:Reply) => Response.json({choices:[{finish_reason:message.tool_calls?"tool_calls":"stop",message}]})

test("HTTP 暂时拒绝只重发模型请求，已执行的文件工具只调用一次",async()=>{
  let requests=0,writes=0
  const events:Event[]=[]
  const tools=toolsFor("write_file",async()=>{writes++;return "written"})
  const model=chatModel("https://example.org","demo","",tools,async()=>{
    switch (++requests) {
      case 1:return response(call("write_file",{path:"a"}))
      case 2:return failure(429,"rate_limit_exceeded")
      case 3:return failure(503)
      default:return response(answer("ok"))
    }
  })
  await new Session({tools,model,retryTransient:true,emit:e=>events.push(e)},"system").submit("write")
  expect(requests).toBe(4)
  expect(writes).toBe(1)
  expect(latest(events)).toMatchObject({retries:2,steps:{main:4}})
})

test("关闭重试、重试次数耗尽、额度和未知结果都按边界退出",async()=>{
  for (const [make,retryTransient,expected] of [
    [()=>failure(429),false,1],[()=>failure(503),true,3],[()=>failure(502),true,3],
    [()=>failure(429,"insufficient_quota"),true,1],[()=>failure(429,"free_token_daily_limit_reached"),true,1],
    [()=>failure(401),true,1],[()=>failure(503,undefined,"60"),true,1],
    [()=>{throw Error("disconnect")},true,1],[()=>new Response("malformed"),true,1],
    [()=>new Response("data: {", {headers:{"content-type":"text/event-stream"}}),true,1]
  ] as const) {
    let n=0
    const model=chatModel("https://example.org","demo","",new Map(),async()=>{n++;return make()})
    await expect(new Session({model,tools:new Map(),retryTransient},"sys").submit("hi")).rejects.toThrow()
    expect(n).toBe(expected)
  }
})

test("取消能立即结束退避，不再发送下一次请求",async()=>{
  let n=0
  const model=chatModel("https://example.org","demo","",new Map(),async()=>{n++;return failure(503,undefined,"25")})
  const session=new Session({model,tools:new Map(),retryTransient:true,emit:e=>{
    if (e.type==="recovering") session.cancel()
  }},"sys")
  await expect(session.submit("hi")).rejects.toThrow()
  expect(n).toBe(1)
})

test("实际命令连续失败后换方案，改完文件允许再次运行同一命令",async()=>{
  const dir = await mkdtemp(join(tmpdir(),"pomelo-progress-"))
  try {
    const events:Event[]=[]
    const tools=await workspace(dir,{write:true,shell:true})
    await writeFile(join(dir,"answer.txt"),"bad")
    const check=call("shell",{command:"grep -qx good answer.txt"})
    const replies=[check,check,check,call("read_file",{path:"answer.txt"}),
      call("edit_file",{path:"answer.txt",old_string:"bad",new_string:"good"}),check,answer("fixed")]
    await new Session({tools,emit:e=>events.push(e),model:async()=>replies.shift()!},"sys").submit("fix")
    expect(await readFile(join(dir,"answer.txt"),"utf8")).toBe("good")
    expect(events.flatMap(e=>e.type==="tool" && e.name==="shell" ? [e.ok] : [])).toEqual([false,false,false,true])
    expect(latest(events).replans).toBe(1)
    expect(events.at(-2)).toEqual({type:"done",answer:"fixed"})
  } finally { await rm(dir,{recursive:true,force:true}) }
})

test("读取同一文件的新版本和轮询后台进程不会被当作重复探索", async()=>{
  const events:Event[]=[]
  let n=0
  const tools=new Map<string,Tool>()
  tools.set("read_file",{description:"read",input:z.object({}),run:async(_,__,___,read)=>{
    read?.("version "+n)
    return "same"
  }})
  tools.set("process_output",{description:"poll",input:z.object({}),run:async()=>"waiting"})
  const session=new Session({tools,emit:e=>events.push(e),model:async()=>{
    ++n
    return n<=7 ? call("read_file") : n<15 ? call("process_output") : answer("ok")
  }},"sys")
  await session.submit("read")
  expect(latest(events).replans).toBe(0)
})
