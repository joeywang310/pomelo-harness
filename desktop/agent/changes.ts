import type { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { environment } from "../../src/tools/command/child"
import { execFileSync } from "node:child_process"
import { realpathSync, statSync } from "node:fs"
import { unlink } from "node:fs/promises"
import { relative, sep } from "node:path"
import { createTwoFilesPatch } from "diff"
import type { Thread } from "../protocol"
import type { FileChange } from "../../src/tools/shared"
import { paths } from "../../src/tools/files/paths"
import { load, save, version } from "../../src/tools/files/storage"

type Scope = Pick<Thread,"id"|"root">
type Snapshot = {
  path:string; revision:string; original:string|null; result:string|null; mode:number|null
  stamp:string|null; workspace:string; state:"pending"|"saved"|"conflict"|"undone"
}
export type Change = {
  path:string; revision:string; operation:string; state:string; undoable:boolean
  diff?:string; reverse?:string; current?:string
}

// 目录被替换、切换 Git 分支或提交后都停止自动恢复。非 Git 项目使用目录身份。
function identity(root:string) {
  if (realpathSync(root) !== root) throw Error("工作区位置已变化")
  const info = statSync(root,{bigint:true})
  let head = ""
  try {
    head = execFileSync("git",["rev-parse","--show-toplevel","HEAD","--abbrev-ref","HEAD"],
      {cwd:root,env:environment(),encoding:"utf8",timeout:3000,stdio:["ignore","pipe","ignore"]})
  } catch { /* 未初始化的仓库或非 Git 目录 */ }
  return [info.dev,info.ino,head].join(":")
}

function patch(file:string, before:string|null, after:string|null) {
  const diff = createTwoFilesPatch(before === null ? "/dev/null":file,after === null ? "/dev/null":file,
    before ?? "",after ?? "","","",{context:3,timeout:350,maxEditLength:8000})
  return diff && diff.length <= 500000 ? diff : undefined
}

export class Changes {
  constructor(private db:DatabaseSync, private capacity = 128*1024*1024) {
    db.exec(`CREATE TABLE IF NOT EXISTS task_files (
      chat TEXT NOT NULL, turn TEXT NOT NULL, path TEXT NOT NULL, revision TEXT NOT NULL,
      original TEXT, result TEXT, mode INTEGER, stamp TEXT, workspace TEXT NOT NULL,
      state TEXT NOT NULL, touched INTEGER NOT NULL, bytes INTEGER NOT NULL,
      PRIMARY KEY(chat,turn,path))`)
    this.expire()
  }

  private expire() {
    this.db.prepare("DELETE FROM task_files WHERE touched < ?").run(Date.now()-30*86400000)
  }

  clear(chat:string, turn?:string) {
    if (turn) this.db.prepare("DELETE FROM task_files WHERE chat=? AND turn=?").run(chat,turn)
    else this.db.prepare("DELETE FROM task_files WHERE chat=?").run(chat)
  }

  // 同一任务多次写入只更新终点。中间插入手改、其他任务或写入未确认时保留冲突标志。
  begin(chat:Scope, turn:string, changes:FileChange[]) {
    const workspace = identity(chat.root)
    const batch = randomUUID()
    this.expire()
    this.db.exec("BEGIN IMMEDIATE")
    try {
      for (const change of changes) {
        const path = relative(chat.root,change.target)
        if (!path || path.split(sep).includes("..")) throw Error("无效的快照路径")
        const old = this.db.prepare("SELECT * FROM task_files WHERE chat=? AND turn=? AND path=?")
          .get(chat.id,turn,path) as Snapshot | undefined
        const original = old ? old.original : change.before ?? null
        const mode = old ? old.mode : change.previous ? Number(change.previous.mode & 0o777n) : null
        const conflict = old && (old.state !== "saved" || old.workspace !== workspace ||
          old.stamp !== (version(change.previous) ?? null) || old.result !== (change.before ?? null))
        this.db.prepare("INSERT OR REPLACE INTO task_files VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
          .run(chat.id,turn,path,batch,original,change.after ?? null,mode,null,workspace,conflict ? "conflict":"pending",
            Date.now(),Buffer.byteLength(original ?? "")+Buffer.byteLength(change.after ?? "")+Buffer.byteLength(path)+256)
      }
      const total = this.db.prepare("SELECT SUM(bytes) AS size FROM task_files").get()
      if (Number(total?.size)>this.capacity) throw Error("文件快照空间已满，请从历史任务中清理快照后重试。")
      this.db.exec("COMMIT")
    } catch (error) { this.db.exec("ROLLBACK"); throw error }
    return (versions:Map<string,string>) => {
      const confirm = this.db.prepare("UPDATE task_files SET stamp=?,state='saved' WHERE revision=? AND path=? AND state='pending'")
      for (const {target} of changes) confirm.run(versions.get(target) ?? null,batch,relative(chat.root,target))
    }
  }

  private async inspect(chat:Scope, row:Snapshot, workspace:string) {
    const fs = await paths(chat.root,{})
    const {target,outside} = fs.locate(row.path)
    if (outside || workspace !== row.workspace || fs.cwd !== chat.root || row.path.split(sep).some(p=>p.toLowerCase()===".git"))
      throw Error("路径或工作区发生变化")
    const info = await fs.inspect(target,"preview")
    const text = info ? await load(target,info,AbortSignal.timeout(8000)) : null
    return {fs,target,info,text, matches:(version(info) ?? null) === row.stamp && text === row.result}
  }

  async list(chat:Scope,turn:string,file?:string) {
    this.expire()
    // 不把 128 MiB 的全文同时载入进程，逐项读取并按需生成单个文件的差异。
    const rows = this.db.prepare("SELECT path FROM task_files WHERE chat=? AND turn=? ORDER BY path").all(chat.id,turn)
    const lookup = this.db.prepare("SELECT * FROM task_files WHERE chat=? AND turn=? AND path=?")
    const files:Change[] = []
    let workspace = ""
    if (rows.length) {
      try { workspace = identity(chat.root) } catch { /* 目录移走仍能审阅原始快照。 */ }
    }
    for (const value of rows) {
      if (file && value.path !== file) continue
      const row = lookup.get(chat.id,turn,String(value.path)) as Snapshot | undefined
      if (!row) continue
      const item:Change = {path:row.path,revision:row.revision,undoable:false,
        operation:row.original===row.result ? "无净改动" : row.original===null ? "新建" : row.result===null ? "删除":"修改",
        state:({pending:"落盘结果未知",conflict:"写入期间发生冲突",undone:"已撤销",saved:"与写入版本一致"})[row.state]}
      files.push(item)
      if (file) {
        item.diff = patch(row.path,row.original,row.result)
        item.reverse = patch(row.path,row.result,row.original)
      }
      try {
        const current = await this.inspect(chat,row,workspace)
        if (row.state==="saved" && !current.matches) item.state = "冲突，磁盘版本已变化"
        if (file && row.result!==current.text) item.current = patch(row.path,row.result,current.text) ?? "当前差异过大，请手动核对"
        item.undoable = row.state==="saved" && current.matches && row.original!==row.result && (!file || !!item.reverse)
      } catch { item.state = "无法核对路径、文件或分支" }
    }
    return files
  }

  async undo(chat:Thread,turn:string,file:string,revision:string) {
    if (chat.status!=="idle" || chat.mode==="read") throw Error("请先结束任务并切换到可写模式")
    const row = this.db.prepare("SELECT * FROM task_files WHERE chat=? AND turn=? AND path=? AND revision=?")
      .get(chat.id,turn,file,revision) as Snapshot | undefined
    if (!row || row.state!=="saved" || row.original===row.result || !patch(file,row.result,row.original))
      throw Error("该快照无法安全撤销")
    const {fs,target,info,matches} = await this.inspect(chat,row,identity(chat.root))
    if (!matches || identity(chat.root)!==row.workspace) throw Error("检测到文件或分支冲突，已保留磁盘版本")
    const lock = this.db.prepare("UPDATE task_files SET state='pending' WHERE revision=? AND path=? AND state='saved'")
    if (!lock.run(revision,file).changes) throw Error("快照已失效")
    if (row.original===null) {
      if (version(await fs.inspect(target,"read"))!==row.stamp) throw Error("检测到文件冲突")
      await unlink(target)
    } else await save(fs,target,row.original,info,AbortSignal.timeout(10000),BigInt(row.mode!))
    this.db.prepare("UPDATE task_files SET state='undone' WHERE revision=? AND path=?").run(revision,file)
  }
}
