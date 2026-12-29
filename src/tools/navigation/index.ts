import { basename, relative } from "node:path"
import { z } from "zod"
import { estimate } from "../../runtime/output/estimate"
import { splitsPair } from "../../text"
import type { Paths } from "../files/paths"
import type { ToolSet } from "../registry"
import { path, tool } from "../shared"
import { digest, local, projectFile } from "../project/io"
import { referenceRank } from "./rank"
import { JavaService } from "./jdt"
import { JavaIndex, methodRanges, type Finding, type Location } from "./syntax"

type Scan=Awaited<ReturnType<JavaIndex["scan"]>>
const paths=z.array(path).min(1).max(12)
const query=z.strictObject({
  action:z.enum(["definition","implementation","references"]),
  path:path.optional(),line:z.int().positive().optional(),column:z.int().positive().optional(),
  symbol:z.string().min(1).max(180).optional()
})
type Query=z.infer<typeof query>

function ranked(scan:Scan,query:string,changed:string[],budget:number) {
  const tokens=new Set(query.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu)??[])
  const ranks=referenceRank(scan.entries,tokens,changed)
  const related=new Set<string>()
  const accessors=new Map<string,string>()
  for (const entry of scan.entries) {
    if (changed.includes(entry.path) || entry.symbols.some(s=>tokens.has(s.name))) {
      for (const s of entry.symbols) {
        related.add(s.name)
        if (s.kind==="variable_declarator" && s.owner && tokens.has(s.name)) {
          const suffix=s.name[0].toUpperCase()+s.name.slice(1)
          for (const prefix of ["get","set","is"]) accessors.set(prefix+suffix,s.owner)
        }
      }
      for (const key of entry.references.keys()) if (/^[A-Z]/.test(key)) related.add(key)
    }
  }
  const names=changed.map(p=>basename(p,".java"))
  // 无明确符号的小型源码树中，优先给出有同名测试的生产类。引用多的 DTO 不一定是修改入口。
  const overview=!tokens.size && !changed.length && scan.entries.length<=80
  const tested=new Set(overview ? scan.entries.filter(e=>/(?:^|\/)test\/.*Tests?\.java$/.test(e.path))
    .map(e=>basename(e.path).replace(/Tests?\.java$/,"")) : [])
  const rows=scan.entries.flatMap(entry=>{
    const candidate=entry.path.includes("/test/") && names.some(n=>basename(entry.path).includes(n))
    const neighbor=entry.symbols.some(s=>related.has(s.name)) || [...tokens].some(t=>entry.references.has(t))
    const paired=tested.has(basename(entry.path,".java"))
    const testClass=overview && entry.path.includes("/test/") && /Tests?\.java$/.test(entry.path)
    // Lombok 生成的访问器没有源码声明。只在引用了字段所属类型的文件中提示可能的调用方法。
    const lines=new Set<number>()
    for (const [name,owner] of accessors) {
      if (!entry.references.has(owner)) continue
      const points=entry.references.get(name)??[]
      for (let i=0;i<points.length;i+=2) lines.add(points[i])
    }
    return entry.symbols.map(s=>{
      const exact=tokens.has(s.name)
      const caller=s.kind==="method" && lines.size>0 && [...lines].some(line=>s.line<=line && line<=s.end)
      const reason=exact?"symbol":changed.includes(s.path)?"changed":candidate?"test":neighbor||caller?"related":"structure"
      const score=(exact?100:0)+(changed.includes(s.path)?60:0)+(candidate?45:0)+(neighbor?30:0)+
        (caller?45:0)+(related.has(s.name)?15:0)+(!s.owner?12+(paired?10:testClass?5:0):0)-(s.kind==="variable_declarator"?16:0)
      return {score,rank:ranks.get(entry.path) ?? 0,entry,paired,row:{path:s.path,line:s.line,column:s.column,end:s.end,signature:s.signature,owner:s.owner,reason}}
    })
  }).sort((a,b)=>b.score-a.score || b.rank-a.rank || a.row.path.localeCompare(b.row.path) || a.row.line-b.row.line)
  const result=[]
  for (const {row,score,entry,paired} of rows) {
    if (score<=12 && result.length && (tokens.size || changed.length)) break
    const cost=estimate(JSON.stringify(row))+1
    const methods:string=paired && !result.length ? methodRanges(entry.symbols,1,Math.min(160,budget-cost-10)) : ""
    budget-=cost+(methods?estimate(methods)+10:0)
    if (budget<0 && result.length) break
    result.push(methods?{...row,methods}:row)
  }
  return result
}

function candidates(scan:Scan,symbol:string,action:Query["action"]) {
  const result:Array<Location & {signature?:string;owner?:string}>=[]
  const pattern=new RegExp("(^|[^\\w$])"+symbol.replaceAll("$","\\$")+"(?![\\w$])")
  for (const entry of scan.entries) {
    if (action==="references") {
      const points=entry.references.get(symbol)??[]
      for (let i=0;i<points.length && result.length<100;i+=2)
        result.push({path:entry.path,line:points[i],column:points[i+1]})
    } else for (const s of entry.symbols) {
      if (action==="definition"?s.name===symbol:s.bases && pattern.test(s.bases) || s.kind==="method" && s.name===symbol && !s.signature.endsWith(";")) {
        result.push({path:s.path,line:s.line,column:s.column,signature:s.signature,owner:s.owner})
      }
    }
    if (result.length>=100) break
  }
  return result
}

const sources=(scan:Scan)=>new Map(scan.entries.map(e=>[e.path,e.fingerprint]))
const fingerprint=(issue:Finding)=>JSON.stringify([issue.path,issue.severity,issue.code,issue.anchor,issue.message])
export function compare(issues:Finding[],baseline?:Finding[]) {
  if (!baseline) return issues.map(item=>({...item,change:"unknown"}))
  const old=[...baseline]
  const current=issues.map(item=>{
    const at=old.findIndex(prev=>fingerprint(prev)===fingerprint(item))
    if (at>=0) old.splice(at,1)
    return {...item,change:at<0?"added":"existing"}
  })
  return [...current,...old.map(item=>({...item,change:"resolved"}))]
}

export function navigationTools(tools:ToolSet,fs:Paths) {
  const index=new JavaIndex(fs)
  tools.javaOutline=(file,text,after,budget)=>index.outline(relative(fs.cwd,file),text,after,budget)
  const service=new JavaService(fs)
  const history=new Map<string,{scope:string;issues:Finding[]}>()
  const clear=()=>{service.close();index.clear();history.clear()}
  tools.onDispose(clear)
  function source(name:string) {
    const path=relative(fs.cwd,local(fs,name))
    if (!path.endsWith(".java")) throw Error("Java file expected")
    return path
  }

  tools.set("repo_map",tool("Rank Java declarations and tests by symbols, changed paths and the type reference graph. Gives 1-based locations, signatures and relevance. Syntax candidates only. Set refresh to clear the in-memory index.",
    z.strictObject({query:z.string().max(1600).optional(),paths:paths.optional(),tokens:z.int().min(200).max(3500).optional(),refresh:z.boolean().optional()}),
    async ({query="",paths=[],tokens=1500,refresh},signal,_,__,ctx)=>{
      if (refresh) clear()
      const priority=paths.map(source)
      const scan=await index.scan(priority,query,signal)
      const evidence=ranked(scan,query,priority,Math.min(tokens,(ctx?.tokens??4000)-150))
      const status=scan.partial?"partial":"observed"
      ctx?.observe({status,summary:"语法索引 "+scan.info.indexed+"/"+scan.info.total+" 个文件，"+evidence.length+" 个候选",snapshotId:scan.snapshotId})
      return JSON.stringify({status,snapshotId:scan.snapshotId,index:scan.info,evidence,warnings:scan.partial?["Incomplete index. Missing symbols are inconclusive."]:[],next:null})
    }))

  tools.set("code_nav",tool("Batch Java navigation. For semantics provide path with 1-based line and UTF-16 column on the name. Or search a symbol by name. Treat syntax matches as candidates, never proof of type resolution.",
    z.strictObject({queries:z.array(query).min(1).max(8)}),async ({queries},signal,_,__,ctx)=>{
      const locations=await Promise.all(queries.map(async q=>{
        const {line,column}=q
        if ((q.path || line || column) && !(q.path && line && column)) throw Error("Provide path, line and column together")
        if (q.path && line && column) {
          const path=source(q.path)
          const row=(await projectFile(fs,path,signal)).split("\n")[line-1]
          if (!row || column>row.length || splitsPair(row,column-1)) throw Error("Expected position on a Java name")
          const symbol=[...row.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)].find(m=>m.index<column && column<=m.index+m[0].length)?.[0]
          if (!symbol || q.symbol && symbol!==q.symbol) throw Error("Position does not match Java symbol")
          return {symbol,at:{path,line,column}}
        }
        if (!q.symbol || !/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(q.symbol)) throw Error("Provide a Java identifier or a position")
        return {symbol:q.symbol}
      }))
      const scan=await index.scan(locations.flatMap(l=>l.at?[l.at.path]:[]),locations.map(l=>l.symbol).join(" "),signal)
      const map=sources(scan)
      const semantic=locations.some(l=>l.at && map.has(l.at.path))?await service.use(signal,map,scan.configuration,(s,scope)=>
        Promise.all(locations.map((loc,i)=>loc.at && map.has(loc.at.path)?s.query(queries[i].action,loc.at,map,scope):undefined))):{}
      const evidence=locations.map(({symbol},i)=>{
        const exact=semantic.data?.[i]
        const matches=exact?.length?exact:candidates(scan,symbol,queries[i].action)
        const limit=Math.max(1,Math.floor(28/locations.length))
        return {symbol,action:queries[i].action,source:exact?.length?"jdtls":"syntax candidates",
          matches:matches.slice(0,limit),truncated:matches.length>limit}
      })
      const partial=scan.partial || evidence.some(e=>e.source!=="jdtls" || e.truncated)
      const status=partial?"partial":"observed"
      ctx?.observe({status,snapshotId:scan.snapshotId,summary:evidence.map(e=>e.symbol+" · "+e.source+" "+e.matches.length).join("，")})
      return JSON.stringify({status,snapshotId:scan.snapshotId,evidence,warnings:[semantic.warning,scan.info.warning].filter(Boolean),next:null})
    }))

  tools.set("diagnostics",tool("Check Java files. Optional baseline is a previous diagnostics snapshotId for exactly the same files. Syntax fallback cannot establish compile success.",
    z.strictObject({paths,baseline:z.string().max(64).optional()}),async ({paths,baseline},signal,_,__,ctx)=>{
      const names=[...new Set(paths.map(source))].sort()
      const scan=await index.scan(names,"",signal)
      const map=sources(scan)
      const entries=names.map(path=>{
        const entry=scan.entries.find(e=>e.path===path)
        if (!entry) throw Error("File ignored, too large, or indexing incomplete: "+path)
        return entry
      })
      const semantic=await service.use(signal,map,scan.configuration,(s,scope)=>Promise.all(names.map(p=>s.diagnostics(p,scope))))
      const provider=semantic.data?"jdtls":"tree-sitter"
      const issues=semantic.data?.flat()??entries.flatMap(e=>e.issues)
      const scope=JSON.stringify([names,provider,scan.configuration])
      const snapshotId=digest(JSON.stringify([scan.snapshotId,scope,issues]))
      const prev=baseline?history.get(baseline):undefined
      const valid=prev && prev.scope===scope && !scan.partial
      const evidence=compare(issues,valid?prev.issues:undefined)
      if (history.size>=16) history.delete(history.keys().next().value!)
      if (!scan.partial) history.set(snapshotId,{scope,issues})
      const warnings=[semantic.warning,scan.info.warning,baseline && !valid?"Baseline unavailable or not comparable":undefined,
        provider!=="jdtls"?"Syntax only. Use Maven to verify types.":undefined].filter(Boolean)
      const status=warnings.length || scan.partial?"partial":"observed"
      ctx?.observe({status,snapshotId,summary:provider+" · "+issues.length+" 条诊断，"+(valid?"已比对":"无可比基线")})
      return JSON.stringify({status,snapshotId,source:provider,compared:!!valid,evidence,warnings,next:null})
    }))
  // 语义服务可能需要审批，索引刷新可能清空基线。保证这三项不与写入和其他审批交错。
  tools.get("repo_map")!.lane=args=>(args as {refresh?:boolean})?.refresh?"exclusive":"search"
  if (!service.enabled) for (const name of ["code_nav","diagnostics"]) tools.get(name)!.lane="search"
}
