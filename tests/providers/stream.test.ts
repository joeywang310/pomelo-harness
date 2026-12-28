import { expect, test } from "bun:test"
import { customProvider } from "../../src/providers/catalog"
import type { Protocol } from "../../src/providers/stream"

function stream(protocol: Protocol, events: unknown[]) {
  const chunks: string[] = []
  let target = ""
  const model = customProvider({ name:"test", models:["m"], protocol, base:"https://example.org/v1" }, async (url, init) => {
    target = url
    if (protocol !== "gemini" && !JSON.parse(String(init.body)).stream) throw Error()
    const bytes = new TextEncoder().encode(events.map(e => "data: " + JSON.stringify(e) + "\r\n\r\n").join(""))
    return new Response(new ReadableStream({ start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    } }), { headers: { "Content-Type":"text/event-stream" } })
  }).create("m", new Map())
  const reply = model([{ role:"user", content:"hello" }], new AbortController().signal, undefined, undefined, s=>chunks.push(s))
  return { reply, chunks, url:()=>target }
}

test("Chat 分片工具参数与推理字段", async () => {
  const { reply, chunks } = stream("openai", [
    { choices:[{delta:{reasoning_content:"hidden",content:"中文",tool_calls:[{index:0,id:"id",function:{name:"read",arguments:"{"}}]}}] },
    { choices:[{delta:{tool_calls:[{index:0,function:{arguments:"}"}}]},finish_reason:"tool_calls"}] },
    { choices:[],usage:{total_tokens:10} }
  ])
  expect((await reply).tool_calls?.[0].function.arguments).toBe("{}")
  expect(chunks).toEqual(["中文"])
})

test("Claude 仅显示可见文本，等待工具输入闭合", async () => {
  const { reply, chunks } = stream("anthropic", [
    {type:"content_block_start",index:0,content_block:{type:"thinking",thinking:"",signature:""}},
    {type:"content_block_delta",index:0,delta:{type:"thinking_delta",thinking:"hidden"}},
    {type:"content_block_stop",index:0},
    {type:"content_block_start",index:1,content_block:{type:"text",text:""}},
    {type:"content_block_delta",index:1,delta:{type:"text_delta",text:"你好"}},
    {type:"content_block_stop",index:1},
    {type:"content_block_start",index:2,content_block:{type:"tool_use",id:"call",name:"read",input:{}}},
    {type:"content_block_delta",index:2,delta:{type:"input_json_delta",partial_json:'{"n":1}'}},
    {type:"content_block_stop",index:2},
    {type:"message_delta",delta:{stop_reason:"tool_use"}},
    {type:"message_stop"}
  ])
  expect((await reply).tool_calls?.[0].function.arguments).toBe('{"n":1}')
  expect(chunks).toEqual(["你好"])
})

test("Gemini 流式地址与思考片段过滤", async () => {
  const { reply, chunks, url } = stream("gemini", [
    { candidates:[{content:{parts:[{text:"hidden",thought:true},{text:"你"}]}}] },
    { candidates:[{content:{parts:[{text:"好"}]},finishReason:"STOP"}] }
  ])
  expect((await reply).content).toBe("你好")
  expect(url()).toEndWith(":streamGenerateContent?alt=sse")
  expect(chunks).toEqual(["你","好"])
})

test("Responses 缺少完成事件时不可提交部分答案", async () => {
  const { reply, chunks } = stream("responses", [{type:"response.output_text.delta",delta:"未完成"}])
  await expect(reply).rejects.toThrow("流式响应中断")
  expect(chunks).toEqual(["未完成"])
})

test("Chat 并行调用的分片交叉到达，最终按 index 还原工具顺序与成对参数",async()=>{
  const call=(index:number,id:string,name:string)=>({index,id,type:"function",function:{name,arguments:'{"path":"'}})
  const path=(index:number,name:string)=>({index,function:{arguments:name+'"}'}})
  const {reply,chunks}=stream("openai",[
    { choices:[{delta:{tool_calls:[call(1,"B","write_file")]}}] },
    { choices:[{delta:{tool_calls:[call(0,"A","read_file"),path(1,"结果🍊.txt")]}}] },
    { choices:[{delta:{tool_calls:[path(0,"输入.txt")]},finish_reason:"tool_calls"}] }
  ])
  expect((await reply).tool_calls?.map(t=>[t.id,t.function.name,JSON.parse(t.function.arguments)])).toEqual([
    ["A","read_file",{path:"输入.txt"}],["B","write_file",{path:"结果🍊.txt"}]
  ])
  expect(chunks).toEqual([])
})

test("Chat 非法分片序号不可触发工具，常规单项省略序号仍可解析",async()=>{
  const fragment={id:"read",function:{name:"list_dir",arguments:"{}"}}
  const run=(index?:unknown)=>stream("openai",[
    {choices:[{delta:{tool_calls:[{...fragment,index}]},finish_reason:"tool_calls"}]}
  ]).reply
  expect((await run()).tool_calls?.[0].id).toBe("read")
  for(const invalid of [-1,"x",0.25,Number.MAX_SAFE_INTEGER+1])await expect(run(invalid)).rejects.toThrow("中断")
})

test("Claude 未闭合或重复开始的工具块不能形成可执行调用，空参数仍需闭合",async()=>{
  const call={type:"content_block_start",index:0,content_block:{type:"tool_use",id:"call",name:"list_dir",input:{}}}
  const stop={type:"content_block_stop",index:0}
  const run=(events:object[])=>stream("anthropic",[...events,
    {type:"message_delta",delta:{stop_reason:"tool_use"}},{type:"message_stop"}
  ]).reply
  expect((await run([call,stop])).tool_calls?.[0].function.arguments).toBe("{}")
  for(const invalid of [[call],[call,call,stop],[call,stop,stop]])await expect(run(invalid)).rejects.toThrow("中断")
})

test("SSE 处理 CR、LF、CRLF、注释、多行 data 和跨片字符，截断 UTF-8 必须失败",async()=>{
  const chat = (data:string,final?:Uint8Array) => customProvider(
    {name:"fixture",models:["m"],protocol:"openai",base:"https://example.org/v1"},
    async()=>new Response(new ReadableStream({start(c) {
      for(const b of new TextEncoder().encode(data))c.enqueue(Uint8Array.of(b))
      if(final)c.enqueue(final)
      c.close()
    }}),{headers:{"content-type":"text/event-stream"}})
  ).create("m",new Map())([{role:"user",content:"test"}],AbortSignal.timeout(5000),undefined,undefined,()=>{})
  const events=[": comment","","event: message","data: {\"choices\":[","data: {\"delta\":{\"content\":\"🍐\"}}]}","",
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',"","data: [DONE]","",""]
  for(const nl of ["\n","\r\n","\r"])expect((await chat(events.join(nl))).content).toBe("🍐")
  await expect(chat(events.slice(0,8).join("\n"),Uint8Array.of(0xf0,0x9f))).rejects.toThrow("中断")
})

test("256 组随机网络分片与行尾组合均只交付一次，同时保留最终用量",async()=>{
  const { readStream }=await import("../../src/providers/stream")
  let seed=847633
  const next=(n:number)=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)%n)
  for(let i=0;i<256;i++){
    const nl=()=>["\r","\n","\r\n"][next(3)]
    const block=(item:unknown)=>{
      const eol=nl()
      return ": ping"+nl()+"data: "+JSON.stringify(item)+eol+eol
    }
    const pieces=["你","🍐","答案"+i]
    const s=pieces.map(content=>block({choices:[{delta:{content}}]})).join("")+
      block({choices:[{delta:{},finish_reason:"stop"}]})+
      block({choices:[],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}})+
      "data: [DONE]\r\n\r\n"
    const data=new TextEncoder().encode(s),seen:string[]=[]
    const response=new Response(new ReadableStream({start(c){
      for(let j=0;j<data.length;){
        const size=next(24)+1
        c.enqueue(data.subarray(j,j+size))
        j+=size
      }
      c.close()
    }}))
    const result=await readStream(response,"openai",x=>seen.push(x)) as {
      choices:{message:{content:string}}[],usage:{total_tokens:number}
    }
    expect(seen).toEqual(pieces)
    expect(result.choices[0].message.content).toBe(pieces.join(""))
    expect(result.usage.total_tokens).toBe(15)
  }
})

test("流式参数分片缺失时中止，后续文字不能补成一次 Claude 工具执行",async()=>{
  const {reply}=stream("anthropic",[
    {type:"content_block_start",index:0,content_block:{type:"tool_use",name:"list_dir",id:"a",input:{}}},
    {type:"content_block_delta",index:0,delta:{type:"input_json_delta",partial_json:'{"path":"src"'}},
    {type:"content_block_stop",index:0},
    {type:"message_delta",delta:{stop_reason:"tool_use"}},
    {type:"message_stop"}
  ])
  await expect(reply).rejects.toThrow("中断")
})

test("完整 SSE 数据帧刷新等待时间，心跳和隐藏字段不会进入用户输出", async()=>{
  const {readStream}=await import("../../src/providers/stream")
  const events=[
    {choices:[{delta:{reasoning_content:"private"}}]},
    {choices:[{delta:{content:"完成"},finish_reason:"stop"}]},
    {choices:[],usage:{total_tokens:45}}
  ]
  const response=new Response(": heartbeat\n\n"+events.map(e=>"data: "+JSON.stringify(e)+"\n\n").join("")+"data: [DONE]\n\n")
  let count=0
  const chunks:string[]=[]
  await readStream(response,"openai",s=>chunks.push(s),()=>count++)
  expect(count).toBe(3)
  expect(chunks).toEqual(["完成"])
})

test("长响应期间用户停止仍立即中止请求，不会自动重发",async()=>{
  const {postModel}=await import("../../src/providers/model")
  for (const stream of [false,true]) {
    let requests=0
    const controller=new AbortController()
    const result=postModel("https://example.invalid",{}, {},controller.signal,async (_,init)=>{
      requests++
      controller.abort(Error("用户停止"))
      init.signal!.throwIfAborted()
      throw Error("signal was not forwarded")
    },undefined,undefined,"openai",stream ? ()=>{} : undefined)
    await expect(result).rejects.toThrow("用户停止")
    expect(requests).toBe(1)
  }
})
