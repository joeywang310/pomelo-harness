import { contextBridge, ipcRenderer } from "electron"
import type { Bridge, Update } from "./protocol"

// 窗口只获得两个固定的通信入口，不能自行选择 IPC 频道或直接调用 Node API。
const bridge: Bridge = {
  send: input => ipcRenderer.invoke("pomelo:command", input),
  watch(fn) {
    const listener = (_: unknown, event: Update) => fn(event)
    ipcRenderer.on("pomelo:event", listener)
    return () => ipcRenderer.off("pomelo:event", listener)
  }
}
contextBridge.exposeInMainWorld("pomelo", bridge)
