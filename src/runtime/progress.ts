import { createHash } from "node:crypto"
import type { Outcome } from "./scheduler"

const fingerprint = (data:unknown) => createHash("sha256").update(JSON.stringify(data,(_,value)=>{
  if (!value || typeof value!=="object" || Array.isArray(value)) return value
  return Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]]))
})).digest("hex")

const reads = new Set(["project_info","review_context","code_nav","diagnostics","repo_map","test_results","Read","read_file","list_dir","grep","glob","git_status","git_diff","read_tool_output","web_fetch","web_search","mcp_list_tools","load_skill"])
const writes = new Set(["edit_file","write_file","apply_patch"])

// 只保留摘要。授权拒绝在本任务内一直有效，进展和用户插话只清除重复计数。
export class ProgressTracker {
  private denied = new Set<string>()
  private failures = new Map<string,number>()
  private recent = new Set<string>()
  private stale = 0
  private blocked = false

  reset() {
    this.failures.clear()
    this.recent.clear()
    this.stale = 0
    this.blocked = false
  }

  before(name:string,args:unknown) {
    const key = fingerprint([name,args])
    if (this.denied.has(key)) return "Previously denied in this task. Do not retry or bypass."
    if ((this.failures.get(key) ?? 0) >= 3) return "Repeated failure. Change strategy or recheck the current file before retrying."
  }

  record(result:Outcome) {
    if (result.interrupted || result.skipped) return
    const key = fingerprint([result.name,result.args])
    if (result.refused) this.denied.add(key)
    else if (!result.ok) this.failures.set(key,(this.failures.get(key) ?? 0)+1)
    else {
      this.failures.delete(key)
      if (writes.has(result.name) && !result.output.startsWith("Unchanged ")) this.failures.clear()
    }
  }

  inspect(results:Outcome[]) {
    let fresh = false, repeatedFailure = false, noticed = false
    for (const result of results) {
      const { name,args,ok,readIdentity,output } = result
      if (result.interrupted) continue
      // 后台轮询、回答问题和输入过程本身不表示停滞。
      if (result.command || ["process_output","process_list","write_stdin","ask_user"].includes(name)) continue
      noticed = true
      if (!ok && (this.failures.get(fingerprint([name,args])) ?? 0) >= 3) repeatedFailure = true
      const signature = fingerprint([name,args,ok,readIdentity,output.replace(/output_id=[\da-f-]{36}/g,"output_id")])
      if (!result.skipped && !this.recent.has(signature)) {
        fresh = true
        if (ok && (name==="read_file" || name==="shell")) this.failures.clear()
      }
      if (ok && writes.has(name) && !output.startsWith("Unchanged ")) this.recent.clear()
      this.recent.add(signature)
      if (this.recent.size > 64) this.recent.delete(this.recent.values().next().value!)
    }
    if (!noticed) return
    if (fresh && !repeatedFailure) {
      this.stale = 0
      this.blocked = false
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
