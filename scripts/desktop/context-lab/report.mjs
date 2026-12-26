// 离线汇总。只读取测试自己的 JSONL；不启动应用或访问真实服务。
import { readFile,readdir,writeFile } from "node:fs/promises"
import { join } from "node:path"

const dir="out/context-lab"
const specified=process.argv.slice(2)
const files=specified.length?[...new Set(specified)].map(p=>p+".jsonl"):(await readdir(dir)).filter(n=>n.endsWith(".jsonl"))
const rows=[]
for(const file of files.sort()) {
  if(!/^[a-zA-Z0-9_-]+\.jsonl$/.test(file)) throw Error("非法结果名")
  const batch=file.slice(0,-6)
  const lines=(await readFile(join(dir,file),"utf8")).split("\n").filter(Boolean)
  for(const line of lines) {
    const {suite,name,pass,started,environment,actions,checks,failure}=JSON.parse(line)
    const problems=checks.filter(k=>!k.ok)
    if(failure) problems.unshift({name:"任务异常",details:failure})
    if(!checks.length&&!failure) problems.push({name:"缺少断言"})
    const facts=checks.filter(x=>x.category==="fact")
    const passed=new Map()
    for(const {ok,name,category} of checks) {
      if(!ok) continue
      const key=JSON.stringify([category,name])
      const check=passed.get(key)??{name,category,count:0}
      check.count++
      passed.set(key,check)
    }
    const requests=actions.flatMap(x=>x.requests)
    const points=actions.flatMap(x=>x.checkpoints)
    const sum=key=>requests.reduce((n,r)=>n+(r.tokens?.[key]??0),0)
    const count=(key,ok)=>checks.filter(k=>k.category===key&&(ok==null||k.ok===ok)).length
    rows.push({batch,suite,name,pass,started,environment,problems,passed:[...passed.values()],tests:checks.length,facts:facts.length,correct:facts.filter(k=>k.ok).length,
      privacy:count("privacy"),exposed:count("privacy",false),pending:count("pending"),missed:count("pending",false),
      tools:actions.reduce((n,a)=>n+a.tools.length,0),calls:requests.length,http:requests.filter(r=>r.status===200).length,
      estimated:requests.filter(r=>r.tokens?.estimated).length,cancelled:requests.filter(r=>r.state==="cancelled").length,withoutUsage:requests.filter(r=>!r.tokens).length,
      usage:{input:sum("input"),read:sum("read"),write:sum("write"),output:sum("output"),reasoning:sum("reasoning"),total:sum("total")},
      elapsed:actions.reduce((n,a)=>n+a.elapsed,0),saved:points.map(x=>1-x.after/x.before),
      actions:actions.map(({type,thread,status,elapsed,requests,tools,answer,notice,warnings,error,checkpoints})=>({
        type,thread,status,elapsed,error,notice,warnings,answer,checkpoints,
        tools:tools.map(t=>[t.name,t.state]),
        requests:requests.map(({kind,state,status,ms,step,tokens,outputCap,reference,results,contentType,reportedInput,estimatedInput,format,finish,nextTypes,envelope,requestedTools})=>
          ({kind,state,status,ms,step,tokens,outputCap,reference,results,contentType,reportedInput,estimatedInput,format,finish,nextTypes,envelope,requestedTools}))
      }))})
  }
}
if(!rows.length) throw Error("没有测试记录")
rows.sort((a,b)=>a.started.localeCompare(b.started))
const template=await readFile(new URL("./report.html",import.meta.url),"utf8")
const json=JSON.stringify(rows)
const html=template.replace("<!--CASES-->",()=>json.replaceAll("<","\\u003c"))
await writeFile(join(dir,"results.json"),json,{mode:0o600})
await writeFile(join(dir,"report.html"),html,{mode:0o600})
console.log("out/context-lab/report.html",rows.length,"次场景执行",rows.reduce((n,r)=>n+r.calls,0),"次 HTTP 记录",
  rows.reduce((n,r)=>n+r.usage.total,0),"Token",rows.filter(r=>r.problems.length).length,"项待核对")
