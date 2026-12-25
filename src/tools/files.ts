import { randomUUID } from "node:crypto"
import { link, open, readFile, rename, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { createTwoFilesPatch } from "diff"
import { z } from "zod"
import type { Tool } from "../model"
import type { Paths } from "./paths"
import { authorize, clip, limit, offset, path, tool } from "./shared"

const maxSize = 8 * 1024 * 1024
const stale = "File changed since last read or approval. Read it again before editing."
type Info = NonNullable<Awaited<ReturnType<Paths["inspect"]>>>
// 文件可能原地修改，也可能被编辑器用同名新文件替换。一起比较文件身份、大小和时间。
function version(info?: Info) {
  return info && [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":")
}

async function load(file: string, info: Info, signal: AbortSignal) {
  if (info.size > BigInt(maxSize)) throw Error("File exceeds 8 MiB. Narrow the task or use an approved shell command.")
  const bytes = await readFile(file, { signal })
  if (bytes.includes(0)) throw Error("Binary file: expected UTF-8 text")
  // 遇到无效 UTF-8 直接报错，保留文件开头的 BOM，避免局部修改时顺带改变文件编码。
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
}

function page(text: string, start: number, count: number, numbered: boolean) {
  // offset 从第 1 行算。行数和输出长度两个上限谁先达到就停，下一页从未读的行开始。
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  if (!lines.length) return ""
  if (start > lines.length) throw Error("File has " + lines.length + " lines")
  let output = ""
  let index = start - 1
  while (index < lines.length && index < start - 1 + count) {
    const line = (numbered ? (index + 1) + " | " : "") + clip(lines[index], 12000)
    if (output.length + line.length > 14500) break
    output += line
    if (index < lines.length - 1 || text.endsWith("\n")) output += "\n"
    index++
  }
  if (index < lines.length) output += "[more lines: offset=" + (index + 1) + " total=" + lines.length + "]"
  return output
}

function replace(text: string, oldString: string, newString: string, all: boolean) {
  // 模型常用 LF 书写多行参数。文件统一使用 CRLF 时，先把查找串和替换串转为相同换行符。
  const crlf = text.includes("\r\n") && !text.replaceAll("\r\n", "").includes("\n")
  const normalize = (s: string) => crlf ? s.replace(/\r?\n/g, "\r\n") : s
  const before = normalize(oldString)
  const after = normalize(newString)
  const at = text.indexOf(before)
  if (at < 0) throw Error("old_string not found. Read the current file and copy exact text including whitespace.")
  if (!all && text.indexOf(before, at + 1) !== -1) throw Error("Ambiguous match: add surrounding lines or set replace_all")
  // 全量替换很短的高频字符串可能把文件放大很多倍，先估算长度，写入前再按字节检查。
  if (all && after.length > before.length) {
    let size = text.length
    for (let i = at; i >= 0; i = text.indexOf(before, i + before.length)) {
      size += after.length - before.length
      if (size > maxSize) throw Error("Replacement exceeds 8 MiB")
    }
  }
  // 用回调返回替换文本，避免把源码里的 $& 等内容解释成 JavaScript 替换指令。
  return all ? text.replaceAll(before, () => after) : text.slice(0, at) + after + text.slice(at + before.length)
}

/**
 * 先检查用户预览期间文件有没有变化，再把完整内容写进同目录临时文件。
 * 提交前复查一次版本，缩短并发修改的时间窗口。这里没有跨进程文件锁。
 */
async function save(fs: Paths, target: string, text: string, previous: Info | undefined, signal: AbortSignal) {
  signal.throwIfAborted()
  const latest = await fs.inspect(target, "create")
  if (version(latest) !== version(previous)) throw Error(stale)
  const temp = join(dirname(target), ".pomelo-" + randomUUID())
  const handle = await open(temp, "wx", previous ? 0o600 : 0o666)
  try {
    try {
      await handle.writeFile(text, { signal })
      if (previous) await handle.chmod(Number(previous.mode & 0o777n))
    } finally { await handle.close() }
    if (version(await fs.inspect(target, "preview")) !== version(previous)) throw Error(stale)
    signal.throwIfAborted()
    // 更新已有文件时整体替换。新建时用 link，若别人抢先创建了同名文件则失败，保留对方的内容。
    if (previous) await rename(temp, target)
    else await link(temp, target)
  } finally {
    await unlink(temp).catch(error => { if (error.code !== "ENOENT") throw error })
  }
}

export function fileTools(tools: Map<string, Tool>, fs: Paths) {
  // 记录最近一次成功读取或写入时看到的版本。它只用于发现冲突，不能代替写入许可。
  const seen = new Map<string, string>()
  tools.set("read_file", tool(
    "Read UTF-8 text at a relative or absolute path, including literal brackets. offset is a 1-based line number. Follow the returned offset to page.",
    z.strictObject({ path, offset, limit, line_numbers: z.boolean().optional() }),
    async ({ path, offset = 1, limit = 300, line_numbers = false }, signal) => {
      const { target: file, info } = await fs.access(path, "read", signal)
      if (!info) throw Error("Not a regular file")
      const text = await load(file, info, signal)
      const output = page(text, offset, limit, line_numbers)
      seen.set(file, version(info)!)
      return output
    }))

  if (!fs.policy.write && !fs.policy.approve) return

  /**
   * 两个写工具共用同一条路径。write_file 直接给出完整新内容，edit_file 根据旧内容精确替换。
   * 先在内存里计算结果，再生成差异请求授权。save 落盘时复用刚才预览的内容。
   */
  async function change(name: string, signal: AbortSignal, transform: (before: string) => string, edit: boolean) {
    const { target, outside } = fs.locate(name)
    // 首次访问外部文件时，读原文以生成差异也要授权。外部写入始终另行确认。
    if (outside && !seen.has(target)) await authorize(fs.policy, { action: "read", target }, signal)
    const info = await fs.inspect(target, "preview")
    if (seen.has(target) && seen.get(target) !== version(info)) throw Error(stale)
    if (edit && !info) throw Error("File does not exist. Use write_file to create it.")
    const before = info ? await load(target, info, signal) : ""
    const after = transform(before)
    if (info && after === before) return "Unchanged " + name
    if (after.includes("\0") || Buffer.byteLength(after) > maxSize) throw Error("Expected UTF-8 text up to 8 MiB")
    if (outside || !fs.policy.write) {
      const diff = createTwoFilesPatch(info ? name : "/dev/null", name, before, after,
        "", "", { context: 3, timeout: 500, maxEditLength: 10000 })
      await authorize(fs.policy, { action: "write", target, diff: diff ?? "Full replacement:\n" + after }, signal)
    }
    await save(fs, target, after, info, signal)
    seen.set(target, version(await fs.inspect(target, "read"))!)
    return (info ? "Updated " : "Created ") + name + " (" + Buffer.byteLength(after) + " bytes)"
  }

  tools.set("write_file", tool("Create a UTF-8 file including missing parents, or replace its entire content. Prefer edit_file for existing code.",
    z.strictObject({ path, content: z.string() }),
    ({ path, content }, signal) => change(path, signal, () => content, false)))

  tools.set("edit_file", tool("Replace exact text in an existing file. Read it first. old_string must be unique unless replace_all is true. Empty new_string removes the match.",
    z.strictObject({ path, old_string: z.string().min(1), new_string: z.string(), replace_all: z.boolean().optional() }),
    ({ path, old_string, new_string, replace_all }, signal) =>
      change(path, signal, before => replace(before, old_string, new_string, !!replace_all), true)))
}
