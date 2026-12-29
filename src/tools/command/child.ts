import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import type { IPty } from "node-pty"

// 前台命令、后台管道和伪终端只继承必要环境。不能将当前进程里的模型和搜索密钥带入子进程。
export function environment() {
  return {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
    LANG: process.env.LANG ?? "en_US.UTF-8", NO_COLOR: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0"
  }
}

export function killGroup(pid: number | undefined, signal: NodeJS.Signals) {
  if (!pid) return
  try { process.kill(process.platform === "win32" ? pid : -pid, signal) }
  catch { /* 读取状态和发信号之间进程可能已经退出。 */ }
}

interface Events {
  append(text: string,stream?:"stdout"|"stderr"): void
  close(reason: string): void
}

export interface Channel {
  write(input: string, end: boolean): void
  kill(signal: NodeJS.Signals): void
}

function terminal(pty: IPty, events: Events): Channel {
  pty.onData(events.append)
  pty.onExit(e => events.close(e.signal ? "signal " + e.signal : "exit " + e.exitCode))
  return {
    write(input, end) { pty.write(input + (end ? "\x04" : "")) },
    kill(signal) { killGroup(pty.pid, signal) }
  }
}

/** 普通命令使用管道，只有明确要求 TTY 时才启用行规程和终端回显。 */
export async function openChannel(command: string, cwd: string, tty: boolean, events: Events): Promise<Channel> {
  const env = environment()
  if (tty && !process.versions.bun) {
    const { spawn } = await import("node-pty")
    return terminal(spawn("/bin/sh", ["-c", command], { cwd, env, cols: 100, rows: 30 }), events)
  }

  // macOS 上 Bun 直接加载 node-pty 可能卡在 spawn-helper。用随项目提供的 Node 桥接程序，
  // 让 Bun 只读写标准管道。路径由本模块决定，不能让模型指定要加载的脚本。
  const bridge = tty ? fileURLToPath(new URL("./pty-host.cjs", import.meta.url)) : undefined
  const child = spawn(bridge ? "node" : "/bin/sh", bridge ? [bridge, command] : ["-c", command],
    { cwd, env, detached: process.platform !== "win32", stdio: "pipe" })
  let failure: string | undefined
  for (const name of ["stdout","stderr"] as const) {
    const stream=child[name]
    stream.setEncoding("utf8")
    stream.on("data", text=>events.append(text,name))
  }
  child.stdin.on("error", error => { failure = error.message })
  child.once("error", error => { failure = error.message })
  child.once("close", (code, signal) => events.close(failure ?? (signal ? "signal " + signal : "exit " + code)))
  return {
    write(input, end) {
      if (!child.stdin.writable) throw Error("stdin is closed")
      if (end && !tty) child.stdin.end(input)
      else child.stdin.write(input + (end ? "\x04" : ""))
    },
    kill(signal) { killGroup(child.pid, signal) }
  }
}
