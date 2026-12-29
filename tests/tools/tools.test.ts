import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { workspace, type Policy, type Request } from "../../src/tools"
import { run, shell } from "../../src/tools/command/process"

let root: string, cwd: string
const signal = new AbortController().signal
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pomelo-tools-")))
  cwd = join(root, "app")
  await mkdir(cwd)
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

async function setup(policy: Policy = {}) {
  const tools = await workspace(cwd, policy)
  return (name: string, args: object = {}, abort = signal) => tools.get(name)!.run(args, abort)
}

test("interactive tools include code search, editing, terminal, Git and dialogue", async () => {
  const tools = await workspace(cwd, { approve: async () => false, ask: async () => "ok" })
  expect([...tools.keys()].sort()).toEqual([
    "apply_patch", "ask_user", "edit_file", "git_diff", "git_status", "glob", "grep", "list_dir",
    "process_list", "process_output", "process_stop", "project_info", "read_file", "read_tool_output", "review_context", "shell",
    "update_plan", "web_fetch", "write_file", "write_stdin"
  ])
})

test("grep context merges overlapping windows, pages by row and keeps file boundaries",async()=>{
  const call=await setup()
  for(const f of ["a","b"]) await writeFile(join(cwd,f+".java"),"start\nhit\nmiddle\nhit\nend\n")
  const query={pattern:"hit",context:1}
  expect(await call("grep",{...query,limit:3})).toBe("a.java:1- start\n  2: hit\n  3- middle\n[more results: offset=4]")
  expect(await call("grep",{...query,offset:4,limit:4})).toBe("a.java:4: hit\n  5- end\nb.java:1- start\n  2: hit\n[more results: offset=8]")
  expect(()=>call("grep",{...query,context:9})).toThrow()
})

test("search respects ignore rules, secret file exclusions, links, glob filters and pagination", async () => {
  const call = await setup()
  await writeFile(join(cwd, ".gitignore"), "*.log\n")
  await mkdir(join(cwd, "src", "[id]"), { recursive: true })
  await mkdir(join(cwd, "node_modules"))
  await writeFile(join(cwd, "src", "[id]", "main.ts"), "first\nPAY.now()\npay.now()\n")
  await writeFile(join(cwd, "src", "other.js"), "pay.now()")
  await writeFile(join(cwd, "src", "b.ts"), "plain")
  for (const name of [".env.local", "ignore.log", "node_modules/d.ts", "secret.key"]) await writeFile(join(cwd, name), "pay.now()")
  const file = join(root, "external.ts")
  await writeFile(file, "pay.now()")
  await symlink(file, join(cwd, "symlink.ts"))
  await link(file, join(cwd, "linked.ts"))
  expect(await call("list_dir", { path: "src/[id]" })).toBe("main.ts")
  expect(await call("glob", { pattern: "**/[id]/*.ts" })).toBe("src/[id]/main.ts")
  expect(await call("grep", { path: "src/[id]/main.ts", pattern: "first" })).toBe("src/[id]/main.ts:1: first")
  expect(await call("glob", { pattern: "**/*.ts" })).toBe("src/[id]/main.ts\nsrc/b.ts")
  expect(await call("glob", { pattern: "*.ts", limit: 1 })).toContain("offset=2")
  expect(await call("glob", { pattern: "*.ts", offset: 2 })).toBe("src/b.ts")
  expect(await call("grep", { pattern: "pay.now()", literal: true, hidden: true })).toBe("src/[id]/main.ts:3: pay.now()\nsrc/other.js:1: pay.now()")
  expect(await call("grep", { path: "src", pattern: "^pay", ignore_case: true, glob: "*.ts", offset: 2 })).toBe("src/[id]/main.ts:3: pay.now()")
  const matches={pattern:"pay",path:"src/[id]/main.ts",ignore_case:true}
  expect(await call("grep", matches)).toBe("src/[id]/main.ts:2: PAY.now()\n  3: pay.now()")
  expect(await call("grep", {...matches,limit:1})).toEndWith("[more results: offset=2]")
  expect(await call("grep", {...matches,offset:2})).toBe("src/[id]/main.ts:3: pay.now()")
  expect(await call("grep", { pattern: "absent" })).toBe("No results")
  await expect(call("grep", { pattern: "[" })).rejects.toThrow()
})

test("external directories need approval for every operation", async () => {
  const requests: Request[] = []
  const call = await setup({ approve: async request => { requests.push(request); return requests.length === 1 } })
  expect(await call("list_dir", { path: root })).toBe("app/")
  await expect(call("grep", { path: root, pattern: "anything" })).rejects.toThrow("denied")
  await expect(call("glob", { path: root, pattern: "*" })).rejects.toThrow("denied")
  expect(requests.map(x => x.action)).toEqual(["list", "search", "search"])
  await expect(call("list_dir", { path: "../outside" })).rejects.toThrow("Invalid path")
})

test("read_file pages large files, handles long lines and rejects binary", async () => {
  const call = await setup()
  const path = "big.txt"
  await writeFile(join(cwd, path), "abc\n".repeat(80000) + "final")
  expect(await call("read_file", { path, offset: 80000, line_numbers: true })).toBe("80000 | abc\n80001 | final")
  expect(await call("read_file", { path, limit: 1 })).toContain("offset=2")
  await expect(call("read_file", { path, offset: 99999 })).rejects.toThrow("80001")
  await writeFile(join(cwd, path), "a".repeat(30000) + "\nend")
  expect(await call("read_file", { path })).toContain("offset=1 column=12001")
  expect(await call("read_file", { path, offset: 1, column: 24001 })).toBe("a".repeat(6000) + "\nend")
  await writeFile(join(cwd, path), "a".repeat(11999) + "🍊" + "tail")
  expect(await call("read_file", { path })).toContain("offset=1 column=12000")
  expect(await call("read_file", { path, column: 12000 })).toBe("🍊tail")
  await expect(call("read_file", { path, column: 12001 })).rejects.toThrow("Column")
  await expect(call("read_file", { path, column: 30000 })).rejects.toThrow("Column")
  await writeFile(join(cwd, path), Buffer.from([0, 1, 2]))
  await expect(call("read_file", { path })).rejects.toThrow("Binary")
})

test("edit is literal, unambiguous and preserves CRLF, executable mode and unrelated lines", async () => {
  const call = await setup({ write: true })
  const path = "a/b/source.ts"
  await call("write_file", { path, content: "same\r\nsame\r\nunique\r\n" })
  await chmod(join(cwd, path), 0o755)
  await call("read_file", { path })
  await expect(call("edit_file", { path, old_string: "same", new_string: "oops" })).rejects.toThrow("Ambiguous")
  await expect(call("edit_file", { path, old_string: "other", new_string: "oops" })).rejects.toThrow("not found")
  await call("edit_file", { path, old_string: "same", new_string: "$&", replace_all: true })
  await call("edit_file", { path, old_string: "unique\n", new_string: "1\n2\n" })
  expect(await readFile(join(cwd, path), "utf8")).toBe("$&\r\n$&\r\n1\r\n2\r\n")
  expect((await stat(join(cwd, path))).mode & 0o777).toBe(0o755)
})

test("rejected edits, stale reads and changes during approval cannot overwrite files", async () => {
  // 在审批回调内修改文件，模拟用户看差异时编辑器写回了新版本，无需依赖定时器制造竞态。
  const path = "example.txt", file = join(cwd, path)
  await writeFile(file, "before")
  let prompts = 0
  const call = await setup({ approve: async req => {
    if (req.action !== "write") throw Error("unexpected prompt")
    expect(req.diff).toContain("+after")
    if (++prompts === 1) return false
    await writeFile(file, "someone else")
    return true
  } })
  const edit = () => call("edit_file", { path, old_string: "before", new_string: "after" })
  await expect(edit()).rejects.toThrow("denied")
  expect(await readFile(file, "utf8")).toBe("before")
  await expect(edit()).rejects.toThrow("changed")
  expect(await readFile(file, "utf8")).toBe("someone else")
  await call("read_file", { path })
  await writeFile(file, "another editor")
  await expect(call("write_file", { path, content: "after" })).rejects.toThrow("changed")
  expect(prompts).toBe(2)
})

test("Git checks separate index, working tree, untracked files and literal brackets", async () => {
  const call = await setup()
  const git = (...args: string[]) => run("git", args, { cwd, signal, timeout: 5000 })
  await git("init", "-q")
  const path = "[id].ts"
  await writeFile(join(cwd, path), "staged\n")
  await git("add", ".")
  await writeFile(join(cwd, path), "working\n")
  await writeFile(join(cwd, "new.txt"), "new")
  expect(await call("git_status")).toContain("?? new.txt")
  expect(await call("git_status",{path})).toContain("[id].ts")
  expect(await call("git_status",{path})).not.toContain("new.txt")
  await expect(call("git_status",{path:root})).rejects.toThrow("limited")
  expect(await call("git_diff", { path })).toContain("+working")
  expect(await call("git_diff", { staged: true, path })).toContain("+staged")
  expect(await call("git_diff", { stat: true })).toContain("1 file changed")
  await expect(call("git_diff", { path: root })).rejects.toThrow("limited")
})

test("Shell waits for permission, keeps stderr and nonzero exits, and stops on timeout or cancellation", async () => {
  const call = await setup({ approve: async req => req.action === "shell" && req.command !== "touch blocked" })
  await expect(call("shell", { command: "touch blocked" })).rejects.toThrow("denied")
  await expect(stat(join(cwd, "blocked"))).rejects.toThrow()
  expect(await call("shell", { command: "printf hello" })).toBe("hello")
  await expect(call("shell", { command: "echo bad >&2; exit 7" })).rejects.toThrow(/Exit 7\nbad/)
  await expect(call("shell", { command: "sleep 10", timeout_ms: 100 })).rejects.toThrow("Timed out")
  const controller = new AbortController()
  const task = shell("sleep 10", cwd, controller.signal)
  setTimeout(() => controller.abort(), 100)
  await expect(task).rejects.toThrow()
})

test("plan validation and clarification answers are observable", async () => {
  const call = await setup({ ask: async q => "reply to " + q })
  const step = { status: "in_progress", text: "Run tests" }
  expect(await call("update_plan", { steps: [step] })).toBe("[>] Run tests")
  await expect(call("update_plan", { steps: [step, step] })).rejects.toThrow("one step")
  expect(await call("ask_user", { question: "Which branch?" })).toBe("reply to Which branch?")
})
