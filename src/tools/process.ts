import { spawn } from "node:child_process"
import { relative } from "node:path"
import { z } from "zod"
import type { Tool } from "../model"
import type { Paths } from "./paths"
import { authorize, clip, path, tool } from "./shared"

interface RunOptions {
  cwd: string
  signal: AbortSignal
  timeout: number
  // 搜索工具逐块消费 stdout，收满一页时返回 false，可以提前正常结束命令。
  stdout?: (chunk: string) => boolean
  accept?: number[]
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
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
        LANG: process.env.LANG ?? "en_US.UTF-8", NO_COLOR: "1",
        GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0"
      }
    })
    let output = ""
    let stopped = false
    let failure: unknown
    let force: ReturnType<typeof setTimeout> | undefined

    function kill(sig: NodeJS.Signals) {
      if (!child.pid) return
      try {
        // POSIX 下 detached 创建独立进程组。负 PID 把信号发给整组，尽量连同测试子进程一起停掉。
        if (grouped) process.kill(-child.pid, sig)
        else child.kill(sig)
      } catch { /* 发信号前进程可能已经退出。 */ }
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
    const timer = setTimeout(() => stop(Error("Timed out after " + timeout + "ms\n" + output)), timeout)
    signal.addEventListener("abort", abort, { once: true })
    const append = (s: string) => { output = clip(output + s) }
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
      else if (stopped || (code !== null && accept.includes(code))) resolve(output)
      else reject(Error((sig ? "Signal " + sig : "Exit " + code) + "\n" + output))
    })
  })
}

export function shell(command: string, cwd: string, signal: AbortSignal, timeout = 60_000) {
  return run("/bin/sh", ["-c", command], { cwd, signal, timeout })
}

export function processTools(tools: Map<string, Tool>, fs: Paths) {
  const { cwd, policy } = fs
  if (policy.shell || policy.approve) {
    tools.set("shell", tool(
      "Run a non-interactive /bin/sh command in the workspace, e.g. tests or builds. No persistent shell state. Default timeout 60s, maximum 300s.",
      z.strictObject({ command: z.string().min(1).max(32000), timeout_ms: z.number().int().min(100).max(300_000).optional() }),
      async ({ command, timeout_ms = 60_000 }, signal) => {
        if (!policy.shell) await authorize(policy, { action: "shell", target: cwd, command, timeout: timeout_ms }, signal)
        return await shell(command, cwd, signal, timeout_ms) || "(exit 0, no output)"
      }))
  }

  // Git 查询使用固定子命令和独立参数。按字面量处理路径，避免把 [id] 当成 Git 通配符。
  function git(args: string[], signal: AbortSignal) {
    return run("git", ["--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
      { cwd, signal, timeout: 15_000 })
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
