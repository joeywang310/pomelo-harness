import { create } from "zustand"
import type { View, Command } from "../protocol"

export type Tab = "files" | "changes" | "plan" | "logs"
export const modes = {
  ask: { label: "逐次确认", hint: "写入、联网和命令需批准" },
  read: { label: "只读", hint: "禁用写入和命令" },
  full: { label: "完全权限", hint: "免确认执行命令、联网和访问外部路径" }
}
export const modeKeys = Object.keys(modes) as (keyof typeof modes)[]
type Modal = "checkpoints" | "compact" | "settings" | "search" | "rename" | "delete" | "files"
type Theme = "light" | "dark" | "auto"

interface UI {
  view?: View
  offline?: boolean
  toast?: string
  observing?: boolean
  side: boolean
  tab?: Tab
  modal?: Modal
  target?: string
  theme: Theme
  term: boolean
  editor?: { id: string; path: string; kind: "file" | "diff" | "staged" }
  draft: Record<string, string>
}

// 聊天的事实来源在 Agent 进程，窗口只持有当前快照、草稿和面板开关。
export const useUI = create<UI>(() => ({
  side: true, tab: innerWidth > 1160 ? "files" : undefined, term: false, draft: {},
  theme: (localStorage.getItem("theme") || "light") as Theme
}))
export const set = useUI.setState
export const nameOf = (path: string) => path.split("/").filter(Boolean).at(-1) || "/"
let timer: ReturnType<typeof setTimeout>
export function toast(message: string) {
  clearTimeout(timer)
  set({ toast: message })
  timer = setTimeout(() => set({ toast: undefined }), 4500)
}

// 成功时 IPC 返回字符串（可为空），失败时统一显示错误，调用方保留尚未发送的输入。
export async function send(input: Command) {
  try {
    const result = await window.pomelo.send(input)
    if (["select","new","open","example"].includes(input.type)) set({ observing: false })
    return result
  }
  catch (e) { toast(String(e).split("Error: ").at(-1) || "操作失败") }
}

export function draft(id: string, text: string) {
  set(s => ({ draft: { ...s.draft, [id]: text } }))
  document.querySelector<HTMLTextAreaElement>("#prompt")?.focus()
}

export function attach(path: string) {
  const { view, draft: texts } = useUI.getState()
  const id = view?.chat?.id
  if (id) draft(id, (texts[id] ?? "") + " `" + path + "` ")
}
