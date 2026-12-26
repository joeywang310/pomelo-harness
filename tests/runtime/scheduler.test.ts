import { expect, test } from "bun:test"
import { z } from "zod"
import { mkdtemp, writeFile, realpath, rm, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Session, workspace } from "../../src"
import { schedule } from "../../src/runtime/scheduler"
import type { ToolCall, Lane, Tool } from "../../src/providers/model"
import { ToolSet } from "../../src/tools"
import { estimate } from "../../src/runtime/output/render"

const call = (id: string, name = "read", args: object = { id }): ToolCall => ({
  id, type: "function", function: { name, arguments: JSON.stringify(args) }
})
const fake = (fn: (id: string) => Promise<string>, lane?: Lane): Tool => ({
  lane, input: z.object({}), description: "test", run: args => fn((args as { id: string }).id)
})

test("independent calls overlap, exclusive changes form barriers, results retain provider order", async () => {
  const tools = new ToolSet()
  const done: string[] = []
  const started: string[] = []
  const ready = Promise.withResolvers<void>()
  tools.set("read", fake(async id => {
    started.push(id)
    if (id === "a") await ready.promise
    if (id === "b") ready.resolve()
    if (id === "c") expect(done).toContain("write")
    return id
  }, "read"))
  tools.set("edit", fake(async id => {
    expect(done.slice().sort()).toEqual(["a", "b"])
    started.push(id)
    return id
  }))
  const calls = [call("a"), call("b"), call("write", "edit"), call("c")]
  const results = await schedule(calls, tools, AbortSignal.timeout(1000), e => {
    if (e.type === "tool") done.push(e.callId!)
  })
  expect(started).toEqual(["a", "b", "write", "c"])
  expect(done).toEqual(["b", "a", "write", "c"])
  expect(results.map(r => r.output)).toEqual(["a", "b", "write", "c"])
})

test("global and resource limits apply even when one call fails", async () => {
  const tools = new ToolSet()
  let active = 0, peak = 0
  const maximum: Record<string, number> = {}
  for (const lane of ["read", "search", "network"] as const) {
    let count = 0
    tools.set(lane, fake(async id => {
      maximum[lane] = Math.max(maximum[lane] ?? 0, ++count)
      peak = Math.max(peak, ++active)
      await Bun.sleep(5)
      active--; count--
      if (id === "read1") throw Error("failed")
      return id
    }, lane))
  }
  const results = await schedule([...tools.keys()].reverse().flatMap(lane =>
    Array.from({ length: 12 }, (_, i) => call(lane + i, lane))), tools, AbortSignal.timeout(5000))
  expect(peak).toBe(4)
  expect(maximum.network).toBe(3)
  expect(maximum.search).toBe(2)
  expect(results.filter(r => !r.ok).map(r => r.callId)).toEqual(["read1"])
  expect(results.length).toBe(36)
})

test("cancelling concurrent calls pairs each ID once, does not launch queued tools or later writes", async () => {
  const tools = new ToolSet()
  const started: string[] = []
  const done: string[] = []
  const ctrl = new AbortController()
  tools.set("read", fake(async id => {
    started.push(id)
    if (id === "b") ctrl.abort()
    await Bun.sleep(1)
    ctrl.signal.throwIfAborted()
    return id
  }, "read"))
  tools.set("edit", fake(async id => { started.push(id); return "" }))
  const results = await schedule([call("a"), call("b"), call("c"), call("d", "edit")], tools, ctrl.signal, event => {
    if (event.type === "tool") done.push(event.callId!)
  }, 2)
  expect(started).toEqual(["a", "b"])
  expect(done.sort()).toEqual(["a", "b", "c", "d"])
  expect(results.every(r => !r.ok)).toBeTrue()
})

test("external reads require sequential approval, even when mixed with workspace reads", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pomelo-approval-")))
  const cwd = join(root, "project")
  await mkdir(cwd)
  let pending = 0, max = 0
  try {
    await writeFile(join(root, "outside"), "other")
    await writeFile(join(cwd, "inside"), "mine")
    const tools = await workspace(cwd, { approve: async () => {
      max = Math.max(max, ++pending)
      await Bun.sleep(5)
      pending--
      return true
    } })
    const results = await schedule(["inside", join(root, "outside"), join(root, "outside"), "inside"].map((path, i) =>
      call(String(i), "read_file", { path })), tools, AbortSignal.timeout(2000))
    expect(max).toBe(1)
    expect(results.map(r => r.output)).toEqual(["mine", "other", "other", "mine"])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("large results respect per-call and per-round limits, preserve highlights and allow scoped recovery", async () => {
  const tools = await workspace(process.cwd())
  const signal = AbortSignal.timeout(3000)
  const raw = "start " + "界".repeat(5500) + "\nTS2345: fail\n" + "x".repeat(5000) + "needle" + "y".repeat(5000) + " end"
  tools.set("shell", fake(async () => raw, "read"))
  const results = await schedule(Array.from({ length: 8 }, (_, i) => call(String(i), "shell")), tools, signal)
  const output = results[0].output
  expect(results.reduce((sum, r) => sum + estimate(r.output), 0)).toBeLessThanOrEqual(12000)
  for (const word of ["start", "end", "TS2345", "read_tool_output"]) expect(output).toContain(word)
  expect(output).not.toContain("needle")
  const output_id = output.match(/output_id=([\w-]+)/)![1]
  const query = { output_id, pattern: "needle", limit: 60 }
  const read = tools.get("read_tool_output")!
  expect(await read.run(query, signal)).toContain("needle")
  expect(await read.run({ ...query, limit: 3 }, signal)).toContain("needle")
  const other = await workspace(process.cwd())
  await expect(other.get("read_tool_output")!.run(query, signal)).rejects.toThrow("expired")
  const session = new Session({ tools, model: async () => ({ role: "assistant", content: "end" }) }, "test")
  session.clear()
  await expect(read.run(query, signal)).rejects.toThrow("expired")
})

test("Shell retains the middle of long command output for read_tool_output", async () => {
  const tools = await workspace(process.cwd(), { shell: true })
  const signal = AbortSignal.timeout(3000)
  const [result] = await schedule([call("1", "shell", {
    command: "printf '%30000sMIDDLE%30000s' a b"
  })], tools, signal)
  expect(result.output).not.toContain("MIDDLE")
  const output_id = result.output.match(/output_id=([\w-]+)/)![1]
  expect(await tools.get("read_tool_output")!.run({ output_id, offset: 29999, limit: 12 }, signal)).toContain("MIDDLE")
})

test("the output store evicts old entries by both retained characters and number of entries", async () => {
  const { OutputStore } = await import("../../src/runtime/output/store")
  const store = new OutputStore(100)
  const read = (output_id: string) => store.reader.run({ output_id }, AbortSignal.timeout(1000))
  const first = store.put("a".repeat(75))
  const second = store.put("b".repeat(40))
  await expect(read(first)).rejects.toThrow("expired")
  expect(await read(second)).toContain("b".repeat(40))
  const third = store.put("c")
  for (let i = 0; i < 64; i++) store.put("d")
  await expect(read(third)).rejects.toThrow("expired")
  expect(() => store.put("e".repeat(101))).toThrow("capacity")
})
