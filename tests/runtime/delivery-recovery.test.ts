import { test, expect } from "bun:test"
import { z } from "zod"
import { chatModel, InvalidStop, type Reply } from "../../src/providers/model"
import { Session, type Event } from "../../src/runtime/session"
import { Completion } from "../../src/runtime/completion"
import { workspace } from "../../src/tools"
import { tool } from "../../src/tools/shared"

const write = { name:"write_file", args:{path:"a"}, ok:true, callId:"a", output:"written" }
const gap = { name:"update_plan", callId:"p", ok:true, output:"", args:{
  steps:[{text:"local test",status:"unverified"}], reason:"runner unavailable"
} }

test("unverified requires an edit and an explanation, and preserves other failures", async () => {
  const tools = await workspace(".")
  await expect(tools.get("update_plan")!.run({steps:gap.args.steps}, AbortSignal.timeout(1000))).rejects.toThrow("Explain")
  const state = new Completion()
  state.observe(gap)
  expect(state.inspect()).toContain("Unfinished")
  state.observe({...write, output:"Unchanged a"})
  expect(state.inspect()).toContain("Unfinished")
  state.observe(write)
  state.observe(gap)
  expect(state.inspect()).toBeUndefined()
  expect(state.limitation).toContain("runner unavailable")
  state.observe({...write, name:"shell", ok:false, args:{command:"npm test"}})
  state.observe(gap)
  expect(state.inspect()).toContain("npm test")
  state.observe({...write, name:"shell", ok:true, args:{command:"npm test"}})
  state.observe({...gap, args:{steps:[{text:"local test", status:"completed"}]}})
  expect(state.verificationGap).toBeUndefined()
})

test("long shell failure references are scoped to the failed command and expire after success", () => {
  const state = new Completion()
  const command = {...write, name:"shell", args:{command:"node " + "x".repeat(4000)}, ok:false}
  state.observe(command)
  state.observe({...write,ok:false})
  expect(state.inspect()).toContain("command-1")
  expect(state.inspect()).toContain("file a")
  state.observe({...gap, args:{...gap.args,resolved:["command-1"]}})
  expect(state.inspect()).not.toContain("command-1")
  expect(state.inspect()).toContain("file a")
  state.observe(command)
  expect(state.inspect()).toContain("command-2")
  state.observe({...command,ok:true})
  state.observe(command)
  expect(state.inspect()).toContain("command-3")
  state.observe({...gap,args:{...gap.args,resolved:['"command-3"']}})
  expect(state.inspect()).not.toContain("command-3")
  expect(state.inspect()).toContain("file a")
})

function call(name:string,args:unknown): Reply {
  return { role:"assistant", content:null, tool_calls:[{id:name,type:"function",function:{name,arguments:JSON.stringify(args)}}] }
}
const answer: Reply = { role:"assistant", content:"edited, tests not run" }

test("optional verification does not bypass acceptance and evidence stays visible", async () => {
  const tools = await workspace(".")
  tools.set("write_file",tool("mock",z.object({}),async () => "written"))
  const replies = [call("write_file",{}),call("update_plan",gap.args),answer,answer]
  const events: Event[] = []
  const prompts:string[]=[]
  let checks=0
  await new Session({tools,emit:e=>events.push(e), model:async messages=>{
    expect(messages[0].content).toBe("test")
    prompts.push(messages.at(-1)!.content!)
    return replies.shift()!
  },check:async()=>++checks===1 ? "regression" : undefined},"test").submit("edit")
  expect(checks).toBe(2)
  expect(prompts.filter(s=>s.includes("counterexample"))).toHaveLength(1)
  expect(events).toContainEqual(expect.objectContaining({type:"notice",text:expect.stringContaining("runner unavailable")}))
  expect(events.at(-1)).toMatchObject({type:"turn_ended", result:{acceptance:"passed",verificationGap:"runner unavailable"}})
})

test("malformed stop batches are discarded, one repair is metered and earlier writes are never replayed", async () => {
  const tools = await workspace(".")
  let writes=0
  tools.set("write_file",tool("mock",z.object({}),async () => { writes++;return "written" }))
  const calls:string[]=[]
  const events:Event[]=[]
  const model=chatModel("https://example.org","test","",tools,async(_,init)=>{
    const {messages}=JSON.parse(String(init.body))
    expect(messages[0].content).toBe("test")
    calls.push(messages.at(-1).content)
    return Response.json({choices:[{finish_reason:calls.length===1?"tool_calls":"stop",
      message:calls.length<3?call("write_file",{}):answer}]})
  })
  await new Session({tools,model,emit:e=>events.push(e)},"test").submit("edit")
  expect(writes).toBe(1)
  expect(calls[2]).toContain("No calls from that response ran")
  expect(events.filter(e=>e.type==="step")).toHaveLength(3)
})

test("empty stop recovery retries once, and never retries filters or length limits", async () => {
  for(const [finish,count] of [["stop",2],["content_filter",1],["length",1]] as const){
    let requests=0
    const tools=new Map()
    const model=chatModel("https://example.org","test","",tools,async()=>{
      requests++
      return Response.json({choices:[{finish_reason:finish,message:{role:"assistant",content:null}}]})
    })
    const failure=await new Session({tools,model},"test").submit("task").catch(e=>e)
    expect(failure).toBeInstanceOf(Error)
    expect(failure instanceof InvalidStop).toBe(finish==="stop")
    expect(requests).toBe(count)
  }
})

test("写入后连续两次异常 stop 可以继续交付，丢弃错误批次且不回放旧操作",async()=>{
  const tools=await workspace(".")
  let writes=0,requests=0
  tools.set("write_file",tool("mock",z.object({}),async()=>{writes++;return "done"}))
  const model=chatModel("https://example.org","test","",tools,async(_,init)=>{
    requests++
    const {messages}=JSON.parse(String(init.body))
    if (requests===4) {
      expect(messages.at(-1).content).toContain("Two consecutive responses")
      expect(messages.filter((m: {role:string})=>m.role==="tool")).toHaveLength(1)
    }
    return Response.json({choices:[{finish_reason:requests===1?"tool_calls":"stop",
      message:requests===2?{role:"assistant",content:null}:requests===4?answer:call("write_file",{})}]})
  })
  try {
    await new Session({tools,model},"test").submit("edit")
    expect(writes).toBe(1)
    expect(requests).toBe(4)
  } finally {tools.dispose()}
})

test("a missing runner needs explicit disclosure and cannot hide a failing user check", async () => {
  const tools = await workspace(".",{shell:true})
  tools.set("write_file",tool("mock",z.object({}),async () => "written"))
  const replies = [call("write_file",{}), call("shell",{command:"pomelo-missing-runner-162 test"}),
    call("update_plan",gap.args),answer]
  let checked=false
  const session=new Session({tools,model:async()=>replies.shift()!,
    check:async()=>{checked=true;throw Error("required test failed")}},"test")
  await expect(session.submit("edit")).rejects.toThrow("required test failed")
  expect(checked).toBe(true)
})

test("a real command returning 127 and a compound shell failure remain unresolved", async () => {
  for (const command of ["node -e process.exit\\(127\\) test","false; pomelo-missing-runner-162 test","sh -c 'exit 127' test"]) {
    const tools=await workspace(".",{shell:true})
    tools.set("write_file",tool("mock",z.object({}),async () => "written"))
    const replies=[call("write_file",{}),call("shell",{command}),call("update_plan",gap.args)]
    const session=new Session({tools,model:async()=>replies.shift() ?? answer},"test")
    await expect(session.submit("edit")).rejects.toThrow("shell ")
  }
})

test("separate malformed replies can recover after progress, with at most three repairs per task", async()=>{
  const tools=await workspace(".")
  let requests=0,writes=0
  tools.set("write_file",tool("mock",z.object({}),async()=>{writes++;return "written"}))
  const model=chatModel("https://example.org","test","",tools,async()=>{
    requests++
    // 只有以 tool_calls 正常结束的批次才能执行。
    return Response.json({choices:[{finish_reason:requests%2 ? "stop":"tool_calls",message:call("write_file",{})}]})
  })
  await expect(new Session({tools,model},"test").submit("edit")).rejects.toThrow(InvalidStop)
  expect(requests).toBe(7)
  expect(writes).toBe(3)
})

test("a quoted test filter is literal in foreground and background, missing runner always needs disclosure",async()=>{
  for (const background of [false,true]) {
    const tools=await workspace(".",{shell:true})
    tools.set("write_file",tool("mock",z.object({}),async () => "written"))
    const command="pomelo-missing-runner-017 test ./binding -run 'TestBind|TestShouldBind' -count=1"
    const replies=[call("write_file",{}),call("shell",{command,background,verification:true}),call("update_plan",gap.args),answer]
    const events: Event[]=[]
    await new Session({tools,model:async()=>replies.shift()??answer,emit:e=>events.push(e)},"test").submit("edit")
    expect(events.at(-1)).toMatchObject({type:"turn_ended",result:{status:"completed",verificationGap:"runner unavailable"}})
    expect(events.filter(e=>e.type==="tool").find(e=>e.name==="shell")?.output).toContain("127")
    tools.dispose()
  }
})
