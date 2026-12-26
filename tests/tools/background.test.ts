import { expect, test } from "bun:test"
import { mkdtemp, rm, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Session, workspace, type Policy, type Request } from "../../src"

async function setup(policy: Policy = { shell: true }) {
  const tools = await workspace(".", policy)
  const run = (name: string, input: object) => tools.get(name)!.run(input, AbortSignal.timeout(3500))
  const start = async (command: string, options = {}) =>
    JSON.parse(await run("shell", { command, background: true, yield_ms: 1500, ...options }))
  const output = async (process_id: string, offset = 0) =>
    JSON.parse(await run("process_output", { process_id, offset, yield_ms: 1000 }))
  return { tools, run, start, output }
}

for (const tty of [false, true]) {
  test("background input, cursor and natural exit (tty=" + tty + ")", async () => {
    const { tools, start, output, run } = await setup()
    try {
      const command = "printf 'ready'; read value; printf 'got=%s' \"$value\""
      const job = await start(command, { tty })
      expect(job.status).toBe("running")
      expect(job.output).toContain("ready")
      await run("write_stdin", { process_id: job.process_id, input: "hello\n" })
      let page = await output(job.process_id, job.next_offset)
      let text = page.output
      while (page.status === "running") {
        page = await output(job.process_id, page.next_offset)
        text += page.output
      }
      expect(text).not.toContain("ready")
      expect(text).toContain("got=hello")
      expect(page.status).toBe("exit 0")
      await expect(run("write_stdin", { process_id: job.process_id, input: "ignored" })).rejects.toThrow("no longer running")
    } finally { tools.dispose() }
  })
}

test("stdin has separate approval and process handles never cross sessions", async () => {
  const requests: Request[] = []
  const a = await setup({ approve: async r => { requests.push(r); return r.action === "shell" } })
  const b = await setup()
  try {
    const { process_id } = await a.start("printf ready; read x; echo end")
    await expect(a.run("write_stdin", { process_id, input: "yes\n" })).rejects.toThrow("denied")
    expect(requests.map(r => r.action)).toEqual(["shell", "stdin"])
    expect((await a.output(process_id)).output).not.toContain("end")
    await expect(b.run("process_stop", { process_id })).rejects.toThrow("Unknown")
    await expect(b.output(process_id)).rejects.toThrow("Unknown")
    expect(await a.run("process_stop", { process_id })).toContain("stopped")
    expect(await a.run("process_list", {})).toContain("stopped")
  } finally { a.tools.dispose(); b.tools.dispose() }
})

test("timeout, clear and cancellation stop the real child group including delayed descendants", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "pomelo-process-"))
  const { tools, start, output } = await setup()
  try {
    const command = "printf ready; (sleep 0.8; touch '" + join(tmp, "leak") + "') & wait"
    const { process_id } = await start(command, { timeout_ms: 120 })
    await Bun.sleep(200)
    expect((await output(process_id)).status).toBe("timed out")
    const manual = await start(command)
    const session = new Session({ tools, model: async () => ({ role: "assistant", content: null, tool_calls: [{
      id: "a", type: "function", function: { name: "shell", arguments: JSON.stringify({ command, background: true }) }
    }] }), emit: event => { if (event.type === "tool") session.cancel() } }, "test")
    session.clear()
    await expect(output(manual.process_id)).rejects.toThrow("Unknown")
    await expect(session.submit("start")).rejects.toThrow()
    await Bun.sleep(900)
    await expect(readFile(join(tmp, "leak"))).rejects.toThrow("ENOENT")
  } finally {
    tools.dispose()
    await rm(tmp, { recursive: true, force: true })
  }
})

test("background jobs have a session bound and are excluded in read-only mode", async () => {
  const ro = await workspace(".")
  for (const name of ["shell", "write_stdin", "process_stop", "process_output", "process_list"]) expect(ro.has(name)).toBeFalse()
  const { tools, start } = await setup()
  try {
    for (let i = 0; i < 4; i++) await start("sleep 10", { yield_ms: 0 })
    await expect(start("echo no")).rejects.toThrow("max 4")
  } finally { tools.dispose() }
})

test("a rolled-over log reports dropped characters and serves the remaining tail", async () => {
  const { tools, start, run } = await setup()
  try {
    const { process_id } = await start("printf '%1100000sTAIL' x")
    const deadline = Date.now() + 2000
    while (JSON.parse(await run("process_list", {}))[0].status === "running" && Date.now() < deadline) {
      await Bun.sleep(10)
    }
    const first = JSON.parse(await run("process_output", { process_id, limit: 2 }))
    expect(first.status).toBe("exit 0")
    expect(first.offset).toBe(1_100_004 - 1_048_576)
    expect(first.dropped).toBe(first.offset)
    expect(first.next_offset).toBe(first.offset + 2)
    const last = JSON.parse(await run("process_output", { process_id, offset: 1_099_999 }))
    expect(last.output).toBe("xTAIL")
    expect(last.next_offset).toBe(1_100_004)
  } finally { tools.dispose() }
})
