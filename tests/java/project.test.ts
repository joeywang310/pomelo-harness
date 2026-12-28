import { expect,test,afterEach,beforeEach } from "bun:test"
import { chmod,rename,rm,symlink,writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { workspace } from "../../src"
import { fixture,caller,contract,implementation,fixedContract,fixedImpl } from "./fixture"

let app:Awaited<ReturnType<typeof fixture>>
let tools:Awaited<ReturnType<typeof workspace>>
const run=async(name:string,args:object={})=>JSON.parse(await tools.get(name)!.run(args,AbortSignal.timeout(8000)))
beforeEach(async()=>{
  app=await fixture()
  tools=await workspace(app.root)
})
afterEach(async()=>{
  tools.dispose()
  await rm(app.root,{recursive:true,force:true})
})

test("project_info statically resolves root, seven children and upstream dependencies without running mvnw",async()=>{
  const wrapper=join(app.root,"mvnw")
  await writeFile(wrapper,"#!/bin/sh\ntouch ran",{mode:0o755})
  const info=await run("project_info")
  expect(info.evidence.modules.map((m:any)=>m.path)).toEqual([".","api","engine","adapter","service","audit","cli","starter"])
  expect(info.evidence.modules[4]).toMatchObject({artifact:"service",java:"11",dependencies:["api","engine","junit"]})
  expect(info.evidence.maven.source).toBe("wrapper")
  expect(await Bun.file(join(app.root,"ran")).exists()).toBeFalse()
  expect(tools.has("run_tests")).toBeFalse()
  await expect(run("project_info",{root:tmpdir()})).rejects.toThrow("workspace-only")
  await app.save("pom.xml",'<!DOCTYPE project [<!ENTITY ext SYSTEM "file:///outside">]><project>&ext;</project>')
  await expect(run("project_info")).rejects.toThrow("DOCTYPE")
})

test("review_context covers staged, working, untracked, renamed and restored files without ingesting untracked contents",async()=>{
  await app.save("design.md","# New title\n## Review\n- verify\n")
  await app.save("audit/pom.xml","temporarily staged")
  app.git("add","audit/pom.xml")
  app.git("restore","--source=HEAD","--worktree","audit/pom.xml")
  app.git("mv","cli/pom.xml","cli/new name.xml")
  const result=await run("review_context",{path:"design.md"})
  const row=(name:string)=>result.evidence.find((i:any)=>i.path===name)
  expect(row("design.md")).toMatchObject({staged:"A",unstaged:"M"})
  expect(row(caller).final[0]).toContain("+4")
  expect(row("notes.txt").untracked).toBeTrue()
  expect(JSON.stringify(result)).not.toContain("Review draft")
  expect(row("cli/new name.xml").from).toBe("cli/pom.xml")
  expect(row("audit/pom.xml")).toMatchObject({staged:"M",unstaged:"M"})
  expect(row("audit/pom.xml").final).toBeUndefined()
  expect(result.headings).toBe(2)
})

test("long design doc is navigable by source line. A changed section invalidates the cursor",async()=>{
  const path="design.md"
  const list=await run("review_context",{path})
  expect(list.headings).toBe(4)
  expect(JSON.stringify(list)).not.toContain("旧版说明")
  const line=list.evidence.find((e:any)=>e.title==="验收条件").line
  const section=await run("review_context",{path,section:line,snapshot:list.snapshotId})
  expect(section.evidence[1]).toMatchObject({line:754})
  expect(section.evidence[1].text).toContain("100")
  const first=await run("review_context",{path,section:2})
  const next=await run("review_context",first.next)
  expect(next.evidence[0].line).toBe(first.evidence.at(-1).line+1)
  await app.save(path,"# Document replaced\n")
  await expect(run("review_context",first.next)).rejects.toThrow("stale")
})

test("Tree-sitter ranks related Java classes and preserves ambiguous overloads as syntax candidates",async()=>{
  const map=await run("repo_map",{paths:[caller],query:"Rules Invoice"})
  expect(map.index.indexed).toBe(5)
  expect(map.evidence.some((row:any)=>row.path===contract)).toBeTrue()
  const queries=[{action:"definition",path:caller,line:4,column:18},{action:"implementation",symbol:"Rules"},
    {action:"references",symbol:"at"}]
  const nav=await run("code_nav",{queries})
  expect(nav.status).toBe("partial")
  expect(nav.evidence[0].source).toBe("syntax candidates")
  expect(nav.evidence[0].matches).toHaveLength(2)
  expect(nav.evidence[1].matches[0].path).toBe(implementation)
  expect(nav.evidence[2].matches).toEqual([{path:caller,line:4,column:18}])
  await app.save(contract,fixedContract+"\n// at(id, time)\n")
  await app.save(implementation,fixedImpl)
  const after=await run("code_nav",{queries})
  expect(after.evidence[0].matches).toHaveLength(4)
  expect(after.evidence[2].matches).toHaveLength(1)
  expect(after.snapshotId).not.toBe(nav.snapshotId)
})

test("diagnostic snapshots compare stable issues across line shifts, distinguish scopes and invalidate removed symbols",async()=>{
  const paths=[caller]
  const before=await run("diagnostics",{paths})
  expect(before.source).toBe("tree-sitter")
  expect(before.status).toBe("partial")
  const invalid="class Broken { void x( { }\n"
  await app.save(caller,invalid)
  const added=await run("diagnostics",{paths,baseline:before.snapshotId})
  expect(added.evidence[0].change).toBe("added")
  await app.save(caller,"\n\n"+invalid)
  const existing=await run("diagnostics",{paths,baseline:added.snapshotId})
  expect(existing.evidence[0].change).toBe("existing")
  expect((await run("diagnostics",{paths:[contract],baseline:added.snapshotId})).compared).toBeFalse()
  await app.save(caller,"class Clean {}\n")
  expect((await run("diagnostics",{paths,baseline:added.snapshotId})).evidence[0].change).toBe("resolved")
  await rename(join(app.root,caller),join(app.root,"Moved.java"))
  await symlink(tmpdir(),join(app.root,"escape"))
  await app.save("target/Hidden.java","class Hidden {}")
  await app.save("Ignored.java","class Ignored {}")
  await app.save(".gitignore","Ignored.java\n")
  const result=await run("repo_map",{query:"Clean"})
  expect(result.index.indexed).toBe(5)
  expect(result.evidence[0].path).toBe("Moved.java")
  await expect(run("code_nav",{queries:[{action:"definition",path:"escape/Test.java",line:1,column:1}]})).rejects.toThrow("Symlinks")
})

test("JDT LS is opt-in, invalid runtime falls back, and a disabled index registers no navigation tools",async()=>{
  const noIndex=await workspace(app.root,{java:{disableIndex:true}})
  expect(noIndex.has("repo_map")).toBeFalse()
  expect(noIndex.has("code_nav")).toBeFalse()
  noIndex.dispose()
  tools.dispose()
  tools=await workspace(app.root,{shell:true,java:{jdtlsHome:app.root,jdtlsJavaHome:app.root}})
  const d=await run("diagnostics",{paths:[caller]})
  expect(d.status).toBe("partial")
  expect(d.source).toBe("tree-sitter")
  expect(d.warnings.length).toBeGreaterThan(0)
})

test("static discovery reports direct downstream modules and handles nested Maven roots",async()=>{
  const info=await run("project_info")
  expect(info.evidence.modules[1].downstream).toEqual(["engine","service","audit"])
  expect(info.evidence.modules[4].downstream).toEqual(["cli"])
  await rm(join(app.root,"pom.xml"))
  const nested=await workspace(app.root,{shell:true})
  const found=JSON.parse(await nested.get("project_info")!.run({},AbortSignal.timeout(4000)))
  expect(found.evidence.mavenRoots).toContain("engine")
  expect(nested.has("run_tests")).toBeTrue()
  nested.dispose()
})

test("section cursor preserves every character in a long mixed-language line and guards the index state",async()=>{
  const path="design.md"
  const text='🍊"\\示例'.repeat(2200)
  await app.save(path,"# Acceptance\n"+text)
  let page=await run("review_context",{path,section:1})
  let received=""
  for(let n=0;n<20;n++) {
    received+=page.evidence.filter((e:any)=>e.line===2).map((e:any)=>e.text).join("")
    if (!page.next) break
    page=await run("review_context",page.next)
  }
  expect(received).toBe(text)
  const first=await run("review_context",{path,section:1})
  await app.save(path,"different staged content")
  app.git("add",path)
  await app.save(path,"# Acceptance\n"+text)
  await expect(run("review_context",first.next)).rejects.toThrow("stale")
})

test("a modified POM invalidates the diagnostics baseline even if all Java files are unchanged", async()=>{
  const paths=[caller]
  const before=await run("diagnostics",{paths})
  await app.save("api/pom.xml","<project><artifactId>renamed</artifactId></project>")
  const current=await run("diagnostics",{paths,baseline:before.snapshotId})
  expect(current.compared).toBeFalse()
  expect(current.snapshotId).not.toBe(before.snapshotId)
})

test("unborn Git review keeps staged binary, working edits and untracked names separate",async()=>{
  app.git("checkout","-q","--orphan","fresh")
  await app.save("logo.bin","\0\u0001\u0002")
  app.git("add","logo.bin")
  const result=await run("review_context")
  expect(result.base).toBe("unborn")
  expect(result.warnings.length).toBeGreaterThan(0)
  const row=(name:string)=>result.evidence.find((e:any)=>e.path===name)
  expect(row("logo.bin")).toMatchObject({staged:"A",binary:true})
  expect(row(caller)).toMatchObject({staged:"A",unstaged:"M"})
  expect(row("notes.txt")).toMatchObject({untracked:true})
  expect(JSON.stringify(result)).not.toContain("Review draft")
})

test("denying JDT LS does not start a process, ask twice or turn syntax results into type checks",async()=>{
  await app.save("language/plugins/org.eclipse.equinox.launcher_1.0.jar","dummy")
  await app.save("jdk/release",'JAVA_VERSION="21.0.1"')
  await app.save("jdk/bin/java","#!/bin/sh\ntouch started\n")
  await chmod(join(app.root,"jdk/bin/java"),0o755)
  const java={jdtlsHome:join(app.root,"language"),jdtlsJavaHome:join(app.root,"jdk")}
  let requests=0
  tools.dispose()
  tools=await workspace(app.root,{java,approve:async request=>{
    expect(request.action).toBe("shell")
    requests++
    return false
  }})
  for (const _ of [1,2]) {
    const result=await run("diagnostics",{paths:[caller]})
    expect(result.status).toBe("partial")
    expect(result.source).toBe("tree-sitter")
    expect(result.warnings.join(" ")).toMatch(/denied/i)
  }
  expect(requests).toBe(1)
  expect(await Bun.file(join(app.root,"started")).exists()).toBeFalse()
})

test("repo_map 同分按引用图排序，优先显式路径，文件修改后重算",async()=>{
  const a="api/src/main/java/Alpha.java", z="api/src/main/java/Zeta.java", f="api/src/main/java/Worker.java"
  await app.save(a,"class Alpha {}")
  await app.save(z,"class Zeta {}")
  await app.save(f,"class Worker { Zeta[] items; }")
  const names=async(paths:string[]=[])=>{
    const result=await run("repo_map",{paths:paths.length?paths:undefined,tokens:3500})
    return result.evidence.map((item:{path:string})=>item.path)
  }
  const first=await names()
  expect(first).toContain(a)
  expect(first).toContain(z)
  expect(first.indexOf(z)).toBeLessThan(first.indexOf(a))
  expect((await names([a]))[0]).toBe(a)
  await app.save(f,"class Worker { Alpha[] other; }")
  const second=await names()
  expect(second.indexOf(a)).toBeLessThan(second.indexOf(z))
})
