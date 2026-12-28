import { z } from "zod"
import { estimate, take } from "../../runtime/output/render"
import { splitsPair } from "../../text"
import { clip, path, tool, captureLimit } from "../shared"
import type { Paths } from "../files/paths"
import { run } from "../command/process"
import { digest, projectFile } from "./io"

interface Change {
  path:string
  staged?:string
  unstaged?:string
  from?:string
  untracked?:boolean
  final?:string[]
  binary?:boolean
}

async function changes(fs:Paths,signal:AbortSignal) {
  // 禁止外部 diff 和 textconv。工作区可能仅仅是 Git 仓库的一个子目录。
  const git=(...args:string[])=>run("git",["--no-pager","--literal-pathspecs","-c","core.fsmonitor=false",
    "-c","core.hooksPath=/dev/null","-c","core.quotePath=false",...args],{cwd:fs.cwd,signal,timeout:15_000,maxOutput:captureLimit})
  const prefix=(await git("rev-parse","--show-prefix")).replace(/\n$/,"")
  const head=await git("rev-parse","--verify","HEAD").then(s=>s.trim(),()=>undefined)
  const records=await git("status","--porcelain=v1","-z","--untracked-files=all","--ignore-submodules=all","--",".")
  if (records.includes("\n… [output truncated] …\n")) throw Error("Too many changes to inspect safely")
  const paths=records.split("\0")
  const items:Change[]=[]
  for (let i=0;i<paths.length-1;i++) {
    const record=paths[i], [a,b]=record
    const name=record.slice(3)
    const from=/[RC]/.test(a+b) ? paths[++i] : undefined
    if (!name.startsWith(prefix)) continue
    items.push({path:name.slice(prefix.length),from:from?.startsWith(prefix)?from.slice(prefix.length):undefined,
      ...(a==="?" ? {untracked:true} : {staged:a.trim()||undefined,unstaged:b.trim()||undefined})})
  }
  const warnings:string[]=[]
  if (!head) warnings.push("No HEAD. Index compared to empty tree. Working tree changes listed separately.")
  // 比较最终内容。暂存后恢复原文的文件仍显示两层状态，不会声称存在最终差异。
  const diff=await git("diff","--no-ext-diff","--no-textconv","--no-color","--relative","--no-renames",
    "--ignore-submodules=all","--unified=0","--src-prefix=a/","--dst-prefix=b/",...(head?[head]:["--cached"]),"--",".")
  if (diff.includes("\n… [output truncated] …\n")) warnings.push("Diff truncated. Check large files separately.")
  const staged=await git("diff","--cached","--no-ext-diff","--no-textconv","--raw","--no-abbrev","-z","--",".")
  const byPath=new Map(items.map(c=>[c.path,c]))
  for (const block of diff.split(/^diff --git /m).slice(1)) {
    const headers=block.split(/^@@ /m,1)[0]
    const name=headers.match(/^\+\+\+ b\/(.+?)\t?$/m)?.[1] ?? headers.match(/^--- a\/(.+?)\t?$/m)?.[1]
    const item=name && byPath.get(name)
    if (!item) {
      // 二进制差异没有 ---/+++，只标注路径，不读取文件主体。
      const binary=headers.match(/^Binary files (?:a\/(.+?)|\/dev\/null) and (?:b\/(.+?)|\/dev\/null) differ$/m)
      const target=binary && byPath.get(binary[2]??binary[1])
      if (target) target.binary=true
      continue
    }
    const spans=[...block.matchAll(/^@@ (-[\d,]+ \+[\d,]+) @@/gm)]
    item.final=spans.slice(0,12).map(m=>m[1])
    if (spans.length>12) item.final.push("… see git_diff")
  }
  return {items,head:head??"unborn",stamp:digest(JSON.stringify([records,staged,diff])),warnings}
}

function outline(text:string) {
  const lines=text.split(/\r?\n/)
  const headings:{line:number;title:string;level:number;end:number}[]=[]
  let fence=""
  for (const [i,line] of lines.entries()) {
    const marker=line.match(/^\s*(`{3,}|~{3,})/)?.[1]
    if (marker) {
      if (!fence) fence=marker
      else if (marker.startsWith(fence)) fence=""
      continue
    }
    if (fence) continue
    const heading=line.match(/^(#{1,6})\s+(.+)/)
    if (heading) headings.push({line:i+1,title:clip(heading[2],120),level:heading[1].length,end:lines.length})
  }
  const parents:typeof headings=[]
  for (const h of headings) {
    while (parents.length && parents.at(-1)!.level>=h.level) parents.pop()!.end=h.line-1
    parents.push(h)
  }
  return {headings,lines}
}

export function reviewTool(fs:Paths) {
  return tool("Review HEAD, staged, working and untracked paths together. Optional Markdown path returns headings, use section (heading line) for numbered evidence. Return next verbatim to continue. A heading is not evidence its body was reviewed.",
    z.strictObject({path:path.optional(),section:z.int().positive().optional(),offset:z.int().positive().optional(),column:z.int().positive().optional(),snapshot:z.string().max(32).optional()}),
    async ({path,section,offset=1,column=1,snapshot},signal,_,__,ctx)=>{
      if (column>1 && (!section || offset<section)) throw Error("Use column only with the section and offset from next")
      const repo=await changes(fs,signal).catch(error=>{
        signal.throwIfAborted()
        if (!path) throw error
        return {items:[] as Change[],head:"unknown",stamp:"",warnings:["Git comparison unavailable: "+clip(String(error),160)]}
      })
      const content=path ? await projectFile(fs,path,signal,8*1024*1024) : ""
      const id=digest(JSON.stringify([repo.head,repo.stamp,path,content]))
      if (snapshot && id!==snapshot) throw Error("stale: changes or document updated. Reload review_context.")
      const {headings,lines}=outline(content)
      const focus=headings.find(h=>h.line===section)
      if (section && !focus) throw Error("Use a heading line from review_context")
      // 列表按项分页，正文按源文件行号分页。不能把未读章节计为已完成。
      const rows:unknown[]=focus ? [] : [...repo.items,...headings]
      let i=focus ? Math.max(focus.line,offset) : offset
      const start=i, end=focus?.end ?? rows.length
      const evidence:unknown[]=[]
      if (focus && (start>end || column>lines[start-1].length+1 || splitsPair(lines[start-1],column-1)))
        throw Error("Invalid section cursor. Use next from review_context.")
      let remaining=Math.max(64,(ctx?.tokens??4000)-300-estimate(path??""))
      while (i<=end && evidence.length<120) {
        const line=focus ? lines[i-1].slice(column-1) : ""
        const row=focus ? {line:i,text:line,...(column>1?{column}:{})} : rows[i-1]
        const cost=estimate(JSON.stringify(row))+1
        if (cost>remaining && evidence.length) break
        if (focus && cost>remaining && line.length) {
          // 只返回连续正文。下一页从实际交付的 UTF-16 列继续，保留长行中段。
          let text=take(line,remaining-36)
          while (estimate(JSON.stringify(text))>remaining-30) text=take(text,Math.floor(estimate(text)*0.8))
          if (text.length<line.length) {
            evidence.push({line:i,column,text,truncated:true})
            column+=text.length
            break
          }
        }
        evidence.push(row)
        remaining-=cost
        column=1
        i++
      }
      const next=i<=end ? {path,section,offset:i,...(column>1?{column}:{}),snapshot:id} : null
      const summary=focus ? "章节 "+focus.title+" · "+start+"–"+(column>1?i:i-1)+(next?"（后文待读）":"") : repo.items.length+" 个改动路径，"+headings.length+" 个标题（正文待核对）"
      ctx?.observe({status:next||repo.warnings.length?"partial":"observed",summary,snapshotId:id,location:path,
        requirements:focus ? ["L"+focus.line+" "+focus.title] : undefined})
      return JSON.stringify({status:next||repo.warnings.length?"partial":"observed",snapshotId:id,base:repo.head,
        changes:repo.items.length,headings:headings.length,section:focus,scope:focus?"lines":"paths and headings only",
        evidence,warnings:repo.warnings,next})
    })
}
