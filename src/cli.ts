import { createInterface } from "node:readline"
import { realpath } from "node:fs/promises"
import { parseArgs } from "node:util"
import { connect, codingPrompt, Session, workspace, shell } from "./index"
import { display, terminal } from "./terminal"

const help = `Pomelo 0.2.0 · npm start -- [选项]
  --cwd <目录>          指定项目工作目录
  -p, --prompt <任务>   执行单个任务后退出
  --write              免确认写入工作目录
  --allow-shell        免确认运行任意命令，无沙箱
  --full-access        完全权限，免确认写入、访问外部路径和执行命令
  --read-only          仅注册只读工具和计划，禁用命令与外部路径
  --max-steps <次数>    每项任务的模型调用上限，默认 32
  --check <命令>        在交付前运行指定验收命令，失败时反馈给模型
  -h, --help           显示帮助

/tools  工具列表   /plan  进度   /clear  清空会话   /cancel  取消
/steer <补充指令>  插入当前任务    /exit  退出
普通输入按顺序排队。授权时输入 y 仅同意本次操作，回车拒绝。`

/**
 * 程序入口。先确定工作目录和权限，再把工具表交给模型和 Session。
 * 这里负责把终端输入接到会话上，下一步是否需要请求模型由 runtime.ts 决定。
 */
async function main() {
  const { values } = parseArgs({ options: {
    cwd: { type: "string" },
    prompt: { type: "string", short: "p" },
    check: { type: "string" },
    help: { type: "boolean", short: "h" },
    write: { type: "boolean" },
    "read-only": { type: "boolean" },
    "allow-shell": { type: "boolean" },
    "full-access": { type: "boolean" },
    "max-steps": { type: "string" }
  } })
  if (values.help) return console.log(help)
  const readonly = values["read-only"]
  const full = values["full-access"]
  if (readonly && (full || values.write || values["allow-shell"] || values.check)) throw Error("--read-only 不能与写入或命令选项组合")
  const maxSteps = Number(values["max-steps"] ?? 32)
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) throw Error("--max-steps 需要正整数")
  const root = values.cwd ?? process.cwd()
  const cwd = await realpath(root)
  const interactive = !!(process.stdin.isTTY && process.stdout.isTTY)
  const ui = terminal()
  // 管道没有人回答问题，只有显式授权的能力可用。完全权限仍走工具本身的路径和冲突校验。
  const tools = await workspace(root, {
    write: values.write, shell: values["allow-shell"],
    approve: full ? async () => true : interactive && !readonly ? ui.approve : undefined,
    ask: interactive && !readonly ? ui.ask : undefined
  })
  const { label, model } = await connect(tools)
  let failedChecks = 0
  const checkCommand = values.check
  const session = new Session({
    tools, model, maxSteps,
    emit(event) {
      if (event.type === "step" && event.number === 1) failedChecks = 0
      ui.emit(event)
    },
    // --check 由启动者指定，模型给出候选答案后才运行。与模型主动调用 shell 分开计数。
    // 前两次失败把输出交回循环，第三次抛错，防止任务一直卡在相同的失败上。
    check: checkCommand ? async (_, signal) => {
      console.error("验收 ·", display(checkCommand))
      try {
        await shell(checkCommand, cwd, signal, 120_000)
        console.error("验收通过 ✓")
      } catch (error) {
        signal.throwIfAborted()
        if (++failedChecks >= 3) throw Error("验收连续失败三次 · " + String(error))
        return checkCommand + "\n" + String(error)
      }
    } : undefined
  }, codingPrompt(cwd, interactive && !readonly))

  console.error("Pomelo 0.2.0 ·", label, "·", display(cwd))
  console.error([...tools.keys()].join(", "))
  if (interactive) console.error("/help 查看帮助 · /tools 工具列表 · /exit 退出")
  if (full) console.error("完全权限 · 外部路径、写入和任意命令均免确认")
  else if (values["allow-shell"]) console.error("注意：Shell 可免确认执行任意命令")
  const single = values.prompt !== undefined
  // 初始化完成后才开始读取 stdin，避免加载配置时丢掉管道已经送来的第一行。
  const input = createInterface({ input: process.stdin, output: process.stdout, terminal: interactive })
  let closed = false
  function submit(text: string) {
    // 忙碌时 submit 只负责排队。只有启动执行循环的那次调用负责在结束后恢复提示符。
    const queued = session.busy
    if (queued) console.error("已排队")
    session.submit(text).catch(error => {
      console.error("任务停止，队列已清空", display(String(error)))
      if (!interactive || single) process.exitCode = 1
    }).finally(() => {
      if (single) input.close()
      else if (!queued && !closed && interactive) input.prompt()
    })
  }
  input.setPrompt("> ")
  // 管道读到 EOF 时任务可能刚开始，需要让它继续执行。交互终端关闭则取消当前任务。
  input.on("close", () => { closed = true; if (interactive) session.cancel() })
  input.on("SIGINT", () => session.busy ? session.cancel() : input.close())
  input.on("line", line => {
    if (closed) return
    const text = line.trim()
    if (text === "/exit") { session.cancel(); input.close(); return }
    if (text === "/cancel") { session.cancel(); return }
    // 退出和取消始终优先。其余输入先回答正在等待的提问或授权，防止把 y 当成新任务。
    if (ui.pending) { ui.pending(line); return }
    // 斜杠开头的内容也可能是绝对路径，只有下面明确列出的命令才由终端拦截。
    if (text === "/help") console.log(help)
    else if (text === "/tools") for (const [name, tool] of tools) console.log(name, "·", tool.description)
    else if (text === "/plan") console.log(ui.plan)
    else if (text === "/clear") {
      if (session.busy) console.log("请先 /cancel")
      else { session.clear(); ui.reset(); console.log("已清空会话") }
    } else if (text.startsWith("/steer ")) {
      if (session.busy) session.steer(text.slice(7))
      else console.log("当前没有任务")
    } else if (text && !single) { submit(text); return }
    if (interactive && !session.busy) input.prompt()
  })
  if (single) submit(values.prompt!)
  else if (interactive) input.prompt()
}

main().catch(error => {
  console.error(display(String(error)))
  process.exit(1)
})
