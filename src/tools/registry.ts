import type { Tool } from "../providers/model"
import { OutputStore } from "../runtime/output/store"

/**
 * 工具和它们持有的资源属于同一工作区，生命周期不能跨越权限切换。
 * clear 后同一份注册表仍可复用，因此清理回调必须可重复执行。
 */
export class ToolSet extends Map<string, Tool> {
  outsideWorkspace?: (path:string)=>boolean
  buildSnapshot?: (signal:AbortSignal)=>Promise<string>
  staleChecks?: (ids:string[],signal:AbortSignal)=>Promise<string[]>
  skillMentions?: (prompt:string) => string[]
  javaOutline?: (file:string,text:string,after:number,budget:number)=>Promise<string>
  readonly outputs = new OutputStore()
  private cleanup: (() => void)[] = []

  private extensions?:ToolSet

  // 扩展有独立的清理范围。CC Switch 改变配置时，保留文件版本和仍在运行的项目进程。
  replaceExtensions(next?:ToolSet) {
    if (this.extensions) {
      this.extensions.dispose()
      for (const name of this.extensions.keys()) this.delete(name)
    }
    this.extensions = next
    this.skillMentions = next?.skillMentions
    if (next) for (const [name,tool] of next) this.set(name,tool)
  }

  onDispose(close: () => void) { this.cleanup.push(close) }
  dispose() {
    this.extensions?.dispose()
    for (const close of this.cleanup) close()
    this.outputs.clear()
  }
}
