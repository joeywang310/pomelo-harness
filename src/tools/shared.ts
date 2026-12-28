import { prefix, suffix } from "../text"
import { z } from "zod"
import type { Tool, TrackCommand, TrackRead } from "../providers/model"

// 同一份 Zod 定义既用于生成发给模型的参数说明，也负责执行前校验。
// 只有 input.parse 成功后，具体工具才会收到已校验且有类型的参数。
export function tool<S extends z.ZodObject>(
  description: string, input: S,
  run: (args: z.infer<S>, signal: AbortSignal, track?: TrackCommand, read?: TrackRead, context?: import("../runtime/evidence").ToolContext) => Promise<string>
): Tool {
  return { description, input, run: (args, signal, track, read, context) => run(input.parse(args), signal, track, read, context) }
}

export const path = z.string().min(1).max(4096)
export const offset = z.number().int().positive().optional().describe("First result to return, starting at 1")
export const limit = z.number().int().min(1).max(500).optional().describe("Maximum number of results")

// 采集上限以 UTF-16 字符单元计，和后续按 Token 估算的模型输入上限分开。
export const captureLimit = 2 * 1024 * 1024

export function clip(text: string, max = 14_000) {
  // 大段构建日志的开头常有报错位置，结尾常有失败摘要，所以两端都保留。
  if (text.length <= max) return text
  const marker = "\n… [output truncated] …\n"
  const side = Math.floor((max - marker.length) / 2)
  if (side < 1) return prefix(text,max)
  return prefix(text,side) + marker + suffix(text,side)
}

export type Request =
  | { action: "read" | "list" | "search"; target: string }
  | { action: "write"; target: string; diff: string; batch?: boolean }
  | { action: "web"; target: string; provider?: string }
  | { action: "stdin"; target: string; input: string; eof: boolean; processId: string }
  | { action: "budget"; target: string }
  | { action: "mcp_connect"; target:string; transport:"stdio" | "http"; endpoint:string; source:"cc" | "local"; cwd?:string }
  | { action: "mcp_call"; target:string; arguments:string }
  | { action: "shell"; background?: boolean; tty?: boolean; target: string; command: string; timeout: number; check?: boolean }

/**
 * write 只允许工作区内的文件免确认写入。shell 允许执行任意命令，拥有宿主进程的权限。
 * web 控制免确认的公网访问，search 提供搜索实现。未开启的权限由交互端提供 approve 逐次询问。
 */
export interface FileChange {
  target: string
  before?: string
  after?: string
  previous?: import("./files/storage").Info
}

export interface Policy {
  java?: import("./project/config").JavaSettings
  // 只在审批通过后记录。写前持久化意图，落盘和校验完成后才确认版本。
  journal?: (changes: FileChange[]) => (versions: Map<string,string>) => void
  onProcesses?: (running: { id: string; command: string; tty: boolean }[]) => void
  web?: boolean
  search?: import("./web/search").SearchProvider
  write?: boolean
  shell?: boolean
  approve?: (request: Request, signal: AbortSignal) => Promise<boolean>
  ask?: (question: string, signal: AbortSignal) => Promise<string>
}

// 用错误类型区分用户拒绝和命令失败。日志里出现相同的英文提示不能改变交付判定。
export class MissingTestRunner extends Error {}
export class ApprovalDenied extends Error {}

export async function authorize(policy: Policy, request: Request, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!policy.approve) throw new ApprovalDenied("Access outside this workspace is disabled. Start with --cwd to select the project.")
  if (!await policy.approve(request, signal)) throw new ApprovalDenied("User denied access. Do not retry or bypass.")
  // 等待用户的过程中可能已经取消任务。即使刚刚获得同意也不能继续执行。
  signal.throwIfAborted()
}
