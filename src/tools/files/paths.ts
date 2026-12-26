import { lstat, mkdir, realpath, stat } from "node:fs/promises"
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path"
import { authorize, type Policy } from "../shared"

// 按目录层级判断归属。用字符串前缀会把 /app-backup 误判为 /app 的子目录。
function contains(root: string, file: string) {
  const rel = relative(root, file)
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)
}

/**
 * 一条路径先经 locate 计算位置，再按需请求授权，最后由 inspect 检查磁盘上的每一级。
 * 保留用户给的根目录和真实根目录，兼容 macOS 上 /var 与 /private/var 指向同一位置的情况。
 */
export async function paths(root: string, policy: Policy) {
  const alias = resolve(root)
  const cwd = await realpath(alias)
  if (!(await stat(cwd)).isDirectory()) throw Error("Workspace must be a directory")

  function locate(name: string) {
    // 此时只处理路径字符串。外部路径获得许可后，才允许访问磁盘上的目标。
    if (name.split(sep).includes("..") || /[\x00-\x1f\x7f]/.test(name)) throw Error("Invalid path")
    const absolute = resolve(cwd, name)
    const target = contains(alias, absolute) ? resolve(cwd, relative(alias, absolute)) : absolute
    return { target, outside: !contains(cwd, target) }
  }

  /**
   * read 要求普通文件，list 要求目录，search 同时接受文件和目录。
   * preview 允许目标尚未创建，缺失时返回 undefined。create 只在写入获准后使用，
   * 此时才补建父目录，避免用户拒绝后磁盘上还留着空目录。
   */
  async function inspect(target: string, mode: "read" | "list" | "search" | "preview" | "create", created?: string[]) {
    let current = contains(cwd, target) ? cwd : parse(target).root
    if (current === target) {
      if (mode !== "list" && mode !== "search") throw Error("Expected a file, received a directory")
      return
    }
    const parts = relative(current, target).split(sep)
    for (const [index, part] of parts.entries()) {
      current = join(current, part)
      const directory = index < parts.length - 1 || mode === "list"
      let info = await lstat(current, { bigint: true }).catch(error => {
        if (error.code !== "ENOENT" || (mode !== "create" && mode !== "preview")) throw error
      })
      if (!info && directory && mode === "create") {
        await mkdir(current)
        created?.push(current)
        info = await lstat(current, { bigint: true })
      }
      if (!info) return
      // lstat 逐级检查，避免通过中间目录的软链接跳出预期范围。路径检查无法隔离并发替换。
      if (info.isSymbolicLink()) throw Error("Symlinks are disabled")
      if (!directory) {
        if (mode === "search" && info.isDirectory()) return
        if (!info.isFile() || info.nlink > 1n) throw Error("Expected a regular file with one link")
        return info
      }
      if (!info.isDirectory()) throw Error("Not a directory: " + current)
    }
  }

  async function access(name: string, action: "read" | "list" | "search", signal: AbortSignal) {
    const { target, outside } = locate(name)
    if (outside) await authorize(policy, { action, target }, signal)
    signal.throwIfAborted()
    const info = await inspect(target, action)
    return { target, info, outside }
  }
  return { cwd, policy, locate, inspect, access }
}

export type Paths = Awaited<ReturnType<typeof paths>>
