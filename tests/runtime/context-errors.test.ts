import { expect, test } from "bun:test"
import { chatModel, type Http } from "../../src/providers/model"
import { anthropicModel } from "../../src/providers/anthropic"
import { geminiModel } from "../../src/providers/gemini"
import { responsesModel } from "../../src/providers/responses"
import { Session, type Event } from "../../src/runtime/session"
import { contextBudget, defaults } from "../../src/runtime/context/policy"
import { summarize, type Summary } from "../../src/runtime/context/summary"

const old=[{id:"old",prompt:"what",answer:"OLD_CONTEXT\n"+"历史".repeat(1280)}]
const sample:Summary={goal:"goal",decisions:[],constraints:[],progress:[],verification:[],files:[],next:[],risks:[]}
const note=JSON.stringify(sample)
const ok=(content:string)=>Response.json({choices:[{finish_reason:"stop",message:{role:"assistant",content}}]})
const eventStream=(...events: unknown[])=>new Response(events.map(e=>"data: "+JSON.stringify(e)+"\n\n").join(""),
  {headers:{"content-type":"text/event-stream"}})
const early=()=>contextBudget("demo",4800,{...defaults,threshold:50,reserve:900})
const base="https://example.invalid/v1"
const openai=(http:Http)=>chatModel(base,"demo","",new Map(),http)

test("四协议区分输出截断与输入过长，手动压缩不写检查点且不自动重试",async()=>{
  for (const stream of [false,true]) for(const protocol of ["openai","responses","anthropic","gemini"]) {
    let sent=0,commits=0
    const http:Http=async()=>{
      sent++
      const text='{"goal":"partial'
      if (protocol==="openai") return stream ?
        eventStream({choices:[{delta:{content:text},finish_reason:"length"}]}):
        Response.json({choices:[{finish_reason:"length",message:{role:"assistant",content:text}}]})
      if (protocol==="responses") {
        const response={status:"incomplete",incomplete_details:{reason:"max_output_tokens"},output:[]}
        return stream?eventStream({type:"response.incomplete",response}):Response.json(response)
      }
      if(protocol==="anthropic") return stream?eventStream(
        {type:"content_block_start",index:0,content_block:{type:"text",text}},
        {type:"message_delta",delta:{stop_reason:"max_tokens"}},{type:"message_stop"}):
        Response.json({stop_reason:"max_tokens",content:[{type:"text",text}]})
      const gemini={candidates:[{finishReason:"MAX_TOKENS",content:{parts:[{text}]}}]}
      return stream?eventStream(gemini):Response.json(gemini)
    }
    const model=protocol==="openai"?openai(http):protocol==="anthropic"?anthropicModel(base,"demo",{},new Map(),http):
      (protocol==="responses"?responsesModel:geminiModel)(base,"demo","",new Map(),http)
    const session=new Session({model,tools:new Map(),previous:old,checkpoint:()=>commits++,delta:()=>{}},"system")
    await expect(session.compact()).rejects.toThrow("摘要生成已达到输出上限")
    expect([sent,commits]).toEqual([1,0])
  }
})

test("摘要失败区分窗口余量、任务额度、实际输出上限和已上报推理",async()=>{
  let cap=0
  const session=new Session({tools:new Map(),previous:old,limits:{maxTokens:5700},
    model:openai(async(_,init)=>{
      cap=JSON.parse(String(init.body)).max_tokens
      return Response.json({choices:[{finish_reason:"length",message:{role:"assistant",content:null}}],
        usage:{prompt_tokens:3000,completion_tokens:512,total_tokens:3512,completion_tokens_details:{reasoning_tokens:507}}})
    })},"system")
  const message = await session.compact().then(()=>"",e=>e.message)
  expect(cap).toBeGreaterThan(0)
  expect(message).toContain("任务可用 "+cap)
  expect(message).toContain("本段可输出 "+cap)
  expect(message).toContain("已用推理 507")
  expect(message).toMatch(/窗口余量 [0-9]+/)
})

test("提前摘要截断时保留能容纳的原历史并回答，超硬上限时终止",async()=>{
  for(const hard of [false,true]) {
    const sent:string[]=[],events:Event[]=[]
    const session=new Session({tools:new Map(),context:hard?()=>contextBudget("demo",3400):early,previous:old,
      emit:e=>events.push(e),model:openai(async(_,init)=>{
        const request=String(init.body)
        sent.push(request)
        return request.includes("Write a Pomelo")?
          Response.json({choices:[{finish_reason:"length",message:{role:"assistant",content:null}}],
            usage:{prompt_tokens:100,completion_tokens:512,total_tokens:612}}):ok("ok")
      })},"system")
    if (hard) await expect(session.submit("go")).rejects.toThrow("摘要生成已达到输出上限")
    else {
      await session.submit("go")
      expect(events.some(e=>e.type==="notice"&&e.text.includes("原始上下文已保留"))).toBe(true)
      expect(sent[1]).toContain("OLD_CONTEXT")
    }
    expect(sent.length).toBe(hard?1:2)
    expect(events.some(e=>e.type==="compacted")).toBe(false)
    expect(events.some(e=>e.type==="usage"&&e.stats.total===612)).toBe(true)
  }
})

test("网关拒绝输入仅可恢复一次，错误响应不回显。非窗口失败不重试",async()=>{
  const cases:[number,string,string,boolean][]=[
    [400,"context_length_exceeded","",true],[413,"","maximum context length",true],
    [422,"context_window_exceeded","",true],[400,"","输入长度超过模型窗口",true],
    [400,"invalid_request","output limit",false],[413,"","payload too large",false],
    [401,"","",false],[402,"","",false],[403,"context_length_exceeded","",false],
    [404,"","",false],[408,"","",false],[422,"","invalid model",false],[429,"","",false],
    [500,"","",false],[502,"","",false],[503,"","",false],[504,"","",false]
  ]
  for(const [status,code,message,recover] of cases) {
    const requests:string[]=[]
    const session=new Session({previous:old,tools:new Map(),model:openai(async(_,init)=>{
      const body=String(init.body)
      requests.push(body)
      if(body.includes("Write a Pomelo"))return ok(note)
      return Response.json({error:{code,message:message+" PRIVATE_ERROR_BODY"}},{status})
    })},"system")
    const result=await session.submit("go").then(()=>"success",e=>String(e))
    expect(result).not.toBe("success")
    expect(result).not.toContain("PRIVATE_ERROR_BODY")
    expect(requests.length).toBe(recover?3:1)
    if(recover) {
      expect(requests[1]).toContain("OLD_CONTEXT")
      expect(requests[2]).not.toContain("OLD_CONTEXT")
      expect(requests[2]).toContain("Historical reference")
    }
  }
})

test("网络错误、无效 JSON、流中断与内容过滤不重试，下次仍可使用完整历史",async()=>{
  for(const broken of [
    ()=>new Response("unexpected HTML"),
    ()=>eventStream({choices:[{delta:{content:"incomplete"}}]}),
    ()=>eventStream({error:{message:"redact me"}}),
    ()=>Response.json({choices:[{finish_reason:"content_filter",message:{role:"assistant",content:null}}]}),
    ()=>{ throw Object.assign(Error("redact me"),{code:"ECONNREFUSED"}) },
    ()=>{ throw Object.assign(Error("redact me"),{code:"ENOTFOUND"}) }
  ]){
    const requests:string[]=[]
    const session=new Session({tools:new Map(),previous:old,model:openai(async(_,init)=>{
      requests.push(String(init.body))
      return requests.length===1?broken():ok("done")
    })},"system")
    const result=await session.compact().then(()=>"success",e=>String(e))
    expect(result).not.toBe("success")
    expect(result).not.toContain("redact me")
    expect(requests).toHaveLength(1)
    await session.submit("continue")
    expect(requests).toHaveLength(2)
    expect(requests[1]).toContain("OLD_CONTEXT")
  }
})

test("压缩超过八段时提前停止，可分段时允许完成压缩后回答",async()=>{
  for(const [window,hard] of [[4800,false],[1800,true],[1400,true]] as const) {
    const sent:string[]=[]
    const session=new Session({tools:new Map(),previous:hard?[{prompt:"large",answer:"X".repeat(100000)}]:old,
      context:()=>contextBudget("demo",window,{...defaults,threshold:50,reserve:600}),
      summaryTarget:()=>({model:openai(async()=>{sent.push("summary");return ok(note)}),provider:"p",name:"small",
        budget:contextBudget("small",1800)}),
      model:openai(async()=>{sent.push("main");return ok("done")})},"system")
    if (hard) await expect(session.submit("continue")).rejects.toThrow("最多分 8 段")
    else await session.submit("continue")
    if (hard) expect(sent).toEqual([])
    else { expect(sent[0]).toBe("summary");expect(sent.at(-1)).toBe("main") }
  }
})

test("长消息分段保留来源和换行，中文、表情与转义字符重组后不变",async()=>{
  for(const role of ["assistant","user","tool"]) {
    const text=JSON.stringify({role,delivered:role==="assistant"?true:undefined,content:'行㐀🌈 "引号" \\\n'.repeat(420)})
    const chunks:string[]=[]
    await summarize(text,undefined,"",2200,async messages=>{
      const segment=messages[1].content!
      const i=segment.indexOf("\n")
      const header=JSON.parse(segment.slice(0,i))
      if (chunks.length) expect(header.continuationOf).toBe(role==="assistant"?"delivered assistant reply":role)
      const part=segment.slice(i+1)
      expect(part).not.toMatch(/[\uD800-\uDBFF]$/)
      chunks.push(part)
      return sample
    })
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.join("")).toBe(text)
  }
})

test("已执行工具后被拒绝过长，恢复主请求不重放操作，工具证据仍配对",async()=>{
  const { z }=await import("zod")
  let executed=0
  const calls:string[]=[]
  const tools=new Map([["record",{description:"record",input:z.object({}),run:async()=>{executed++;return "ACK-1"}}]])
  const model=chatModel(base,"demo","",tools,async(_,init)=>{
    const body=JSON.parse(String(init.body))
    calls.push(body.messages[0].content.startsWith("Write a Pomelo")?"summary":"main")
    if(calls.length===1)return Response.json({choices:[{finish_reason:"tool_calls",message:{role:"assistant",content:null,
      tool_calls:[{id:"record-once",type:"function",function:{name:"record",arguments:"{}"}}]}}]})
    if(calls.length===2)return Response.json({error:{code:"context_length_exceeded"}},{status:413})
    if(calls.length===3)return ok(note)
    expect(body.messages.at(-2).tool_calls[0].id).toBe("record-once")
    expect(body.messages.at(-1).tool_call_id).toBe("record-once")
    expect(body.messages.at(-1).content).toContain("ACK-1")
    return ok("done")
  })
  const session=new Session({model,previous:old,tools},"system")
  await session.submit("run")
  expect(calls).toEqual(["main","main","summary","main"])
  expect(executed).toBe(1)
})
