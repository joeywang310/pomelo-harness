import { expect, test } from "bun:test"
import { z } from "zod"
import { customProvider } from "../../src/providers/catalog"
import { usageOf } from "../../src/runtime/budget/usage"
import { endpoint } from "../../desktop/settings/providers"
import type { Message } from "../../src/providers/model"

const config = { name: "demo", id: "demo", preset: false, protocol: "responses" as const,
  models: ["m"], key: "test-secret", base: "https://example.org" }

test("Responses 地址、工具往返与缓存计量", async () => {
  const base = endpoint(config)
  expect(endpoint({ ...config, base: base + "/responses/" })).toBe(base)
  const requests: Request[] = []
  const call = { type: "function_call", call_id: "c", name: "read", arguments: "{}" }
  const result = { type: "message", content: [{ type: "output_text", text: "OK" }] }
  const source = customProvider({ ...config, base }, async (url, init) => {
    requests.push(new Request(url, init))
    return Response.json({ status: "completed", output: [requests.length === 1 ? call : result] })
  })
  const model = source.create("m", new Map([["read", { description: "read", input: z.object({}), run: async () => "" }]]))
  const history: Message[] = [{ role: "user", content: "hi" }]
  const signal = new AbortController().signal
  history.push(await model(history, signal), { role: "tool", tool_call_id: "c", content: "value" })
  expect((await model(history, signal)).content).toBe("OK")
  expect(requests[1].url).toBe("https://example.org/v1/responses")
  expect(requests[1].headers.get("authorization")).toBe("Bearer test-secret")
  const body = await requests[1].json()
  expect(body.tools[0].name).toBe("read")
  expect(body.input.slice(1)).toEqual([call, { type: "function_call_output", call_id: "c", output: "value" }])
  expect(usageOf({ output: [result], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 4 },
    output_tokens: 2, output_tokens_details: { reasoning_tokens: 1 } } }).usage)
    .toMatchObject({ input: 6, cacheRead: 4, total: 12, reasoning: 1 })
})

test("网关错误只展示固定提示", async () => {
  for (const [status, message, hint] of [
    [403, "仅支持指定客户端", "指定客户端"], [400, "请改用 /v1/responses", "OpenAI Responses"]
  ] as const) {
    const model = customProvider({ ...config, protocol: "openai" }, async () =>
      Response.json({ error: { message: message + config.key } }, { status })).create("m", new Map())
    const error = await model([], new AbortController().signal).catch(String)
    expect(String(error)).toContain(hint)
    expect(String(error)).not.toContain(config.key)
  }
})
