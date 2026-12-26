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
