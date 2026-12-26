import { createHash, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { lstat, mkdir, realpath } from "node:fs/promises"
import { basename, join, relative, sep } from "node:path"
import { environment } from "../../src/tools/command/child"
import { paths } from "../../src/tools/files/paths"

export type Origin = { base:string; branch:string; dirty:boolean }
export type Isolation = { parent:string; base:string; target:string; branch:string }
export type Preview = { patch:string; files:string[]; revision:string; conflict?:string }

const maxBytes = 2*1024*1024
// 补丁只能取自已登记的 Git 工作区。stdout 与 stderr 分开，不能让警告混入补丁。
function git(cwd:string,args:string[],input?:string,allowDiff=false) {
  return new Promise<string>((resolve,reject)=>{
    const child = execFile("git",["--no-pager","-c","core.hooksPath=/dev/null","-c","core.fsmonitor=false",
      "-c","color.ui=false",...args],{cwd,env:environment(),timeout:60000,maxBuffer:maxBytes,encoding:"buffer"},
    (error,out,err)=>{
      if (error && !(allowDiff && error.code===1))
        return reject(Error(error.code==="ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "差异超过 2 MiB，请分批处理" :
          "Git 操作失败。" + err.toString().slice(0,400)))
      try { resolve(new TextDecoder("utf-8",{fatal:true}).decode(out)) }
      catch { reject(Error("工作区包含非 UTF-8 路径或内容，请使用 Git 手动处理。")) }
    })
    child.stdin?.on("error",()=>{}).end(input)
  })
}

async function head(root:string) {
  if (await realpath(root)!==root || (await git(root,["rev-parse","--show-toplevel"])).trimEnd()!==root)
    throw Error("请打开 Git 仓库的根目录")
  const base = (await git(root,["rev-parse","--verify","HEAD^{commit}"])).trim()
  const branch = (await git(root,["rev-parse","--abbrev-ref","HEAD"])).trim()
  return {base,branch}
}

export async function origin(root:string):Promise<Origin> {
  const current = await head(root).catch(()=>{throw Error("隔离任务需要打开已有提交的 Git 仓库根目录。当前会话仍可使用，多任务将共享文件。")})
  const dirty = !!(await git(root,["status","--porcelain","--untracked-files=normal"]))
  return {...current,dirty}
}

export async function isolate(home:string,parent:string,expected:Pick<Origin,"base"|"branch">) {
  const current = await origin(parent)
  if (current.base!==expected.base || current.branch!==expected.branch) throw Error("项目版本已变化，请重新确认")
  const name = "pomelo-"+randomUUID().slice(0,12)
  const dir = join(home,"worktrees",name)
  const root = join(dir,basename(parent))
  const branch = "codex/"+name
  if (!relative(parent,root).startsWith(".."+sep)) throw Error("隔离目录不能位于原项目内")
  await mkdir(dir,{recursive:true,mode:0o700})
  if (await realpath(dir)!==dir) throw Error("隔离目录不能使用软链接")
  await git(parent,["worktree","add","-q","-b",branch,"--",root,current.base])
  const isolation:Isolation = {parent,base:current.base,target:current.branch,branch}
  return {root,isolation}
}

const fixed = ["--no-ext-diff","--no-textconv","--no-renames","--binary","--full-index","--src-prefix=a/","--dst-prefix=b/"]
const lines = (value:string)=>value.split("\0").filter(Boolean)
const key = (file:string)=>file.normalize("NFC").toLowerCase()

// 把隔离分支相对于起点的已提交、暂存及未暂存结果合成一次工作区补丁。两边的暂存区都不写。
export async function preview(root:string,source:Isolation):Promise<Preview> {
  const {parent,base,target,branch} = source
  const from = await head(root), to = await head(parent)
  if (from.branch!==branch || to.branch!==target) throw Error("分支已切换，请恢复创建时的分支再合入。")
  for (const cwd of [root,parent]) {
    await git(cwd,["merge-base","--is-ancestor",base,"HEAD"])
    if (await git(cwd,["ls-files","-u"])) throw Error("存在未解决的 Git 冲突，请先处理。")
  }
  const tracked = lines(await git(root,["diff","--no-renames","--name-only","-z",base,"--"]))
  const extra = lines(await git(root,["ls-files","--others","--exclude-standard","-z"]))
  const files = [...tracked,...extra]
  if (files.length>200 || extra.length>50) throw Error("变更文件过多，请分批审阅")
  if (new Set(files.map(key)).size!==files.length) throw Error("存在重名、暂存删除后重建或大小写冲突，请手动核对")
  const affected = new Set(lines(await git(parent,["diff","--no-renames","--name-only","-z",base,"--"]))
    .concat(lines(await git(parent,["diff","--cached","--name-only","-z",base,"--"]))).map(key))
  const fs = await paths(root,{})
  const dest = await paths(parent,{})
  let conflict = ""
  for (const file of files) {
    const here = fs.locate(file), there = dest.locate(file)
    if (here.outside || there.outside || file.split("/").some(p=>key(p)===".git")) throw Error("不支持此变更路径")
    await fs.inspect(here.target,"preview")
    await dest.inspect(there.target,"preview")
    if (affected.has(key(file))) conflict ||= "原项目同一路径已有变更，请手动处理冲突。" + file
  }
  let patch = await git(root,["diff",...fixed,base,"--"])
  for (const file of extra) {
    if ((await lstat(join(root,file))).size>maxBytes) throw Error("新增文件过大，请手动合入")
    patch += await git(root,["diff","--no-index",...fixed,"--","/dev/null",file],undefined,true)
    if (Buffer.byteLength(patch)>maxBytes) throw Error("合入补丁超过 2 MiB")
  }
  if (/^(?:(?:new file|deleted file|old|new) mode (?:120000|160000)|GIT binary patch)/m.test(patch))
    throw Error("二进制文件、软链接和子模块需要手动合入")
  if (!conflict && patch) {
    try { await git(parent,["apply","--check","--whitespace=nowarn","-"],patch) }
    catch (e) { conflict = "合入检查发现冲突。" + String(e) }
  }
  const revision = createHash("sha256").update(JSON.stringify([from,to,patch])).digest("hex")
  return {patch,files,revision,conflict:conflict || undefined}
}

export async function integrate(root:string,source:Isolation,revision:string) {
  const next = await preview(root,source)
  if (next.conflict) throw Error(next.conflict)
  if (!next.patch || next.revision!==revision) throw Error("合入内容已变化，请重新审阅")
  await git(source.parent,["apply","--whitespace=nowarn","-"],next.patch)
}
