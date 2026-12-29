import { createHash } from "node:crypto"
import { estimate } from "../../runtime/output/estimate"
import { ranges, sections } from "./sections"
import { outlineFor } from "../navigation/outline"
import { maxSize, stale, version, load, save } from "./storage"
import { patchTool } from "../patch/apply"
import { createTwoFilesPatch } from "diff"
import { z } from "zod"
import type { ToolSet } from "../registry"
import type { Paths } from "./paths"
import { authorize, offset, path, tool } from "../shared"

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
    'UTF-8. Use ranges:[{"start":1,"end":12},{"start":80,"end":120}] (1-based inclusive, numbered, max 12 blocks/500 lines) OR offset/limit/UTF-16 column. Resume with snapshot. refresh=true repeats visible text.',
    z.strictObject({ path, offset, limit:z.int().positive().optional(), snapshot:z.string().max(32).optional(), column: z.int().positive().optional(),
      line_numbers: z.boolean().optional(), ranges:ranges.optional(), refresh:z.boolean().optional() }),
    async (args, signal, _track, read, context) => {
      const {path,snapshot}=args
      const { target: file, info, outside } = await fs.access(path, "read", signal)
      if (!info) throw Error("Not a regular file")
      const stamp=version(info)!
      const identity=JSON.stringify([file,stamp])
      // 每次独立检查权限和元数据；只共享同一调度批次中尚未完成的相同版本读取。
      const pending=context?.pendingReads
      const bytes=pending?.get(identity) ?? load(file,info,signal)
      pending?.set(identity,bytes)
      let text:string
      try { text=await bytes }
      finally { if (pending?.get(identity)===bytes) pending.delete(identity) }
      const id=createHash("sha256").update(text).digest("hex").slice(0,16)
      if (snapshot && snapshot!==id) throw Error("stale: file changed. Locate the requested section again.")
      const numbered=!!args.ranges || !!args.line_numbers
      const key=JSON.stringify([identity,id,numbered])
      const visible=context?.visibleReads
      const prior=visible?.get(key)??[]
      const initial=!args.ranges && !args.limit && !args.offset && !args.column && !args.snapshot && !args.refresh
      // 默认首屏仍可见时，切换到区间或从区间续读也能沿用同一版本的完整行。
      // 显式指定行号格式、列或刷新时仍按请求返回。不能用目录中的行号代替源码。
      const implicit=initial && args.line_numbers===undefined
      const alternate=JSON.stringify([identity,id,!numbered])
      const continuation=args.line_numbers===undefined && !args.refresh && !args.column &&
        (args.ranges || args.offset) && visible?.initial.has(numbered ? alternate : key)
      const other=implicit || continuation ? visible?.get(alternate) : undefined
      const matches=args.line_numbers===false && !args.ranges ? undefined : visible?.matches.get(identity)
      // 小文件能一次交付就保留全文，避免为剩余几行多发一次请求。并行批次仍服从总预算。
      const small=text.length<=7200 && estimate(text)<=2400
      const tokens=initial && context && !small ? Math.min(1800,context.tokens) : context?.tokens
      const outline=initial && !outside && !small && !prior.length && !other && args.line_numbers!==false &&
        tokens && tokens>=550 ? outlineFor(file,tools.javaOutline) : undefined
      const readPage=(budget?:number)=>sections(text,args,id,budget,other ? prior.concat(other) : prior,matches)
      const page=outline && tokens ? tokens-Math.min(220,Math.floor(tokens/4)) : tokens
      let {output,lines,spans}=readPage(page)
      if (outline && tokens && output.includes("[more lines:")) {
        const after=(lines.at(-1)?.end??0)+1
        const extra=await outline(file,text,after,Math.min(240,tokens-estimate(output))).catch(()=>"")
        signal.throwIfAborted()
        if (extra) output+=extra
        else ({output,lines,spans}=readPage(tokens))
      }
      context?.cover?.({key,lines,initial:implicit})
      const summary=spans.map(s=>s.start+"-"+s.end).join(", ")
      context?.observe({status:"observed",snapshotId:id,location:path,summary:"请求行 "+summary})
      seen.set(file, stamp)
      read?.(JSON.stringify([key,spans,args.column??1]))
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
