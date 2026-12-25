import { z } from "zod"
import type { Tool } from "./model"
import { fileTools } from "./tools/files"
import { paths } from "./tools/paths"
import { processTools } from "./tools/process"
import { searchTools } from "./tools/search"
import { tool, type Policy } from "./tools/shared"

export type { Policy, Request } from "./tools/shared"

/**
 * 每个工作区有自己的工具表和文件版本记录。按当前权限注册后，
 * connect 读取这张表生成模型可见的工具清单，Session.dispatch 再按名字查表执行。
 * 新增工具时先用 tools/shared.ts 的 tool 定义输入和实现，再在这里注册。
 */
export async function workspace(root: string, policy: Policy = {}) {
  const fs = await paths(root, policy)
  const tools = new Map<string, Tool>()
  searchTools(tools, fs)
  fileTools(tools, fs)
  processTools(tools, fs)

  // 计划是供用户查看的完整清单，每次更新都会替换上一版。它不会向 Session 的任务队列追加工作。
  tools.set("update_plan", tool("Replace the visible task checklist. Use for multi-step work and update as you progress. At most one in_progress step.",
    z.strictObject({
      steps: z.array(z.strictObject({
        text: z.string().min(1).max(200),
        status: z.enum(["pending", "in_progress", "completed"])
      })).min(1).max(12)
    }), async ({ steps }) => {
      if (steps.filter(s => s.status === "in_progress").length > 1) throw Error("Only one step can be in progress")
      const marks = { pending: "[ ]", in_progress: "[>]", completed: "[x]" }
      return steps.map(step => marks[step.status] + " " + step.text).join("\n")
    }))

  // 业务问题的答案作为工具结果返回给模型。操作许可另走 policy.approve，不能用回答代替授权。
  const ask = policy.ask
  if (ask) tools.set("ask_user", tool("Ask the user one blocking clarification and wait for the answer. Never use for tool permissions.",
    z.strictObject({ question: z.string().min(1).max(1500) }),
    ({ question }, signal) => ask(question, signal)))
  return tools
}
