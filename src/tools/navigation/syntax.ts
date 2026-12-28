import { createRequire } from "node:module"
import { readFile } from "node:fs/promises"
import { basename } from "node:path"
import { setImmediate as yieldThread } from "node:timers/promises"
import type { Parser, Node } from "@vscode/tree-sitter-wasm"
import type { Paths } from "../files/paths"
import { version } from "../files/storage"
import { clip } from "../shared"
import { digest, files, local, pool, projectFile } from "../project/io"

export interface Location { path:string; line:number; column:number }
export interface Finding extends Location { message:string; code:string; severity:string; anchor:string }
export interface SymbolInfo extends Location {
  name:string
  signature:string
  kind:string
  end:number
  owner?:string
  bases?:string
}
interface Parsed {
  path:string
  stamp:string
  fingerprint:string
  symbols:SymbolInfo[]
  references:Map<string,number[]>
  issues:Finding[]
}
const requireLocal=createRequire(import.meta.url)
let ready:Promise<Parser>|undefined
function javaParser() {
  // 使用同一发行包的运行时和 Java 语法，避免 Electron 与 Bun 的原生 ABI 差异。
  return ready??=(async()=>{
    const wasm:typeof import("@vscode/tree-sitter-wasm")=requireLocal("@vscode/tree-sitter-wasm")
    const resolve=(file:string)=>requireLocal.resolve("@vscode/tree-sitter-wasm/wasm/"+file)
    await wasm.Parser.init({locateFile:resolve})
    const parser=new wasm.Parser()
    parser.setLanguage(await wasm.Language.load(await readFile(resolve("tree-sitter-java.wasm"))))
    return parser
  })()
}

const classes=["class_declaration","interface_declaration","record_declaration","enum_declaration","annotation_type_declaration"]
const declarations=[...classes,"method_declaration","constructor_declaration","enum_constant","variable_declarator"]
const pos=(path:string,node:Node)=>({path,line:node.startPosition.row+1,column:node.startPosition.column+1})
function ownerOf(node:Node) {
  let current=node.parent
  while (current && !classes.includes(current.type)) current=current.parent
  return current?.childForFieldName("name")?.text
}

function syntaxIssues(root:Node,path:string,lines:string[]) {
  const issues:Finding[]=[]
  const stack=[root]
  while (stack.length && issues.length<100) {
    const node=stack.pop()!
    if (node.isError || node.isMissing) {
      const at=pos(path,node)
      issues.push({...at,severity:"error",code:node.type,anchor:clip(lines[at.line-1]?.trim()??"",160),
        message:node.isMissing?"Missing "+node.type:"Syntax error near "+clip(node.text,100)})
    } else if (node.hasError) for (const child of node.children) if (child?.hasError || child?.isMissing) stack.push(child)
  }
  return issues
}

function parse(parser:Parser,path:string,text:string,stamp:string):Parsed {
  const tree=parser.parse(text)
  if (!tree) throw Error("Java syntax parser unavailable")
  try {
    const root=tree.rootNode
    const symbols:SymbolInfo[]=[]
    const references=new Map<string,number[]>()
    const names=new Set<number>()
    for (const node of root.descendantsOfType(declarations)) {
      if (!node || node.type==="variable_declarator" && node.parent?.type!=="field_declaration") continue
      const name=node.childForFieldName("name")
      if (!name) continue
      names.add(name.startIndex)
      const body=node.childForFieldName("body")
      const signature=clip(text.slice(node.startIndex,body?.startIndex??node.endIndex).replace(/\s+/g," ").trim(),240)
      symbols.push({...pos(path,name),kind:node.type.replace("_declaration",""),name:name.text,
        end:node.endPosition.row+1,owner:ownerOf(node),signature,
        bases:classes.includes(node.type)?signature.match(/\b(?:extends|implements)\s+(.+)/)?.[1]:undefined})
    }
    // 仅索引语法树中的标识符。字符串和注释中的同名文本不计为引用。
    for (const node of root.descendantsOfType(["identifier","type_identifier"])) {
      if (!node || names.has(node.startIndex)) continue
      const key=node.text
      const list=references.get(key)??[]
      list.push(node.startPosition.row+1,node.startPosition.column+1)
      references.set(key,list)
    }
    return {path,stamp,fingerprint:digest(text),symbols,references,
      issues:root.hasError ? syntaxIssues(root,path,text.split("\n")):[]}
  } finally {tree.delete()}
}

export class JavaIndex {
  private cache=new Map<string,Parsed>()
  private updating?:Promise<void>
  private controller=new AbortController()
  private skipped=0
  private error=""
  private lastFinish=0
  private total=0
  private configuration=""
  constructor(private fs:Paths) {}

  clear() {
    this.controller.abort()
    this.controller=new AbortController()
    this.cache.clear()
    this.configuration=""
    this.total=this.skipped=0
    this.updating=undefined
    this.lastFinish=0
  }

  async inspect(path:string,signal:AbortSignal) {
    if (!path.endsWith(".java")) throw Error("Expected a Java source file")
    const target=local(this.fs,path)
    const stamp=version(await this.fs.inspect(target,"read"))!
    const cached=this.cache.get(path)
    if (cached?.stamp===stamp) return cached
    const parser=await javaParser()
    const text=await projectFile(this.fs,path,signal,512*1024)
    signal.throwIfAborted()
    const result=parse(parser,path,text,stamp)
    this.cache.set(path,result)
    return result
  }

  private async refresh(priority:string[],query:string,signal:AbortSignal) {
    const all=await files(this.fs,signal,p=>/(^|\/)pom\.xml$/.test(p) ||
      p.endsWith(".java") && !p.split("/").some(s=>s.startsWith(".")))
    const names=all.filter(name=>name.endsWith(".java"))
    const poms=await pool(all.filter(name=>!name.endsWith(".java")),async name=>
      [name,version(await this.fs.inspect(local(this.fs,name),"read"))])
    signal.throwIfAborted()
    this.configuration=digest(JSON.stringify(poms))
    const allowed=new Set(names)
    for (const name of this.cache.keys()) if (!allowed.has(name)) this.cache.delete(name)
    const weight=(p:string)=>priority.includes(p)?3:query.includes(basename(p,".java"))?2:p.includes("/test/")?0:1
    names.sort((a,b)=>weight(b)-weight(a))
    this.total=names.length
    this.skipped=Math.max(0,names.length-5000)
    const batch=names.slice(0,5000)
    for (let i=0;i<batch.length;i+=24) {
      signal.throwIfAborted()
      await pool(batch.slice(i,i+24),async path=>{
        try {await this.inspect(path,signal)}
        catch(error) {
          signal.throwIfAborted()
          this.cache.delete(path)
          this.skipped++
          if (!this.error) this.error=clip(String(error),140)
        }
      })
      await yieldThread()
    }
    this.lastFinish=Date.now()
  }

  async scan(priority:string[],query:string,signal:AbortSignal) {
    // 冷启动先给已解析候选，余下文件低优先级继续。复用中的扫描结束后再核验版本。
    const pending=this.updating
    if (!pending) {
      const generation=this.controller.signal
      this.error=""
      this.updating=this.refresh(priority,query,generation)
        .catch(e=>{if (!generation.aborted) this.error=clip(String(e),200)})
        .finally(()=>{if (!generation.aborted) this.updating=undefined})
    }
    const wait=this.updating!
    let timer:ReturnType<typeof setTimeout>|undefined
    try {
      await Promise.race([wait,new Promise<void>(resolve=>{timer=setTimeout(resolve,2800)})])
    } finally {clearTimeout(timer)}
    signal.throwIfAborted()
    const partial=!!this.updating || !!this.skipped || !!this.error
    const entries=[...this.cache.values()]
    const configuration=this.configuration
    const snapshotId=digest(JSON.stringify([configuration,entries.map(x=>[x.path,x.fingerprint]).sort()]))
    return {entries,snapshotId,partial,configuration,info:{indexed:entries.length,total:this.total,skipped:this.skipped,
      indexing:!!this.updating,warning:this.error||undefined,updated:this.lastFinish || undefined}}
  }
}
