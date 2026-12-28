import { expect, test } from "bun:test"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { terminal } from "../../src/cli/terminal"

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

test("CLI keeps tools and the original prompt across former request limits, then delivers once", async () => {
  const cwd=await mkdtemp(join(tmpdir(),"pomelo-long-cli-"))
  await writeFile(join(cwd,"pages"),Array.from({length:130},(_,i)=>"page "+(i+1)).join("\n"))
  let requests=0
  const missing:number[]=[],wrongPage:number[]=[]
  const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
    const body=await req.json() as {tools?:unknown[];messages:{role:string;content:string}[]}
    const n=++requests
    if (!body.tools?.length || body.messages[1]?.content!=="read pages") missing.push(n)
    const last=body.messages.at(-1)!
    if (n>1 && (last.role!=="tool" || !last.content.includes("page "+(n-1)))) wrongPage.push(n)
    if (n>=131) return completion("finished")
    const call={id:"r"+n,type:"function",function:{name:"read_file",arguments:JSON.stringify({path:"pages",offset:n,limit:1})}}
    return Response.json({choices:[{finish_reason:"tool_calls",message:{role:"assistant",content:null,tool_calls:[call]}}]})
  }})
  try {
    const result=await cli(server.url.href,["--cwd",cwd,"--context-window","200000","-p","read pages"])
    expect(result.code).toBe(0)
    expect(result.out.trim()).toBe("finished")
    expect(result.err).toMatch(/工具返回约 (\d+) Token（含预读摘要）· read_file=\1/)
    expect(requests).toBe(131)
    expect(missing).toEqual([])
    expect(wrongPage).toEqual([])
  } finally {
    server.stop(true)
    await rm(cwd,{recursive:true,force:true})
  }
},15000)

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

test("CLI tool opt-ins and budget validation happen before any remote side effects", async () => {
  const requests: { tools: { function: { name: string } }[]; max_tokens?: number }[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    requests.push(await req.json() as typeof requests[number])
    return Response.json({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "web ready" } }],
      usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 }
    })
  } })
  try {
    for (const flags of [["--read-only", "--allow-web"], ["--max-tokens", "50"], ["--concurrency", "0"], ["--profile", "quick"], ["--max-steps","32"], ["--review"], ["--review-on-risk"],
      ["--max-cost", "1"], ["--price-input", "-2", "--price-output", "1"]]) {
      const result = await cli(server.url.href, [...flags, "-p", "go"])
      expect(result.code).toBe(1)
    }
    expect(requests).toHaveLength(0)
    const { out, err, code } = await cli(server.url.href, ["--retry-transient","--allow-web", "--concurrency", "2", "--max-cost", "1",
      "--price-input", "2", "--price-output", "4", "-p", "go"])
    expect(code).toBe(0)
    expect(out.trim()).toBe("web ready")
    expect(err).toContain("$0.000300")
    const tools = requests[0].tools.map(t => t.function.name)
    expect(tools).toContain("web_fetch")
    expect(tools).not.toContain("shell")
    expect(tools).not.toContain("apply_patch")
    expect(requests[0].max_tokens).toBeGreaterThan(0)
  } finally { server.stop(true) }
})

test("single-task CLI closes the job when stdin has already reached EOF", async () => {
  const root = await mkdtemp(join(tmpdir(), "pomelo-cli-job-"))
  let calls = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    if (calls++) return completion("done")
    const tool_calls = [{ id: "job", type: "function", function: {
      name: "shell", arguments: JSON.stringify({ command: "printf ready; sleep 0.6; touch leaked", background: true })
    } }]
    return Response.json({ choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls } }] })
  } })
  try {
    const result = await cli(server.url.href, ["--cwd", root, "--allow-shell", "-p", "launch"])
    expect(result.code).toBe(0)
    expect(result.out.trim()).toBe("done")
    await Bun.sleep(700)
    await expect(readFile(join(root, "leaked"))).rejects.toThrow("ENOENT")
  } finally {
    server.stop(true)
    await rm(root, { recursive: true, force: true })
  }
})

test("CLI 上下文命令使用当前窗口设置，超小窗口在发送前中止",async()=>{
  let sent = 0
  const server = Bun.serve({
    hostname:"127.0.0.1",port:0,
    fetch(){ sent++; return completion("ok") }
  })
  try {
    const result = await cli(server.url.href,["--context-window","7300","--no-auto-prune","--no-auto-compact"],"/context\n/prune\n")
    expect(result.code).toBe(0)
    expect(result.out).toContain("7300 Token")
    expect(result.out).toContain("自动压缩已关闭")
    expect(result.out).toContain("清理 0 项")
    const invalid = await cli(server.url.href,["--context-window","200","-p","hi"])
    expect(invalid.code).toBe(1)
    expect(invalid.err).toContain("--context-window")
    const oversized = await cli(server.url.href,["--context-window","1024","--no-auto-compact","-p","大".repeat(2000)])
    expect(oversized.code).toBe(1)
    expect(oversized.err).toContain("超过可用输入")
    expect(sent).toBe(0)
  } finally { server.stop(true) }
})
