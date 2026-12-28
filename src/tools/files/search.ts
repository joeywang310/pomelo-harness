import picomatch from "picomatch"
import { estimate } from "../../runtime/output/estimate"
import { rgPath } from "@vscode/ripgrep"
import { lstatSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { basename, dirname, join, relative } from "node:path"
import { z } from "zod"
import type { Tool } from "../../providers/model"
import type { Paths } from "./paths"
import type { ToolContext } from "../../runtime/evidence"
import { version } from "./storage"
import { run } from "../command/process"
import { clip, limit, offset, path, tool } from "../shared"

const scope = {
  path: path.optional().describe("Directory to search. Defaults to the workspace root."),
  hidden: z.boolean().optional().describe("Include dotfiles, still respecting ignore rules"),
  offset, limit
}
const pattern = z.string().min(1).max(2048)
const excluded = [".git", ".svn", ".hg", "node_modules", "dist", "build", "target", "coverage", ".next", ".venv", "__pycache__"]

// offset 只对过滤后的结果计数。多看到一条才提示还有下一页，这条会成为下一页的第一条。
function page(start = 1, count = 100, tokens = Infinity) {
  let index = 0, size = 0, previous = ""
  const lines: string[] = []
  return {
    add(value: string, file?: string, accepted?:()=>void) {
      if (++index < start) return true
      // 每页第一条都带文件名。offset 按命中行计数，跳过的行不能影响分组。
      if (file) value = (previous === file ? "  " : file + ":") + value
      const cost = estimate(value + "\n")
      if (lines.length >= count || size + value.length > 14500 || (lines.length && cost + 16 > tokens)) {
        lines.push("[more results: offset=" + index + "]")
        return false
      }
      previous = file ?? ""
      accepted?.()
      tokens -= cost
      lines.push(value)
      size += value.length + 1
      return true
    },
    result: () => lines.join("\n") || "No results"
  }
}

interface Search {
  path?: string; hidden?: boolean; limit?: number; offset?: number
  glob?: string; query?: string; literal?: boolean; ignore_case?: boolean; context?: number
}

/**
 * glob 和 grep 共用一次 ripgrep 调用的处理流程。没有 query 时枚举文件，有 query 时按行匹配。
 * 只用 -g 排除路径，包含规则在本地匹配，因为正向 -g 可能覆盖 .gitignore。
 * 路径和模式都作为独立参数传入，避免 Shell 展开通配符。固定排序让翻页顺序可复现。
 */
async function search(fs: Paths, params: Search, signal: AbortSignal, ctx?:ToolContext) {
  const { path = ".", hidden, glob, query, literal, ignore_case } = params
  const { target, info, outside } = await fs.access(path, "search", signal)
  if (info && !query) throw Error("glob expects a directory in path")
  const dir = info ? dirname(target) : target
  const firstPage=!params.offset && !params.limit
  const results = page(params.offset, params.limit, firstPage && ctx ? Math.min(1500,ctx.tokens) : ctx?.tokens)
  const matchers: ((file: string) => boolean)[] = []
  if (glob) {
    const pattern = glob.includes("/") ? glob.replace(/^\.\//, "") : "**/" + glob
    matchers.push(picomatch(pattern, { dot: true }))
    // [id] 在 glob 里表示字符集合，在 Next.js 路由中也可能是目录原名。两种写法都尝试。
    if (pattern.includes("[")) matchers.push(picomatch(pattern.replace(/[\[\]]/g, "\\$&"), { dot: true }))
  }
  const args = ["--no-config", "--no-follow", "--no-require-git", "--no-ignore-global", "--sort", "path"]
  if (hidden) args.push("--hidden")
  for (const name of [...excluded, ".env", ".env.*", "*.pem", "*.key"]) args.push("-g", "!" + name)
  if (!query) args.push("--files", "--null")
  else {
    args.push("--json", "--max-filesize", "8M", "--max-columns", "2000", "--regex-size-limit", "4M")
    if (params.context) args.push("-C",String(params.context))
    if (literal) args.push("-F")
    if (ignore_case) args.push("-i")
    args.push("-e", query)
  }
  args.push("--", info ? "./" + basename(target) : ".")
  const prefix = outside ? dir : relative(fs.cwd, dir)
  // 同一个文件可能连续匹配多行，只在切换文件时检查一次文件类型和硬链接数。
  let lastFile = "", valid = false, identity = ""
  function record(raw: string) {
    const event = query ? JSON.parse(raw) : undefined
    if (event && event.type !== "match" && event.type !== "context") return true
    const file: string | undefined = event ? event.data.path.text : raw
    if (!file || /[\r\n]/.test(file)) return true
    const name = file.replace(/^\.\//, "")
    if (matchers.length && !matchers.some(match => match(name))) return true
    if (name !== lastFile) {
      lastFile = name
      const targetFile=join(dir,name)
      const info = lstatSync(targetFile, { throwIfNoEntry: false, bigint:true })
      valid = !!info?.isFile() && info.nlink === 1n
      if (valid && ctx?.match) identity=JSON.stringify([targetFile,version(info)])
    }
    if (!valid) return true
    const location = join(prefix, name)
    if (!event) return results.add(location)
    const text = event.data.lines.text
    if (text === undefined) return true
    const row=event.data.line_number
    const shown=clip(text.trimEnd(),600)
    return results.add(row + (event.type==="context" ? "- " : ": ") + shown, location,()=>{
      if (ctx?.match && (text===shown || text===shown+"\n")) ctx.match({identity,row,text:shown})
    })
  }

  // 子进程按数据块输出，一条记录可能被拆开。保留末尾半条，等下一块到达后再解析。
  // grep 使用一行一个 JSON 事件，glob 用 NUL 分隔文件名。
  let pending = ""
  // 打包后 rg 在真实的资源目录里，不能用 spawn 直接运行 ASAR 内的文件。
  await run(rgPath.replace("/app.asar/", "/app.asar.unpacked/"), args, {
    cwd: dir, signal, accept: [0, 1], timeout: 20_000,
    stdout(chunk) {
      const records = (pending + chunk).split(query ? "\n" : "\0")
      pending = records.pop()!
      if (pending.length > 16_000_000) throw Error("Search record too large. Narrow the search.")
      // 页面已满时 record 返回 false，通知 run 提前结束搜索。
      return records.every(record)
    }
  })
  return results.result()
}

export function searchTools(tools: Map<string, Tool>, fs: Paths) {
  tools.set("list_dir", tool("List immediate directory entries, directories first. Use glob for a recursive search.",
    z.strictObject(scope), async ({ path = ".", hidden, offset, limit }, signal) => {
      const { target: dir } = await fs.access(path, "list", signal)
      const entries = await readdir(dir, { withFileTypes: true })
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      const results = page(offset, limit)
      for (const entry of entries) {
        if (!hidden && entry.name.startsWith(".")) continue
        const suffix = entry.isDirectory() ? "/" : entry.isSymbolicLink() ? " [symlink]" : ""
        if (!results.add(entry.name + suffix)) break
      }
      return results.result()
    }))

  tools.set("glob", tool("Find files recursively by glob (e.g. **/*.ts or *.java). Respect ignore rules. Results are workspace-relative for local directories.",
    z.strictObject({ ...scope, pattern }),
    ({ pattern, ...options }, signal, _track, _read, ctx) => search(fs, { ...options, glob: pattern }, signal,ctx)))

  tools.set("grep", tool("Search text recursively using ripgrep regex. First hit per file is path:line: text, indented lines continue that file. Use context (0-8 lines each side) for call sites, marked with a dash. Offset counts displayed rows. Set literal for exact string search, glob to narrow files. Skips ignored, binary and >8 MiB files.",
    z.strictObject({ ...scope, path: path.optional().describe("File or directory. Defaults to workspace root."), pattern,
      context:z.int().min(0).max(8).optional(), literal: z.boolean().optional(), ignore_case: z.boolean().optional(), glob: pattern.optional() }),
    ({ pattern, ...options }, signal, _track, _read, ctx) => search(fs, { ...options, query: pattern }, signal,ctx)))
}
