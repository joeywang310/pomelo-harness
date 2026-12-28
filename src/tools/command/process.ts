import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { delimiter, relative, resolve } from "node:path"
import { z } from "zod"
import type { ToolSet } from "../registry"
import { backgroundTools } from "./background"
import { environment, killGroup } from "./child"
import type { Paths } from "../files/paths"
import { CommandOutput } from "./output"
import { authorize, captureLimit, MissingTestRunner, path, tool } from "../shared"

// 只识别直接启动的单条测试命令。程序自行返回 127、复合命令和输出中的错误文案都不是缺少运行器的证据。
function missingTestRunner(command: string, cwd: string) {
  const simple = /^([a-zA-Z][a-zA-Z0-9_.-]*)(?:[ \t]+[a-zA-Z0-9_./=,:@+-]+)*$/.exec(command.trim())
  if (!simple || !/(?:^|\s)(?:test|check|verify|pytest|vitest|jest|mocha|rspec)(?:\s|$)/.test(command.trim())) return false
  const path = environment().PATH
  return !!path && !path.split(delimiter).some(dir => existsSync(resolve(cwd,dir,simple[1])))
}

interface RunOptions {
  cwd: string
  signal: AbortSignal
  timeout: number
  // 搜索工具逐块消费 stdout，收满一页时返回 false，可以提前正常结束命令。
  stdout?: (chunk: string) => boolean
  accept?: number[]
  maxOutput?: number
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
    // 只传入运行命令所需的部分环境变量，避免直接继承模型密钥。子进程仍有用户的文件权限。
    const child = spawn(file, args, {
      cwd, detached: grouped, stdio: ["ignore", "pipe", "pipe"],
      env: environment()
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
        if (!options.stdout) append(s)
        else if (!options.stdout(s)) stop()
      } catch (error) { stop(error) }
    })
    child.stderr.on("data", append)
    child.once("error", error => { failure = error })
    // 等 close 再结算，确保进程结束前写到管道里的最后一段输出也已处理。
    child.once("close", (code, sig) => {
      signal.removeEventListener("abort", abort)
      clearTimeout(timer)
      clearTimeout(force)
      if (stopped && grouped) kill("SIGKILL")
      if (failure) reject(failure)
      else if (stopped || (code !== null && accept.includes(code))) resolve(output.value())
      else if (code === 127 && file === "/bin/sh" && args[0] === "-c" && missingTestRunner(args[1], cwd)) {
        reject(new MissingTestRunner("Exit 127: test runner unavailable. Report unverified with reason if optional.\n" + output.value()))
      } else reject(Error((sig ? "Signal " + sig : "Exit " + code) + "\n" + output.value()))
    })
  })
}

export function shell(command: string, cwd: string, signal: AbortSignal, timeout = 60_000, maxOutput = 14_000) {
  return run("/bin/sh", ["-c", command], { cwd, signal, timeout, maxOutput })
}

export function processTools(tools: ToolSet, fs: Paths) {
  const { cwd, policy } = fs
  if (policy.shell || policy.approve) {
    const start = backgroundTools(tools, cwd, policy)
    tools.set("shell", tool(
      "Run /bin/sh in the project. Foreground timeout 60s (max 300s). Use background for servers or stdin (default 30 min, max 24h), tty for interactive terminals. Set verification=true on background tests/builds that must exit successfully before delivery. Read status via process_output.",
      z.strictObject({
        command: z.string().min(1).max(32000), timeout_ms: z.int().min(100).max(86_400_000).optional(),
        background: z.boolean().optional(), verification: z.boolean().optional(), tty: z.boolean().optional(), yield_ms: z.int().min(0).max(10000).optional()
      }),
      async ({ command, timeout_ms, background = false, verification = false, tty = false, yield_ms = 250 }, signal, track) => {
        if (verification && !background) throw Error("verification requires background: true")
        if (tty && !background) throw Error("tty requires background: true")
        const timeout = timeout_ms ?? (background ? 1_800_000 : 60_000)
        if (!background && timeout > 300_000) throw Error("Foreground timeout exceeds 300s")
        if (!policy.shell) await authorize(policy, { action: "shell", target: cwd, command, timeout, background, tty }, signal)
        if (background) return start(command, timeout, tty, yield_ms, verification, signal, track)
        return await shell(command, cwd, signal, timeout, captureLimit) || "(exit 0, no output)"
      }))
  }

  // Git 查询使用固定子命令和独立参数。按字面量处理路径，避免把 [id] 当成 Git 通配符。
  function git(args: string[], signal: AbortSignal) {
    return run("git", ["--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
      { cwd, signal, timeout: 15_000, maxOutput: captureLimit })
  }

  tools.set("git_status", tool("Show staged, unstaged and untracked paths under the workspace.",
    z.strictObject({}), async (_, signal) =>
      await git(["status", "--short", "--untracked-files=normal", "--ignore-submodules=all", "--", "."], signal) || "Clean working tree"))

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
