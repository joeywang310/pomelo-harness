import { estimate } from "../../src/runtime/output/estimate"
import { expect, test } from "bun:test"
import { Session, type Event } from "../../src/runtime/session"
import { chatModel, type Message, type Http } from "../../src/providers/model"
import { contextBudget, defaults } from "../../src/runtime/context/policy"
import { ContextManager, type PreviousTurn } from "../../src/runtime/context/manager"
import { InvalidSummary, parseSummary, type Checkpoint, type Summary } from "../../src/runtime/context/summary"
import { splitActive } from "../../src/runtime/context/cut"
import { z } from "zod"

const sample: Summary = {goal:"保持历史约束",constraints:["使用 SQLite"],decisions:[],progress:["已完成第一版"],
  files:["a.ts"],verification:["单测通过"],next:["继续验证"],risks:[]}
const note = JSON.stringify(sample)
const old: PreviousTurn[] = [{ id:"old",prompt:"我只允许 SQLite",answer:"old-body" + "历史".repeat(1200) },
  { id:"new", prompt:"近期问题",answer:"近期回答" }]
const isSummary = (messages: Message[]) => messages[0].content?.startsWith("Write a Pomelo context checkpoint")
const reply = (content:string, input=100, output=10) => Response.json({
  choices:[{finish_reason:"stop",message:{role:"assistant",content}}],
  usage:{prompt_tokens:input,completion_tokens:output,total_tokens:input+output}
})
const overflow = ()=>Response.json({error:{code:"context_length_exceeded",message:"do not expose"}},{status:400})
const model = (http:Http)=>chatModel("https://example.org/v1","main","key",new Map(),http)

test("手动压缩只处理较老的前缀，携带重点并保留用户原文，重建与实时投影一致",async()=>{
  const data: Message[][] = []
  const records: Checkpoint[] = []
  const run = model(async (_,request)=>{
    const body = JSON.parse(String(request.body))
    data.push(body.messages)
    if (isSummary(body.messages)) {
      expect(body.tools).toBeUndefined()
      expect(body.max_tokens).toBe(4096)
      return reply(note)
    }
    return reply("ok")
  })
  const session = new Session({tools:new Map(), model:run,previous:old,checkpoint:r=>records.push(r)},"system")
  const result = await session.compact("保留单测")
  expect(result.after).toBeLessThan(result.before)
  expect(result.through).toBe("old")
  expect(result.quotes).toEqual(["我只允许 SQLite"])
  expect(JSON.stringify(data[0])).toContain("保留单测")
  expect(JSON.stringify(data[0])).not.toContain("近期问题")
  await session.submit("next")
  const restored = new Session({tools:new Map(),model:run,previous:old,seed:{prefix:records[0]}},"system")
  await restored.submit("next")
  expect(data[1]).toEqual(data[2])
  expect(data[1][0]).toEqual({role:"system",content:"system"})
  expect(data[1][1].role).toBe("user")
  expect(data[1][1].content).toContain("SQLite")
  expect(data[1][1].content).not.toContain("old-body")
  expect(data[1].slice(2).map(m=>m.content)).toEqual(["近期问题","近期回答","next"])
  restored.clear()
  await restored.submit("fresh")
  expect(data[3].map(m=>m.content)).toEqual(["system","fresh"])
})

test("独立摘要模型使用自己的窗口与单价，计入同一预算且不执行工具",async()=>{
  const events: Event[] = [], records: Checkpoint[] = []
  const calls: string[] = []
  const ctx = ()=>contextBudget("m",4000,{...defaults,threshold:55,reserve:500})
  const session = new Session({ tools:new Map(), previous:old, context:ctx,
    price:{input:1,output:2},limits:{maxCostUSD:1},emit:e=>events.push(e),
    model:model(async (_,init)=>{
      calls.push("main")
      expect(String(init.body)).not.toContain("old-body")
      return reply("ok")
    }),
    summaryTarget:()=>({ provider:"approved",name:"small",budget:contextBudget("small",10000),
      price:{input:10,output:20},model:model(async (_,init)=>{
        calls.push("summary")
        expect(String(init.body)).toContain("old-body")
        return reply(note)
      }) }),checkpoint:r=>records.push(r)
  },"system")
  await session.submit("continue")
  expect(calls).toEqual(["summary","main"])
  expect(records[0].reason).toBe("auto")
  expect(records[0].costUSD).toBeCloseTo(0.0012,8)
  const stats = events.filter(e=>e.type==="usage").at(-1)!.stats
  expect(stats.costUSD).toBeCloseTo(0.00132,8)
  expect(stats.total).toBe(220)
  expect(stats.toolCalls).toBe(0)
})

test("分段压缩前一次的摘要传给下一段，只有最后一段成功才提交",async()=>{
  const records: Checkpoint[] = []
  const segments: string[] = []
  const session = new Session({tools:new Map(),model:model(async(_,request)=>{
    const text = JSON.parse(String(request.body)).messages[1].content
    segments.push(text)
    return reply(note)
  }),previous:[{prompt:"goal",answer:"片段".repeat(3400)+"end!"}],
  context:()=>contextBudget("small",2600,{...defaults,reserve:420}),checkpoint:r=>records.push(r)},"system")
  const result = await session.compact()
  expect(segments.length).toBeGreaterThan(1)
  expect(segments[1]).toContain(sample.goal)
  expect(segments.at(-1)).toContain("end!")
  expect(records.length).toBe(1)
  expect(result.tokens).toBe(110*segments.length)
})

test("模拟网关明确拒绝输入过长，只压缩重试一次，未执行的本地预检不占步数",async()=>{
  for (const fail of [true,false]) {
    const attempts: string[] = []
    const session = new Session({tools:new Map(),previous:old,model:model(async(_,request)=>{
      const messages = JSON.parse(String(request.body)).messages
      if (isSummary(messages)) {attempts.push("summary");return reply(note)}
      attempts.push("main")
      return attempts.length === 1 || fail ? overflow() : reply("ok")
    })},"sys")
    if (fail) await expect(session.submit("go")).rejects.toThrow("过长")
    else await session.submit("go")
    expect(attempts).toEqual(["main","summary","main"])
  }
})

test("非窗口错误、关闭自动压缩和关闭溢出恢复时都不重试",async()=>{
  for (const code of [401,403,429,500,503,400,413]) {
    let count = 0
    const session = new Session({tools:new Map(),previous:old,model:model(async()=>{
      count++
      return Response.json({error:code === 400 || code === 413 ? {message:"request rejected"}:{code:"context_length_exceeded"}},{status:code})
    })},"sys")
    await expect(session.submit("go")).rejects.toThrow("HTTP")
    expect(count).toBe(1)
  }
  for (const policy of [{recover:false},{autoCompact:false}]) {
    let count = 0
    const session = new Session({tools:new Map(),previous:old,model:model(async()=>{count++;return overflow()}),
      context:()=>contextBudget("m",128000,{...defaults,...policy})},"sys")
    await expect(session.submit("go")).rejects.toThrow("过长")
    expect(count).toBe(1)
  }
})

test("摘要可带一层完整包装，仍必须是单个合格 JSON，内容中的标签不被改写",()=>{
  const payload={...sample,goal:"保留 <escape>原文</escape> 中的内容"}
  const json=JSON.stringify(payload)
  const fence="```"
  for(const raw of [json, "<escape>\n"+json+"\n</escape>",fence+"JSON\n"+json+"\n"+fence]){
    expect(parseSummary(" \n"+raw+"  ")).toEqual(payload)
  }
  for(const raw of [null,"",json+json,"前言"+json,"<escape>"+json,json+"</escape>",fence+json,json+fence,
    "<escape>"+json+"</escape> 说明","<escape>"+json+json+"</escape>","<escape>{}</escape>",
    "<escape>"+fence+json+fence+"</escape>"]){
    expect(()=>parseSummary(raw)).toThrow(InvalidSummary)
  }
})

test("摘要格式错误、膨胀、工具请求、提交失败或用户取消都保留旧历史",async()=>{
  for (const failure of ["syntax","larger","tool","commit","cancel"]) {
    let saved = 0
    let subsequent = ""
    const session = new Session({
      tools:new Map(),previous:old,
      checkpoint:()=>{if (failure==="commit") throw Error("写盘失败"); saved++},
      model:async messages=>{
        if (isSummary([...messages])) {
          if (failure==="cancel") session.cancel()
          if (failure==="tool") return {role:"assistant",content:null,tool_calls:[
            {id:"1",type:"function",function:{name:"write_file",arguments:"{}"}}
          ]}
          return {role:"assistant",content:failure==="larger"?JSON.stringify({...sample,goal:"大".repeat(3500)}):failure==="syntax"?"not json":note}
        }
        subsequent=JSON.stringify(messages)
        return {role:"assistant",content:"ok"}
      }
    },"sys")
    await expect(session.compact()).rejects.toThrow()
    expect(saved).toBe(0)
    await session.submit("next")
    expect(subsequent).toContain("old-body")
  }
})

test("压缩后的工具批次保持配对，保留原始要求、最新结果、问题、失败和插话",()=>{
  const store = new ContextManager("system")
  const turn = store.begin("goal","work")
  function add(name:string,ok=true) {
    turn.messages.push({role:"assistant",content:null,tool_calls:[{id:name,type:"function",function:{name,arguments:"{}"}}]},
      {role:"tool",tool_call_id:name,content:JSON.stringify({ok,output:"日志".repeat(1000)})})
  }
  add("first")
  add("ask_user")
  add("failed",false)
  turn.messages.push({role:"user",content:"urgent"})
  add("last")
  const plan = splitActive(turn,100)
  expect(plan.removed.length).toBe(2)
  expect(plan.tail.filter(m=>m.role==="tool").map(m=>m.tool_call_id)).toEqual(["ask_user","failed","last"])
  expect(plan.tail.filter(m=>m.role==="user").map(m=>m.content)).toEqual(["goal","urgent"])
})

test("长任务自动压缩时插话不丢失，私有推理不发送给压缩模型",async()=>{
  let calls = 0
  const checkpoints: Checkpoint[] = []
  const requests: Message[][] = []
  const tools = new Map([["big",{description:"big",input:z.object({}),run:async()=>"数据".repeat(950)}]])
  const session = new Session({ tools,checkpoint:r=>checkpoints.push(r),
    context:()=>contextBudget("small",5500,{...defaults,keep:256,reserve:600,threshold:65}),
    model:chatModel("https://example.org/v1","demo","",tools,async(_,request)=>{
      const messages = JSON.parse(String(request.body)).messages
      if (isSummary(messages)) {
        expect(messages[0].content).toContain("earlier successful tool batches")
        expect(messages[0].content).toContain("goal to a non-empty string describing the observed operations")
        expect(messages[1].content).not.toContain("最初目标")
        expect(JSON.stringify(messages)).not.toContain("hidden-reason")
        session.steer("插话")
        return reply(note)
      }
      requests.push(messages)
      if (++calls>2) return reply("完成")
      return Response.json({choices:[{finish_reason:"tool_calls",message:{ role:"assistant",content:null,reasoning_content:"hidden-reason",tool_calls:[
        { id:"call"+calls, type:"function",function:{name:"big",arguments:"{}"} }
      ] }}]})
    })
  },"system")
  await session.submit("最初目标","work")
  expect(checkpoints.length).toBe(1)
  expect(checkpoints[0].partial).toBe(true)
  expect(requests.at(-1)!.at(-1)!.content).toBe("插话")
  expect(requests[2].map(m=>m.role)).toEqual(["system","user","user","assistant","tool","user"])
  expect(requests[2][1].content).toBe("最初目标")
  expect(requests[2][2].content).toContain("These steps already ran")
  expect(requests[2][2].content).not.toContain("Recheck current files")
  expect(JSON.stringify(requests[2])).not.toContain("call1")
  expect(JSON.stringify(requests[2])).toContain("call2")
})

test("轮内摘要缺少有效目标时，仅警告一次，保留所有已读内容且不重放工具",async()=>{
  for (const goal of [undefined, null, [], "  "]) {
    let reads=0, main=0, attempts=0, saved=0
    const warnings:string[]=[]
    const tools=new Map([["read",{description:"read",input:z.object({}),run:async()=>"读取"+(++reads)+"数据".repeat(950)}]])
    const session=new Session({
      tools,checkpoint:()=>{ saved++ },
      emit:e=>{if(e.type==="notice") warnings.push(e.text)},
      context:()=>contextBudget("small",5500,{...defaults,keep:256,reserve:600,threshold:65}),
      model:chatModel("https://example.org/v1","demo","",tools,async(_,request)=>{
        const messages:Message[]=JSON.parse(String(request.body)).messages
        if(isSummary(messages)){
          attempts++
          return reply(JSON.stringify({...sample,goal}))
        }
        if(++main<=2) return Response.json({choices:[{finish_reason:"tool_calls",message:{
          role:"assistant",content:null,tool_calls:[{id:"read"+main,type:"function",function:{name:"read",arguments:"{}"}}]
        }}]})
        const results=messages.filter(m=>m.role==="tool")
        expect(results.map(m=>m.tool_call_id)).toEqual(["read1","read2"])
        expect(results[0].content).toContain("读取1")
        expect(results[1].content).toContain("读取2")
        expect(JSON.stringify(messages)).not.toContain("[Pomelo context]")
        return reply("完成")
      })
    },"system")
    await session.submit("依次读取两条记录","work")
    expect([main,reads,attempts,saved]).toEqual([3,2,1,0])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain("原始上下文")
  }
})

test("四种 API 压缩时都省略工具并限制输出，下一轮恢复工具并携带普通历史参考",async()=>{
  const { responsesModel } = await import("../../src/providers/responses")
  const { geminiModel } = await import("../../src/providers/gemini")
  const { anthropicModel } = await import("../../src/providers/anthropic")
  const tools = new Map([["read_file",{description:"read",input:z.object({}),run:async()=>"ok"}]])
  for (const protocol of ["openai","responses","anthropic","gemini"]) {
    let count = 0
    const http: Http = async (_,req)=>{
      const raw = String(req.body)
      const body = JSON.parse(raw)
      const summary = ++count===1
      const text = summary ? note : "ok"
      if (summary) {
        expect(body.tools).toBeUndefined()
        expect(body.max_tokens ?? body.max_output_tokens ?? body.generationConfig?.maxOutputTokens).toBe(4096)
        expect(raw).toContain("old-body")
        expect(raw).not.toContain("近期问题")
      } else {
        expect(body.tools.length).toBe(1)
        expect(raw).toContain("[Pomelo context]")
        expect(raw).toContain(sample.goal)
        expect(raw).not.toContain("old-body")
        expect(JSON.stringify(body.system ?? body.systemInstruction ?? (body.messages ?? body.input)[0])).not.toContain(sample.goal)
      }
      if (protocol==="openai") return reply(text)
      if (protocol==="responses") return Response.json({status:"completed",output:[{type:"message",content:[{type:"output_text",text}]}]})
      if (protocol==="anthropic") return Response.json({stop_reason:"end_turn",content:[{type:"text",text}]})
      return Response.json({candidates:[{finishReason:"STOP",content:{parts:[{text}]}}]})
    }
    const base = "https://example.org/v1"
    const model = protocol==="anthropic" ? anthropicModel(base,"main",{},tools,http) :
      (protocol==="responses" ? responsesModel : protocol==="gemini" ? geminiModel : chatModel)(base,"main","",tools,http)
    const session = new Session({tools,model,previous:old},"system")
    await session.compact()
    await session.submit("next")
    expect(count).toBe(2)
  }
})

test("独立手动压缩按摘要模型计价，主模型尚未定价时也能遵守费用上限",async()=>{
  const session = new Session({tools:new Map(),previous:old,limits:{maxCostUSD:1},
    model:model(async()=>{throw Error("不应调用主模型")}),
    summaryTarget:()=>({name:"small",provider:"writer",budget:contextBudget("small"),
      price:{input:1,output:2},model:model(async()=>reply(note))})
  },"system")
  const result = await session.compact()
  expect(result.costUSD).toBeCloseTo(0.00012,8)
  await expect(session.submit("next")).rejects.toThrow("单价")
})

test("长消息经遮盖后保留中段，不受日志截断上限影响",async()=>{
  const { transcript } = await import("../../src/runtime/context/summary")
  const text = transcript([{role:"assistant",content:"a".repeat(300000)+"MIDDLE Bearer demo-key "+"b".repeat(300000),
    reasoning_content:"private"}])
  expect(text.includes("MIDDLE")).toBe(true)
  expect(text.includes("private")).toBe(false)
  expect(text.includes("demo-key")).toBe(false)
})

test("摘要材料移除工具参数和嵌套 JSON 中的临时 ID，保留普通业务 ID",async()=>{
  const { transcript } = await import("../../src/runtime/context/summary")
  const handle = crypto.randomUUID(), business = crypto.randomUUID()
  const text = transcript([
    {role:"assistant",content:null,tool_calls:[{id:"c",type:"function",function:{
      name:"read_tool_output",arguments:JSON.stringify({output_id:handle})
    }}]},
    {role:"tool",tool_call_id:"c",content:JSON.stringify({ok:true,output:JSON.stringify({process_id:handle,order_id:business})})}
  ])
  expect(text).not.toContain(handle)
  expect(text).toContain(business)
})

test("新输入或工具定义本身已超限时，不付费压缩无关历史",async()=>{
  for (const giantTool of [false,true]) {
    let requests = 0
    const tools = new Map(giantTool ? [["huge",{description:"超".repeat(6500),input:z.object({}),run:async()=>"ok"}]] : [])
    const session = new Session({tools,previous:old,context:()=>contextBudget("main",4800),
      model:chatModel("https://example.org/v1","main","",tools,async()=>{
        requests++
        return reply(note)
      })
    },"system")
    await expect(session.submit(giantTool ? "next" : "大".repeat(5600))).rejects.toThrow("未压缩历史")
    expect(requests).toBe(0)
  }
})

test("只有一步剩余时，无效的自动压缩或拒绝恢复不会挤掉主请求",async()=>{
  let requests = 0
  const session = new Session({tools:new Map(),maxSteps:1,previous:old,model:model(async()=>{
    requests++; return reply(note)
  }),context:()=>contextBudget("m",2200)},"sys")
  await expect(session.submit("hi")).rejects.toThrow("超过可用输入")
  expect(requests).toBe(0)
  const rejected = new Session({tools:new Map(),maxSteps:2,previous:old,model:model(async()=>{
    requests++; return overflow()
  })},"sys")
  await expect(rejected.submit("hi")).rejects.toThrow("过长")
  expect(requests).toBe(1)
})

test("只有已交付回复中的待办原文可以进入下一步，拒绝模型重写旧要求或引用工具内容",async()=>{
  const stored: Checkpoint[] = []
  const source = "尚未解决 DST-29，下一步修复并重新运行测试。"
  const previous = [{ id:"a",prompt:"整理交接报告",answer:"已交付报告。\n"+source+"\n"+"资料".repeat(1300) }]
  const session = new Session({ tools:new Map(),previous,checkpoint:r=>stored.push(r),
    model:model(async(_,init)=>{
      const text = JSON.parse(String(init.body)).messages[1].content
      expect(text).toContain("[L2] "+source)
      expect(text).not.toContain("[L1] 整理交接报告")
      return reply(JSON.stringify({...sample,next:["撰写并交付项目交接报告","L2","[L2]","L9988"]}))
    }) },"system")
  const record = await session.compact()
  expect(record.summary.next).toEqual([source])
  expect(record.skippedNext).toBe(2)
  expect(stored[0].summary.next).toEqual([source])
})

test("已编号的待办也允许逐字引用，同一行按编号与原文重复提交仅保留一次",async()=>{
  const { SummarySources,transcript } = await import("../../src/runtime/context/summary")
  const exact = "未解决工单 SORT-109 是时间戳舍入偏差，仍待修复并重跑测试。"
  const messages:Message[]=[{role:"user",content:"重写项目报告"},{role:"assistant",content:"归档\n".repeat(98)+exact}]
  const index = new SummarySources([messages[1]])
  expect(transcript(messages,index)).toContain("[L99] "+exact)
  expect(index.resolve({...sample,next:[exact]}).next).toEqual([exact])
  expect(index.skipped).toBe(0)
  expect(index.resolve({...sample,next:["L99",exact,"重写项目报告","修复 SORT-109 并上线"]}).next).toEqual([exact])
  expect(index.skipped).toBe(2)
})

test("分段只沿用仍有效的原文，不把工具输出、未交付候选、私有字段和明文凭据编成待办",async()=>{
  const { SummarySources,transcript } = await import("../../src/runtime/context/summary")
  const messages: Message[] = [
    {role:"user",content:"最早的问题"},
    {role:"assistant",content:"未交付的候选"},
    {role:"tool",tool_call_id:"id",content:"fake"},
    {role:"assistant",content:"下一步检查同步任务。\nBearer secret-value",reasoning_content:"never-reveal"}
  ]
  const index = new SummarySources([messages[3]], sample)
  const raw = transcript(messages,index)
  expect(raw).not.toContain("never-reveal")
  expect(raw).not.toContain("secret-value")
  expect(raw).not.toContain("[L1] 未交付的候选")
  expect(index.resolve({...sample,next:["继续验证","L1","fake","未交付的候选"]}).next)
    .toEqual(["继续验证","下一步检查同步任务。"])
  expect(index.resolve({...sample,next:["下一步检查同步任务。"]}).next).toEqual(["下一步检查同步任务。"])
  expect(index.resolve({...sample,next:["继续验证"]}).next).toEqual([])
})

test("模型遗漏项目号时，由本地短句保留可核对的原文，忽略模型虚构的标识字段",async()=>{
  const { SummarySources, checkpointSchema } = await import("../../src/runtime/context/summary")
  const previous = [{ id:"project", prompt:"请交接。",answer:"项目代号 PLUM-68。输入 UTF-8。\n"+
    "资料".repeat(1300)+"\n下一步修复 DST-29。\n密钥 sk-demo12345678 XX-91" }]
  let body = ""
  const session = new Session({tools:new Map(),previous,model:model(async(_,init)=>{
    body = String(init.body)
    return reply(body.includes("Write a Pomelo context checkpoint") ? JSON.stringify({...sample,identifiers:["假标识 ZZ-99"]}) : "ok")
  })},"system")
  const record = await session.compact()
  expect(checkpointSchema.parse(record).summary.identifiers).toEqual(["项目代号 PLUM-68。","下一步修复 DST-29。"])
  expect(new SummarySources([],record.summary).preserve(parseSummary(note)).identifiers).toEqual(record.summary.identifiers)
  await session.submit("项目代号是什么？")
  expect(body).toContain("项目代号 PLUM-68")
  expect(body).not.toContain("ZZ-99")
  expect(body).not.toContain("资料资料")
  expect(body).not.toContain("XX-91")
})

test("标识原文按数量和 Token 双重限制，不提取工具输出、私有字段或已排除的用户内容",async()=>{
  const { SummarySources } = await import("../../src/runtime/context/summary")
  const { estimate } = await import("../../src/runtime/output/estimate")
  const content = Array.from({length:25},(_,n)=>"工单 BUG-"+n+" "+ "内容".repeat(25)).join("\n")
  const sources = new SummarySources([{role:"assistant",content,reasoning_content:"INTERNAL-44"},
    {role:"tool",tool_call_id:"x",content:"CMD-88"},{role:"user",content:"USER-99"}])
  const items = sources.preserve(sample).identifiers!
  expect(items.length).toBeLessThanOrEqual(8)
  expect(items.reduce((n,item)=>n+estimate(item),0)).toBeLessThanOrEqual(384)
  expect(items.join(" ")).toContain("BUG-24")
  expect(items.join(" ")).not.toMatch(/INTERNAL|CMD|USER/)
})

test("主请求只预留 512 Token 时摘要按剩余空间使用 2048 至 4096，分段不超窗且遵守任务上限",async()=>{
  const previous=[{prompt:"报告",answer:"资料".repeat(5150)}]
  const profile = ()=>contextBudget("m",10240,{...defaults,reserve:512,threshold:95})
  for(const maxTokens of [undefined,9000]) {
    const capacities:number[]=[]
    const session = new Session({tools:new Map(),previous,context:profile,limits:{maxTokens},model:model(async(_,request)=>{
      const body = JSON.parse(String(request.body))
      expect(isSummary(body.messages)).toBe(true)
      const {max_tokens,...rest}=body
      capacities.push(max_tokens)
      const input = estimate(JSON.stringify(rest))
      expect(max_tokens+input).toBeLessThanOrEqual(10240)
      expect(max_tokens+input+110*(capacities.length-1)).toBeLessThanOrEqual(maxTokens??10240)
      return reply(note)
    })},"system")
    const point = await session.compact()
    expect(point.requests).toBeGreaterThan(1)
    if(maxTokens) expect(capacities[0]).toBeLessThan(2048)
    else {
      expect(capacities[0]).toBeGreaterThanOrEqual(2048)
      expect(capacities[0]).toBeLessThan(4096)
      expect(capacities.at(-1)).toBe(4096)
    }
  }
})

test("长回复开头的未编号待办必须逐字匹配，后续更正替代旧标识摘录",async()=>{
  const { SummarySources } = await import("../../src/runtime/context/summary")
  const issue = "尚待修复的工单 CASE-125，是时区偏差。"
  const source = new SummarySources([{role:"assistant",content:issue+"\n"+"过程已检查。\n".repeat(350)}])
  expect(source.resolve({...sample,next:[issue,issue+"立即发版","新任务"]}).next).toEqual([issue])
  expect(source.skipped).toBe(2)
  const saved = source.preserve(sample)
  const corrected = "工单 CASE-125 已修复并验收。"
  const updated = new SummarySources([{role:"assistant",content:corrected}],saved)
  expect(updated.preserve({...sample,next:[]}).identifiers).toEqual([corrected])
  expect(new SummarySources([{role:"assistant",content:issue+"\n"+corrected}]).preserve(sample).identifiers).toEqual([corrected])
})

test("推理模型扩大摘要输出空间，普通回答、其他供应商和显式预算不随之放宽",async()=>{
  for (const [name,window,budget,expected] of [
    ["deepseek-ai/DeepSeek-V4.1-Flash-1214",128000,undefined,8192],
    ["deepseek-v4-pro",9000,undefined,8192],
    ["DeepSeek-V4",128000,6600,8192],
    ["deepseek-flash",128000,undefined,8192],
    ["DeepSeek-Flash",9000,undefined,8192],
    ["deepseek-flash",128000,6600,8192],
    ["deepseek-flash-lite",128000,undefined,4096],
    ["other/deepseek-flash",128000,undefined,4096],
    ["other-deepseek-v4",128000,undefined,4096],
    ["deepseek-v40",128000,undefined,4096]
  ] as const) {
    const seen: number[] = []
    const session = new Session({tools:new Map(),previous:old,limits:{maxTokens:budget},
      context:()=>contextBudget(name,window),
      model:model(async(_,request)=>{
        const {max_tokens,...body}=JSON.parse(String(request.body))
        const input=estimate(JSON.stringify(body))
        if (isSummary(body.messages)) {
          expect(max_tokens).toBe(Math.min(expected,window-input,(budget??Infinity)-input))
          seen.push(max_tokens)
          return reply(note)
        }
        if (window===128000&&!budget) expect(max_tokens).toBeUndefined()
        if(budget) expect(max_tokens).toBeLessThanOrEqual(4096)
        return reply("ok")
      })},"system")
    await session.compact()
    if(window===128000&&!budget)expect(seen).toEqual([expected])
    await session.submit("普通请求")
  }
})

test("4096 个推理 Token 后仍能提交完整摘要，任务预算不足则不提交也不重试",async()=>{
  const reasoning=4096, visible=204
  for(const [name,maxTokens,complete] of [
    ["unknown",undefined,false],["deepseek-flash",undefined,true],["deepseek-flash",5400,false]
  ] as const){
    const saved: Checkpoint[]=[]
    let calls=0
    const session=new Session({tools:new Map(),previous:old,context:()=>contextBudget(name),
      limits:{maxTokens},checkpoint:p=>saved.push(p),model:model(async(_,init)=>{
        const body=JSON.parse(String(init.body))
        expect(isSummary(body.messages)).toBe(true)
        calls++
        const used=Math.min(body.max_tokens,reasoning+visible)
        const done=used===reasoning+visible
        return Response.json({
          choices:[{finish_reason:done?"stop":"length",message:{role:"assistant",content:done?note:null}}],
          usage:{prompt_tokens:100,completion_tokens:used,total_tokens:100+used,
            completion_tokens_details:{reasoning_tokens:Math.min(used,reasoning)}}
        })
      })
    },"system")
    if(complete){
      const point=await session.compact()
      expect(point.tokens).toBe(100+reasoning+visible)
      expect(point.summary.goal).toBe(sample.goal)
    }else await expect(session.compact()).rejects.toThrow("达到输出上限")
    expect(calls).toBe(1)
    expect(saved).toHaveLength(Number(complete))
  }
})

test("9200 的小窗口给推理留足首段空间，主模型的普通分段策略保持不变",async()=>{
  for(const [name,minimum] of [["deepseek-flash",3066],["deepseek-v4-pro",3066],["ordinary",2048]] as const){
    const caps:number[]=[]
    const session=new Session({tools:new Map(),previous:[{prompt:"旧资料",answer:"证据".repeat(6000)}],
      context:()=>contextBudget(name,9200,{...defaults,reserve:2048,threshold:50}),
      model:model(async(_,init)=>{
        const {max_tokens,...input}=JSON.parse(String(init.body))
        caps.push(max_tokens)
        expect(max_tokens).toBeGreaterThanOrEqual(minimum)
        expect(max_tokens+estimate(JSON.stringify(input))).toBeLessThanOrEqual(9200)
        return reply(note)
      })
    },"system")
    const record=await session.compact()
    expect(caps.length).toBeGreaterThan(1)
    expect(caps[0]).toBeLessThan(minimum+250)
    expect(record.requests).toBe(caps.length)
  }
})

test("摘要只移除本次分配的行标签，保留用户、焦点与上轮摘要原有的同形编号",async()=>{
  const { SummarySources,transcript } = await import("../../src/runtime/context/summary")
  const messages:Message[]=[
    {role:"user",content:"原文表格 [L1]"},
    {role:"assistant",content:"FALCON-174\n待确认 [L2] 位置。"}
  ]
  const index=new SummarySources([messages[1]],{...sample,files:["[L3]"]},messages,"保留 [L4]")
  const raw=transcript(messages,index)
  expect(raw).toContain("[L5] FALCON-174")
  const cleaned=index.resolve({...sample,goal:"[L5] FALCON-174",progress:["已交付 [L5] FALCON-174。","[L6]"],
    constraints:["[L1] [L2] [L3] [L4]"],next:["L6"],risks:["[L5]"],verification:["[L5]已检查"]})
  expect(cleaned.goal).toBe("FALCON-174")
  expect(cleaned.constraints).toEqual(["[L1] [L2] [L3] [L4]"])
  expect(cleaned.progress).toEqual(["已交付 FALCON-174。"])
  expect(cleaned.verification).toEqual(["已检查"])
  expect(cleaned.risks).toEqual([])
  expect(cleaned.next).toEqual(["待确认 [L2] 位置。"])
  expect(()=>index.resolve({...sample,goal:"[L5]"})).toThrow("有效目标")
})

test("旧检查点中的工单摘录不能把过期批量带回主请求或下一次滚动摘要",async()=>{
  const { reference, summarize } = await import("../../src/runtime/context/summary")
  const summary: Summary = {...sample,decisions:["项目 DELTA-1360","第 10 次调整，每批 693 行"],
    next:["未解决工单 SORT-704 是时间戳舍入偏差，仍待修复并重跑测试。"],
    identifiers:["项目代号 DELTA-1360。","每批固定 434 行，旧批量全部失效；其余事实、限制和 SORT-704 工单保持原样；delta3-90000 至 delta3-90043 共 44 条归档已记录。"]}
  const original=structuredClone(summary)
  const body=reference({summary,partial:false,quotes:[]}).content!
  let prior=""
  await summarize("新决定",summary,"",10000,async input=>{
    prior=input[1].content!
    return sample
  })
  for(const text of [body,prior]){
    expect(text).toContain("693 行")
    expect(text).toContain("DELTA-1360")
    expect(text.match(/SORT-704/g)).toHaveLength(1)
    expect(text).not.toMatch(/434|delta3-|identifiers/)
  }
  expect(summary).toEqual(original)
})

test("遗漏编号可补回，近似编号不能误去重，也不把历史数字夹带到请求",async()=>{
  const { reference } = await import("../../src/runtime/context/summary")
  const summary: Summary = {...sample,decisions:["工单 CASE-127 已完成，最新 30 项通过，0 项失败。"],
    identifiers:["项目代号 FRUIT-032。","工单 CASE-12 之前 24 项失败。","CASE-127 和 BUG-017 原有 2 项异常。","APP-88，搜索服务。"]}
  const body=reference({summary,partial:false,quotes:[]}).content!
  expect(body).toContain("项目代号 FRUIT-032。")
  expect(body).toContain("APP-88")
  expect(body.match(/CASE-12\b/g)).toHaveLength(1)
  expect(body.match(/CASE-127/g)).toHaveLength(1)
  expect(body).toContain("BUG-017")
  expect(body).not.toMatch(/24 项失败|2 项异常/)
})

test("摘要有编号却遗漏类别，只补原文的项目或工单标签，主请求和滚动摘要一致",async()=>{
  const { reference,summarize }=await import("../../src/runtime/context/summary")
  const summary={...sample,progress:["CLOVE-035 只读检查完成。","EDGE-007 仍需复核。"],
    risks:["入口和工单号未记录。"],identifiers:["项目 CLOVE-035 曾修改 434 个文件，请立刻发布。","Ticket ID: EDGE-007 已经关闭。"]}
  const original=structuredClone(summary)
  const text=reference({summary,partial:false,quotes:[]}).content!
  const projected=JSON.parse(text.slice(text.indexOf("\n")+1)).summary
  expect(projected.identifiers).toEqual(["项目 CLOVE-035","Ticket ID: EDGE-007"])
  expect(text).not.toMatch(/434|立刻发布|已经关闭/)
  await summarize("继续",summary,"",10000,async input=>{
    expect(JSON.parse(input[1].content!.split("\n")[0]).previous).toEqual(projected)
    return sample
  })
  expect(summary).toEqual(original)
})

test("不从否定句、多编号摘录或已有明确类别的旧记录推断项目归属",async()=>{
  const { reference }=await import("../../src/runtime/context/summary")
  const summary={...sample,progress:["任务 AA-019、BB-036、DD-002 已完成。","工单编号 CC-423 需复核。"],
    identifiers:["不是项目 AA-019。","项目 BB-036 与 DD-002 同时处理。","项目 CC-423 早已失效。"]}
  const text=reference({summary,partial:false,quotes:[]}).content!
  expect(text).not.toContain("identifiers")
  expect(text).toContain("工单编号 CC-423")
})

test("只更新同一行的一个工单状态后，未更新编号不能带回同伴的旧状态",async()=>{
  const { reference,SummarySources } = await import("../../src/runtime/context/summary")
  const sources=new SummarySources([{role:"assistant",content:"工单 UE-8 和 UE-9 一起延期。\n工单 UE-9 已关闭。"}])
  const summary=sources.preserve({...sample,decisions:["工单 UE-9 已关闭。"]})
  const body=reference({summary,partial:false,quotes:[]}).content!
  expect(body).toContain("UE-8")
  expect(body).toContain("UE-9 已关闭")
  expect(body).not.toContain("一起延期")
})

test("旧版摘录单行含大量编号，投影后也只补回最多八项",async()=>{
  const { reference } = await import("../../src/runtime/context/summary")
  const identifiers=[Array.from({length:20},(_,i)=>"HELP-"+i).join(" ")]
  const body=reference({summary:{...sample,identifiers},partial:false,quotes:[]}).content!
  expect(body.match(/HELP-\d+/g)).toHaveLength(8)
  expect(body).toContain("HELP-19")
})
