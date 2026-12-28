import { expect, test } from "bun:test"
import { mkdtemp, rm, symlink, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chatModel, type Message, type Reply } from "../../src/providers/model"
import { Session } from "../../src/runtime/session"
import { workspace } from "../../src/tools"

const done: Reply = { role: "assistant", content: "done" }

test("steering precedes acceptance, follow-up starts a fresh budget", async () => {
  // 在第一次推理尚未返回时插入两种输入。now 占用当前任务的第二步，later 从新任务的第一步开始。
  const inputs: string[] = []
  const session = new Session({
    tools: new Map(),
    model: async history => {
      inputs.push(history.at(-1)!.content!)
      if (inputs.length === 1) {
        await session.submit("later")
        session.steer("now")
      }
      return done
    }
  }, "system")
  await session.submit("first")
  expect(inputs).toEqual(["first", "now", "later"])
})

test("a failed check feeds back and cannot loop forever", async () => {
  const inputs: string[] = []
  const session = new Session({
    tools: new Map(), check: async () => "tests failed",
    model: async history => { inputs.push(history.at(-1)!.content!); return done }
  }, "system")
  await expect(session.submit("fix")).rejects.toThrow("验收连续失败三次")
  expect(inputs).toEqual(["fix", "Acceptance check failed: tests failed", "Acceptance check failed: tests failed"])
  expect(session.busy).toBeFalse()
})

test("cancel drops queued work and the session can be reused", async () => {
  const seen: string[] = []
  const session = new Session({
    tools: new Map(),
    model: async history => {
      seen.push(history.at(-1)!.content!)
      if (seen.length === 1) {
        await session.submit("drop")
        session.cancel()
      }
      return done
    }
  }, "system")
  await expect(session.submit("stop")).rejects.toThrow()
  await session.submit("next")
  expect(seen).toEqual(["stop", "next"])
})

test("Chat Completions round trip closes malformed, disabled and valid tool calls in order", async () => {
  const tools = await workspace(process.cwd())
  const requests: Message[][] = []
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const body = await req.json() as { messages: Message[] }
      requests.push(body.messages)
      const calls = ["{", "{}", '{"path":"package.json"}'].map((args, i) => ({
        id: String(i), type: "function",
        function: { name: i === 1 ? "shell" : "read_file", arguments: args }
      }))
      return Response.json({ choices: [requests.length === 1
        ? { finish_reason: "tool_calls", message: { role: "assistant", tool_calls: calls } }
        : { finish_reason: "stop", message: done }] })
    }
  })
  try {
    const model = chatModel(server.url.href, "mock", "mock", tools)
    await new Session({ tools, model }, "system").submit("read")
    const results = requests[1].filter(m => m.role === "tool")
    expect(results.map(m => m.tool_call_id)).toEqual(["0", "1", "2"])
    expect(results.map(m => JSON.parse(m.content).ok)).toEqual([false, false, true])
    expect(results[2].content).toContain("pomelo-harness")
  } finally { server.stop(true) }
})

test("workspace defaults to read only and rejects traversal and symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "pomelo-test-"))
  const signal = new AbortController().signal
  try {
    const readOnly = await workspace(root)
    expect(readOnly.has("read_file")).toBeTrue()
    for (const name of ["edit_file", "write_file", "shell"]) expect(readOnly.has(name)).toBeFalse()
    const tools = await workspace(root, { write: true, shell: true })
    const write = (path: string) => tools.get("write_file")!.run({ path, content: "42" }, signal)
    await symlink(tmpdir(), join(root, "link"))
    for (const path of ["../escape", "/escape", "link/escape"]) {
      await expect(write(path)).rejects.toThrow()
    }
    await write("answer")
    expect(await readFile(join(root, "answer"), "utf8")).toBe("42")
    expect(await tools.get("shell")!.run({ command: "cat answer" }, signal)).toBe("42")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("cancelling during a batch closes every call ID and skips remaining work", async () => {
  // 第一条 tool 事件触发取消。恢复会话时，模型应看到第一条成功和第二条取消的配对结果。
  const tools = await workspace(process.cwd())
  const results: boolean[] = []
  const session = new Session({
    tools, concurrency: 1,
    model: async history => {
      if (history.at(-1)?.content === "resume") {
        for (const m of history) if (m.role === "tool") results.push(JSON.parse(m.content).ok)
        return done
      }
      return {
        role: "assistant", content: null,
        tool_calls: ["a", "b"].map(id => ({
          type: "function", id, function: { name: "read_file", arguments: '{"path":"package.json"}' }
        }))
      }
    },
    emit: event => { if (event.type === "tool") session.cancel() }
  }, "system")
  await expect(session.submit("read")).rejects.toThrow()
  await session.submit("resume")
  expect(results).toEqual([true, false])
})

test("absolute paths, literal brackets and per-operation permissions", async () => {
  const { realpath, mkdir, writeFile } = await import("node:fs/promises")
  const root = await realpath(await mkdtemp(join(tmpdir(), "pomelo-access-")))
  const cwd = join(root, "repo")
  const external = join(root, "[id]", "route.ts")
  const signal = new AbortController().signal
  try {
    await mkdir(cwd)
    await mkdir(join(root, "[id]"))
    await writeFile(external, "source")
    const prompts: string[] = []
    const tools = await workspace(cwd, { approve: async request => {
      prompts.push(request.target)
      return prompts.length < 3
    } })
    const read = (path: string) => tools.get("read_file")!.run({ path }, signal)
    const write = (path: string) => tools.get("write_file")!.run({ path, content: "copy" }, signal)
    expect(await read(external)).toBe("source")
    await write("copy.ts")
    expect(await read(join(cwd, "copy.ts"))).toBe("copy")
    await expect(read(external)).rejects.toThrow("denied")
    await expect(write(external)).rejects.toThrow("denied")
    expect(prompts).toEqual([external, join(cwd, "copy.ts"), external, external])
    const automatic = await workspace(cwd, { write: true })
    await expect(automatic.get("write_file")!.run({ path: external, content: "no" }, signal)).rejects.toThrow()
    expect(await readFile(external, "utf8")).toBe("source")
  } finally { await rm(root, { recursive: true, force: true }) }
})
