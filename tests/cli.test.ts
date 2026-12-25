import { expect, test } from "bun:test"
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { terminal } from "../src/terminal"

async function cli(url: string, args: string[], input = "") {
  // 启动真正的 CLI 子进程，模型指向测试内的本地 HTTP 服务。分别检查回答、进度日志和退出码。
  const child = Bun.spawn([process.execPath, "src/cli.ts", ...args], {
    env: { ...process.env, POMELO_PROVIDER: "openai", OPENAI_BASE_URL: url, OPENAI_API_KEY: "fake", OPENAI_MODEL: "test" },
    stdin: "pipe", stdout: "pipe", stderr: "pipe"
  })
  child.stdin.write(input)
  child.stdin.end()
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, out, err }
}

function completion(content: string) {
  return Response.json({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] })
}

test("piped input is processed even if supplied before startup; defaults are read-only", async () => {
  const calls: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const body = await req.json() as { tools: { function: { name: string } }[] }
      calls.push(...body.tools.map(t => t.function.name))
      return completion("ok")
    }
  })
  try {
    const { code, out } = await cli(server.url.href, [], "hello\n")
    expect(code).toBe(0)
    expect(out.trim()).toBe("ok")
    expect(calls).toContain("grep")
    expect(calls).not.toContain("write_file")
    expect(calls).not.toContain("shell")
  } finally { server.stop(true) }
})

test("a failed CLI check drives an additional tool call, then validates the written file", async () => {
  // 第一轮谎报完成，第二轮补写文件，第三轮才通过验收。stdout 只应包含最后一次回答。
  const cwd = await mkdtemp(join(tmpdir(), "pomelo-check-"))
  const prompts: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const body = await req.json() as { messages: { content: string }[] }
      prompts.push(body.messages.at(-1)!.content)
      if (prompts.length !== 2) return completion(prompts.length === 1 ? "premature" : "checked")
      const call = { id: "write", type: "function", function: {
        name: "write_file", arguments: JSON.stringify({ path: "result", content: "42" })
      } }
      return Response.json({ choices: [{ message: { role: "assistant", content: null, tool_calls: [call] }, finish_reason: "tool_calls" }] })
    }
  })
  try {
    const { code, out, err } = await cli(server.url.href, ["--cwd", cwd, "--write", "--check", "grep -q 42 result", "-p", "write 42"])
    expect(code).toBe(0)
    expect(prompts[1]).toContain("Acceptance check failed")
    expect(prompts).toHaveLength(3)
    expect(out.trim()).toBe("checked")
    expect(err).toContain("验收通过")
    expect(await readFile(join(cwd, "result"), "utf8")).toBe("42")
  } finally {
    server.stop(true)
    await rm(cwd, { recursive: true, force: true })
  }
})

test("failed checks stop after three attempts and leave a failing exit status", async () => {
  let requests = 0
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() { requests++; return completion("premature") }
  })
  try {
    const res = await cli(server.url.href, ["--check", "exit 1", "-p", "go"])
    expect(requests).toBe(3)
    expect(res.code).toBe(1)
    expect(res.out).toBe("")
    expect(res.err).toContain("验收连续失败三次")
  } finally { server.stop(true) }
})

test("--full-access grants outside file and command access in pipes, but does not enable ask_user", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(),"pomelo-full-")))
  const external = join(root,"note")
  const tools: string[] = []
  const results: boolean[] = []
  const server = Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req) {
    const body = await req.json() as { tools: { function:{ name:string } }[]; messages: { role:string; content:string }[] }
    if (body.messages.at(-1)?.role === "tool") {
      for (const m of body.messages.filter(m => m.role === "tool")) results.push(JSON.parse(m.content).ok)
      return completion("done")
    }
    tools.push(...body.tools.map(t => t.function.name))
    const call = (name: string, args: unknown) => ({
      id:name,type:"function",function:{name,arguments:JSON.stringify(args)}
    })
    const tool_calls = [call("write_file",{path:external,content:"ok"}),call("read_file",{path:external}),
      call("shell",{command:"printf works"})]
    return Response.json({choices:[{finish_reason:"tool_calls",message:{role:"assistant",tool_calls}}]})
  }})
  try {
    const result = await cli(server.url.href,["--full-access","-p","test"])
    expect(result.code).toBe(0)
    expect(result.out.trim()).toBe("done")
    expect(tools).not.toContain("ask_user")
    expect(results).toEqual([true,true,true])
    expect(await readFile(external,"utf8")).toBe("ok")
    expect((await cli(server.url.href,["--read-only","--full-access","-p","test"])).code).toBe(1)
  } finally {
    server.stop(true)
    await rm(root,{recursive:true,force:true})
  }
})

test("read-only mode rejects conflicting flags before contacting a provider", async () => {
  const res = await cli("http://127.0.0.1", ["--read-only", "--allow-shell", "-p", "go"])
  expect(res.code).toBe(1)
  expect(res.err).toContain("--read-only")
})

test("cancelling an approval clears it before another question can be answered", async () => {
  const ui = terminal()
  const controller = new AbortController()
  const answer = ui.approve({ action: "read", target: "some-file" }, controller.signal)
  controller.abort()
  await expect(answer).rejects.toThrow()
  expect(ui.pending).toBeUndefined()
  const next = ui.ask("question", new AbortController().signal)
  ui.pending?.("second answer")
  expect(await next).toBe("second answer")
})
