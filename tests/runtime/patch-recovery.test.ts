import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { workspace } from "../../src"
import { Completion } from "../../src/runtime/completion"
import { EvidenceLog, wroteFiles } from "../../src/runtime/evidence"
import { schedule, type Outcome } from "../../src/runtime/scheduler"

const update=(path:string,to="new")=>"*** Update File: "+path+"\n@@\n-old\n+"+to
const wrap=(...lines:string[])=>["*** Begin Patch",...lines,"*** End Patch"].join("\n")

async function fixture() {
  const root=await mkdtemp(join(tmpdir(),"pomelo-retry-"))
  const tools=await workspace(root,{write:true})
  const state=new Completion()
  const run=async(...body:string[])=>{
    const [r]=await schedule([{id:"edit",type:"function",function:{name:"apply_patch",
      arguments:JSON.stringify({patch:wrap(...body)})}}],tools,AbortSignal.timeout(3000))
    state.observe(r)
    return r
  }
  return {state,run,root,close:async()=>{tools.dispose();await rm(root,{recursive:true,force:true})}}
}

test("失败的四文件补丁可由包含六个文件的重试或多次写入解决",async()=>{
  for (const split of [true,false]) {
    const f=await fixture()
    try {
      const files=["api","service","manager","repo"]
      for (const name of files) await writeFile(join(f.root,name),"old\n")
      const bad=files.map(name=>update(name)+(name==="manager" ? "\n@@" : ""))
      const result=await f.run(...bad)
      expect(result.ok).toBeFalse()
      expect(result.appliedPatch).toBeUndefined()
      expect(f.state.inspect()).toContain("repo")
      expect(await readFile(join(f.root,"api"),"utf8")).toBe("old\n")
      const others=["*** Add File: more\n+new","*** Add File: other\n+new"]
      if (split) {
        const r=await f.run(update("api"),update("manager"),...others)
        expect(r.appliedPatch?.map(c=>c.path)).toEqual(["api","manager","more","other"])
        expect(f.state.inspect()).not.toContain("manager")
        expect(f.state.inspect()).toContain("service")
        expect(f.state.inspect()).toContain("repo")
        expect((await f.run(update("repo"),update("service"))).ok).toBeTrue()
      } else expect((await f.run(...files.map(p=>update(p)),...others)).ok).toBeTrue()
      expect(f.state.inspect()).toBeUndefined()
      for (const name of files) expect(await readFile(join(f.root,name),"utf8")).toBe("new\n")
    } finally {await f.close()}
  }
})

test("未改动的文件、名称相近的文件和工具正文均不能冲销失败或制造写入证据",async()=>{
  const f=await fixture()
  try {
    await writeFile(join(f.root,"a"),"old\n")
    const bad=await f.run(update("a")+"\n@@")
    f.state.observe({...bad,ok:true,output:"Updated a"})
    expect(f.state.inspect()).toContain("patch update")
    const same=await f.run(update("a","old"))
    expect(same.appliedPatch).toEqual([])
    expect(wroteFiles(same)).toBeFalse()
    const log=new EvidenceLog()
    log.observe(same,1)
    expect(log.snapshot().observations[0].summary).not.toContain("已写入")
    const mixed=await f.run(update("a","old"),"*** Add File: aa\n+new")
    expect(mixed.appliedPatch?.map(t=>t.path)).toEqual(["aa"])
    expect(f.state.inspect()).toContain("patch update")
    expect((await f.run("*** Delete File: a")).ok).toBeTrue()
    expect(f.state.inspect()).toContain("patch update")
  } finally {await f.close()}
})

test("移动目的地、逗号、长路径保持独立，验证失败在补丁恢复后仍须复跑",()=>{
  const state=new Completion()
  const long="x".repeat(1300)
  const move="*** Update File: a\n*** Move to: b"
  const fail:Outcome={name:"apply_patch",callId:"e",args:{patch:wrap(move,update("a, b"),update(long+"a"+long))
    .replaceAll("\n","\r\n")},ok:false,output:"invalid"}
  const verify:Outcome={name:"shell",callId:"s",args:{command:"check",verification:true},ok:false,output:"failed"}
  state.observe(verify)
  state.observe(fail)
  state.observe({...fail,ok:true,appliedPatch:[
    {kind:"update",path:"a",move:"c"},{kind:"update",path:"a"},{kind:"update",path:"b"},
    {kind:"update",path:long+"b"+long}]})
  expect(state.inspect()).toContain(" to ")
  expect(state.inspect()).toContain("a, b")
  state.observe({...fail,ok:true,appliedPatch:[{kind:"update",path:"a",move:"b"},{kind:"update",path:"a, b"}]})
  expect(state.inspect()).toContain("patch update")
  state.observe({...fail,ok:true,appliedPatch:[{kind:"update",path:long+"a"+long}]})
  expect(state.inspect()).not.toContain("patch update")
  expect(state.inspect()).toContain("must rerun")
  state.observe({...verify,ok:true})
  expect(state.inspect()).toBeUndefined()
})
