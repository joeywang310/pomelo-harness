interface Hunk {
  before: string[]
  after: string[]
  anchor?: string
  atEnd: boolean
}

export type Change =
  | { kind: "add"; path: string; text: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; move?: string; hunks: Hunk[] }

// 不把原文和补丁正文留在验收状态里。移动需要同时区分源文件和目标位置。
export type PatchTarget = { kind: Change["kind"]; path: string; move?: string }
const headerPattern = /^\*\*\* (Add|Delete|Update) File: (.+)$/
const movePrefix = "*** Move to: "

// 语法错误时仍要追踪整个请求，包含错误块之后的文件。仅用于标记未解决的操作。
export function requestedTargets(patch: unknown): PatchTarget[] {
  if (typeof patch !== "string" || patch.length>1_000_000) return []
  const lines=patch.split(/\r?\n/)
  const targets:PatchTarget[]=[]
  for (let i=0;i<lines.length;i++) {
    const match=headerPattern.exec(lines[i])
    if (!match) continue
    if (targets.length>=32) return []
    const kind=match[1]==="Update" ? "update" : match[1]==="Add" ? "add" : "delete"
    const move=kind==="update" && lines[i+1]?.startsWith(movePrefix) ? lines[i+1].slice(movePrefix.length) : undefined
    targets.push({kind,path:match[2],move})
  }
  return targets
}

/**
 * 补丁是一串文件操作。先解析整段，再允许读取磁盘。
 * 每个变更块用一列前缀区分上下文、删除和新增，禁止忽略格式错误的行。
 */
export function parsePatch(patch: string) {
  const lines = patch.replaceAll("\r\n", "\n").trimEnd().split("\n")
  if (lines.shift() !== "*** Begin Patch" || lines.pop() !== "*** End Patch") {
    throw Error("Expected *** Begin Patch and *** End Patch")
  }
  const changes: Change[] = []
  const updates=new Map<string,Hunk[]>()
  let headers=0
  let i = 0
  while (i < lines.length) {
    if (++headers>32) throw Error("Patch exceeds 32 files")
    const header = headerPattern.exec(lines[i++])
    if (!header || !header[2].trim()) throw Error("Invalid file header at line " + (i + 1))
    const [, kind, path] = header
    if (kind === "Add") {
      const body: string[] = []
      while (lines[i]?.startsWith("+")) body.push(lines[i++].slice(1))
      changes.push({ kind: "add", path, text: body.length ? body.join("\n") + "\n" : "" })
    } else if (kind === "Delete") {
      changes.push({ kind: "delete", path })
    } else {
      let move: string | undefined
      if (lines[i]?.startsWith(movePrefix)) {
        move = lines[i++].slice(movePrefix.length)
        if (!move.trim()) throw Error("Missing destination")
      }
      const hunks: Hunk[] = []
      while (lines[i]?.startsWith("@@")) {
        const anchor = lines[i++].slice(2).trim()
        const hunk: Hunk = { before: [], after: [], anchor, atEnd: false }
        let changed = false
        while (i < lines.length && /^[ +\-]/.test(lines[i])) {
          const line = lines[i++]
          if (line[0] !== "+") hunk.before.push(line.slice(1))
          if (line[0] !== "-") hunk.after.push(line.slice(1))
          if (line[0] !== " ") changed = true
        }
        // 模型可能用单独的上下文块定位后一个修改块。沿用 updateText 的唯一匹配
        // 和顺序校验，不丢弃定位条件，也不接受只有定位、没有修改的补丁。
        if (!changed && !(hunk.before.length && lines[i]?.startsWith("@@"))) {
          throw Error("Empty update hunk: " + path + " at patch line " + (i+1) +
            ". No files changed. Each @@ needs a + or - line. Remove trailing @@ or include edits after the context.")
        }
        if (lines[i] === "*** End of File") {
          hunk.atEnd = true
          i++
        }
        hunks.push(hunk)
      }
      if (!move && !hunks.length) throw Error("Missing @@ update: " + path)
      // 同一路径的纯更新可以分成多个文件头。按原顺序在同一份原文上校验所有块，
      // 只生成一个预览和一次写入。别名、移动、增删仍交给路径冲突检查拒绝。
      const previous=!move && updates.get(path)
      if (previous) {
        for (const hunk of hunks) previous.push(hunk)
      } else {
        if (!move) updates.set(path,hunks)
        changes.push({ kind: "update", path, move, hunks })
      }
    }
  }
  if (!changes.length) throw Error("Empty patch")
  return changes
}

// 按原文件的行定位，每个块必须唯一匹配且不与上一个块重叠。
// 使用整行分隔符做字符串搜索，避免在大量重复行的文件上逐行回溯匹配。
export function updateText(text: string, hunks: Hunk[], path?:string) {
  if (!hunks.length) return text
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : ""
  const source = text.slice(bom.length)
  const eol = source.includes("\r\n") ? "\r\n" : "\n"
  if (eol === "\r\n" && source.replaceAll(eol, "").includes("\n")) throw Error("Mixed newlines. Use edit_file.")
  const newline = source.endsWith("\n")
  const body = source.replaceAll(eol, "\n")
  const input = "\n" + body + (!newline && body ? "\n" : "")
  const output: string[] = []
  let cursor = 0
  for (const [index,{ before, after, anchor, atEnd }] of hunks.entries()) {
    // 仅在拒绝补丁后提示一条原文定位线索，不放宽唯一匹配，也不回显文件正文。
    function mismatch(reason:string) {
      const sample=before.reduce((longest,line)=>line.length>longest.length ? line : longest,"")
      const needle="\n"+sample+"\n"
      const offset=sample.trim().length>=8 ? input.indexOf(needle) : -1
      let location=""
      if (offset>=0 && input.indexOf(needle,offset+1)<0) {
        let line=1
        for (let i=0;i<offset;i++) if (input[i]==="\n") line++
        location=" A context line occurs at source line "+line+"."
      }
      return Error(reason+" in hunk "+(index+1)+(path?" of "+path:"")+". No files changed."+location+
        " Re-read the affected block and match exact lines in source order.")
    }
    let from = cursor
    if (anchor) {
      const found = input.indexOf("\n" + anchor + "\n", cursor)
      if (found < 0) throw mismatch("Hunk anchor not found")
      from = found + anchor.length + 1
    }
    const pattern = before.length ? "\n" + before.join("\n") + "\n" : "\n"
    const at = atEnd ? input.length - pattern.length : input.indexOf(pattern, from)
    if (at < from || !input.startsWith(pattern, at)) throw mismatch("Patch context not found")
    if (!atEnd && input.indexOf(pattern, at + 1) >= 0) throw mismatch("Ambiguous patch. Include more context")
    output.push(input.slice(cursor, at))
    if (after.length) output.push("\n" + after.join("\n"))
    cursor = at + pattern.length - 1
  }
  output.push(input.slice(cursor, -1))
  const result = output.join("")
  return bom + (result.slice(1) + (result && (newline || !source) ? "\n" : "")).replaceAll("\n", eol)
}
