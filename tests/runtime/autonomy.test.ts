import { test, expect } from "bun:test"
import { z } from "zod"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Session, workspace, type Event } from "../../src"
import { chatModel, type Reply, type Tool } from "../../src/providers/model"
import { ApprovalDenied } from "../../src/tools/shared"
import { TaskGoal } from "../../src/runtime/goals"
import { profiles } from "../../src/runtime/budget/profiles"

const answer = (content:string):Reply => ({role:"assistant",content})
const call = (name:string,args:object={}):Reply => ({role:"assistant",content:null,tool_calls:[
  {id:"1",type:"function",function:{name,arguments:JSON.stringify(args)}}
]})
const toolsFor = (name:string,run:()=>Promise<string>) =>
  new Map([[name,{description:name,input:z.object({}),run}]])
const latest = (events:Event[]) => events.filter(e=>e.type==="task_checkpoint").at(-1)!.checkpoint

test("复核按原始目标逐项验收，缺项和缺少证据时继续，只有最终回答交付",async()=>{
  const events:Event[] = []
  let n = 0
  const session = new Session({tools:new Map(),review:true,emit:e=>events.push(e),model:async (messages,_,__,meter)=>{
    n++
    if (meter?.review) {
      expect(messages.at(-1)?.content).toContain("执行验证")
      if (n===2) return answer('{"status":"completed"}')
      return answer(JSON.stringify({status:"completed",goals:[
        {id:1,status:"verified",evidence:"已提供修复方案"},
        {id:2,status:n===4?"pending":"verified",evidence:n===4?"缺少验证":"已给出结果"}
      ]}))
    }
    if (n===5) expect(messages.at(-1)?.content).toContain("缺少验证")
    return answer("draft "+n)
  }},"system")
  await session.submit("1. 修复缺陷\n2. 执行验证")
  expect(events.filter(e=>e.type==="done")).toEqual([{type:"done",answer:"draft 5"}])
  expect(latest(events).steps).toEqual({main:3,review:3,summary:0})
  expect(latest(events).goals.map(g=>g.status)).toEqual(["verified","verified"])
  expect(latest(events).review).toBe("passed")
})

test("用户补充前不可擅自取消目标，忽略代码块中的列表",()=>{
  const goal = new TaskGoal("- 修复\n- 验证\n~~~\n- 示例\n~~~")
  const goals = [{id:1,status:"verified",evidence:"修改完成"},{id:2,status:"superseded",evidence:"取消验证"}]
  expect(goal.snapshot()).toHaveLength(2)
  expect(goal.inspect(JSON.stringify({goals}))).toBeTruthy()
  goal.add("取消验证")
  goals.push({id:3,status:"verified",evidence:"未启动测试"})
  expect(goal.inspect(JSON.stringify({goals}))).toBeUndefined()
})

test("普通清单默认不增加请求，简单任务开启复核也不额外收费",async()=>{
  for (const review of [false,true]) {
    let n = 0
    await new Session({tools:new Map(),review,model:async()=>{n++;return answer("ok")}},"system")
      .submit(review?"hi":"- [ ] 一个\n- [ ] 两个")
    expect(n).toBe(1)
  }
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

test("持续模式 100 次请求，分页读取保留进展，三次确认后在上限内复核",async()=>{
  let n = 0
  const approved:number[] = []
  const events:Event[] = []
  const session = new Session({...profiles.continuous,review:true,maxSteps:100,tools:toolsFor("read_file",async()=>"same"),
    extend:async()=>{approved.push(n);return true}, emit:e=>events.push(e),
    model:async(_,__,___,meter)=>{
      n++
      if (meter?.review) return answer('{"status":"completed"}')
      return n===99 ? answer("ok") : call("read_file",{offset:n})
    }},"system")
  await session.submit("read")
  expect(n).toBe(100)
  expect(approved).toEqual([32,64,96])
  expect(latest(events)).toMatchObject({steps:{main:99,review:1},replans:0,tools:98,review:"passed"})
  expect(latest(events).milestones).toHaveLength(8)
})

test("无交互或拒绝加额都在首阶段结束时停止，硬上限不能追加",async()=>{
  for (const maxSteps of [32,80]) for (const interactive of [false,true]) {
    let n=0,asked=0
    const session = new Session({continuous:true,maxSteps,tools:toolsFor("read_file",async()=>"ok"),
      extend:interactive?async()=>{asked++;return false}:undefined,
      model:async()=>call("read_file",{offset:++n})},"system")
    await expect(session.submit("read")).rejects.toThrow(maxSteps===32?"Step budget":"下一阶段")
    expect(n).toBe(32)
    expect(asked).toBe(Number(interactive && maxSteps>32))
  }
})

const failure = (status:number,code?:string,delay="0") => Response.json({error:{code}}, {status,headers:{"retry-after":delay}})
const response = (message:Reply) => Response.json({choices:[{finish_reason:message.tool_calls?"tool_calls":"stop",message}]})

test("HTTP 暂时拒绝共用步数且只重发模型请求，已执行的文件工具只调用一次",async()=>{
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
  await new Session({tools,model,retryTransient:true,maxSteps:4,emit:e=>events.push(e)},"system").submit("write")
  expect(requests).toBe(4)
  expect(writes).toBe(1)
  expect(latest(events)).toMatchObject({retries:2,steps:{main:4}})
})

test("关闭重试、预算不足、重试次数耗尽、额度和未知结果都按边界退出",async()=>{
  for (const [make,retryTransient,maxSteps,expected] of [
    [()=>failure(429),false,5,1],[()=>failure(503),true,1,1],[()=>failure(502),true,5,3],
    [()=>failure(429,"insufficient_quota"),true,5,1],[()=>failure(429,"free_token_daily_limit_reached"),true,5,1],
    [()=>failure(401),true,5,1],[()=>failure(503,undefined,"60"),true,5,1],
    [()=>{throw Error("disconnect")},true,5,1],[()=>new Response("malformed"),true,5,1],
    [()=>new Response("data: {", {headers:{"content-type":"text/event-stream"}}),true,5,1]
  ] as const) {
    let n=0
    const model=chatModel("https://example.org","demo","",new Map(),async()=>{n++;return make()})
    await expect(new Session({model,tools:new Map(),maxSteps,retryTransient},"sys").submit("hi")).rejects.toThrow()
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
  },maxSteps:15},"sys")
  await session.submit("read")
  expect(latest(events).replans).toBe(0)
})

test("第 32 步给出候选回答时，复核先申请下一阶段，拒绝后不会发请求",async()=>{
  for (const allow of [false,true]) {
    let n=0, approvals=0
    const session=new Session({...profiles.continuous,review:true,tools:toolsFor("read_file",async()=>"ok"),
      extend:async()=>{ approvals++; expect(n).toBe(32);return allow },
      model:async(_,__,___,meter)=>{
        n++
        if (meter?.review) return answer('{"status":"completed"}')
        return n===32 ? answer("done") : call("read_file",{offset:n})
      }},"sys")
    const result=session.submit("read")
    if (allow) await result
    else await expect(result).rejects.toThrow("下一阶段")
    expect(approvals).toBe(1)
    expect(n).toBe(allow?33:32)
  }
})
