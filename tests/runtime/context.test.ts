import { expect, test } from "bun:test"
import { chatModel, type Message } from "../../src/providers/model"
import { Session, type Event } from "../../src/runtime/session"
import { ContextManager } from "../../src/runtime/context/manager"
import { TaskMeter } from "../../src/runtime/budget/meter"
import { OutputStore } from "../../src/runtime/output/store"
import { contextBudget, defaults } from "../../src/runtime/context/policy"
import { pruneTools, type Turn } from "../../src/runtime/context/prune"

function batch(name: string, output: string, args = "{}", ok=true): Message[] {
  return [{ role:"assistant", content:null, tool_calls:[
    { id:"same-id", type:"function", function:{ name, arguments:args } }
  ] },{ role:"tool", tool_call_id:"same-id", content:JSON.stringify({ok,output}) }]
}

const read = (text:string, offset=1) => batch("read_file", text, JSON.stringify({path:"a",offset}))
const large = "一段文件内容".repeat(200)

test("only actual cache hits defer early pruning, never window pressure or hard limits",()=>{
  const policy=contextBudget("custom",200_000)
  const memory=new ContextManager("system")
  const meter=new TaskMeter()
  meter.record({usage:{prompt_tokens:50000,completion_tokens:10,prompt_cache_hit_tokens:40000}})
  expect(meter.warmPrefix).toBeTrue()
  expect(memory.stage(50000,policy,meter.warmPrefix)).toBeUndefined()
  expect(memory.stage(80000,policy,meter.warmPrefix)).toBe("long")
  expect(memory.stage(62000,contextBudget("small",100000),true)).toBe("duplicates")
  expect(memory.stage(76000,contextBudget("small",100000),true)).toBe("auto")
  meter.record({usage:{prompt_tokens:50000,completion_tokens:10}})
  expect(meter.warmPrefix).toBeFalse()
  expect(new ContextManager("system").stage(50000,policy,meter.warmPrefix)).toBe("long")
  meter.record({usage:{prompt_tokens:50000,prompt_cache_hit_tokens:49000}})
  expect(meter.warmPrefix).toBeFalse()
})

test("同批次内配对，重复读只折叠相同范围及内容，自动保护最近三批", () => {
  const messages = [...read(large), ...read(large,2), ...read(large+"changed"), ...read(large), ...read(large), ...read(large)]
  const turn: Turn = { id:"1", messages }
  const before = messages.slice()
  expect(pruneTools([turn],"duplicates").count).toBe(1)
  expect(messages[0]).toBe(before[0])
  expect(messages[1].content).toContain("Duplicate")
  expect(messages.slice(2)).toEqual(before.slice(2))
  expect(pruneTools([turn],"duplicates").count).toBe(0)
})

test("手动清理预览没有副作用，保留失败、提问、计划及最近一次输出，可回读原结果", async () => {
  const store = new OutputStore()
  const messages = [...batch("ask_user",large), ...batch("shell",large,"{}",false), ...batch("update_plan",large),
    ...batch("shell","PRE"+large+"POST"), ...batch("shell",large)]
  const previous = messages.slice()
  const turns = [{ id:"1", messages }]
  const preview = pruneTools(turns,"manual",store,true)
  expect(messages).toEqual(previous)
  expect(preview.count).toBe(1)
  expect(pruneTools(turns,"manual",store)).toEqual(preview)
  expect(messages.slice(0,7)).toEqual(previous.slice(0,7))
  expect(messages.slice(-2)).toEqual(previous.slice(-2))
  const id = messages[7].content!.match(/output_id=([a-f0-9-]+)/)![1]
  expect(await store.reader.run({ output_id:id },AbortSignal.timeout(5000))).toContain("PRE"+large+"POST")
  expect(pruneTools(turns,"manual",store).count).toBe(0)
})

test("真实请求在发出前重建，只发一次，保持原始配对和插话", async () => {
  const events: Event[] = []
  const requests: {messages: Message[]}[] = []
  const tools = new Map()
  const { z } = await import("zod")
  tools.set("read_file",{description:"read",input:z.object({}),run:async()=>large})
  const model = chatModel("https://example.org/v1","demo","",tools,async (_,init)=>{
    requests.push(JSON.parse(String(init.body)))
    const done = requests.length === 5
    const message = done ? {role:"assistant",content:"ok"} : batch("read_file",large)[0]
    return Response.json({choices:[{finish_reason:done?"stop":"tool_calls",message}]})
  })
  const session = new Session({ model, tools, context:()=>contextBudget("demo",6200,{...defaults,reserve:500}),
    emit:e=>{ events.push(e); if (e.type === "step" && e.number === 1) session.steer("additional") } }, "system")
  await session.submit("first")
  expect(events.filter(e=>e.type==="prune")).toHaveLength(1)
  expect(requests.length).toBe(5)
  expect(JSON.stringify(requests.at(-1))).toContain("Duplicate")
  expect(requests.at(-1)!.messages.filter(m=>m.role==="tool").length).toBe(4)
  expect(requests.at(-1)!.messages.filter(m=>m.role==="user").map(m=>m.content)).toEqual(["first","additional"])
})

test("超出输入预算且没有可清理历史时不发送网络请求，禁止清理执行中的任务", async () => {
  let sent = false
  const model = chatModel("https://example.org/v1","demo","",new Map(),async ()=>{sent=true;return Response.json({})})
  const session = new Session({model,tools:new Map(),context:()=>contextBudget("demo",1024)}, "system")
  const task = session.submit(large)
  expect(()=>session.prune()).toThrow()
  await expect(task).rejects.toThrow(/超过可用输入/)
  expect(sent).toBe(false)
})

test("内置 read_file 按同一文件版本、范围与内容去重，不暴露内部版本和真实路径",async()=>{
  const { mkdtemp,writeFile,rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { workspace } = await import("../../src/tools")
  const { schedule } = await import("../../src/runtime/scheduler")
  const { toolMessage } = await import("../../src/runtime/context/prune")
  const root = await mkdtemp(join(tmpdir(),"pomelo-read-"))
  const file = join(root,"sample")
  const tools = await workspace(root)
  try {
    const messages: Message[] = []
    const read = async (args: string)=>{
      const call = { id:"read",type:"function" as const,function:{name:"read_file",arguments:args} }
      const [result] = await schedule([call],tools,AbortSignal.timeout(5000))
      expect(result.ok).toBe(true)
      expect(result.readIdentity).toBeDefined()
      messages.push({role:"assistant",tool_calls:[call],content:null},toolMessage(result))
    }
    const same = '{"path":"sample","limit":1}'
    await writeFile(file,large+"\nsecond-A")
    await read(same)
    await writeFile(file,large+"\nchanged-second-B")
    await read(same)
    await read('{"limit":1,"offset":1,"path":"./sample"}')
    await read(same)
    await read(same)
    const turns = [{id:"one",messages}]
    expect(pruneTools(turns,"duplicates").count).toBe(1)
    expect(messages[1].content).toContain(large)
    expect(messages[3].content).toContain("Duplicate")
    expect(JSON.stringify(messages)).not.toContain(root)
    expect(JSON.stringify(messages)).not.toContain("readIdentity")
  } finally { tools.dispose(); await rm(root,{recursive:true,force:true}) }
})

test("删除一轮只回收该轮输出 ID，其他轮的工具和助手对象保持原样",async()=>{
  const { ContextManager } = await import("../../src/runtime/context/manager")
  const store = new OutputStore(200)
  const m = new ContextManager("system",store)
  const first = m.begin("old","a")
  first.messages.push(...read(large),{role:"assistant",content:"ok"})
  m.begin("discard","b").messages.push(...batch("shell","secret"),{role:"assistant",content:"secret-answer"})
  const a = store.put("useful","a"), b = store.put("discarded","b")
  const kept = m.without("b",[{id:"a",prompt:"old",answer:"ok"}])
  expect(kept.turns[0]).toBe(first)
  expect(kept.project().messages[2]).toBe(first.messages[1])
  expect(JSON.stringify(kept.project())).not.toContain("secret")
  expect(store.has(a)).toBe(true)
  expect(store.has(b)).toBe(false)
  expect(await store.reader.run({output_id:a},AbortSignal.timeout(5000))).toContain("useful")
})
