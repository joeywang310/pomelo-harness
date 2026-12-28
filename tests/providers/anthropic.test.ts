import { expect, test } from "bun:test"
import { anthropicModel } from "../../src/providers/anthropic"
import { claudeConfig } from "../../src/providers/config"
import { Session } from "../../src/runtime/session"
import { workspace } from "../../src/tools"

test("Claude alias selection, credential type and context suffix", () => {
  const env = { ANTHROPIC_DEFAULT_OPUS_MODEL: "example[1m]", ANTHROPIC_BASE_URL: "https://example.com", ANTHROPIC_AUTH_TOKEN: "test" }
  expect(claudeConfig({ model: "opus", env })).toEqual({
    base: env.ANTHROPIC_BASE_URL, model: "example", auth: { Authorization: "Bearer test" }
  })
  expect(() => claudeConfig({ env: {} })).toThrow()
})

test("preserves signed blocks, returns grouped results and flags errors", async () => {
  // 让模型同时请求一个可用工具和一个禁用工具。检查第二次 HTTP 请求，
  // 确认签名块原样保留，两个结果按调用顺序写进同一条 user 消息。
  const blocks = [
    { type: "thinking", thinking: "private", signature: "test-signature" },
    { type: "tool_use", id: "a", name: "read_file", input: { path: "package.json" } },
    { type: "tool_use", id: "b", name: "shell", input: {} }
  ]
  const requests: { path: string; auth: string | null; body: any }[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      requests.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization"), body: await req.json() })
      return Response.json(requests.length === 1
        ? { stop_reason: "tool_use", content: blocks }
        : { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] })
    }
  })
  try {
    const tools = await workspace(process.cwd())
    const model = anthropicModel(server.url.href + "llm/v1/", "test", { Authorization: "Bearer test" }, tools)
    const answers: string[] = []
    const log: unknown[] = []
    await new Session({ tools, model, observe:e=>log.push(e), emit(e) {
      if (e.type === "done") answers.push(e.answer)
    } }, "system").submit("read")
    expect(answers).toEqual(["done"])
    expect(log).toHaveLength(4)
    expect(JSON.stringify(log)).toContain("tool_result")
    expect(JSON.stringify(log)).not.toContain("thinking")
    expect(JSON.stringify(log)).not.toContain("test-signature")
    expect(JSON.stringify(log)).not.toContain("Bearer test")
    expect(requests[0].path).toBe("/llm/v1/messages")
    expect(requests[0].auth).toBe("Bearer test")
    expect(requests[0].body.system).toBe("system")
    const messages = requests[1].body.messages
    expect(messages[1].content).toEqual(blocks)
    expect(messages[2].role).toBe("user")
    expect(messages[2].content[1].content).toContain("[Runtime] Diagnose")
    expect(messages[2].content).toMatchObject([
      { type: "tool_result", tool_use_id: "a", is_error: false },
      { type: "tool_result", tool_use_id: "b", is_error: true }
    ])
  } finally { server.stop(true) }
})
