import { buildResult, mavenScope } from "./targets"
import { buildConflict, missingTestRunner, UnconfirmedBuild } from "./verification"
import { spawn } from "node:child_process"
import { delimiter, relative } from "node:path"
import { z } from "zod"
import type { ToolSet } from "../registry"
import { backgroundTools } from "./background"
import { environment, killGroup } from "./child"
import type { Paths } from "../files/paths"
import { CommandOutput } from "./output"
import { TestSignals } from "./test-signals"
import type { ToolContext } from "../../runtime/evidence"
import { authorize, captureLimit, MissingTestRunner, path, tool } from "../shared"

interface RunOptions {
  cwd: string
  signal: AbortSignal
  timeout: number
  // 搜索工具逐块消费 stdout，收满一页时返回 false，可以提前正常结束命令。
  stdout?: (chunk: string) => boolean
  accept?: number[]
  maxOutput?: number
  javaHome?: string
  observe?: (channel:"stdout"|"stderr",chunk:string)=>void
  onExit?: (code:number|null,signal:NodeJS.Signals|null)=>void
}

/**
 * shell、Git、ripgrep 共用的进程执行器。普通命令收集有限长度的输出，搜索可以边读边停。
 * 默认只有退出码 0 表示成功。ripgrep 无匹配时返回 1，由搜索工具单独声明可接受。
 */
export function run(file: string, args: string[], options: RunOptions): Promise<string> {
  const { cwd, signal, timeout, accept = [0] } = options
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== "win32"
    const missingBefore = file==="/bin/sh" && args[0]==="-c" && missingTestRunner(args[1],cwd)
    // 只传入运行命令所需的部分环境变量，避免直接继承模型密钥。子进程仍有用户的文件权限。
    const child = spawn(file, args, {
      cwd, detached: grouped, stdio: ["ignore", "pipe", "pipe"],
      shell:false, env: { ...environment(), ...(options.javaHome ? {
        JAVA_HOME:options.javaHome, PATH:options.javaHome+"/bin"+delimiter+(environment().PATH ?? "")
      }:{}) }
    })
    const output = new CommandOutput(options.maxOutput ?? 14_000)
    let stopped = false
    let failure: unknown
    let force: ReturnType<typeof setTimeout> | undefined

    function kill(sig: NodeJS.Signals) {
      killGroup(child.pid, sig)
    }

    function stop(error?: unknown) {
      // 超时、用户取消和搜索收满一页可能先后发生。只保留最先触发的原因。
      if (stopped) return
      stopped = true
      failure = error
      kill("SIGTERM")
      force = setTimeout(() => kill("SIGKILL"), 500)
    }

    const abort = () => stop(signal.reason)
    const timer = setTimeout(() => stop(Error("Timed out after " + timeout + "ms\n" + output.value())), timeout)
    signal.addEventListener("abort", abort, { once: true })
    const append = (s: string) => output.append(s)
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (s: string) => {
      if (stopped) return
      try {
        options.observe?.("stdout",s)
        if (!options.stdout) append(s)
        else if (!options.stdout(s)) stop()
      } catch (error) { stop(error) }
    })
    child.stderr.on("data", (s:string)=>{ options.observe?.("stderr",s); append(s) })
    child.once("error", error => { failure = error })
    // 等 close 再结算，确保进程结束前写到管道里的最后一段输出也已处理。
    child.once("close", (code, sig) => {
      signal.removeEventListener("abort", abort)
      clearTimeout(timer)
      clearTimeout(force)
      if (stopped && grouped) kill("SIGKILL")
      options.onExit?.(code,sig)
      if (failure) reject(failure)
      else if (stopped || (code !== null && accept.includes(code))) resolve(output.value())
      else if (code === 127 && missingBefore && missingTestRunner(args[1], cwd)) {
        reject(new MissingTestRunner("Exit 127: test runner unavailable. Report unverified with reason if optional.\n" + output.value()))
      } else reject(Error((sig ? "Signal " + sig : "Exit " + code) + "\n" + output.value()))
    })
  })
}

export async function shell(command: string, cwd: string, signal: AbortSignal, timeout = 60_000, maxOutput = 14_000,
  context?:Pick<ToolContext,"exited"|"testFailure">) {
  const tests=new TestSignals(command)
  const output=await run("/bin/sh", ["-c", command], { cwd, signal, timeout, maxOutput,
    observe:(stream,chunk)=>tests.append(stream,chunk),
    onExit:(code,sig)=>{
      context?.exited?.(code,sig)
      if (tests.finish(code===0) || tests.junit) context?.testFailure?.()
    }
  })
  const conflict=buildConflict(command,output) ?? tests.problem
  if (conflict) throw new UnconfirmedBuild(conflict,output)
  return output
}

export function processTools(tools: ToolSet, fs: Paths) {
  const { cwd, policy } = fs
  if (policy.shell || policy.approve) {
    const start = backgroundTools(tools, cwd, policy)
    tools.set("shell", tool(
      "Run /bin/sh in the project. Foreground waits up to 60s (max 300s). Run tests separately from setup. Background for servers or stdin (30 min, max 24h), tty for terminals. Set verification=true for background tests/builds. Failed verification requires a successful rerun of the same command. Read status via process_output.",
      z.strictObject({
        command: z.string().min(1).max(32000), timeout_ms: z.int().min(100).max(86_400_000).optional(),
        background: z.boolean().optional(), verification: z.boolean().optional(), tty: z.boolean().optional(), yield_ms: z.int().min(0).max(10000).optional()
      }),
      async ({ command, timeout_ms, background = false, verification = false, tty = false, yield_ms = 250 }, signal, track, _read, context) => {
        if (tty && !background) throw Error("tty requires background: true")
        const timeout = timeout_ms ?? (background ? 1_800_000 : 60_000)
        if (!background && timeout > 300_000) throw Error("Foreground timeout exceeds 300s")
        if (!policy.shell) await authorize(policy, { action: "shell", target: cwd, command, timeout, background, tty }, signal)
        const scope=!tty && tools.buildSnapshot && mavenScope(command,cwd)
        const build=scope ? buildResult(scope,await tools.buildSnapshot!(signal).catch(()=>undefined)) : undefined
        signal.throwIfAborted()
        if (background) return start(command, timeout, tty, yield_ms, verification, signal, track, build)
        try {
          const output=await shell(command, cwd, signal, timeout, captureLimit,context)
          if (build) context?.observe(build("exit 0",output))
          return output || "(exit 0, no output)"
        } catch (error) {
          if (build && error instanceof Error) context?.observe(build(error.message.split("\n")[0],error.message))
          throw error
        }
      }))
  }

  // Git 查询使用固定子命令和独立参数。按字面量处理路径，避免把 [id] 当成 Git 通配符。
  function git(args: string[], signal: AbortSignal) {
    return run("git", ["--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
      { cwd, signal, timeout: 15_000, maxOutput: captureLimit })
  }

  tools.set("git_status", tool("Show staged, unstaged and untracked files. Optional workspace path.",
    z.strictObject({path:path.optional()}), async ({path="."}, signal) => {
      const {target,outside}=fs.locate(path)
      if (outside) throw Error("git_status is limited to the workspace")
      return await git(["status", "--short", "--untracked-files=normal", "--ignore-submodules=all", "--", relative(cwd,target) || "."], signal) ||
        (target===cwd ? "Clean working tree" : "No changes in this scope")
    }))

  tools.set("git_diff", tool("Review tracked changes. Set staged for the index, stat for a summary, or path for a single path. Use git_status to find new untracked files.",
    z.strictObject({ staged: z.boolean().optional(), stat: z.boolean().optional(), path: path.optional() }),
    async ({ staged, stat, path = "." }, signal) => {
      const { target, outside } = fs.locate(path)
      if (outside) throw Error("git_diff is limited to the workspace")
      const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--relative", "--ignore-submodules=all"]
      if (staged) args.push("--cached")
      if (stat) args.push("--stat")
      return await git([...args, "--", relative(cwd, target) || "."], signal) || "No tracked changes in this scope"
    }))
}
