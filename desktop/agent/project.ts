import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { join, relative } from "node:path"
import type { Command, Thread } from "../protocol"
import { workspace } from "../../src"
import { paths } from "../../src/tools/files/paths"
import { run } from "../../src/tools/command/process"

// 可选的真实练习项目，与用户的仓库隔离。源码和测试会保留下来，方便修改和复查。
export async function example(home: string) {
  const dir = await mkdtemp(join(home, "shipping-"))
  await mkdir(join(dir, "src"))
  await writeFile(join(dir, "README.md"), "订单满 50 元免运费，否则运费 5 元。运行 node verify.mjs 验收。\n")
  await writeFile(join(dir, "src/shipping.mjs"), "export function shippingFee(total) {\n  return total > 50 ? 0 : 5\n}\n")
  await writeFile(join(dir, "verify.mjs"), `import assert from 'node:assert/strict'
import { shippingFee } from './src/shipping.mjs'
for (const [total, fee] of [[49, 5], [50, 0], [51, 0]]) assert.equal(shippingFee(total), fee)
console.log('3 cases passed')
`)
  const opts = { signal: AbortSignal.timeout(10000), cwd: dir, timeout: 10000 }
  // 只在刚创建的示例仓库建立基线，用户审查变更时只会看到之后修复的那一行。
  await run("git", ["init", "-q", "--template="], opts)
  await run("git", ["add", "."], opts)
  await run("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Pomelo", "-c", "user.email=demo@localhost",
    "commit", "--no-gpg-sign", "-qm", "示例项目初始版本"], opts)
  return dir
}

/** 侧栏和编辑器限定在会话目录内。模型请求外部文件时有另一条显式审批路径。 */
export async function inspect(chat: Thread, cmd: Extract<Command, { type: "inspect" | "save" }>) {
  const cwd = chat.root
  const signal = AbortSignal.timeout(15000)
  const fs = await paths(cwd, {})
  const { target, outside } = fs.locate(cmd.path)
  if (outside) throw Error("工作区外的文件不能在编辑器中打开")
  const file = relative(cwd, target) || "."
  if (cmd.type === "inspect" && cmd.kind === "list") {
    await fs.inspect(target, "list")
    const rows = await readdir(target, { withFileTypes: true })
    const entries = rows.filter(f => ![".git", "node_modules", ".DS_Store"].includes(f.name) && (f.isFile() || f.isDirectory()))
      .map(f => ({ name: f.name, dir: f.isDirectory() }))
    return JSON.stringify(entries.sort((a,b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)))
  }
  if (cmd.type === "inspect" && cmd.kind === "changes") {
    const git = ["--no-pager", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "--no-renames",
      "--untracked-files=normal", "--ignore-submodules=all", "-z", "--", "."]
    const out = await run("git", git, { cwd, signal, timeout: 12000 })
    if (out.includes("[output truncated]")) throw Error("变更文件过多，请使用 git status 查看完整列表")
    // porcelain 在子目录工作区也返回仓库根目录相对路径。
    const prefix = (await run("git", ["rev-parse", "--show-prefix"], { cwd, signal, timeout: 5000 })).trimEnd()
    return JSON.stringify(out.split("\0").filter(Boolean).map(line => ({
      status: line.slice(0, 2), path: line.slice(3 + prefix.length)
    })))
  }
  const tools = await workspace(cwd, { write: cmd.type === "save" })
  if (cmd.type === "inspect" && cmd.kind !== "file") {
    return tools.get("git_diff")!.run({ path: file, staged: cmd.kind === "staged" }, signal)
  }
  const info = await fs.inspect(target, "read")
  if (!info || info.size > 1_000_000n) throw Error("编辑器只支持 1 MB 以内的文本文件")
  // 编辑器需要全文，不能将 read_file 供模型分页使用的截断文本写回磁盘。
  if (cmd.type === "save") await tools.get("read_file")!.run({ path: file, limit: 1 }, signal)
  const bytes = await readFile(target, { signal })
  if (bytes.includes(0)) throw Error("二进制文件无法预览")
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  if (cmd.type === "inspect") return text
  if (chat.mode === "read") throw Error("当前会话只读")
  if (text !== cmd.base) throw Error("文件已被修改，请保留你的更改并重新打开文件")
  return tools.get("write_file")!.run({ path: file, content: cmd.content }, signal)
}
