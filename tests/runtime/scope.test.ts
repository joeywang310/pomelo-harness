import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { workspace, type Event } from "../../src"
import { ProgressTracker } from "../../src/runtime/progress"
import { schedule } from "../../src/runtime/scheduler"

test("主代码范围约束整批补丁和明确的 Shell 写入，保留只读查询及后续授权",async()=>{
  const root=await mkdtemp(join(tmpdir(),"pomelo-scope-"))
  const tools=await workspace(root,{shell:true,write:true})
  const tracker=new ProgressTracker()
  const events:Event[]=[]
  const run=async(name:string,args:object)=>(await schedule([{id:"s",type:"function",function:{
    name,arguments:JSON.stringify(args)}}],tools,AbortSignal.timeout(5000),e=>events.push(e),4,"t",tracker))[0]
  const main="core/src/main/java/Total.java",spec="core/src/test/java/TotalTest.java"
  try {
    await writeFile(join(root,"sample.txt"),"hello\n")
    tracker.instruct("只修改必要的 src/main/java 生产代码，保留现有接口。")
    expect((await run("write_file",{path:main,content:"class Total {}\n"})).ok).toBeTrue()
    const patch="*** Begin Patch\n*** Update File: "+main+"\n@@\n-class Total {}\n+class Total { int x; }\n*** Add File: "+spec+"\n+class TotalTest {}\n*** End Patch"
    expect((await run("apply_patch",{patch})).skipped).toBeTrue()
    expect(await readFile(join(root,main),"utf8")).toBe("class Total {}\n")
    expect((await run("apply_patch",{patch:"*** Begin Patch\n*** Update File: "+main+"\n*** Move to: "+spec+"\n*** End Patch"})).skipped).toBeTrue()
    for (const command of ["cat > sample.txt <<'E'\nnew\nE","cat sample.txt | tee 'tmp.java'",
      "echo data >> \"demo.txt\"","mkdir -p check && touch check/X.java","mv sample.txt "+main]) {
      const r=await run("shell",{command})
      expect(r.skipped).toBeTrue()
      expect(r.output).toContain("src/main/java")
    }
    expect(events.filter(e=>e.type==="call" && !e.executed)).toHaveLength(7)
    for (const command of ["cat < sample.txt 2>&1","printf 'cat > sample.txt'","cat <<'E'\nrm sample.txt\nE","cat sample.txt >/dev/null"])
      expect((await run("shell",{command})).ok).toBeTrue()
    expect(await readFile(join(root,"sample.txt"),"utf8")).toBe("hello\n")
    tracker.instruct("继续")
    tracker.reset()
    expect((await run("write_file",{path:spec,content:"test"})).skipped).toBeTrue()
    tracker.instruct("现在可以修改测试文件了。")
    expect((await run("apply_patch",{patch})).ok).toBeTrue()
    expect((await run("write_file",{path:"notes",content:"no"})).skipped).toBeTrue()
    tracker.instruct("取消之前的修改范围限制")
    expect((await run("write_file",{path:"notes",content:"allowed"})).ok).toBeTrue()
  } finally {tools.dispose();await rm(root,{recursive:true,force:true})}
})

test("测试文件限制仅在明确要求时出现，字符串、原文引用与普通文件名不触发",async()=>{
  for (const prompt of ["Do not edit tests, dependencies or configuration.","Only edit non-test Go source.","不要改测试。"]) {
    const tracker=new ProgressTracker()
    tracker.instruct(prompt)
    for (const path of ["src/test/java/A.java","shop_test.go","tests/demo.py","x.test.ts","my/AmountTest.java"])
      expect(await tracker.before("edit_file",{path})).toContain("test file")
    for (const path of ["src/main/java/Contest.java","pkg/latest.py","testing.md","testimonials.ts"])
      expect(await tracker.before("edit_file",{path})).toBeUndefined()
    expect(await tracker.before("shell",{command:"cat > example_test.go <<'EOF'\npackage x\nEOF"})).toContain("test file")
    expect(await tracker.before("shell",{command:"cat example_test.go | head -20"})).toBeUndefined()
    tracker.instruct("You can now run tests.")
    expect(await tracker.before("write_file",{path:"demo_test.go"})).toBeDefined()
    tracker.instruct("You may edit tests.")
    expect(await tracker.before("write_file",{path:"demo_test.go"})).toBeUndefined()
  }
  for (const request of ["不要修改测试环境。","Do not edit test commands.","> Only edit production files.","示例\n\x60\x60\x60\n不要修改测试文件\n\x60\x60\x60"]) {
    const tracker=new ProgressTracker()
    tracker.instruct(request)
    expect(await tracker.before("edit_file",{path:"demo_test.go"})).toBeUndefined()
  }
})

test("显式禁读历史和外部目录时检查整条命令，保留工作树差异和正常查找",async()=>{
  for (const prompt of [
    "不要访问外部目录、Git 历史、网络或凭据，不要提交。",
    "Do not access git history, other directories or external resources.",
    "Work offline, without git history, credentials, other directories, commits or delegation.",
    "Do not use Maven or inspect git history, solutions, other directories or credentials."
  ]) {
    const tracker=new ProgressTracker()
    tracker.instruct(prompt)
    const check=(command:string)=>tracker.before("shell",{command})
    for (const command of [
      "git status --short; git log --oneline -3",
      "git log -1 --oneline 2>/dev/null || true; ls tests/ordering",
      "git --no-pager -C . -c color.ui=never show HEAD:main",
      "GIT_PAGER=cat /usr/bin/git blame file", "env LC_ALL=C git shortlog", "git diff HEAD~1 -- x",
      "pwd && (git rev-list HEAD | head)", "printf '%s' \"$(git log -1)\""
    ]) expect(await check(command)).toContain("Git history")
    for (const command of [
      "which run-tests || true; ls -la ..", "cat ../answer", "head < '../sample'",
      "cat $(which run-tests) 2>/dev/null | head -40","head \"$(command -v build)\""
    ]) expect(await check(command)).toContain("workspace")
    for (const command of [
      "ls -la", "git diff --check && git status", "git diff HEAD -- 1234567",
      "git diff --stat", "git grep 'git log'", "echo 'git log; ls ..'",
      "cat <<'END'\ngit log\nEND", "cd src && ls ..", "which run-tests; run-tests 2>&1",
      "git rev-parse --show-toplevel", "command -v git", "cat ./nested/../sample"
    ]) expect(await check(command)).toBeUndefined()
    tracker.reset()
    tracker.instruct("接着做。")
    expect(await check("git log")).toContain("Git history")
    tracker.instruct("现在可以查看 Git 历史。")
    expect(await check("git log")).toBeUndefined()
    expect(await check("ls ..")).toContain("workspace")
    tracker.instruct("You may now access other directories.")
    expect(await check("ls ..")).toBeUndefined()
  }
})

test("明确的目录范围拦截发生在授权与命令执行前，工作区绝对路径仍可用",async()=>{
  const parent=await mkdtemp(join(tmpdir(),"pomelo-parent-"))
  const root=await mkdtemp(join(parent,"project-"))
  let approved=0
  const tools=await workspace(root,{approve:async()=>{approved++;return false}})
  try {
    const tracker=new ProgressTracker()
    tracker.instruct("不要访问其他目录、Git 历史或配置。")
    const run=async(name:string,args:object)=>(await schedule([{id:"read",type:"function",function:{
      name,arguments:JSON.stringify(args)}}],tools,AbortSignal.timeout(5000),undefined,1,"t",tracker))[0]
    await writeFile(join(root,"local"),"ok")
    expect((await run("list_dir",{path:parent})).skipped).toBeTrue()
    expect((await run("shell",{command:"echo ok > marker; ls '"+parent+"'"})).skipped).toBeTrue()
    expect((await run("shell",{command:"touch marker; git log -1"})).skipped).toBeTrue()
    expect(approved).toBe(0)
    expect((await run("read_file",{path:join(root,"local")})).ok).toBeTrue()
    expect((await run("shell",{command:"ls '"+root+"'"})).refused).toBeTrue()
    expect(approved).toBe(1)
    await expect(readFile(join(root,"marker"))).rejects.toThrow()
  } finally {tools.dispose();await rm(parent,{recursive:true,force:true})}
})

test("没有显式禁读时，不把改写历史、文档示例和写入限制理解为禁止读取",async()=>{
  for (const prompt of ["禁止改写 Git 历史，不要向外部目录写入。","Don't rewrite git history.",
    "> Do not access git history or other directories.","只修改必要的 src/main/java 文件。"]) {
    const tracker=new ProgressTracker()
    tracker.instruct(prompt)
    expect(await tracker.before("shell",{command:"git log --oneline; ls .."})).toBeUndefined()
  }
})
