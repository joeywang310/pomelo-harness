import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { z } from "zod"
import { run } from "../command/process"
import { CommandOutput } from "../command/output"
import { mavenFailure } from "../command/verification"
import type { Paths } from "../files/paths"
import { version } from "../files/storage"
import type { ToolSet } from "../registry"
import { authorize, clip, path, tool } from "../shared"
import { discover, settingsStamp } from "./discovery"
import { files, digest, local, pool } from "./io"
import { collect, reportFiles } from "./reports"
import type { Observation } from "../../runtime/evidence"

const input=z.strictObject({
  goal:z.enum(["compile","test"]), root:path.optional(), module:path.optional(),
  test:z.string().max(600).refine(s=>{
    const selectors=s.split(",")
    return selectors.length<=16 && selectors.every(t=>/^[\w$]+(?:\.[\w$]+)*(?:#[\w$]+)?$/.test(t))
  },"Use up to 16 comma-separated Class or Class#method selectors without spaces").optional(),
  timeout_ms:z.int().min(100).max(600_000).optional()
})
type Input=z.infer<typeof input>
type Checks=Awaited<ReturnType<typeof collect>>
interface Run {
  runId:string
  status:"failed"|"passed"|"unverified"|"stale"
  snapshotId:string
  target:string
  summary:string
  exit:number|null
  command:string
  reports?:Checks
  warnings:string[]
  stdout:string
  stderr:string
}

const building=new Set<string>()
const quote=(s:string)=>"'"+s.replaceAll("'","'\\''")+"'"
const targetOf=({root=".",goal,module=".",test}:Input)=>[root,goal,module,test?.split(",").sort().join(",")].filter(Boolean).join(" · ")

// 包括上游模块及资源和配置。用文件身份、长度和纳秒级时间戳保守失效，
// 即使没有通过 Pomelo 编辑，外部编辑器或 Git 切换文件也不会复用旧结论。
async function snapshot(fs:Paths,signal:AbortSignal) {
  const names=await files(fs,signal,name=>/(^|\/)(src\/|\.mvn\/|pom\.xml$|mvnw$)|\.(java|kt|groovy|scala)$/.test(name),true)
  const stamps=await pool(names,async name=>{
    signal.throwIfAborted()
    return [name,version(await fs.inspect(local(fs,name),"read"))]
  })
  return digest(JSON.stringify([stamps,await settingsStamp(fs.policy.java?.mavenSettings)]))
}

function message(result:Run,offset=1) {
  const {runId,status,snapshotId,target,summary,exit,command,reports,warnings}=result
  const details=reports?.details.slice(offset-1,offset+4)
  const next=reports && offset+4<reports.details.length ? {runId,offset:offset+5} : null
  return JSON.stringify({runId,status,target,exit,summary,snapshotId,evidence:{command,counts:reports?.counts,details},warnings,next})
}

function observation(result:Run):Observation {
  const {runId,status,snapshotId,target,summary}=result
  return {runId,status,snapshotId,target,summary}
}

function diagnose(output:string) {
  const lines=output.replace(/\x1b\[[\d;]*m/g,"").split(/\r?\n/)
  const location=lines.findIndex(l=>/\.java:\[\d+,\d+\]/.test(l))
  const pos=location>=0?location:lines.findIndex(l=>/^\[ERROR\].*(?:Failed to execute|Tests run:|Could not resolve|Non-resolvable|COMPILATION ERROR)/.test(l))
  return clip((pos<0?lines.slice(-6):lines.slice(pos,pos+5)).join(" ").trim(),480)
}

async function execute(fs:Paths,args:Input,signal:AbortSignal):Promise<Run> {
  const {goal,test,module=".",timeout_ms:timeout=180_000}=args
  if (test && goal!=="test") throw Error("test selector requires goal=test")
  const project=await discover(fs,signal,args.root)
  const {root,modules,maven,java,offline}=project.evidence
  const cwd=local(fs,root)
  const item=modules.find(m=>m.path===module)
  if (!item || /^[-!:]/.test(module) || module.includes(",")) throw Error("Use an exact Maven module path from project_info")
  const result:Run={runId:randomUUID(),target:targetOf({...args,root}),status:"unverified",summary:"",
    snapshotId:"",command:"",exit:null,stdout:"",stderr:"",warnings:[]}
  if (!maven || project.evidence.settings==="unavailable" || (fs.policy.java?.javaHome && !java?.selected)) {
    result.summary="未验证 · "+(!maven?"Maven 不可用":project.evidence.settings==="unavailable"?"配置的 settings.xml 不可用":"配置的 JDK 不可用")
    return result
  }
  // 参数都是固定值或已核对的模块、测试选择器。模型不能注入 goal、配置文件或 -D 参数。
  const settings=fs.policy.java?.mavenSettings
  const argv=["-B","-ntp",...(settings?["-s",settings]:[]),...(offline?["-o"]:[]),...(module!=="."?["-pl",module,"-am"]:[]),
    ...(test?["-Dtest="+test,"-Dsurefire.failIfNoSpecifiedTests=false"]:[]),goal]
  const javaHome=java?.selected?.home
  result.command=(javaHome?"JAVA_HOME="+quote(javaHome)+" ":"")+[maven.file,...argv].map(quote).join(" ")
  if (!fs.policy.shell) await authorize(fs.policy,{action:"shell",target:cwd,command:result.command,timeout},signal)
  signal.throwIfAborted()
  if (building.has(fs.cwd)) throw Error("Another Maven run is active in this workspace")
  building.add(fs.cwd)
  try {
    if ((await discover(fs,signal,root)).snapshotId!==project.snapshotId) throw Error("Project changed during approval. Inspect project_info again.")
    result.snapshotId=await snapshot(fs,signal)
    const scope=module==="." ? modules.map(m=>m.path) : [module]
    const before=goal==="test"?await reportFiles(fs,root,scope):new Map()
    const streams={stdout:new CommandOutput(512*1024),stderr:new CommandOutput(512*1024)}
    let failure=""
    try {
      await run(maven.file,argv,{cwd,signal,timeout,javaHome,maxOutput:1024*1024,
        observe:(channel,chunk)=>streams[channel].append(chunk),
        onExit:code=>{result.exit=code}})
    } catch(error) {
      signal.throwIfAborted()
      failure=clip(String(error),600)
    }
    result.stdout=streams.stdout.value()
    result.stderr=streams.stderr.value()
    const output=result.stdout+"\n"+result.stderr
    if (goal==="test") {
      try {result.reports=await collect(fs,root,scope,before,signal,test)}
      catch(e) {signal.throwIfAborted(); result.warnings.push("Unusable Surefire report: "+clip(String(e),200))}
    }
    const counts=result.reports?.counts
    const clean=output.replace(/\x1b\[[\d;]*m/g,"")
    const compiled=clean.split(/\r?\n/).some(line=>
      /compiler(?:-plugin)?:[\w.-]+:compile\b/.test(line) &&
      (module==="." || item.packaging==="pom" || line.includes(" @ "+item.artifact+" ")))
    if (failure || result.exit!==0 || mavenFailure("mvn",output) || counts?.failed) {
      const issue=diagnose(output) || failure
      const environmentIssue=/Could not resolve|offline mode|Non-resolvable|Timed out|ENOENT|JAVA_HOME is not defined|cannot create temp dir|Could not find or load main class org.apache.maven.wrapper|Could not transfer artifact|not found in local repository/i.test(output+failure)
      result.status=environmentIssue && !counts?.failed?"unverified":"failed"
      result.summary=(environmentIssue?"环境或依赖未就绪":"验证失败")+" · "+(counts?.failed ? result.reports?.details[0]?.name+" " : "")+issue
    } else if (await snapshot(fs,signal)!==result.snapshotId) {
      result.status="stale"
      result.summary="构建期间源码或配置有变化，结果已过期"
    } else if (result.reports?.missing.length) {
      result.summary="未验证 · 本次缺少目标测试报告："+result.reports.missing.join(", ")
    } else if (goal==="test" && (!counts?.passed || counts.skipped && test)) {
      result.summary="未验证 · 未取得目标用例本次执行通过的完整证据（无匹配、跳过或报告缺失）"
    } else if (goal==="compile" && (!/\bBUILD SUCCESS\b/.test(clean) || !compiled ||
      /Not compiling|Skipping compilation/i.test(clean))) {
      result.summary="未验证 · 进程结束但没有充分的编译证据"
    } else {
      result.status="passed"
      result.summary=goal==="compile"?"编译通过，未执行测试":"通过 "+counts!.passed+" 项，跳过 "+counts!.skipped+" 项"
    }
    return result
  } finally {building.delete(fs.cwd)}
}

export function mavenTools(tools:ToolSet,fs:Paths) {
  if (!fs.policy.shell && !fs.policy.approve) return
  const results=new Map<string,Run>()
  tools.onDispose(()=>results.clear())
  tools.buildSnapshot=signal=>snapshot(fs,signal)
  tools.staleChecks=async(ids,signal)=>{
    if (!ids.length) return []
    const latest=await snapshot(fs,signal)
    return ids.filter(id=>results.get(id)?.snapshotId!==latest)
  }
  tools.set("run_tests",tool("Run Maven compile or test with upstream dependencies. Use exact module path from project_info and optional test string grouping up to 16 comma-separated Class or Class#method selectors. No shell pipeline. Inspect status, runId and counts.",
    input,async (args,signal,_,__,ctx)=>{
      const result=await execute(fs,args,signal)
      if (results.size>=16) results.delete(results.keys().next().value!)
      results.set(result.runId,result)
      ctx?.observe(observation(result))
      return message(result)
    }))
  tools.set("test_results",tool("Inspect a Maven run by runId. Page failures with offset or use stream stdout/stderr to read the retained log. Never reruns commands.",
    z.strictObject({runId:z.string().uuid(),offset:z.int().positive().optional(),stream:z.enum(["stdout","stderr"]).optional()}),
    async ({runId,offset,stream},signal,_,__,ctx)=>{
      const result=results.get(runId)
      if (!result) throw Error("Expired or unknown Maven run in this workspace")
      if (result.snapshotId && result.status!=="stale" && result.snapshotId!==await snapshot(fs,signal)) {
        result.status="stale"
        result.summary="结果已过期，需要重新验证 · "+result.summary
      }
      ctx?.observe(observation(result))
      return message(result,offset)+(stream?"\n"+result[stream]:"")
    }))
  tools.get("test_results")!.lane="read"
}
