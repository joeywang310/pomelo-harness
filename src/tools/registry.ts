import type { Tool } from "../providers/model"
import { OutputStore } from "../runtime/output/store"

/**
 * 工具和它们持有的资源属于同一工作区，生命周期不能跨越权限切换。
 * clear 后同一份注册表仍可复用，因此清理回调必须可重复执行。
 */
export class ToolSet extends Map<string, Tool> {
  readonly outputs = new OutputStore()
  private cleanup: (() => void)[] = []

  onDispose(close: () => void) { this.cleanup.push(close) }
  dispose() {
    for (const close of this.cleanup) close()
    this.outputs.clear()
  }
}
