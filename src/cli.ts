import { javaSettings } from "./tools/project/config"
import { cliExtensions } from "./cli/extensions"
import { extensionPrompt } from "./extensions/catalog"
import { contextBudget, defaults } from "./runtime/context/policy"
import { version } from "../package.json"
import { createInterface } from "node:readline"
import { realpath } from "node:fs/promises"
import { options, help } from "./cli/options"
import { connect, codingPrompt, Session, workspace, provider, shell, tavily, clip, captureLimit } from "./index"
import { display, terminal } from "./cli/terminal"

/**
 * 程序入口。先确定工作目录和权限，再把工具表交给模型和 Session。
 * 这里负责把终端输入接到会话上，下一步是否需要请求模型由 runtime/session.ts 决定。
 */
async function main() {
  const opts = options()
  if (!opts) return
  const { values, readonly, full, maxSteps, concurrency, limits, price } = opts
  const root = values.cwd ?? process.cwd()
  const cwd = await realpath(root)
  const interactive = !!(process.stdin.isTTY && process.stdout.isTTY)
  const ui = terminal()
  // 管道没有人回答问题，只有显式授权的能力可用。完全权限仍走工具本身的路径和冲突校验。
  const extensions = await cliExtensions(values.extensions,values["cc-switch"])
  const allowMcp = !!full || interactive && !readonly
  for (const warning of extensions.view.warnings) console.error(display(warning))
  for (const item of extensions.view.cards) if (item.error) console.error(display(item.name + " · " + item.error))
  if (extensions.servers.size && !allowMcp) console.error("当前权限未启用 MCP 服务")
  const tools = await workspace(root, {
    java:javaSettings.parse({maven:values.maven,mavenSettings:values["maven-settings"],javaHome:values["java-home"],online:values["maven-online"],
      jdtlsHome:values["jdtls-home"],jdtlsJavaHome:values["jdtls-java-home"],disableIndex:values["no-code-index"]}),
    web: full || values["allow-web"],
    search: process.env.TAVILY_API_KEY?.trim() ? tavily(process.env.TAVILY_API_KEY.trim()) : undefined,
    write: values.write, shell: values["allow-shell"],
    approve: full ? async (request,signal) => interactive && request.action==="mcp_connect" ? ui.approve(request,signal) : true : interactive && !readonly ? ui.approve : undefined,
    ask: interactive && !readonly ? ui.ask : undefined
  },extensions)
  const source = await provider()
  const { label, model } = await connect(tools,undefined,source)
  const policy = contextBudget(source.choices[0],opts.window,{
    ...defaults, autoPrune:!values["no-auto-prune"],autoCompact:!values["no-auto-compact"]
  })
  let failedChecks = 0
  const checkCommand = values.check
  const session = new Session({
    autoProject:!values["no-project-preload"],
    precomputeSummary:values["precompute-summary"] && !!(values["allow-shell"] || full),
    pauseOnError: interactive && values.prompt === undefined,
    context:()=>policy, tools, model, maxSteps, limits, price, concurrency, review: values.review || opts.profile.review,
    continuous:opts.profile.continuous, retryTransient:values["retry-transient"],
    extend: interactive ? (target, signal) => ui.approve({ action: "budget", target }, signal) : undefined,
    emit(event) {
      if (event.type === "step" && event.number === 1) failedChecks = 0
      ui.emit(event)
    },
    // --check 由启动者指定，模型给出候选答案后才运行。与模型主动调用 shell 分开计数。
    // 前两次失败把输出交回循环，第三次抛错，防止任务一直卡在相同的失败上。
    check: checkCommand ? async (_, signal) => {
      console.error("验收 ·", display(checkCommand))
      try {
        await shell(checkCommand, cwd, signal, 120_000, captureLimit)
        console.error("验收通过 ✓")
      } catch (error) {
        signal.throwIfAborted()
        if (++failedChecks >= 3) throw Error("验收连续失败三次 · " + clip(String(error)))
        return checkCommand + "\n" + String(error)
      }
    } : undefined
  }, codingPrompt(cwd, interactive && !readonly,extensionPrompt(extensions,allowMcp)))

  console.error("Pomelo " + version + " ·", label, "·", display(cwd))
  console.error([...tools.keys()].join(", "))
  if (interactive) console.error("/help 查看帮助 · /tools 工具列表 · /exit 退出")
  if (full) console.error("完全权限 · 联网、外部路径、写入和任意命令均免确认")
  else if (values["allow-shell"]) console.error("注意：Shell 可免确认执行任意命令")
  const single = values.prompt !== undefined
  // 初始化完成后才开始读取 stdin，避免加载配置时丢掉管道已经送来的第一行。
  const input = createInterface({ input: process.stdin, output: process.stdout, terminal: interactive })
  let closed = false
  function submit(text?: string) {
    if (session.compacting) {
      console.log("正在手动压缩，请稍后再发送")
      return
    }
    // 忙碌时 submit 只负责排队。只有启动执行循环的那次调用负责在结束后恢复提示符。
    const queued = session.busy
    if (queued || (text && session.queuePaused)) console.error(session.queuePaused ? "已排队，使用 /resume 恢复" : "已排队")
    const request = text === undefined ? session.resume() : session.submit(text)
    request.catch(error => {
      console.error(session.queuePaused ? "任务停止，队列已暂停，使用 /resume 恢复" : "任务停止，队列已清空", display(String(error)))
      if (!interactive || single) process.exitCode = 1
    }).finally(() => {
      if (single) input.close()
      if (!queued && closed) session.dispose()
      else if (!queued && !closed && interactive) input.prompt()
    })
  }
  input.setPrompt("> ")
  // 管道读到 EOF 时任务可能刚开始，需要让它继续执行。交互终端关闭则取消当前任务。
  input.on("close", () => {
    closed = true
    if (interactive) session.cancel()
    if (!session.busy) session.dispose()
  })
  // 管道模式可能没有 readline 的 SIGINT 事件。先清理会话拥有的进程组再退出。
  const shutdown = () => { session.dispose(); input.close(); process.exitCode = 130 }
  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
  input.on("SIGINT", () => session.busy ? session.cancel() : input.close())
  input.on("line", line => {
    if (closed) return
    const text = line.trim()
    if (text === "/exit") { session.cancel(); input.close(); return }
    if (text === "/cancel") { session.cancel(); return }
    if (text.startsWith("/replan ")) {
      try { session.steer(text.slice(8),session.turnId,"replan") }
      catch (error) { console.error(display(String(error))) }
      return
    }
    // 退出和取消始终优先。其余输入先回答正在等待的提问或授权，防止把 y 当成新任务。
    if (ui.pending) { ui.pending(line); return }
    // 斜杠开头的内容也可能是绝对路径，只有下面明确列出的命令才由终端拦截。
    if (text === "/queue") console.log(session.pending.map((s,i)=>String(i+1)+". "+display(clip(s,180))).join("\n") || "队列为空")
    else if (text === "/resume") {
      if (session.queuePaused && !session.busy) { submit(); return }
      console.log("没有已暂停的队列")
    }
    else if (text === "/clear-queue") { session.discardQueue(); console.log("已清空队列") }
    else if (text === "/help") console.log(help)
    else if (text === "/tools") for (const [name, tool] of tools) console.log(name, "·", tool.description)
    else if (text === "/processes" || text.startsWith("/stop ")) {
      const list = text === "/processes"
      const command = tools.get(list ? "process_list" : "process_stop")
      if (!command) console.log("此模式没有后台进程")
      else command.run(list ? {} : { process_id: text.slice(6).trim() }, AbortSignal.timeout(2000))
        .then(output => console.log(display(output))).catch(error => console.error(display(String(error))))
    }
    else if (text === "/plan") console.log(ui.plan)
    else if (text === "/context") {
      console.log("会话消息约 " + session.messageTokens + " / " + policy.window + " Token（不含工具定义），可清理约 " +
        session.reclaimable.saved + " Token，自动压缩" + (policy.autoCompact ? "阈值 " + policy.trigger : "已关闭"))
    }
    else if (/^\/compact(?:\s|$)/.test(text)) {
      if (session.busy) console.log("请等待当前任务结束")
      else session.compact(text.slice(8).trim()).catch(error=>{
        console.error("压缩失败",display(String(error)))
        if (!interactive) process.exitCode = 1
      }).finally(()=>{
        if (closed) session.dispose()
        else if (interactive) input.prompt()
      })
    }
    else if (text === "/prune") {
      if (session.busy) console.log("请等待当前任务结束")
      else {
        const { count, saved } = session.prune()
        console.log("清理 " + count + " 项工具结果，约节省 " + saved + " Token")
      }
    }
    else if (text === "/clear") {
      if (session.busy) console.log("请先 /cancel")
      else { session.clear(); ui.reset(); console.log("已清空会话") }
    } else if (text.startsWith("/steer ")) {
      if (session.compacting) console.log("正在手动压缩，请稍后再发送")
      else if (session.busy) { try { session.steer(text.slice(7)) } catch (error) { console.error(display(String(error))) } }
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
