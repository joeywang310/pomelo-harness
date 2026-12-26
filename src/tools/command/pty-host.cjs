// 仅供 Bun CLI 的 tty 模式启动。标准输入输出只传终端字节，不接收进程 ID 或任意控制消息。
const { spawn } = require("node-pty")
const pty = spawn("/bin/sh", ["-c", process.argv[2]], { cols: 100, rows: 30, env: process.env })
process.stdin.setEncoding("utf8")
process.stdin.on("data", data => pty.write(data))
pty.onData(data => process.stdout.write(data))
pty.onExit(({ exitCode, signal }) => {
  process.stdin.destroy()
  process.exitCode = signal ? 128 + signal : exitCode
})
function stop() {
  try { process.kill(-pty.pid, "SIGKILL") } catch { /* 终端已退出 */ }
}
process.stdin.on("end", stop)
process.on("SIGTERM", stop)
process.on("SIGHUP", stop)
process.stdout.on("error", stop)
