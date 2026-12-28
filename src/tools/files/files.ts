import { createHash } from "node:crypto"
import { estimate, take } from "../../runtime/output/render"
import { splitsPair } from "../../text"
import { maxSize, stale, version, load, save } from "./storage"
import { patchTool } from "../patch/apply"
import { createTwoFilesPatch } from "diff"
import { z } from "zod"
import type { ToolSet } from "../registry"
import type { Paths } from "./paths"
import { authorize, offset, path, tool } from "../shared"

function page(text: string, start: number, count: number, numbered: boolean, column: number, snapshot:string, tokens=Infinity) {
  // offset 从第 1 行算。行数和输出长度两个上限谁先达到就停，下一页从未读的行开始。
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  if (!lines.length) return ""
  if (start > lines.length) throw Error("File has " + lines.length + " lines")
  // 超长行不能仅保留首尾，否则缺失的中段无法再读。列号只作用于第一行。
  const first = lines[start - 1]
  if (column > first.length + 1) throw Error("Column exceeds first line length")
  if (splitsPair(first, column - 1)) throw Error("Column splits a Unicode character. Use the returned column.")
  lines[start - 1] = first.slice(column - 1)
  let output = ""
  let room = Math.max(14,tokens-48)
  let index = start - 1
  while (index < lines.length && index < start - 1 + count) {
    const prefix = numbered ? (index + 1) + " | " : ""
    if (lines[index].length > 12000 || estimate(prefix+lines[index]+"\n") > room) {
      if (index > start - 1) break
      const cap = splitsPair(lines[index], 12000) ? 11999 : 12000
      const width = take(lines[index].slice(0,cap),room-estimate(prefix)).length
      return prefix + lines[index].slice(0, width) + "\n[truncated line: offset=" + start + " column=" + (column + width) + " snapshot="+snapshot+"]"
    }
    const line = prefix + lines[index]
    if (output.length + line.length > 14500) break
    room -= estimate(line+"\n")
    output += line
    if (index < lines.length - 1 || text.endsWith("\n")) output += "\n"
    index++
  }
  if (index < lines.length) output += "[more lines: offset=" + (index + 1) + " total=" + lines.length + " snapshot="+snapshot+"]"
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

export function fileTools(tools: ToolSet, fs: Paths) {
  // 记录最近一次成功读取或写入时看到的版本。它只用于发现冲突，不能代替写入许可。
  const seen = new Map<string, string>()
  tools.onDispose(() => seen.clear())
  tools.set("read_file", tool(
    "Read UTF-8 text at a relative or absolute path, including literal brackets. offset is a 1-based line number. Use grep to locate large-file sections. Read each related block in one call instead of many small overlapping slices. A page holds up to 500 lines within the batch output budget. Follow offset, snapshot and optional 1-based UTF-16 column to continue.",
    z.strictObject({ path, offset, limit:z.int().positive().optional(), snapshot:z.string().max(32).optional(), column: z.int().positive().optional(), line_numbers: z.boolean().optional() }),
    async ({ path, offset = 1, limit = 500, column = 1, line_numbers = false, snapshot }, signal, _track, read, context) => {
      const { target: file, info } = await fs.access(path, "read", signal)
      if (!info) throw Error("Not a regular file")
      const text = await load(file, info, signal)
      const id = createHash("sha256").update(text).digest("hex").slice(0,16)
      if (snapshot && snapshot!==id) throw Error("stale: file changed. Locate the requested section again.")
      const hint = limit>500 ? "[limit capped at 500 lines]\n" : ""
      const output = hint + page(text,offset,Math.min(limit,500),line_numbers,column,id,
        context && context.tokens-estimate(hint))
      context?.observe({status:"observed",snapshotId:id,location:path,summary:"读取起点 "+offset+":"+column})
      const stamp = version(info)!
      seen.set(file, stamp)
      read?.(JSON.stringify([file,stamp,offset,limit,column,line_numbers]))
      return output
    }))

  if (!fs.policy.write && !fs.policy.approve) return

  tools.set("apply_patch", patchTool(fs, seen))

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
    const confirm = !outside && fs.policy.journal?.([{ target, before:info ? before : undefined, after, previous:info }])
    await save(fs, target, after, info, signal)
    const current = await fs.inspect(target, "read")
    if (confirm && (!current || await load(target,current,AbortSignal.timeout(10000)) !== after)) throw Error(stale)
    seen.set(target, version(current)!)
    if (confirm) confirm(seen)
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
