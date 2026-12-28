import { createHash } from "node:crypto"
import { relative } from "node:path"
import { rgPath } from "@vscode/ripgrep"
import { SaxesParser } from "saxes"
import type { Paths } from "../files/paths"
import { load,version } from "../files/storage"
import { run } from "../command/process"

export function digest(text:string) {
  return createHash("sha256").update(text).digest("hex").slice(0,20)
}

export function local(fs:Paths,path:string) {
  const {target,outside}=fs.locate(path)
  if (outside) throw Error("Project tools are workspace-only")
  return target
}

export async function projectFile(fs:Paths,path:string,signal:AbortSignal,max=2*1024*1024) {
  signal.throwIfAborted()
  const target=local(fs,path)
  const info=await fs.inspect(target,"read")
  if (!info || info.size>BigInt(max)) throw Error("File too large: "+path)
  const text=await load(target,info,signal)
  if (version(info)!==version(await fs.inspect(target,"read"))) throw Error("stale: file changed while reading "+path)
  return text
}

// pom 与 Surefire 使用严格 XML。拒绝 DTD，不展开外部实体，不构建无界 DOM。
export function xml(text:string, root:string, visit:(path:string,attrs:Record<string,string>,body:string)=>void) {
  const parser=new SaxesParser()
  const stack:string[]=[]
  let body=""
  parser.on("doctype",()=>{throw Error("DOCTYPE disabled")})
  parser.on("opentag",tag=>{
    if (!stack.length && tag.name!==root) throw Error("Expected "+root)
    if (stack.length>=96) throw Error("XML nesting too deep")
    stack.push(tag.name)
    body=""
  })
  parser.on("text",s=>{ body+=s })
  parser.on("cdata",s=>{ body+=s })
  parser.on("closetag",tag=>{
    visit(stack.join("/"),tag.attributes,body.trim())
    stack.pop()
    body=""
  })
  parser.write(text).close()
}

// 工程索引与验证指纹使用相同的路径边界。rg 不跟随链接，真正读取前再核对每级目录。
export async function files(fs:Paths,signal:AbortSignal,accept:(file:string)=>boolean,includeIgnored=false, maxDepth?:number) {
  const names:string[]=[]
  const args=["--files","--null","--no-config","--no-follow","--no-require-git","--no-ignore-global","--hidden"]
  if (includeIgnored) args.push("--no-ignore")
  if (maxDepth) args.push("--max-depth",String(maxDepth))
  for (const name of [".git","node_modules","target","build","dist","coverage",".idea",".gradle","generated-sources",".env*","*.key","*.pem"]) args.push("-g","!"+name)
  let pending=""
  await run(rgPath.replace("/app.asar/","/app.asar.unpacked/"),[...args,"--","."],{
    cwd:fs.cwd, signal, timeout:20_000, accept:[0,1],
    stdout(chunk) {
      const entries=(pending+chunk).split("\0")
      pending=entries.pop()!
      for (const file of entries) {
        const name=file.replace(/^\.\//,"")
        if (!accept(name)) continue
        names.push(relative(fs.cwd,local(fs,name)))
        if (names.length>40_000) throw Error("Project file limit exceeded. Select a narrower workspace.")
      }
      return true
    }
  })
  return names.sort()
}

export async function pool<T,U>(items:T[],fn:(item:T)=>Promise<U>,concurrency=6) {
  const results:U[]=[]
  let cursor=0
  await Promise.all(Array.from({length:Math.min(items.length,concurrency)},async()=>{
    while (cursor<items.length) {
      const index=cursor++
      results[index]=await fn(items[index])
    }
  }))
  return results
}
