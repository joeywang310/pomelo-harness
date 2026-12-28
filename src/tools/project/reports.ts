import { readdir } from "node:fs/promises"
import { join } from "node:path"
import type { Paths } from "../files/paths"
import { version } from "../files/storage"
import { clip } from "../shared"
import { local, projectFile, xml } from "./io"

export interface Case {
  name:string
  module:string
  outcome:"passed"|"failed"|"skipped"|"error"
  reason?:string
}

export function cases(text:string,module:string) {
  const result:Case[]=[]
  let outcome:Case["outcome"]="passed",reason:string|undefined
  let declared=0,skipped=0,failed=0,errors=0
  xml(text,"testsuite",(path,attrs,body)=>{
    switch (path) {
      case "testsuite":
        declared=Number(attrs.tests)
        skipped=Number(attrs.skipped??0)
        failed=Number(attrs.failures??0)
        errors=Number(attrs.errors??0)
        break
      case "testsuite/testcase/failure": case "testsuite/testcase/error": case "testsuite/testcase/skipped":
        outcome=path.endsWith("failure")?"failed":path.endsWith("error")?"error":"skipped"
        reason=clip(attrs.message || body || outcome,600)
        break
      case "testsuite/testcase":
        if (!attrs.classname || !attrs.name) throw Error("Incomplete test case")
        result.push({module,name:attrs.classname+"#"+attrs.name,outcome,reason})
        outcome="passed"
        reason=undefined
    }
  })
  if (result.length!==declared || skipped!==result.filter(c=>c.outcome==="skipped").length ||
    failed!==result.filter(c=>c.outcome==="failed").length || errors!==result.filter(c=>c.outcome==="error").length)
    throw Error("Inconsistent test counts")
  return result
}

export async function reportFiles(fs:Paths,root:string,modules:string[]) {
  const result=new Map<string,{stamp:string;module:string}>()
  for (const module of modules) {
    const dir=local(fs,join(root,module,"target/surefire-reports"))
    try {await fs.inspect(dir,"list")}
    catch(e) { if ((e as NodeJS.ErrnoException).code==="ENOENT") continue; throw e }
    for (const file of await readdir(dir)) {
      if (!/^TEST-.*\.xml$/.test(file)) continue
      const path=local(fs,join(dir,file))
      result.set(path,{stamp:version(await fs.inspect(path,"read"))!,module})
      if (result.size>5000) throw Error("Too many reports. Narrow the module.")
    }
  }
  return result
}

export async function collect(fs:Paths,root:string,modules:string[],before:Awaited<ReturnType<typeof reportFiles>>,signal:AbortSignal,test?:string) {
  const unique=new Map<string,Case>()
  for (const [path,{stamp,module}] of await reportFiles(fs,root,modules)) {
    if (before.get(path)?.stamp===stamp) continue
    const text=await projectFile(fs,path,signal,8*1024*1024)
    if (version(await fs.inspect(path,"read"))!==stamp) throw Error("Report changed concurrently")
    for (const item of cases(text,module)) {
      const key=JSON.stringify([module,item.name])
      const previous=unique.get(key)
      if (previous && previous.outcome!==item.outcome) throw Error("Conflicting reports for "+item.name)
      unique.set(key,item)
      if (unique.size>50_000) throw Error("Too many test cases. Narrow the module.")
    }
  }
  // Surefire 允许上游模块无匹配，因此退出码不能证明每个选择器都运行过。
  const selectors=(test?.split(",")??[]).map(raw=>{
    const [target,method]=raw.split("#")
    return {raw,target,method,matched:false}
  })
  const all=[...unique.values()]
  const selected=all.filter(c=>{
    if (!selectors.length) return true
    const [name,fn]=c.name.split("#")
    let included=false
    for (const selector of selectors) {
      const {target,method}=selector
      if ((name===target || !target.includes(".") && name.endsWith("."+target)) &&
        (!method || fn===method || fn.startsWith(method+"[") || fn.startsWith(method+"("))) {
        selector.matched=true
        included=true
      }
    }
    return included
  })
  const missing=selectors.filter(s=>!s.matched).map(s=>s.raw)
  const failed=all.filter(c=>c.outcome==="error" || c.outcome==="failed")
  const skipped=selected.filter(c=>c.outcome==="skipped")
  return {missing,counts:{total:all.length,matched:selected.length,passed:selected.filter(c=>c.outcome==="passed").length,
    skipped:skipped.length,failed:failed.length},details:[...failed,...skipped].slice(0,120)}
}
