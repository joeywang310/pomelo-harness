import type { Event } from "../runtime/session"
import type { Request } from "../tools"
import { clip } from "../tools/shared"

// 把控制字符显示为转义文本，防止命令输出中的终端控制序列覆盖真正的授权提示。
export function display(value: string) {
  return value.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))
}

/**
 * 终端和会话通过三个函数协作。emit 展示进度，approve 等待操作许可，ask 收集业务信息。
 * 后两者都等待用户输入，但只有 approve 返回的布尔值能决定操作是否放行。
 */
export function terminal() {
  let pending: ((line: string) => void) | undefined
  let plan = ""
  let steps = 0, peak = 0, toolTurns = 0, lastToolStep = 0, returned = 0
  const outputByTool = new Map<string,number>()

  function question(text: string, signal: AbortSignal) {
    signal.throwIfAborted()
    return new Promise<string>((resolve, reject) => {
      // 需要交互的工具独占执行，同一时刻只会有一个问题。cli.ts 将用户下一行交给 pending。
      // 若任务取消，先清掉回调，避免下一条任务被当作上一条授权的回答。
      const abort = () => { pending = undefined; reject(signal.reason) }
      signal.addEventListener("abort", abort, { once: true })
      pending = line => {
        signal.removeEventListener("abort", abort)
        pending = undefined
        resolve(line)
      }
      console.log(text)
    })
  }

  async function approve(request: Request, signal: AbortSignal) {
    const action = { mcp_connect:"连接 MCP 服务", mcp_call:"执行 MCP 工具", web: "联网请求", budget: "追加本次预算", stdin: "写入进程输入", read: "读取外部文件", list: "列出外部目录", search: "递归搜索外部目录", write: "创建或修改文件", shell: "执行 Shell 命令" }
    console.log("\n" + action[request.action], display(JSON.stringify(request.target)))
    if (request.action === "mcp_connect") {
      console.log(display(request.endpoint), request.transport === "stdio" ? "启动本地进程，无沙箱 · " + display(request.cwd ?? "") : "连接远程服务")
    }
    if (request.action === "mcp_call") console.log(display(request.arguments), "操作可能影响外部系统")
    if (request.action === "write") {
      // 长差异先显示首尾。查看完整差异和批准写入是两次独立的输入。
      const diff = display(request.diff)
      console.log(clip(diff, 6000))
      if (diff.length > 6000 && (await question("输入 d 查看完整差异，回车继续", signal)) === "d") console.log(diff)
    }
    if (request.action === "stdin") console.log(display(JSON.stringify({ input: request.input, eof: request.eof, id: request.processId })))
    if (request.action === "web") console.log(request.provider ?? "读取网页", "· 结果将发送给模型")
    if (request.action === "shell") {
      if (request.background) console.log("后台进程", request.tty ? "· 伪终端" : "· 管道")
      console.log("无沙箱，可访问工作目录外的文件 · 超时", request.timeout / 1000, "秒")
      console.log(display(JSON.stringify(request.command)))
    }
    const answer = await question("仅允许本次操作？[y/N]", signal)
    return /^(y|yes)$/i.test(answer.trim())
  }

  function emit(event: Event) {
    switch (event.type) {
      case "turn_started":
        steps = peak = toolTurns = lastToolStep = returned = 0
        outputByTool.clear()
        break
      case "usage": {
        const s = event.stats
        const cost = s.costUSD === undefined ? "费用未知" : "约 $" + s.costUSD.toFixed(6)
        console.error("  ·", s.estimated ? "估算" : "累计", s.total, "Tokens ·", s.toolCalls, "次工具 ·", s.cacheRead ? "输入缓存命中 "+(100*s.cacheRead/(s.input+s.cacheRead+s.cacheWrite)).toFixed(1)+"% ·" : "", cost, s.warning ?? "")
        break
      }
      case "verifying": console.error("等待后台验证退出", event.count); break
      case "step":
        if (event.number === 1) {
          plan = ""
          peak = toolTurns = lastToolStep = 0
        }
        steps = event.number
        console.error("Step", event.number)
        break
      case "call": {
        if (event.executed) {
          peak = Math.max(peak, event.parallel ?? 1)
          if (steps !== lastToolStep) {
            toolTurns++
            lastToolStep = steps
          }
        }
        // 这里只展示用于定位调用的参数，避免把整份待写文件重复打印到进度区。
        const args = event.args as Record<string, unknown> | null
        const details = [args?.server, args?.tool, args?.skill, args?.goal, args?.module, args?.test, args?.runId, args?.pattern, args?.path, args?.command, args?.url, args?.query, args?.process_id].filter(s => typeof s === "string")
        const lastCall = event.name + (details.length ? " " + clip(details.join(" · "), 180) : "")
        console.error("  →", display(lastCall))
        break
      }
      case "tool": {
        const name=/^[\w.-]{1,100}$/.test(event.name) ? event.name : "invalid_name"
        returned += event.sentTokens ?? 0
        outputByTool.set(name,(outputByTool.get(name) ?? 0)+(event.sentTokens ?? 0))
        if (event.name==="test_results" && event.observation?.status!=="passed" && event.ok)
          console.error("  ·",display(clip(event.output,700)))
        else if (!event.ok) console.error("  ✗", display(clip(event.output, 700)))
        else if (event.name === "update_plan") {
          plan = display(event.output)
          console.error(plan)
        } else if (["run_tests", "test_results", "git_status", "shell", "write_file", "edit_file", "apply_patch", "process_list", "process_output"].includes(event.name)) {
          console.error("  ✓", display(clip(event.output.trim(), 600)))
        } else console.error("  ✓", event.name)
        break
      }
      case "compacted": console.error("已压缩上下文 ·",event.record.before,"→",event.record.after,"Token"); break
      case "prune": console.error("自动清理工具结果，约节省",event.result.saved,"Token"); break
      case "commentary":
      case "notice": console.error(display(event.text)); break
      case "retry": console.error("验收未通过", display(clip(event.reason, 800))); break
      case "done":
        if (toolTurns) console.error("模型请求", steps, "· 调用工具的轮次", toolTurns, "· 峰值并行", peak)
        if (returned) console.error("工具返回约", returned, "Token（含预读摘要）·", [...outputByTool]
          .sort((a,b)=>b[1]-a[1]).map(([name,n])=>display(clip(name,64))+"="+n).join(" "))
        console.log(display(event.answer))
        break
    }
  }

  return {
    emit, approve,
    ask: (text: string, signal: AbortSignal) => question("模型提问 · " + display(text), signal),
    get pending() { return pending },
    get plan() { return plan || "暂无计划" },
    reset() { plan = "" }
  }
}
