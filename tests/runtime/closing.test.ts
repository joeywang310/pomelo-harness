import { test,expect } from "bun:test"
import { mkdtemp,rm,writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Session,workspace,type Event } from "../../src"
import { anthropicModel } from "../../src/providers/anthropic"
import { responsesModel } from "../../src/providers/responses"
import { geminiModel } from "../../src/providers/gemini"
import { chatModel,type Http,type Reply,type ToolCall } from "../../src/providers/model"
import { schedule } from "../../src/runtime/scheduler"
import { profiles } from "../../src/runtime/budget/profiles"
import { ProgressTracker } from "../../src/runtime/progress"
import { estimate } from "../../src/runtime/output/estimate"

const call=(name:string,args:unknown,id="1"):ToolCall=>({id,type:"function",function:{name,arguments:JSON.stringify(args)}})
const batch=(...tool_calls:ToolCall[]):Reply=>({role:"assistant",content:null,tool_calls})
const reply=(content:string):Reply=>({role:"assistant",content})
const sig=()=>AbortSignal.timeout(5000)

for (const profile of Object.values(profiles)) {
  test(profile.label+" · 硬上限前保留交付和必要复核，阶段边界只确认一次",async()=>{
    const events:Event[]=[],payloads:any[]=[]
    let asked=0
    const tools=await workspace(".")
    const model=chatModel("https://example.invalid","mock","",tools,async (_,init)=>{
      const body=JSON.parse(String(init.body))
      payloads.push(body)
      const last=payloads.length===profile.maxSteps
      const message=body.tools ? batch(call("read_file",{path:"package.json",offset:payloads.length,limit:1})) :
        reply(last && profile.review?'{"status":"completed"}':"答复")
      return Response.json({choices:[{finish_reason:message.tool_calls?"tool_calls":"stop",message}]})
    })
    const session=new Session({...profile,tools,model,emit:event=>events.push(event),extend:async()=>{asked++;return true}},"test")
    await session.submit("inspect")
    expect(payloads.length).toBe(profile.maxSteps)
    expect(payloads.filter(p=>!p.tools)).toHaveLength(profile.review?2:1)
    expect(asked).toBe(profile.continuous?3:0)
    expect(events.filter(e=>e.type==="done")).toEqual([{type:"done",answer:"答复"}])
    expect(events.some(e=>e.type==="commentary" && e.text.includes("剩余"))).toBeTrue()
    session.dispose()
  },15000)
}

test("last tool batch is discarded, local evidence survives disconnect or step exhaustion",async()=>{
  for (const disconnected of [false,true]) {
    const tools=await workspace(".",{write:true})
    const events:Event[]=[]
    let writes=0,requests=0
    tools.get("write_file")!.run=async()=>{writes++;return "changed"}
    const session=new Session({tools,maxSteps:2,emit:e=>events.push(e),model:async (_,__,___,meter)=>{
      if (++requests===1) return batch(call("Read",{path:"package.json"}))
      expect(meter?.noTools).toBeTrue()
      if (disconnected) throw Error("offline")
      return batch(call("write_file",{path:"ignored",content:"never"}))
    }},"test")
    await expect(session.submit("read")).rejects.toThrow(disconnected?"offline":"收尾")
    expect(writes).toBe(0)
    expect(events.find(e=>e.type==="notice")?.text).toContain("package.json")
    const point=events.filter(e=>e.type==="task_checkpoint").at(-1)!.checkpoint
    expect(point.evidence?.observations[0]).toMatchObject({requestedName:"Read",name:"read_file",callId:"1",status:"observed"})
    expect(events.at(-1)).toMatchObject({type:"turn_ended",result:{status:"failed"}})
  }
})

test("Read only maps the strict one-based form. Canonical permission denials survive alias changes",async()=>{
  let approvals=0
  const tools=await workspace(".",{approve:async()=>{approvals++;return false}})
  const tracker=new ProgressTracker()
  const args={path:"/outside"}
  const requests=[call("Read",args,"a"),call("read_file",args,"b"),call("Read",{path:"src",offset:0},"c"),
    call("Read",{path:"src",write:true},"d"),call("Write",{},"e")]
  const results=await schedule(requests,tools,sig(),undefined,4,"test",tracker)
  expect(approvals).toBe(1)
  expect(results.map(r=>r.callId)).toEqual(["a","b","c","d","e"])
  expect(results[0].refused).toBeTrue()
  expect(results[1].skipped).toBeTrue()
  expect(results[2].output).toContain("read_file")
  expect(results[3].ok).toBeFalse()
  expect(results[4].refused).toBeFalse()
  tools.delete("read_file")
  expect((await schedule([call("Read",{path:"package.json"})],tools,sig()))[0].ok).toBeFalse()
})

test("分页服从批次预算，按实际返回位置续读，不拆开中文和代理对，文件版本漂移拒绝续读",async()=>{
  const root=await mkdtemp(join(tmpdir(),"pomelo-page-"))
  try {
    const tools=await workspace(root)
    const text="中🍊a".repeat(5800)
    await writeFile(join(root,"file"),text)
    const reads=Array.from({length:5},(_,i)=>call("Read",{path:"file",limit:510},String(i)))
    const results=await schedule(reads,tools,sig())
    expect(results.reduce((n,r)=>n+estimate(r.output),0)).toBeLessThanOrEqual(6000)
    let result=results[0].output
    let actual=""
    const snapshot=result.match(/snapshot=(\w+)/)![1]
    expect(result).toContain("capped at 500")
    while (true) {
      const cursor=result.match(/\n\[truncated line: offset=1 column=(\d+)/)
      actual+=result.replace(/^\[limit capped at 500 lines\]\n/,"").split("\n[truncated")[0]
      if (!cursor) break
      expect(Number(cursor[1])).toBe(actual.length+1)
      result=(await schedule([call("read_file",{path:"file",column:Number(cursor[1]),snapshot})],tools,sig()))[0].output
    }
    expect(actual).toBe(text)
    await writeFile(join(root,"file"),"changed")
    await expect(tools.get("read_file")!.run({path:"file",snapshot},sig())).rejects.toThrow("stale")
    const output_id=tools.outputs.put(text)
    const first=(await schedule([call("read_tool_output",{output_id,limit:12000})],tools,sig()))[0]
    expect(first.ok).toBeTrue()
    expect(first.output).toContain("capped at 8000")
    const end=Number(first.output.match(/next_offset=(\d+)/)![1])
    expect(first.output.split("\n")[1]).toBe(text.slice(0,end))
    expect(first.output).not.toContain("[truncated")
  }finally{await rm(root,{recursive:true,force:true})}
})

test("partial answers do not pass acceptance or advance queued work",async()=>{
  let checks=0
  const session=new Session({tools:new Map(),maxSteps:1,pauseOnError:true,check:async()=>{checks++;return undefined},
    model:async()=>{await session.submit("queued");return reply("[PARTIAL] still testing")}},"test")
  await expect(session.submit("start")).rejects.toThrow("尚未完成")
  expect(checks).toBe(0)
  expect(session.queuePaused).toBeTrue()
})

test("all four protocol adapters omit tools from the final answer request", async()=>{
  const tools=await workspace(".")
  const base="https://pomelo.invalid"
  let count=0
  function respond(data:object):Http {
    return async (_,init)=>{
      const payload=JSON.parse(String(init.body))
      expect(payload.tools).toBeUndefined()
      expect(JSON.stringify(payload)).toContain("Final answer only")
      count++
      return Response.json(data)
    }
  }
  for (const model of [
    chatModel(base,"test","",tools,respond({choices:[{finish_reason:"stop",message:reply("ok")}]})),
    responsesModel(base,"test","",tools,respond({status:"completed",output:[{type:"message",content:[{type:"output_text",text:"ok"}]}]})),
    anthropicModel(base,"test",{},tools,respond({stop_reason:"end_turn",content:[{type:"text",text:"ok"}]})),
    geminiModel(base,"test","",tools,respond({candidates:[{finishReason:"STOP",content:{parts:[{text:"ok"}]}}]}))
  ]) {
    const events:Event[]=[]
    const session=new Session({tools,model,maxSteps:1,emit:e=>events.push(e)},"test")
    await session.submit("hello")
    expect(events.filter(e=>e.type==="done")).toEqual([{type:"done",answer:"ok"}])
    session.dispose()
  }
  expect(count).toBe(4)
})

test("32-step review retains a step 27 build failure when a 43-call investigation loses its final connection",async()=>{
  const tools=await workspace(".")
  const events:Event[]=[]
  let step=0
  tools.set("run_tests",{...tools.get("read_file")!,run:async(_,__,___,____,ctx)=>{
    ctx?.observe({status:"failed",summary:"Invoice.java:[4,17] cannot find symbol",target:"service compile",runId:"build-27"})
    return "exit 1"
  }})
  // 使用真实适配器的发送边界。模拟服务在第 32 个请求已经发出之后断线。
  const model=chatModel("https://pomelo.invalid","test","",tools,async(_,init)=>{
    step++
    if (step===32) {
      expect(JSON.parse(String(init.body)).tools).toBeUndefined()
      throw Object.assign(Error("offline"),{code:"ECONNREFUSED"})
    }
    const read=call("read_file",{path:"package.json",offset:step,limit:1},"a-"+step)
    const message=step===27 ? batch(call("run_tests",{goal:"compile"})) :
      step<=12?batch(read,call("Read",{path:"README.md",offset:step,limit:1},"b-"+step)):batch(read)
    return Response.json({choices:[{finish_reason:"tool_calls",message}]})
  })
  const session=new Session({tools,model,maxSteps:32,emit:e=>events.push(e)},"test")
  await expect(session.submit("审查未提交改动")).rejects.toThrow("拒绝连接")
  expect(step).toBe(32)
  expect(events.filter(e=>e.type==="tool")).toHaveLength(43)
  const summary=events.filter(e=>e.type==="notice").at(-1)?.text
  expect(summary).toContain("已用 32 步，申请 43 次工具调用")
  expect(summary).toContain("第 27 步 run_tests")
  expect(summary).toContain("Invoice.java:[4,17]")
  expect(events.filter(e=>e.type==="done")).toHaveLength(0)
  session.dispose()
})
