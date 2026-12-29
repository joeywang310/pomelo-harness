import { createHash } from "node:crypto"
import { mavenRestriction } from "./project"
import { TaskScope } from "./scope"
import { wroteFiles } from "./evidence"
import type { Outcome } from "./scheduler"

const fingerprint = (data:unknown) => createHash("sha256").update(JSON.stringify(data,(_,value)=>{
  if (!value || typeof value!=="object" || Array.isArray(value)) return value
  return Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]]))
})).digest("hex")

const reads = new Set(["project_info","review_context","code_nav","diagnostics","repo_map","test_results","Read","read_file","list_dir","grep","glob","git_status","git_diff","read_tool_output","web_fetch","web_search","mcp_list_tools","load_skill"])

// 运行时间每次都变。只归一已知测试汇总中的耗时，保留断言值、目标、退出码和文件版本。
// 该摘要仅用于提醒，不能据此拒绝执行，亦不改变实际验收结果。
function evidenceKeys(r:Outcome) {
  const text=r.output.replace(/output_id=[\da-f-]{36}/g,"output_id")
  const hash=(body:string)=>fingerprint([r.name,r.args,r.ok,r.exitCode,r.exitSignal,r.readIdentity,body])
  const exact=hash(text)
  const normalized=r.name==="shell" ? text
    .replace(/^(Ran \d+ tests? in )\d+(?:\.\d+)?s$/gm,"$1_s")
    .replace(/^(\s*(?:ok|FAIL)\s+\S+\s+)\d+(?:\.\d+)?s$/gm,"$1_s")
    .replace(/^((?:=+ )?\d+ (?:passed|failed|errors?|skipped)\b[^\n]* in )\d+(?:\.\d+)?s(\s*=+)?$/gm,"$1_s$2")
    : text
  return {exact,cycle:normalized===text ? exact : hash(normalized)}
}

// 只保留摘要。授权拒绝在本任务内一直有效，进展和用户插话只清除重复计数。
export class ProgressTracker {
  private denied = new Set<string>()
  private failures = new Map<string,number>()
  private recent = new Set<string>()
  private stale = 0
  private blocked = false
  private batches:string[]=[]
  private warned=false

  private noMaven = false
  private readonly scope=new TaskScope()
  get preserveTests() { return this.scope.preservesTests }
  get excludesMaven() { return this.noMaven }

  instruct(text:string) {
    this.scope.instruct(text)
    this.noMaven = mavenRestriction(text) ?? this.noMaven
  }

  reset() {
    this.failures.clear()
    this.recent.clear()
    this.stale = 0
    this.blocked = false
    this.batches=[]
    this.warned=false
  }

  before(name:string,args:unknown,outside?:(path:string)=>boolean) {
    // 这是常见误调用的保护，不执行、改写或推测用户提供的替代命令。
    const command=name==="shell" ? (args as {command?:unknown})?.command : undefined
    if (this.noMaven && (name==="run_tests" || typeof command==="string" &&
        /(?:^|&&|[;|\n])\s*(?:(?:env|[A-Za-z_]\w*=\S+)\s+)*(?:[^\s;|&]*\/)?mvnw?(?:\s|$)/.test(command)))
      return "Skipped. User excluded Maven. Use shell with the user-provided test command."
    const key = fingerprint([name,args])
    if (this.denied.has(key)) return "Previously denied in this task. Do not retry or bypass."
    if ((this.failures.get(key) ?? 0) >= 3) return "Repeated failure. Change strategy or recheck the current file before retrying."
    return this.scope.check(name,args,outside)
  }

  record(result:Outcome) {
    if (result.interrupted || result.skipped) return
    const key = fingerprint([result.name,result.args])
    if (result.refused) this.denied.add(key)
    else if (!result.ok) this.failures.set(key,(this.failures.get(key) ?? 0)+1)
    else {
      this.failures.delete(key)
      if (wroteFiles(result)) this.failures.clear()
    }
  }

  inspect(results:Outcome[]) {
    let fresh = false, repeatedFailure = false, noticed = false
    const keys:string[]=[]
    let changed=false
    for (const result of results) {
      const { name,args,ok } = result
      if (result.interrupted) continue
      // 后台轮询、回答问题和输入过程本身不表示停滞。
      if (result.command || ["process_output","process_list","write_stdin","ask_user"].includes(name)) continue
      noticed = true
      const {exact:signature,cycle}=evidenceKeys(result)
      keys.push(cycle)
      if (!ok && (this.failures.get(fingerprint([name,args])) ?? 0) >= 3) repeatedFailure = true
      if (!result.skipped && !this.recent.has(signature)) {
        fresh = true
        if (ok && (name==="read_file" || name==="shell")) this.failures.clear()
      }
      if (wroteFiles(result)) {
        this.recent.clear()
        changed=true
      }
      this.recent.add(signature)
      if (this.recent.size > 64) this.recent.delete(this.recent.values().next().value!)
    }
    if (!noticed) return
    // 最多保留三轮、每轮五个批次的指纹。进程轮询和真实修改不参与循环计数。
    if (changed) this.batches=[]
    else this.batches=[...this.batches.slice(-14),fingerprint(keys)]
    const cycle=[1,2,3,4,5].find(n=>this.batches.length>=3*n &&
      this.batches.slice(-2*n).every((v,i)=>v===this.batches[this.batches.length-3*n+i]))
    if (!cycle) this.warned=false
    if (fresh && !repeatedFailure) {
      this.stale = 0
      this.blocked = false
      if (cycle && !this.warned) {
        this.warned=true
        return "Three rounds of the same "+cycle+" tool batch(es) yielded the same evidence except timing. Reuse the results and change approach."
      }
      return
    }
    this.stale++
    if (this.blocked && this.stale >= 4) throw Error("重新规划后仍无进展，已停止重复操作。请核对失败原因或补充要求。")
    if (this.blocked || (!repeatedFailure && this.stale < 2)) return
    this.blocked = true
    const issue = repeatedFailure ? "The same operation failed three times. Inspect the cause and re-read changed files." :
      results.every(r=>reads.has(r.name)) ? "These reads returned unchanged evidence. Reuse it." :
      "The recent tool sequence has not advanced the task."
    return issue+" Change approach now. Report a concrete blocker if you cannot proceed. Never repeat denied actions."
  }
}
