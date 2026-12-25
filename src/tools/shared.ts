import { z } from "zod"
import type { Tool } from "../model"

// 同一份 Zod 定义既用于生成发给模型的参数说明，也负责执行前校验。
// 只有 input.parse 成功后，具体工具才会收到已校验且有类型的参数。
export function tool<S extends z.ZodObject>(
  description: string, input: S,
  run: (args: z.infer<S>, signal: AbortSignal) => Promise<string>
): Tool {
  return { description, input, run: (args, signal) => run(input.parse(args), signal) }
}

export const path = z.string().min(1).max(4096)
export const offset = z.number().int().positive().optional().describe("First result to return, starting at 1")
export const limit = z.number().int().min(1).max(500).optional().describe("Maximum number of results")

export function clip(text: string, max = 14_000) {
  // 大段构建日志的开头常有报错位置，结尾常有失败摘要，所以两端都保留。
  if (text.length <= max) return text
  const side = Math.floor((max - 32) / 2)
  return text.slice(0, side) + "\n… [output truncated] …\n" + text.slice(-side)
}

export type Request =
  | { action: "read" | "list" | "search"; target: string }
  | { action: "write"; target: string; diff: string }
  | { action: "shell"; target: string; command: string; timeout: number; check?: boolean }

/**
 * write 只允许工作区内的文件免确认写入。shell 允许执行任意命令，拥有宿主进程的权限。
 * 两个开关都没开时，交互端仍可提供 approve 回调逐次询问，具体工具决定何时调用。
 */
export interface Policy {
  write?: boolean
  shell?: boolean
  approve?: (request: Request, signal: AbortSignal) => Promise<boolean>
  ask?: (question: string, signal: AbortSignal) => Promise<string>
}

export async function authorize(policy: Policy, request: Request, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!policy.approve) throw Error("Access outside this workspace is disabled. Start with --cwd to select the project.")
  if (!await policy.approve(request, signal)) throw Error("User denied access. Do not retry or bypass.")
  // 等待用户的过程中可能已经取消任务。即使刚刚获得同意也不能继续执行。
  signal.throwIfAborted()
}
