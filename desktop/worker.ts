import { catalog } from "../src/extensions/catalog"
import { origin, isolate, preview, integrate } from "./agent/isolation"
import { taskReport, resumeDraft } from "./agent/recovery"
import { join } from "node:path"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { spawn, type IPty } from "node-pty"
import { waitForStops } from "../src/tools/command/background"
import { RunLog } from "./agent/logs"
import { Agent } from "./agent/agent"
import { Library } from "./agent/library"
import { example, inspect } from "./agent/project"
import type { Input, Result, Thread } from "./protocol"

const port = process.parentPort
const home = process.argv[2]
const library = new Library(join(home, "sessions.sqlite"), id => post({ type: "logs", id }))
const agents = new Map<string, Agent>()
const terminals = new Map<string, IPty>()
const locked = new Set<string>()
async function exclusive<T>(roots:string[], action:()=>Promise<T>) {
  if (roots.some(r=>locked.has(r)) || library.view().threads.some(t=>roots.includes(t.root) &&
      (t.status!=="idle" || terminals.has(t.id) || library.get(t.id).running?.length)))
    throw Error("请先结束相关工作区的任务、后台命令和终端")
  roots.forEach(r=>locked.add(r))
  try { return await action() } finally { roots.forEach(r=>locked.delete(r)) }
}
const tasks = new Set<Promise<void>>()
const probes = new Set<Promise<string>>()
const shutdown = new AbortController()
let configured = false
const post = (msg: Result) => port.postMessage(msg)

// Finder 启动时没有交互终端的 PATH。补上本机常用工具目录，不执行用户的 Shell 启动脚本。
if (process.platform === "darwin") {
  const dirs = (process.env.PATH || "/usr/bin:/bin").split(":").filter(Boolean)
  const nvm = join(homedir(), ".nvm")
  try {
    const version = readFileSync(join(nvm, "alias/default"), "utf8").trim()
    if (/^v?\d+\.\d+\.\d+$/.test(version)) dirs.push(join(nvm, "versions/node", version.replace(/^v?/, "v"), "bin"))
  } catch { /* 未安装 nvm 时使用系统路径。 */ }
  dirs.push("/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local/bin"), join(homedir(), ".bun/bin"))
  process.env.PATH = [...new Set(dirs.filter(existsSync))].join(":")
}

function publish(chat?: Thread) {
  if (chat) library.persist(chat)
  post({ type: "state", view: library.view() })
}

// 用户自己输入的 PTY 和 Agent 的 shell 工具相互独立。切换或关闭终端会销毁对应进程。
function terminal(chat: Thread, input: Extract<Input, { type: "terminal" }>) {
  const { id, root } = chat
  const { cols = 90, rows = 18, action } = input
  const term = terminals.get(id)
  if (action === "close") {
    terminals.delete(id)
    term?.kill()
    return
  }
  if (chat.mode === "read") throw Error("只读模式不能启动终端")
  if (action === "input") return term?.write(input.data ?? "")
  if (action === "resize") return term?.resize(cols, rows)
  if (term) return
  const pty = spawn(process.env.SHELL || "/bin/zsh", ["-l"], {
    cwd: root, cols, rows, name: "xterm-256color",
    env: { HOME: process.env.HOME, USER: process.env.USER, PATH: process.env.PATH, TERM: "xterm-256color", LANG: "en_US.UTF-8" }
  })
  terminals.set(id, pty)
  pty.onData(data => post({ type: "terminal", id, data }))
  pty.onExit(() => {
    if (terminals.get(id) !== pty) return
    terminals.delete(id)
    post({ type: "terminal", id, data: "\r\n会话已结束", exit: true })
  })
}

/** 消息分发只负责选中会话和启动任务。不能在这里串行等待模型，否则审批消息也会排队。 */
async function handle(input: Input) {
  if (input.type === "detach" || input.type === "shutdown") {
    // macOS 关闭最后一个窗口时应用仍然存活。终端随窗口关闭，任务只在退出应用时取消。
    for (const pty of terminals.values()) pty.kill()
    terminals.clear()
    if (input.type === "detach") return
    shutdown.abort()
    for (const agent of agents.values()) agent.stop()
    await Promise.allSettled([...tasks,...probes])
    for (const agent of agents.values()) agent.dispose()
    const { waitForMcp } = await import("../src/extensions/mcp")
    await Promise.all([waitForStops(),waitForMcp()])
    library.close()
    process.exit(0)
  }
  // 判断权限与启动免确认操作在同一条消息里完成，避免两条消息之间刚好切换权限。
  if (input.type === "tryManual") {
    const { mode } = library.get(input.command.id)
    if (mode === "read") throw Error("当前会话只读")
    if (mode !== "full") return "needsApproval"
    input = input.command
  }
  if (input.type==="probeMcp") {
    const { id,revision } = input
    const snapshot = await catalog(library.extensions)
    const server = [...snapshot.servers.values()].find(s=>s.card.id===id && s.card.revision===revision)
    if (!server) throw Error("MCP 配置已变更，请刷新并重新确认")
    const { probeServer } = await import("../src/extensions/mcp")
    shutdown.signal.throwIfAborted()
    const probe = probeServer(server,library.selected ? library.get(library.selected).root : homedir(),shutdown.signal)
    probes.add(probe)
    try { return await probe } finally { probes.delete(probe) }
  }
  if (input.type === "checkSettings") {
    if (tasks.size) throw Error("请等待正在运行的任务结束后更新配置")
    return
  }
  if (input.type === "configureExtensions") {
    library.extensions = input.extensions
    for (const agent of agents.values()) agent.resetExtensions()
  } else if (input.type === "configure") {
    if (!input.initial || !configured) {
      await library.configure(input.config, input.activate, input.invalid)
      for (const agent of agents.values()) agent.dispose()
      agents.clear()
      configured = true
    }
  } else if (input.type === "folder") library.open(input.root)
  else if (input.type === "example") {
    library.open(await example(home))
    publish()
    return library.selected
  }
  else if (input.type === "contextSettings") library.setContextSettings(input.settings)
  else if (input.type === "contextWindow") {
    if (!library.sources.get(input.providerId)?.choices.includes(input.model)) throw Error("模型不可用")
    library.contexts.setWindow(input.providerId, input.model, input.size)
  }
  else if (input.type === "rateRun") library.logs.rate(input)
  else if (input.type === "metrics") {
    const data = library.metrics(input)
    return JSON.stringify(input.exportReport ? { schema:"pomelo.field.v1", incomplete:!!data.warning, tasks:data.report } : data)
  }
  else if (input.type === "open" || input.type === "settings" || input.type === "init") throw Error("请通过主进程操作")
  else {
    const chat = library.get(input.id)
    const id = chat.id
    if (chat.archived && input.type!=="archive") throw Error("请先恢复已归档的工作区")
    if (locked.has(chat.root)) throw Error("工作区正在更新，请稍候")
    if (input.type==="origin") return JSON.stringify(await origin(chat.root))
    if (input.type==="isolate") {
      if (chat.mode==="read" || chat.isolation) throw Error("请从可写的原项目创建隔离任务")
      const expected = {base:input.base,branch:input.branch}
      await exclusive([chat.root],async()=>{
        const {root,isolation} = await isolate(realpathSync(home),chat.root,expected)
        library.open(root,true,isolation,chat)
      })
      publish()
      return
    }
    if (input.type==="previewMerge" || input.type==="integrate" || input.type==="archive") {
      const source = chat.isolation
      const cmd = input
      if (!source) throw Error("当前会话没有隔离工作区")
      if (cmd.type==="previewMerge") return JSON.stringify(await preview(chat.root,source))
      if (cmd.type==="archive") {
        await exclusive([chat.root],async()=>library.archive(chat.root,cmd.archived))
      } else {
        if (chat.mode==="read") throw Error("只读模式不能合入")
        await exclusive([chat.root,source.parent],()=>integrate(chat.root,source,cmd.revision))
      }
      publish()
      return
    }
    if (input.type==="taskFiles" || input.type==="resumeDraft" || input.type==="undoFile" || input.type==="clearFiles") {
      if (chat.status!=="idle") throw Error("请等待当前任务结束")
      const cmd = input
      const report = taskReport(chat,cmd.turnId)
      if (cmd.type==="clearFiles") return library.changes.clear(id,cmd.turnId)
      if (cmd.type==="undoFile") {
        await exclusive([chat.root],()=>library.changes.undo(chat,cmd.turnId,cmd.file,cmd.revision))
        publish()
        return
      }
      const files = await library.changes.list(chat,cmd.turnId,cmd.type==="taskFiles" ? cmd.file : undefined)
      return cmd.type==="resumeDraft" ? resumeDraft({...report,files}) : JSON.stringify({...report,files})
    }
    if (input.type==="turnContext" || input.type==="pin") {
      library.updateTurn(chat,input.turnId,input.type==="turnContext" ? {excluded:input.excluded} : {decision:input.decision})
      agents.get(id)?.rebuild()
    }
    if (input.type === "logs") return JSON.stringify(library.logs.read(input))
    if (input.type === "inspect" || input.type === "save") return inspect(chat, input)
    if (input.type === "terminal") return terminal(chat, input)
    if (input.type === "select") library.select(id)
    if (input.type === "new") library.open(chat.root, true)
    if (input.type === "delete") {
      if (chat.status !== "idle") throw Error("请先停止当前任务")
      agents.get(id)?.dispose()
      library.remove(id)
      agents.delete(id)
      terminal(chat, { type: "terminal", action: "close", id })
    }
    if (input.type === "checkpoints") return JSON.stringify(library.contexts.page(id,input.before))
    if (input.type === "undoCompact") {
      if (chat.status !== "idle") throw Error("任务结束后才能撤销压缩")
      library.contexts.undo(id,input.checkpoint)
      chat.context = undefined
      chat.contextNotice = undefined
      agents.get(id)?.rebuild()
    }
    if (input.type === "deleteTurn") {
      library.deleteTurn(chat,input.turnId)
      agents.get(id)?.rebuild(input.turnId)
    }
    if (input.type === "prune") {
      if (chat.status !== "idle") throw Error("请等待本轮结束")
      const result = agents.get(id)?.prune()
      publish()
      return result?.count ? "已清理 " + result.count + " 项工具结果，约节省 " + result.saved + " Token" : "暂无可清理的历史工具结果"
    }
    if (input.type === "rename") {
      chat.renamed = true
      chat.title = input.text
      library.persist(chat)
    }
    if (input.type === "mode" || input.type === "model") {
      if (chat.status !== "idle") throw Error("运行中无法切换")
      if (input.type === "mode") {
        chat.mode = input.mode
        if (chat.mode === "read") terminal(chat, { type: "terminal", action: "close", id })
      } else {
        if (!library.sources.get(input.providerId)?.choices.includes(input.model)) throw Error("模型不可用")
        chat.providerId = input.providerId
        chat.model = input.model
      }
      agents.get(id)?.dispose()
      agents.delete(id)
      library.persist(chat)
    }
    if (input.type === "steer" || input.type === "enqueue") {
      const agent = agents.get(id)
      if (!agent) throw Error("原任务已结束，请重新发送")
      if (input.type === "steer") agent.steer(input.text,input.turnId,input.replan)
      else agent.enqueue(input.text,input.turnId,input.check)
      return
    }
    if (input.type === "dequeue") {
      chat.queue = chat.queue?.filter(item => item.id !== input.item)
      if (!chat.queue?.length) chat.queuePaused = false
      library.persist(chat)
    }
    if (input.type === "send" || input.type === "compact" || input.type === "resumeQueue") {
      const manual = input.type === "compact"
      if (manual && (chat.status !== "idle" || !chat.entries.length)) throw Error("需要有已完成的会话才能压缩")
      const source = library.sources.get(chat.providerId ?? library.defaultId)
      if (!source) throw Error("请先选择可用供应商")
      if (input.type === "send" && input.check && (chat.mode === "read" || chat.status !== "idle")) {
        throw Error("请在可写模式下为新任务设置验收")
      }
      let agent = agents.get(id)
      if (!agent) agents.set(id, agent = new Agent(chat, publish, source, library.agent, new RunLog(library.logs, id, tokens => {
        chat.context = { tokens, pruned: chat.context?.pruned }
        publish()
      }), library, library.search))
      if (chat.status !== "idle") throw Error("已有任务运行，请选择补充或排队")
      if (input.type === "resumeQueue" && (chat.queue?.[0]?.id !== input.first ||
          (chat.mode === "read" && chat.queue.some(item=>item.check)))) throw Error("请核对队列和验收权限")
      const task = input.type === "compact" ? agent.run(input.focus ?? "",undefined,true) :
        input.type === "resumeQueue" ? agent.run("",undefined,false,input.first) : agent.run(input.text,input.check)
      tasks.add(task)
      task.then(()=>tasks.delete(task),()=>tasks.delete(task))
      return
    }
    if (input.type === "stopProcess") await agents.get(id)?.stopProcess(input.processId)
    if (input.type === "cancel") agents.get(id)?.stop(input.turnId)
    if (input.type === "reply") agents.get(id)?.respond(input.token, input.answer)
  }
  publish()
}

port.on("message", async ({ data }: { data: { serial: number; input: Input } }) => {
  const { serial, input } = data
  try {
    const output = await handle(input)
    post({ serial, data: output ?? "" })
  } catch (e) { post({ serial, error: e instanceof Error ? e.message : String(e) }) }
})
