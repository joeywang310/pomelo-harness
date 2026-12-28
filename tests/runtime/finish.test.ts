import { test,expect } from "bun:test"
import { Session,workspace,type Event } from "../../src"
import { ContextManager } from "../../src/runtime/context/manager"
import { contextBudget } from "../../src/runtime/context/policy"
import { toolMessage } from "../../src/runtime/context/prune"
import { OutputStore } from "../../src/runtime/output/store"
import type { Reply,ToolCall } from "../../src/providers/model"

const call=(id:string,name:string,args:object):ToolCall=>({id,type:"function",function:{name,arguments:JSON.stringify(args)}})
const batch=(...tool_calls:ToolCall[]):Reply=>({role:"assistant",content:null,tool_calls})
const two=batch(call("a","read_file",{path:"README.md",limit:1}),call("b","list_dir",{path:"."}))

test("两次读操作触发复核，纠正后只交付最后一版，复核内容和草稿不进入流",async()=>{
  const events:Event[]=[],stream:string[]=[]
  const tools=await workspace(".")
  const replies:Reply[]=[two,...["错误结论",'{"status":"incomplete","reason":"有遗漏"}',"已修正",'{"status":"completed"}']
    .map(content=>({role:"assistant" as const,content}))]
  const session=new Session({tools,review:true,emit:e=>events.push(e),delta:chunk=>stream.push(chunk),
    model:async (_,__,___,meter,delta)=>{
      const reply=replies.shift()!
      if (reply.content) {
        expect(!!meter?.review).toBe(reply.content.startsWith("{"))
        delta?.(reply.content)
      }
      return reply
    }},"test")
  await session.submit("检查")
  expect(stream).toEqual([])
  expect(events.filter(e=>e.type==="done")).toEqual([{type:"done",answer:"已修正"}])
  expect(events.at(-1)).toMatchObject({type:"turn_ended",result:{review:"passed",steps:{main:3,review:2}}})
  session.dispose()
})

test("验收阻塞保留说明，关闭复核时简单回答仍实时显示",async()=>{
  for (const acceptance of [true,false]) {
    const stream:string[]=[],events:Event[]=[]
    const tools=await workspace(".")
    const session=new Session({tools,review:false,emit:e=>events.push(e),delta:t=>stream.push(t),
      check:acceptance?async()=>{throw Error("验收受阻")}:undefined,
      model:async(_,__,___,____,delta)=>{
        delta?.("候选内容")
        return {role:"assistant",content:"候选内容"}
      }},"test")
    if (acceptance) {
      await expect(session.submit("检查")).rejects.toThrow("验收受阻")
      expect(events.some(e=>e.type==="done")).toBeFalse()
      expect(events.find(e=>e.type==="notice")?.stage?.draft).toBe("候选内容")
      expect(stream).toEqual([])
    } else {
      await session.submit("检查")
      expect(stream).toEqual(["候选内容"])
    }
    session.dispose()
  }
})

test("长任务提早清理只读大结果，保护失败、验证与末四批，保留回读",async()=>{
  const store=new OutputStore()
  const manager=new ContextManager("",store)
  const {messages}=manager.begin("分析","trial")
  for (let i=0;i<20;i++) {
    const id=String(i)
    const tool=i===0?"run_tests":i===1?"shell":i===2?"write_file":i===4?"shell":"read_file"
    messages.push(batch(call(id,tool,{command:i===4?"grep -n open File.java":"mvn test"})),
      toolMessage({callId:id,ok:i!==3,output:"row"+i+"x".repeat(9000)}))
  }
  const budget=contextBudget("deepseek-flash")
  expect(manager.stage(65000,{...budget,autoPrune:false})).toBeUndefined()
  expect(manager.stage(65000,budget)).toBe("long")
  const result=manager.prune("long")
  expect(result.count).toBe(12)
  expect(result.saved).toBeGreaterThan(30000)
  expect(messages).toHaveLength(41)
  for (const i of [0,1,2,3,16,17,18,19]) expect(messages[2*i+2].content!.length).toBeGreaterThan(9000)
  const id=messages[10].content!.match(/output_id=([\w-]+)/)?.[1]
  expect(await store.reader.run({output_id:id},AbortSignal.timeout(1000))).toContain("row4")
  expect(manager.prune("long").count).toBe(0)
})

test("同批小读取不会挤掉最近的检索内容，净收益不足时保留前缀",()=>{
  const setup=(lengths:number[])=>{
    const store=new OutputStore()
    const manager=new ContextManager("",store)
    const {messages}=manager.begin("调查","read")
    lengths.forEach((size,i)=>{
      const id=String(i)
      messages.push(batch(call(id,"grep",{pattern:id})),toolMessage({callId:id,ok:true,output:id+"x".repeat(size)}))
    })
    return {manager,messages,store}
  }
  // 40 次、每次约 1k。最新 12 次保留，超出末四批的旧读也受到保护。
  const {manager,messages,store}=setup(Array(40).fill(3000))
  const preview=manager.prune("long",true)
  expect(preview.count).toBe(28)
  expect(messages[2].content).not.toContain("output_id")
  expect(manager.prune("long")).toEqual(preview)
  const id=messages[2].content!.match(/output_id=([\w-]+)/)![1]
  expect(store.has(id)).toBeTrue()
  expect(messages[58].content).not.toContain("output_id")
  expect(manager.prune("long").count).toBe(0)
  // 大部分结果在最近四批，清理老结果收益很低，不应重写或转存。
  const small=setup([...Array(9).fill(1800),...Array(4).fill(22000)])
  expect(small.manager.prune("long")).toEqual({count:0,saved:0})
  expect(small.messages[2].content).not.toContain("output_id")
})

test("提前摘要只在接近阈值且明确启用时请求一次，保留当前未完成调用，失败不改历史",async()=>{
  const {ContextRun}=await import("../../src/runtime/context/run")
  const {TaskMeter}=await import("../../src/runtime/budget/meter")
  for (const mode of ["disabled","small","failure","enabled"]) {
    const memory=new ContextManager("test")
    const turn=memory.begin("check","check")
    const history=turn.messages
    for (let n=0;n<3;n++) {
      const id=String(n)
      history.push(batch(call(id,"read_file",{path:id})),toolMessage({callId:id,ok:true,output:"data".repeat(1300)}))
    }
    const current=batch(call("java","run_tests",{goal:"test"}))
    let requests=0
    const run=new ContextRun(memory,{
      precomputeSummary:mode!=="disabled",maxSteps:9,
      context:()=>({...contextBudget("demo",16000),keep:300,trigger:8000,autoPrune:false}),
      model:async(_,signal,__,meter)=>{
        if (!requests++) {
          await meter!.prepare({data:"x".repeat(mode==="small"?210:22500)},signal)
          return current
        }
        return {role:"assistant",content:mode==="failure"?"invalid":JSON.stringify({
          goal:"test",constraints:[],decisions:[],progress:["read"],files:[],verification:[],next:[],risks:[]})}
      }
    },new TaskMeter(),AbortSignal.timeout(8000))
    history.push(await run.request(turn))
    const previous=history.slice()
    await run.prepareDuringTests(turn)
    await run.prepareDuringTests(turn)
    expect(requests).toBe(mode==="small" || mode==="disabled" ? 1 : 2)
    expect(history.at(-1)).toBe(current)
    if (mode==="enabled") expect(history.length).toBeLessThan(previous.length)
    else expect(history).toEqual(previous)
  }
})
