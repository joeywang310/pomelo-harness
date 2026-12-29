import { expect, spyOn, test } from "bun:test"
import { provider, connect } from "../../src/providers/config"
import { chatModel } from "../../src/providers/model"
import { Session } from "../../src/runtime/session"
import { workspace } from "../../src/tools"

// 使用无效的测试令牌并拦截传输层。即使开发机上配置了其他网关，测试也不能发出外部请求。
test("DeepSeek uses its own endpoint and preserves reasoning only in model history", async () => {
  const requests: { messages: { reasoning_content?: string; tool_call_id?: string }[] }[] = []
  const urls: string[] = []
  const events: unknown[] = []
  const host: { fetch(url: string, init?: RequestInit): Promise<Response> } = globalThis
  const fetcher = spyOn(host, "fetch").mockImplementation(async (url, init) => {
    urls.push(String(url))
    expect(init?.redirect).toBe("error")
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-only")
    if (!init?.body) return Response.json({ data: [{ id: "deepseek-flash" }] })
    requests.push(JSON.parse(String(init.body)))
    const first = requests.length === 1
    const call = { id: "plan", type: "function", function: {
      name: "update_plan", arguments: JSON.stringify({ steps: [{ text: "check", status: "completed" }] })
    } }
    return Response.json({ choices: [{
      finish_reason: first ? "tool_calls" : "stop",
      message: { role: "assistant", content: first ? null : "done", tool_calls: first ? [call] : null,
        reasoning_content: "internal-" + requests.length }
    }] })
  })
  try {
    const tools = await workspace(process.cwd())
    const source = await provider("test-only")
    expect(source.choices).toEqual(["deepseek-flash"])
    expect(JSON.stringify(source)).not.toContain("test-only")
    const { model } = await connect(tools, undefined, source)
    const log: unknown[] = []
    const session = new Session({ tools, model, emit: event => events.push(event), observe: event => log.push(event) }, "system")
    await session.submit("plan")
    await session.submit("again")
    expect(urls[0]).toBe("https://api.deepseek.com/models")
    expect(urls.slice(1)).toEqual(Array(3).fill("https://api.deepseek.com/chat/completions"))
    expect(JSON.stringify(requests[0])).not.toContain('"$schema"')
    expect(JSON.stringify(requests[0])).toContain('"additionalProperties":false')
    expect(JSON.stringify(log)).toContain("replayedReasoning")
    expect(requests[1].messages.at(-2)?.reasoning_content).toBe("internal-1")
    expect(requests[1].messages.at(-1)?.tool_call_id).toBe("plan")
    expect(requests[2].messages.at(-2)?.reasoning_content).toBe("internal-2")
    expect(JSON.stringify(events)).not.toContain("internal-")
    expect(log).toHaveLength(6)
    expect(JSON.stringify(log)).not.toContain("reasoning_content")
    expect(JSON.stringify(log)).not.toContain("internal-")
    expect(JSON.stringify(log)).not.toContain("test-only")
    expect(JSON.stringify(log)).toContain("tool_call_id")
  } finally { fetcher.mockRestore() }
})

test("HTTP failures do not leak credentials, request URLs or gateway response bodies", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return new Response("private response", { status: 401 })
  } })
  try {
    const model = chatModel(server.url.href + "private-url", "test", "private-token", new Map())
    const error = await model([], new AbortController().signal).then(() => "", e => String(e))
    expect(error).toContain("401")
    expect(error).not.toContain("private")
  } finally { server.stop(true) }
})

test("区分模型权限、密钥并发和额度错误，不回显错误正文或自动重试",async()=>{
  for(const [status,code,hint] of [
    [403,"free_token_model_not_free","当前免费密钥不支持该模型"],
    [403,"free_token_model_not_free-private","检查密钥和模型访问权限"],
    [429,"free_token_model_not_free","检查额度或稍后重试"],
    [429,"free_token_daily_limit_reached","当前免费密钥已达每日限额。服务建议等待 1 秒后再试。"],
    [429,"key_concurrency_limit_exceeded","当前密钥的并发请求已达上限"],
    [429,"insufficient_quota","当前额度不足"],
    [429,"key_concurrency_limit_exceeded-private","检查额度或稍后重试"],
    [429,undefined,"检查额度或稍后重试"],
    [401,"key_concurrency_limit_exceeded","检查密钥和模型访问权限"]
  ] as const){
    let sent=0
    const model=chatModel("https://example.org/private","demo","private-token",new Map(),async()=>{
      sent++
      const data=code?JSON.stringify({error:{code,message:"private-key: key_concurrency_limit_exceeded"}}):"private: not JSON"
      return new Response(data,{status,headers:{"Content-Type":"application/json","Retry-After":"1"}})
    })
    const message=await model([],AbortSignal.timeout(1000)).then(()=>"",(e:Error)=>e.message)
    expect(sent).toBe(1)
    expect(message).toContain("HTTP "+status)
    expect(message).toContain(hint)
    expect(message).not.toMatch(/private|key_concurrency|free_token/)
  }
})

test("每日限额只展示可核验的 Retry-After 时长，忽略过期、异常和包含私密内容的值",async()=>{
  for (const [header,hint] of [
    ["6211","1 小时 44 分钟"], ["3600","1 小时后"], ["65","2 分钟"],
    [new Date(Date.now()+30*60*1000).toUTCString(),"30 分钟"],
    [undefined,"重置后"], ["0","重置后"], ["-5","重置后"], ["9999999999","重置后"],
    ["Fri, 01 Jan 2010 00:00:00 GMT","重置后"], ["Fri, 01 Xxx 2099 00:00:00 GMT","重置后"],
    ["6211 private","重置后"]
  ] as const) {
    const model=chatModel("https://example.org","demo","private",new Map(),async()=>
      Response.json({error:{code:"free_token_daily_limit_reached",message:"private"}},{
        status:429,headers:header?{"Retry-After":header}:{}
      }))
    const message=await model([],AbortSignal.timeout(1000)).then(()=>"",(e:Error)=>e.message)
    expect(message).toContain("每日限额")
    expect(message).toContain(hint)
    expect(message).not.toContain("private")
  }
})
