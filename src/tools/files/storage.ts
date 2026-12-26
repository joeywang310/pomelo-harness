import { randomUUID } from "node:crypto"
import { link, open, readFile, rename, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { Paths } from "./paths"

export const maxSize = 8 * 1024 * 1024
export const stale = "File changed since last read or approval. Read it again before editing."
export type Info = NonNullable<Awaited<ReturnType<Paths["inspect"]>>>
// 文件可能原地修改，也可能被编辑器用同名新文件替换。一起比较文件身份、大小和时间。
export function version(info?: Info) {
  return info && [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":")
}

export async function load(file: string, info: Info, signal: AbortSignal) {
  if (info.size > BigInt(maxSize)) throw Error("File exceeds 8 MiB. Narrow the task or use an approved shell command.")
  const bytes = await readFile(file, { signal })
  if (bytes.includes(0)) throw Error("Binary file: expected UTF-8 text")
  // 遇到无效 UTF-8 直接报错，保留文件开头的 BOM，避免局部修改时顺带改变文件编码。
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
}

/**
 * 先检查用户预览期间文件有没有变化，再把完整内容写进同目录临时文件。
 * 提交前复查一次版本，缩短并发修改的时间窗口。这里没有跨进程文件锁。
 */
export async function save(fs: Paths, target: string, text: string, previous: Info | undefined, signal: AbortSignal, mode = previous?.mode, created?: string[]) {
  signal.throwIfAborted()
  const latest = await fs.inspect(target, "create", created)
  if (version(latest) !== version(previous)) throw Error(stale)
  const temp = join(dirname(target), ".pomelo-" + randomUUID())
  const handle = await open(temp, "wx", mode !== undefined ? 0o600 : 0o666)
  try {
    try {
      await handle.writeFile(text, { signal })
      if (mode !== undefined) await handle.chmod(Number(mode & 0o777n))
    } finally { await handle.close() }
    if (version(await fs.inspect(target, "preview")) !== version(previous)) throw Error(stale)
    signal.throwIfAborted()
    // 更新已有文件时整体替换。新建时用 link，若别人抢先创建了同名文件则失败，保留对方的内容。
    if (previous) await rename(temp, target)
    else await link(temp, target)
  } finally {
    await unlink(temp).catch(error => { if (error.code !== "ENOENT") throw error })
  }
}
