import type { Catalog } from "../extensions/catalog"
import { projectTools } from "./project"
import { webTools } from "./web"
import { ToolSet } from "./registry"
import { z } from "zod"
import { fileTools } from "./files/files"
import { paths } from "./files/paths"
import { processTools } from "./command/process"
import { searchTools } from "./files/search"
import { tool, type Policy } from "./shared"

export { ToolSet }
export type { Policy, Request } from "./shared"

/**
 * 每个工作区有自己的工具表和文件版本记录。按当前权限注册后，
 * connect 读取这张表生成模型可见的工具清单，调度器再按名字查表执行。
 * 新增工具时先用 tools/shared.ts 的 tool 定义输入和实现，再在这里注册。
 */
export async function workspace(root: string, policy: Policy = {}, extensions?:Catalog) {
  const fs = await paths(root, policy)
  const tools = new ToolSet()
  tools.outsideWorkspace=path=>fs.locate(path).outside
  searchTools(tools, fs)
  fileTools(tools, fs)
  await projectTools(tools, fs)
  processTools(tools, fs)
  webTools(tools, policy)

  tools.set("read_tool_output", { ...tools.outputs.reader, lane: "read" })

  // 外部文件可能需要单次审批。把它们划为独占操作，避免覆盖界面唯一的审批框。
  for (const name of ["list_dir", "read_file", "glob", "grep"]) {
    tools.get(name)!.lane = args => {
      const path = (args as { path?: string })?.path ?? "."
      if (fs.locate(path).outside) return "exclusive"
      return name === "grep" || name === "glob" ? "search" : "read"
    }
  }
  for (const name of ["git_status", "git_diff"]) tools.get(name)!.lane = "read"

  // 计划是供用户查看的完整清单，每次更新都会替换上一版。它不会向 Session 的任务队列追加工作。
  tools.set("update_plan", tool("Replace the visible task checklist. Use for multi-step work and update as you progress. At most one in_progress step. Explain removed steps in reason. Use unverified only for optional checks unavailable after edits, with reason. Actual test failures or unfinished implementation remain blocked. For superseded probes supply reason and resolved IDs from runtime feedback.",
    z.strictObject({
      reason: z.string().trim().min(1).max(1500).optional(),
      resolved: z.array(z.string().min(1).max(32010)).max(32).optional(),
      steps: z.array(z.strictObject({
        text: z.string().trim().min(1).max(200).regex(/^[^\r\n]+$/),
        status: z.enum(["pending", "in_progress", "completed", "blocked", "unverified"])
      })).min(1).max(12)
    }), async ({ steps, reason, resolved }) => {
      if (steps.some(s => s.status === "unverified") && !reason) throw Error("Explain why verification could not run")
      if (resolved?.length && !reason) throw Error("Explain resolved failures in reason")
      if (steps.filter(s => s.status === "in_progress").length > 1) throw Error("Only one step can be in progress")
      if (new Set(steps.map(step => step.text)).size !== steps.length) throw Error("Plan steps must be unique")
      const marks = { pending: "[ ]", in_progress: "[>]", completed: "[x]", blocked: "[!]", unverified: "[?]" }
      return steps.map(step => marks[step.status] + " " + step.text).join("\n") + (reason ? "\n[i] " + reason : "")
    }))

  // 业务问题的答案作为工具结果返回给模型。操作许可另走 policy.approve，不能用回答代替授权。
  const ask = policy.ask
  if (ask) tools.set("ask_user", tool("Ask the user one blocking clarification and wait for the answer. Never use for tool permissions.",
    z.strictObject({ question: z.string().min(1).max(1500) }),
    ({ question }, signal) => ask(question, signal)))
  if (extensions) await attachExtensions(tools,fs.cwd,policy,extensions)
  return tools
}

export async function attachExtensions(workspace:ToolSet,root:string,policy:Policy,extensions:Catalog) {
  const tools = new ToolSet()
  if (extensions.skills.size) {
    const { skillTools } = await import("../extensions/skills")
    skillTools(tools, extensions.skills)
  }
  if (extensions.servers.size && policy.approve) {
    const { mcpTools } = await import("../extensions/mcp")
    mcpTools(tools, extensions.servers, root, policy)
  }
  workspace.replaceExtensions(tools)
}
