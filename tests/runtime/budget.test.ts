import { expect, test } from "bun:test"
import { Session, workspace } from "../../src"
import { chatModel, type Model } from "../../src/providers/model"
import { anthropicModel } from "../../src/providers/anthropic"
import { geminiModel } from "../../src/providers/gemini"
import { TaskMeter, type Stats } from "../../src/runtime/budget/meter"
import { usageOf, costOf } from "../../src/runtime/budget/usage"
import { estimate } from "../../src/runtime/output/render"

const signal = AbortSignal.timeout(10_000)

test("usage normalizes cache and reasoning without counting them twice", () => {
  const a = usageOf({ usage: {
    prompt_tokens: 100, completion_tokens: 50, total_tokens: 150,
    prompt_tokens_details: { cached_tokens: 75 }, completion_tokens_details: { reasoning_tokens: 10 }
  } })
  const b = usageOf({ usage: {
    input_tokens: 25, cache_read_input_tokens: 75, output_tokens: 50
  } })
  const c = usageOf({ usageMetadata: {
    promptTokenCount: 100, cachedContentTokenCount: 75, candidatesTokenCount: 40,
    thoughtsTokenCount: 10, totalTokenCount: 150
  } })
  for (const { usage, estimated } of [a, b, c]) {
    expect(usage).toMatchObject({ input: 25, cacheRead: 75, output: 50, total: 150 })
    expect(estimated).toBeFalse()
    expect(costOf(usage, { input: 2, output: 4, cacheRead: 1 })).toBeCloseTo(325 / 1e6, 10)
  }
  expect(c.usage.reasoning).toBe(10)
  expect(a.usage.reasoning).toBe(10)
  expect(usageOf({ usage: { input_tokens: 1, cache_creation_input_tokens: 2, output_tokens: 3 } }).reported).toBe(6)
  expect(usageOf({}, 10, 5)).toMatchObject({ estimated: true, usage: { input: 10, total: 15 } })
  expect(usageOf({ usage: { total_tokens: 99 } }, 55, 20)).toMatchObject({ estimated: true, usage: { total: 99 } })
})

test("budget refusal happens before HTTP, accepted extension is local to the task", async () => {
  const tools = new Map()
  const body = { prompt: "hello" }
  const tokens = estimate(JSON.stringify(body))
  let requests = 0
  const model = chatModel("https://example.org", "test", "fake", tools, async () => {
    requests++
    return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "done" } }] })
  })
  const session = new Session({ model, tools, limits: { maxTokens: 1 } }, "test")
  await expect(session.submit("test")).rejects.toThrow("预算不足")
  expect(requests).toBe(0)
  const original = { maxTokens: tokens }
  const notices: Stats[] = []
  const meter = new TaskMeter(original, undefined, async question => question.includes("增加至"), s => notices.push(s))
  expect(await meter.prepare(body, signal)).toBe(tokens)
  expect(notices.at(-1)?.limits.maxTokens).toBe(2 * tokens)
  expect(original.maxTokens).toBe(tokens)
  expect(() => new TaskMeter({ maxCostUSD: 1 })).toThrow("单价")
})

test("cost limits cap the next output, real usage is recorded and warnings are delivered once per threshold", async () => {
  const history: Stats[] = []
  const m = new TaskMeter({ maxCostUSD: 0.001 }, { input: 1, output: 2 }, undefined, s => history.push(s))
  const cap = await m.prepare({}, signal)
  expect(cap).toBe(499)
  m.record({ usage: { prompt_tokens: 600, completion_tokens: 100 } })
  expect(history.at(-1)?.costUSD).toBeCloseTo(0.0008, 8)
  expect(m.warning()).toContain("80%")
  expect(m.warning()).toBeUndefined()
  expect(await m.prepare({}, signal)).toBe(99)
  m.record({ usage: { prompt_tokens: 100, completion_tokens: 50 } })
  expect(m.warning()).toContain("优先")
  await expect(m.prepare({}, signal)).rejects.toThrow("费用")
})

test("all three adapters include provider-specific output limits and account without HTTP logs", async () => {
  for (const kind of ["openai", "anthropic", "gemini"] as const) {
    const stats: Stats[] = []
    const tools = new Map()
    let cap = 0
    const http = async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      cap = body.max_completion_tokens ?? body.max_tokens ?? body.generationConfig?.maxOutputTokens
      return Response.json({
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "done" } }],
        stop_reason: "end_turn", content: [{ type: "text", text: "done" }],
        candidates: [{ finishReason: "STOP", content: { parts: [{ text: "done" }] } }],
        usage: { prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 }
      })
    }
    const model: Model = kind === "openai" ? chatModel("https://api.openai.com/v1", "test", "fake", tools, http) :
      kind === "anthropic" ? anthropicModel("https://example.org", "test", {}, tools, http) :
        geminiModel("https://example.org", "test", "fake", tools, http)
    const session = new Session({ tools, model, limits: { maxTokens: 500 }, emit: e => {
      if (e.type === "usage") stats.push(e.stats)
    } }, "test")
    await session.submit("task")
    expect(stats.at(-1)?.total).toBe(100)
    expect(stats.at(-1)?.costUSD).toBeUndefined()
    expect(cap).toBeGreaterThan(0)
    expect(cap).toBeLessThan(500)
  }
})

test("tool allowance rejects the entire batch and timeout aborts a pending model request", async () => {
  const tools = await workspace(process.cwd())
  let calls = 0
  const session = new Session({
    tools, limits: { maxToolCalls: 1 }, emit(e) { if (e.type === "call") calls++ },
    model: async () => ({ role: "assistant", content: null, tool_calls: ["a", "b"].map(id => ({
      id, type: "function", function: { name: "list_dir", arguments: "{}" }
    })) })
  }, "test")
  await expect(session.submit("task")).rejects.toThrow("工具调用次数")
  expect(calls).toBe(0)
  const timeout = new Session({
    tools, limits: { maxDurationMs: 30 }, model: async (_, signal) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
  }, "test")
  await expect(timeout.submit("slow")).rejects.toThrow("时长上限")
  expect(timeout.busy).toBeFalse()
})

test("actual usage above the estimate stops side effects before a tool is launched", async () => {
  for (const limits of [{ maxTokens: 5000 }, { maxCostUSD: 0.01 }]) {
    let launched = false
    const tools = await workspace(".")
    const model = chatModel("https://example.org", "test", "fake", tools, async () => Response.json({
      usage: { prompt_tokens: 20000, completion_tokens: 20 },
      choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null,
        tool_calls: [{ id: "a", type: "function", function: { name: "list_dir", arguments: "{}" } }]
      } }]
    }))
    const session = new Session({ tools, model, limits, price: { input: 1, output: 2 },
      emit: e => { if (e.type === "call") launched = true }
    }, "test")
    await expect(session.submit("task")).rejects.toThrow("预算不足")
    expect(launched).toBeFalse()
  }
})

test("an accepted extension of a tiny budget leaves room for an actual answer", async () => {
  const proposed: string[] = []
  const meter = new TaskMeter({ maxTokens: 1, maxCostUSD: 0.000001 }, { input: 1, output: 2 },
    async message => { proposed.push(message); return true })
  const cap = await meter.prepare({ text: "x".repeat(6000) }, signal)
  expect(proposed.length).toBe(2)
  expect(cap).toBeGreaterThanOrEqual(1023)
  expect(cap).toBeLessThanOrEqual(1024)
})

test("自动压缩后只剩 153 Token：按明确确认追加，拒绝则不继续，无确认通道维持硬上限",async()=>{
  const payload={text:"q".repeat(10000)}
  const spent=6030, reserved=1024
  const limit=spent+estimate(JSON.stringify(payload))+153
  for(const units of ["tokens","cost"]) for(const answer of ["yes","no","offline"]) {
    const prompts:string[]=[]
    const meter=new TaskMeter(units==="tokens"?{maxTokens:limit}:{maxCostUSD:limit/1e6},
      {input:1,output:1},answer==="offline"?undefined:async value=>{prompts.push(value);return answer==="yes"})
    meter.record({usage:{prompt_tokens:4710,completion_tokens:1320,total_tokens:spent}})
    const main=meter.scope({input:1,output:1},false,()=>20000,1860)
    if(answer==="no") await expect(main.prepare(payload,signal)).rejects.toThrow("预算不足")
    else {
      const cap=await main.prepare(payload,signal)
      if(answer==="yes") expect(cap).toBeGreaterThanOrEqual(reserved)
      else expect(cap).toBeCloseTo(153,-1)
    }
    expect(prompts.length).toBe(answer==="offline"?0:1)
    if(prompts.length) expect(prompts[0]).toContain("压缩后需为回答预留 1024 Token")
  }
})
