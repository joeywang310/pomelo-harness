import { rmdir, unlink } from "node:fs/promises"
import { relative, sep } from "node:path"
import { createTwoFilesPatch } from "diff"
import { z } from "zod"
import { authorize, tool } from "../shared"
import type { Paths } from "../files/paths"
import { load, maxSize, save, stale, version, type Info } from "../files/storage"
import { parsePatch, updateText, type PatchTarget } from "./parse"

interface Mutation {
  path: string
  target: string
  previous?: Info
  before?: string
  after?: string
  mode?: bigint
}

/** 预检阶段没有写入。移动拆成先创建目标、后删除源，禁止静默覆盖已有目标。 */
async function prepare(fs: Paths, seen: Map<string, string>, patch: string, signal: AbortSignal) {
  const mutations: Mutation[] = []
  const targets: PatchTarget[] = []
  const used = new Set<string>()
  let size = 0
  async function inspect(path: string, create: boolean) {
    signal.throwIfAborted()
    const { target, outside } = fs.locate(path)
    if (outside) throw Error("Patches are limited to the workspace")
    // macOS 常用的卷会把大小写或 Unicode 表示不同的名字视为同一文件。
    const key = target.normalize("NFC").toLowerCase()
    for (const other of used) {
      if (key === other || key.startsWith(other + sep) || other.startsWith(key + sep)) {
        throw Error("Duplicate or overlapping patch path: " + path)
      }
    }
    used.add(key)
    const previous = await fs.inspect(target, "preview")
    if (seen.has(target) && seen.get(target) !== version(previous)) throw Error(stale)
    if (create && previous) throw Error("Destination already exists: " + path)
    if (!create && !previous) throw Error("No such file: " + path)
    const before = previous ? await load(target, previous, signal) : undefined
    size += before?.length ?? 0
    if (size > maxSize) throw Error("Patch inputs exceed 8 Mi characters")
    return { target, path: relative(fs.cwd, target), before, previous }
  }

  for (const change of parsePatch(patch)) {
    const previousCount=mutations.length
    const file = await inspect(change.path, change.kind === "add")
    if (change.kind === "delete") mutations.push(file)
    else if (change.kind === "add") mutations.push({ ...file, after: change.text })
    else {
      const after = updateText(file.before!, change.hunks, file.path)
      if (change.move) {
        const dest = await inspect(change.move, true)
        mutations.push({ ...dest, after, mode: file.previous!.mode }, file)
      } else if (file.before !== after) mutations.push({ ...file, after })
    }
    if (mutations.length>previousCount) targets.push({kind:change.kind,path:change.path,
      move:change.kind==="update" ? change.move : undefined})
  }
  for (const { after } of mutations) {
    if (after !== undefined && (after.includes("\0") || Buffer.byteLength(after) > maxSize)) throw Error("Invalid patch output")
  }
  return {changes:mutations,targets}
}

function preview(changes: Mutation[]) {
  const patches = changes.map(({ path, before, after }) => {
    const diff = createTwoFilesPatch(before === undefined ? "/dev/null" : path, after === undefined ? "/dev/null" : path,
      before ?? "", after ?? "", "", "", { timeout: 500, maxEditLength: 10000, context: 3 })
    if (!diff) throw Error("Patch preview too large. Split into smaller changes.")
    return diff
  }).join("\n")
  if (patches.length > 1_000_000) throw Error("Patch preview exceeds 1M characters. Split the patch.")
  return patches
}

async function commit(fs: Paths, seen: Map<string, string>, changes: Mutation[], signal: AbortSignal) {
  // 全量复查审批期间的变化。提交时每个文件仍单独复查，不能把多次 rename 当成跨文件事务。
  for (const item of changes) {
    if (version(await fs.inspect(item.target, "preview")) !== version(item.previous)) throw Error(stale)
  }
  const created: string[] = []
  const undo: Mutation[] = []
  let uncertain: string | undefined
  try {
    for (const item of changes) {
      const { target, previous, before, after, mode } = item
      signal.throwIfAborted()
      if (after === undefined) {
        if (version(await fs.inspect(target, "read")) !== version(previous)) throw Error(stale)
        signal.throwIfAborted()
        await unlink(target)
        seen.delete(target)
        undo.push({ ...item, previous: undefined, after: before, mode: previous?.mode })
      } else {
        await save(fs, target, after, previous, signal, mode, created)
        uncertain = item.path
        const current = await fs.inspect(target, "read")
        // save 已经落盘。即使此刻取消，也先建立这一项的撤销记录，再响应取消。
        if (!current || await load(target, current, AbortSignal.timeout(10_000)) !== after) throw Error(stale)
        seen.set(target, version(current)!)
        undo.push({ ...item, previous: current, after: before, mode: previous?.mode })
        uncertain = undefined
      }
      signal.throwIfAborted()
    }
  } catch (error) {
    // 补偿时不复用已取消的信号。只撤销版本仍然匹配的文件，保留其他进程的后续编辑。
    const conflicts = uncertain ? [uncertain] : []
    const rollback = AbortSignal.timeout(10_000)
    for (const { target, path, previous, after, mode } of undo.reverse()) {
      try {
        if (version(await fs.inspect(target, "preview")) !== version(previous)) throw Error(stale)
        if (after === undefined) {
          await unlink(target)
          seen.delete(target)
        } else {
          await save(fs, target, after, previous, rollback, mode)
          seen.set(target, version(await fs.inspect(target, "read"))!)
        }
      } catch { conflicts.push(path) }
    }
    // rmdir 只接受空目录。人工放入的文件永远不能被递归删除。
    for (const path of created.reverse()) await rmdir(path).catch(() => {})
    throw Error(String(error) + (conflicts.length ? ". Check partial changes: " + conflicts.join(", ") : ". Changes rolled back."))
  }
}

export function patchTool(fs: Paths, seen: Map<string, string>) {
  return tool(
    "Apply a workspace patch. Lines: *** Begin Patch, *** Update File: path, optional *** Move to: path, @@ then exact lines prefixed by space/context, -/remove or +/add. Group non-overlapping @@ edits in source order under one path. Also *** Add File: path with + lines or *** Delete File: path. No trailing @@. Finish with *** End Patch. Read before editing.",
    z.strictObject({ patch: z.string().min(1).max(1_000_000) }),
    async ({ patch }, signal, _track, _read, context) => {
      const {changes,targets} = await prepare(fs, seen, patch, signal)
      if (!changes.length) {
        context?.appliedPatch?.([])
        return "No changes"
      }
      if (!fs.policy.write) await authorize(fs.policy, {
        action: "write", target: changes.map(c => c.path).join(" · "), diff: preview(changes), batch: true
      }, signal)
      const confirm = fs.policy.journal?.(changes)
      await commit(fs, seen, changes, signal)
      confirm?.(seen)
      context?.appliedPatch?.(targets)
      const summary = changes.map(c => (c.after === undefined ? "Deleted " : c.previous ? "Updated " : "Created ") + c.path)
      return summary.join("\n")
    })
}
