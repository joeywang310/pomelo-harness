import { setTimeout as wait } from "node:timers/promises"
import type { CommandState } from "../providers/model"
import { filteredTest, type TestRun } from "../tools/command/test-signals"
import { runnerOnPath } from "../tools/command/verification"
import { wroteFiles, type Observation } from "./evidence"
import { requestedTargets, type PatchTarget } from "../tools/patch/parse"
import type { Outcome, Registry } from "./scheduler"
import { searchMiss } from "../tools/command/targets"
import { taskIntent } from "./intent"
import { clip } from "../tools/shared"

type Step = { text: string; status: "pending" | "in_progress" | "completed" | "blocked" | "unverified" }
interface Plan { steps: Step[]; reason?: string; resolved?: string[] }

function patchKey({kind,path,move}:PatchTarget) {
  // 完整路径参加比较。展示截断、文件名中的逗号和重复文件头都不能让其他操作被抵消。
  return "patch "+kind+" "+JSON.stringify(path)+(move===undefined ? "" : " to "+JSON.stringify(move))
}

/**
 * 每项任务独立记录交付证据。只追踪会改变项目的工具和验收命令，
 * “找不到某个文件”等探索性错误不应阻止用户拿到分析结论。
 */
export class Completion {
  private plan: Step[] = []
  private checks = new Map<string,Observation>()
  private reviewOnly=false
  private editRequested=false
  private required=false
  private requiredPrograms=new Set<string>()
  private get reviewing() { return this.reviewOnly && !this.changed }
  private isFinding(step:Step) {
    return this.reviewing && !this.required && step.status==="blocked" && this.unresolved.some(c=>c.status==="failed" || c.status==="unverified") &&
      /(?:maven|mvn|compile|build|test|编译|构建|测试|验收)/i.test(step.text)
  }

  // 审查任务可以交付“构建失败”的结论，不能把失败当作通过。用户指定的 check 仍单独执行。
  setIntent(prompt:string) {
    const intent=taskIntent(prompt)
    this.editRequested ||= intent.edit
    this.required ||= intent.required
    if (intent.required) for (const [path] of prompt.matchAll(/(?:node_modules\/\.bin|\.?venv\/bin)\/[\w.-]+/g))
      this.requiredPrograms.add(path)
    this.reviewOnly=(this.reviewOnly || intent.review) && !this.editRequested
  }

  async refresh(tools:Registry,signal:AbortSignal) {
    this.collectExits()
    const passed=[...this.checks.values()].filter(c=>c.status==="passed")
    const ids=passed.flatMap(c=>c.runId && !c.shellBuild?[c.runId]:[])
    const stale=tools.staleChecks && ids.length ? await tools.staleChecks(ids,signal) : []
    if (passed.some(c=>c.shellBuild)) {
      const latest=await tools.buildSnapshot?.(signal).catch(()=>undefined)
      signal.throwIfAborted()
      for (const c of passed) if (c.shellBuild && c.runId && (!latest || c.snapshotId!==latest)) stale.push(c.runId)
    }
    for (const [target,check] of this.checks) if (check.runId && stale.includes(check.runId)) {
      this.checks.set(target,{...check,status:"stale",summary:"验证已过期，须重新运行 "+target})
    }
    return stale
  }

  get hasFindings() { return this.reviewing && this.unresolved.length>0 }
  private get unresolved() {
    return [...this.checks.values()].filter(c=>c.status!=="passed")
  }
  private omitted = new Set<string>()
  private failures = new Set<string>()
  private mustRerun = new Set<string>()
  private failedTests = new Map<string,TestRun>()
  private refused = new Set<string>()
  private commands = new Set<CommandState>()
  private finished = new WeakSet<CommandState>()
  private sequence = 0
  private started = new WeakMap<CommandState,number>()
  private latest = new Map<string,number>()

  // 一个后台进程可被反复读取。只结算一次，旧进程晚退出也不能覆盖后来发起的验证。
  private recordCheck(check:Observation,order:number) {
    if (!check.target) return
    const key=(check.shellBuild?"shell ":"tool ")+check.target
    if ((this.latest.get(key)??0)>order) return
    this.latest.set(key,order)
    // 无法验证的重跑不能把已经确认的失败降级为可跳过检查。
    if (check.status==="unverified" && this.checks.get(key)?.status==="failed") return
    this.checks.set(key,check)
    // 专用工具检查报告和源码快照，能替代同一目标较弱的 Shell 证据，反向不成立。
    if (!check.shellBuild && check.status==="passed") {
      const shell="shell "+check.target
      if ((this.latest.get(shell)??0)<=order) {
        this.latest.set(shell,order)
        this.checks.delete(shell)
      }
    }
  }
  private exits = new Map<string,string>()
  // 猜错项目内测试程序路径时，记录带原参数的替代命令。执行成功后仍须解释替代原因。
  private missingRunners = new Map<string,string|undefined>()
  private changed = false
  private aliases = new Map<string, string>()
  private serial = 0
  private unavailable = ""
  private lastIssue=""
  private attempts = 0

  // 失败发生时就给出短编号，避免模型到交付阶段才尝试复述整段命令。
  private commandId(key:string) {
    let id = this.aliases.get(key)
    if (!id) this.aliases.set(key, id = "command-" + ++this.serial)
    return id
  }

  private failureLabel(key: string) {
    if (!key.startsWith("shell ")) return JSON.stringify(clip(key,1200))
    const label=JSON.stringify(clip(key,120))
    return this.mustRerun.has(key) ? label+" (must rerun)" : JSON.stringify(this.commandId(key))+" ("+label+")"
  }

  private clearFailure(key:string) {
    this.failures.delete(key)
    this.aliases.delete(key)
    this.mustRerun.delete(key)
    this.failedTests.delete(key)
    this.exits.delete(key)
    this.missingRunners.delete(key)
  }

  // 相同命令按启动顺序结算，不能让旧后台进程的迟到结果改写新一轮验证。
  private shellExit(command:string,order:number,success:boolean,required:boolean,missing?:boolean,exit?:string,test?:TestRun) {
    const key="shell "+command
    const run="command "+command
    if ((this.latest.get(run)??0)>order) return
    this.latest.set(run,order)
    if (success) {
      this.clearFailure(key)
      this.checks.delete("other "+command)
      for (const [old,replacement] of this.missingRunners) {
        if (replacement===command.trim() && (this.latest.get("command "+old.slice("shell ".length))??0)<order)
          this.missingRunners.set(old,undefined)
      }
      // 只接受宿主观察到的非空复测。导入失败可补充进程内 PYTHONPATH，断言失败则不能换环境。
      if (test?.result==="passed") for (const [old,prior] of this.failedTests) {
        if (test.target!==prior.target && !test.additional?.includes(prior.target)) continue
        if (test.pythonPath && prior.result!=="imports") continue
        const previous="command "+old.slice("shell ".length)
        if ((this.latest.get(previous)??0)>order) continue
        this.latest.set(previous,order)
        this.clearFailure(old)
      }
      return
    }
    // 显式验收、不同的错误或未确认的重试，都不能用更弱的证据降级。
    if (test && (test.result==="failed" || test.result==="imports") &&
        (!this.mustRerun.has(key) || this.failedTests.get(key)?.result===test.result)) this.failedTests.set(key,test)
    else this.failedTests.delete(key)
    this.failures.add(key)
    if ((required && !missing) || (missing && this.requiredPrograms.has(command.trim().split(/\s/,1)[0].replace(/^\.\//,""))))
      this.mustRerun.add(key)
    if (missing && !this.mustRerun.has(key)) this.missingRunners.set(key,runnerOnPath(command))
    else this.missingRunners.delete(key)
    if (exit) this.exits.set(key,exit)
    else this.exits.delete(key)
  }

  shellAdvice(results:Outcome[]) {
    const advice:string[]=[]
    let hasProbe=false
    for (const [index,result] of results.entries()) {
      if (result.name!=="shell" || result.skipped || result.refused || result.interrupted) continue
      const command=(result.args as {command?:string}|null)?.command
      if (result.ok) {
        if (typeof command==="string" && !result.command && filteredTest(command))
          advice.push("Call #"+(index+1)+" filtered test output. The exit code can belong to the filter. Run the test directly before reporting a pass.")
        continue
      }
      if (result.observation?.status==="observed") continue
      if (!command) {
        advice.push("Diagnose the tool error before retrying. Use only enabled tools with valid parameters.")
        continue
      }
      const key="shell "+command
      if (!this.failures.has(key)) continue
      const test=this.failedTests.get(key)
      if (test?.result==="imports") {
        advice.push("Pytest collection failed at import. Find the project's import root and rerun the same pytest arguments directly. A command-local PYTHONPATH is allowed. Do not create symlinks or change global settings.")
      } else if (test?.result==="failed") {
        advice.push("After the fix, run "+(test.runner??"pytest")+" directly with the same arguments and targets.")
      } else if (this.mustRerun.has(key)) {
        advice.push("Verification #"+(index+1)+" must pass after the fix. Rerun the exact shell command including setup. Different flags and plan updates cannot clear it.")
        if (/\bgo\s+test\b/.test(command) && /-overlay[ =]/.test(command) && /vet: open .*: no such file or directory/.test(result.output))
          advice.push("Go vet could not open an overlay file. Check the backing path before retrying. Do not change global Go settings or disable vet to claim success.")
      }
      else {
        hasProbe=true
        advice.push("Call #"+(index+1)+" failed ("+this.commandId(key)+").")
        if (result.missingRunner)
          advice.push("No test executable at that location. Run the supplied command exactly. Do not create a wrapper or edit dependencies. If this was a superseded probe, explain the successful replacement. Disclose any remaining gap.")
        if (result.testRun?.result==="missing") advice.push("No tests ran. Verify paths before retrying. Never create placeholder files or directories.")
      }
    }
    if (!advice.length) return
    if (hasProbe) advice.push("A successful rerun clears the same command. For superseded probes only, use update_plan with reason and resolved IDs before finishing. Keep real failures blocked.")
    return advice.join(" ")
  }

  get verificationGap() {
    const gaps=this.plan.filter(s=>s.status==="unverified")
    if (!gaps.length || this.required) return
    if (this.changed || this.reviewing && gaps.every(s=>/编译|构建|测试|单测|验收|maven|compile|build|test/i.test(s.text)))
      return this.unavailable || undefined
  }

  // 启动成功只代表创建了进程。独立跟踪它的退出状态，避免从已裁剪的文本或 stdout 猜测成败。
  // 仍在服务的进程允许跨任务保留，主动停止不等于一次测试失败。
  private collectExits() {
    for (const command of this.commands) {
      if (command.status === "running") continue
      this.commands.delete(command)
      if (this.finished.has(command)) continue
      this.finished.add(command)
      if (command.build) {
        this.recordCheck(command.build,this.started.get(command)??this.sequence)
        continue
      }
      if (!command.verification && (command.lookupMiss || searchMiss(command.command,command.status) || command.status==="stopped")) continue
      this.shellExit(command.command,this.started.get(command)??this.sequence,command.status==="exit 0",
        !!command.verification || !!command.failedTests || command.status.endsWith("failure despite exit 0"),command.missingRunner,command.status)
    }
  }

  get running() { return [...this.commands].filter(c=>c.status === "running").length }
  get needsRerun() { return this.mustRerun.size>0 }
  get verifying() { return [...this.commands].filter(c=>c.verification && c.status === "running").length }

  async waitForVerification(signal: AbortSignal) {
    // 不等待服务退出。验证命令有自己的进程超时，这里另设交付等待上限。
    const deadline = performance.now() + 120_000
    while (this.verifying) {
      if (performance.now() >= deadline) throw Error("后台验证等待超过 120 秒，未确认结果。")
      try { await wait(50, undefined, { signal }) }
      catch (error) { signal.throwIfAborted(); throw error }
    }
  }

  observe(result: Outcome) {
    const {name,args,ok,refused,command,interrupted,skipped,missingRunner,failedTests,observation,testRun}=result
    if (skipped) return
    this.sequence++
    if (command && !this.started.has(command)) this.started.set(command,this.sequence)
    if (interrupted) {
      if (command?.verification) this.commands.add(command)
      return
    }
    this.collectExits()
    if (command) {
      if (!this.finished.has(command)) this.commands.add(command)
      return
    }
    if ((name==="run_tests" || name==="shell" && observation?.shellBuild) && observation?.target) {
      this.recordCheck(observation,this.sequence)
      return
    }
    if (name==="shell" && !ok && observation?.status==="observed") return
    if (observation && name==="shell" && this.reviewing && ["failed","unverified"].includes(observation.status)) {
      this.checks.set("other "+(args as {command:string}).command,observation)
      return
    }
    if (refused) {
      // 拒绝不能被解释为“请重试”。允许模型汇报现状，但在最终答案旁明确列出受限操作。
      this.refused.add(name)
      return
    }
    if (wroteFiles(result)) this.changed = true
    if (name === "update_plan" && ok) {
      const { steps: raw, resolved, reason } = args as Plan
      // 注册表对展示文本做了 trim，这里也按用户界面实际展示的名称关联跨轮步骤。
      const steps = raw.map(step => ({ ...step, text: step.text.trim() }))
      // 删除未完成项须留原因。允许更改计划，但不能用一份缩短的清单悄悄消除欠项。
      for (const old of this.plan) if (old.status !== "completed") this.omitted.add(old.text)
      for (const step of steps) this.omitted.delete(step.text)
      if (reason) {
        this.omitted.clear()
        for (const value of resolved ?? []) {
          // 模型有时连同提示里的 JSON 双引号一起返回编号。
          let key=value
          if (value.startsWith('"') && value.endsWith('"')) {
            try { const parsed=JSON.parse(value); if (typeof parsed==="string") key=parsed } catch {}
          }
          const original = [...this.aliases].find(([,id]) => id === key)?.[0] ?? key
          if (!this.mustRerun.has(original) && !this.missingRunners.get(original)) this.clearFailure(original)
        }
      }
      this.failures.delete("update_plan")
      this.unavailable = reason ?? ""
      this.plan = steps
      return
    }

    const input = args as { path?: string; command?: string; verification?:boolean; patch?: string; server?:string; tool?:string } | null
    if (name==="shell") {
      if (input?.command) this.shellExit(input.command,this.sequence,ok,
        !!input.verification || observation?.status==="unverified" || !!failedTests || testRun?.result==="imports" ||
        testRun?.result==="failed",missingRunner,undefined,
        input.verification && !ok ? undefined : testRun)
      return
    }
    if (name==="apply_patch") {
      // 失败时按请求记账。分批重试或追加其他文件时，只消除工具确认已写入的同一操作。
      if (ok) {
        for (const target of result.appliedPatch ?? []) this.clearFailure(patchKey(target))
      } else {
        const targets=requestedTargets(input?.patch)
        if (!targets.length) this.failures.add("patch (invalid)")
        for (const target of targets) this.failures.add(patchKey(target))
      }
      return
    }
    const key = name === "edit_file" || name === "write_file" ? input?.path && "file " + input.path :
      name === "mcp_call" && input?.server && input.tool ? "mcp " + input.server + " " + input.tool :
      name === "update_plan" ? "update_plan" : undefined
    if (!key) return
    if (ok) this.clearFailure(key)
    else this.failures.add(key)
  }

  get limitation() {
    const messages = this.unresolved.map(c=>"验证未通过或未确认 · "+c.summary)
    if (this.verificationGap) messages.push("部分验证未执行，不能视为通过：" + this.verificationGap)
    if (this.refused.size) messages.push("以下操作被拒绝或不可用，未执行：" + [...this.refused].join("、"))
    if (this.commands.size) messages.push("仍有 " + this.commands.size + " 个后台进程在运行，尚未确认退出结果。")
    return messages.join("\n")
  }

  get requiresCheck() {
    return this.commands.size>0 || this.checks.size>0 || this.failures.size>0 || this.omitted.size>0 ||
      this.plan.some(s=>s.status!=="completed")
  }


  inspect() {
    this.collectExits()
    const blocked = this.plan.find(step => step.status === "blocked" && !this.isFinding(step))
    if (blocked) throw Error("任务受阻：" + blocked.text)
    const pending = this.plan.filter(step => step.status !== "completed" && !this.isFinding(step) &&
      !(step.status === "unverified" && this.verificationGap)).map(step => step.text)
    const issues: string[] = []
    if (!this.reviewing || this.required) {
      for (const check of this.unresolved) {
        if (check.status==="unverified" && this.verificationGap) continue
        const action=check.status==="unverified" ?
          "If optional and unavailable after edits, use update_plan with status unverified and a reason. Report substitute checks. Keep required checks blocked." :
          "Fix and re-run this target. If still incomplete report [PARTIAL]."
        issues.push("Maven verification "+check.status+": "+(check.target??"shell")+". "+action)
      }
    }
    if (pending.length) issues.push("Unfinished plan: " + pending.join(", "))
    if (this.omitted.size) issues.push("Dropped steps without a reason: " + [...this.omitted].join(", "))
    // 上一轮工具消息已经包含错误详情。不要把命令输出作为新用户指令再转发一次。
    for (const key of this.failures) {
      if (this.verificationGap && this.missingRunners.has(key)) continue
      const test=this.failedTests.get(key)
      const replacement=this.missingRunners.get(key)
      issues.push(this.failureLabel(key) + " failed" + (this.exits.has(key) ? " (" + this.exits.get(key) + ")" : "") +
        (replacement ? " Run the same test via PATH with identical arguments before resolving the missing location, or disclose an optional unverified check." :
          test?.result==="imports" ? " Restore imports with command-local PYTHONPATH and rerun the same pytest arguments." :
          test?.result==="failed" ? " Rerun "+(test.runner??"pytest")+" directly with the same arguments." : ""))
    }
    if (!issues.length) return
    const hint=[...this.failures].some(k=>!this.mustRerun.has(k))
      ? " For superseded probes only, use update_plan with reason and resolved containing the quoted keys or IDs."
      : ""
    return clip(issues.join("\n"), 3000) + "\nFinish outstanding steps." + hint +
      (this.mustRerun.size>this.failedTests.size ? " Rerun the exact failed command after correcting the cause. Changing flags or the plan cannot replace it." : "") +
      " Never dismiss a failed assertion or broken build, or repeat denied operations. Report [PARTIAL] if blocked."
  }

  retry(reason: string) {
    if (reason!==this.lastIssue) {
      this.lastIssue=reason
      this.attempts=0
    }
    if (++this.attempts >= 3) throw Error("同一问题连续三次未通过完成度检查：" + reason)
    return "Completion check failed: " + reason
  }
}
