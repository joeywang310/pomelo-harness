import { afterEach, beforeEach, expect, test } from "bun:test"
import { DatabaseSync } from "node:sqlite"
import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync } from "node:fs"
import { chmod, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Changes } from "../../desktop/agent/changes"
import { isolate, origin, preview, integrate } from "../../desktop/agent/isolation"
import { resumeDraft, taskReport } from "../../desktop/agent/recovery"
import { previousTurns } from "../../desktop/agent/history"
import { probeTools } from "../../desktop/settings/probe"
import { workspace } from "../../src/tools"
import type { Thread } from "../../desktop/protocol"

let home:string,root:string,db:DatabaseSync,store:Changes,chat:Thread
const git = (cwd:string,...args:string[])=>execFileSync("git",["-c","core.hooksPath=/dev/null",...args],{cwd,encoding:"utf8"})
const read = (file:string,cwd=root)=>readFile(join(cwd,file),"utf8")
const put = (file:string,text:string,cwd=root)=>writeFile(join(cwd,file),text)
const tools = ()=>workspace(root,{write:true,journal:batch=>store.begin(chat,"one",batch)})
const signal = ()=>AbortSignal.timeout(10000)
beforeEach(async()=>{
  home = realpathSync(mkdtempSync(join(tmpdir(),"pomelo-delivery-")))
  root = join(home,"example")
  await mkdir(root)
  db = new DatabaseSync(join(home,"test.sqlite"))
  store = new Changes(db)
  chat = {id:"id",root,status:"idle",mode:"ask",plan:"",title:"",entries:[],step:0,model:"",updated:0}
  git(root,"init","-q","--template=")
  await put("A","original\n")
  await put("B","initial\n")
  git(root,"add",".")
  git(root,"-c","user.name=Tester","-c","user.email=test@example.org","commit","-qm","base","--no-gpg-sign")
})
afterEach(async()=>{ db.close(); await rm(home,{recursive:true,force:true}) })

test("保留原有暂存与手改，连续写入后重启，拒绝覆盖冲突文件和跨会话快照",async()=>{
  await put("A","staged")
  git(root,"add","A")
  await put("A","user")
  const set = await tools()
  const edit = (path:string,content:string)=>set.get("write_file")!.run({path,content},signal())
  await edit("A","step1")
  await edit("A","step2")
  await edit("B","step2")
  db.close()
  db = new DatabaseSync(join(home,"test.sqlite"))
  store = new Changes(db)
  const [a,b] = await store.list(chat,"one")
  expect((await store.list(chat,"one","A"))[0].reverse).toContain("+user")
  await expect(store.undo({...chat,id:"other"},"one","A",a.revision)).rejects.toThrow()
  await expect(store.undo({...chat,mode:"read"},"one","A",a.revision)).rejects.toThrow()
  await put("B","manual")
  await expect(store.undo(chat,"one","B",b.revision)).rejects.toThrow("冲突")
  await store.undo(chat,"one","A",a.revision)
  expect(await read("A")).toBe("user")
  expect(git(root,"show",":A")).toBe("staged")
  expect(await read("B")).toBe("manual")
  expect((await store.list(chat,"one"))[0].state).toBe("已撤销")
  await expect(store.undo(chat,"one","A",a.revision)).rejects.toThrow()
  store.clear(chat.id,"one")
  expect(await store.list(chat,"one")).toEqual([])
})

test("补丁增删移动和原始权限，撤销不删除用户文件",async()=>{
  await chmod(join(root,"A"),0o755)
  const set = await tools()
  await set.get("apply_patch")!.run({patch:`*** Begin Patch
*** Update File: A
*** Move to: lib/new
@@
-original
+edited
*** Delete File: B
*** Add File: lib/extra
+extra
*** End Patch`},signal())
  await put("lib/user","mine")
  const files = await store.list(chat,"one")
  expect(files).toHaveLength(4)
  for (const f of files) await store.undo(chat,"one",f.path,f.revision)
  expect(await read("A")).toBe("original\n")
  expect((await stat(join(root,"A"))).mode & 0o777).toBe(0o755)
  expect(await read("B")).toBe("initial\n")
  expect(await read("lib/user")).toBe("mine")
  await expect(read("lib/new")).rejects.toThrow()
})

test("外部插入编辑、软链接替换、未确认落盘、超限与过期都不会盲目恢复",async()=>{
  const edit = async(path:string,content:string)=>(await tools()).get("write_file")!.run({path,content},signal())
  await edit("A","one")
  await put("A","someone")
  await edit("A","two")
  expect((await store.list(chat,"one"))[0].undoable).toBe(false)
  await edit("B","two")
  await rm(join(root,"B"))
  await symlink(join(root,"A"),join(root,"B"))
  expect((await store.list(chat,"one","B"))[0].undoable).toBe(false)
  store.begin(chat,"unfinished",[{target:join(root,"C"),after:"pending"}])
  expect((await store.list(chat,"unfinished"))[0].state).toContain("未知")
  store = new Changes(db,500)
  await expect(edit("D","D")).rejects.toThrow("空间")
  await expect(read("D")).rejects.toThrow()
  db.exec("UPDATE task_files SET touched=1")
  expect(await store.list(chat,"one")).toEqual([])
})

test("两个隔离任务改同一文件，合入一个后拦截第二个，保留原项目脏文件及暂存区",async()=>{
  await put("B","staged")
  git(root,"add","B")
  await put("B","mine")
  const start = await origin(root)
  expect(start.dirty).toBe(true)
  const a = await isolate(home,root,start)
  const b = await isolate(home,root,start)
  expect(await read("B",a.root)).toBe("initial\n")
  await put("A","branch-a",a.root)
  await put("A","branch-b",b.root)
  await put("新 文件","hello",a.root)
  const diff = await preview(a.root,a.isolation)
  expect(diff.conflict).toBeUndefined()
  expect(diff.files).toContain("新 文件")
  await put("A","branch-a2",a.root)
  await expect(integrate(a.root,a.isolation,diff.revision)).rejects.toThrow("变化")
  await integrate(a.root,a.isolation,(await preview(a.root,a.isolation)).revision)
  expect(await read("A")).toBe("branch-a2")
  expect(await read("新 文件")).toBe("hello")
  expect(await read("A",b.root)).toBe("branch-b")
  expect(await read("B")).toBe("mine")
  expect(git(root,"show",":B")).toBe("staged")
  const other = await preview(b.root,b.isolation)
  expect(other.conflict).toContain("冲突")
  await expect(integrate(b.root,b.isolation,other.revision)).rejects.toThrow()
})

test("合入预览拒绝覆盖未跟踪文件、已切换分支和无仓库目录",async()=>{
  await expect(origin(home)).rejects.toThrow()
  const a = await isolate(home,root,await origin(root))
  await put("new","mine")
  await put("new","theirs",a.root)
  expect((await preview(a.root,a.isolation)).conflict).toBeTruthy()
  git(a.root,"checkout","-qb","different")
  await expect(preview(a.root,a.isolation)).rejects.toThrow("切换")
  expect(await read("new")).toBe("mine")
})

test("上下文排除对整轮插话生效，续办只生成历史核对材料",()=>{
  chat.entries = [{type:"user",text:"skip",turnId:"a",excluded:true},{type:"user",text:"extra"},
    {type:"assistant",text:"exclude"},{type:"user",text:"keep",turnId:"b"},{type:"assistant",text:"done"},
    {type:"user",text:"fix",turnId:"c"},{type:"tool",name:"shell",label:"command",state:"error",output:"任务中断，操作结果未知"}]
  expect(previousTurns(chat.entries)).toHaveLength(1)
  const draft = resumeDraft({...taskReport(chat,"c"),files:[]})
  expect(draft).toContain("结果未知")
  expect(draft).not.toContain("skip")
  expect(()=>resumeDraft({...taskReport(chat,"b"),files:[]})).toThrow()
})

test("模型工具探测区分只回文本、错误参数、回执失败和完整往返",async()=>{
  const invoke = (arg:string,echo:boolean)=>probeTools(map=>async messages=>{
    expect([...map.keys()]).toEqual(["probe"])
    const last = messages.at(-1)!
    if (last.role==="tool" || !arg) return {role:"assistant",content:echo ? last.content : "OK"}
    return {role:"assistant",content:null,tool_calls:[{type:"function",id:"1",function:{name:"probe",arguments:arg}}]}
  },signal(),false)
  await expect(invoke("",false)).rejects.toThrow("只返回文本")
  await expect(invoke("{}",false)).rejects.toThrow("参数")
  const args = JSON.stringify({value:"pomelo"})
  await expect(invoke(args,false)).rejects.toThrow("回执")
  await invoke(args,true)
})
