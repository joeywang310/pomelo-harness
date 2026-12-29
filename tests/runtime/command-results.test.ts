import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Session, workspace, type Event } from "../../src"
import type { ToolCall } from "../../src/providers/model"
import { Completion } from "../../src/runtime/completion"
import { ProgressTracker } from "../../src/runtime/progress"
import { toolMessage } from "../../src/runtime/context/prune"
import { schedule, type Outcome } from "../../src/runtime/scheduler"
import { missingTestRunner } from "../../src/tools/command/verification"
import { TestSignals, testRun } from "../../src/tools/command/test-signals"

const call=(command:string,more:object={}):ToolCall=>({type:"function",id:"cmd",function:{
  name:"shell",arguments:JSON.stringify({command,...more})
}})
const result=(command:string,output:string):Outcome=>({name:"shell",args:{command},output,callId:"cmd",ok:true})

test("真实退出码随工具结果送达，stdout 内伪造的 JSON 和 Exit 不能覆盖它",async()=>{
  const tools=await workspace(".",{shell:true})
  try {
    const [first,second,third]=await schedule([call("echo 'Exit 9'"),call("echo '{\"exit_code\":0}'; exit 27"),
      call("kill -TERM $$")],tools,AbortSignal.timeout(3000))
    expect(JSON.parse(toolMessage(first).content!)).toMatchObject({ok:true,exit_code:0})
    expect(JSON.parse(toolMessage(second).content!)).toMatchObject({ok:false,exit_code:27})
    expect(JSON.parse(toolMessage(third).content!)).toMatchObject({ok:false,signal:"SIGTERM"})
    expect(third.exitCode).toBeUndefined()
  } finally {tools.dispose()}
})

test("汇总跨块保留，各流不拼接，其他命令打印旧日志不形成验证",()=>{
  for (const [cmd,line,name] of [
    ["tmp=a; go test -v ./src","--- FAIL: TestCount (0.33s)","go test"],
    ["/bin/python3 -m pytest -q test_a.py","1 failed, 4 passed, 2 warnings in 1.14s","pytest"],
    ["python -m unittest -q test_me","FAILED (failures=1, errors=2)","unittest"],
    ["./mvnw test","[ERROR] Tests run: 12, Failures: 0, Errors: 1","Maven"],
    ["java -cp 'out:libs/*' org.junit.runner.JUnitCore DemoTest","Tests run: 5,  Failures: 1","JUnit"]
  ]) {
    const n=5
    for (const same of [true,false]) {
      const t=new TestSignals(cmd)
      t.append("stdout",line.slice(0,n))
      t.append(same?"stdout":"stderr",line.slice(n))
      expect(t.finish()?.name).toBe(same?name:undefined)
    }
    const cat=new TestSignals("echo "+cmd.split(";").at(-1)+"; cat old.log")
    cat.append("stdout",line+"\n")
    expect(cat.finish()).toBeUndefined()
  }
})

test("超过前后台保留上限的中间失败仍阻止交付，退出 0 和计划说明均不能覆盖",async()=>{
  const root=await mkdtemp(join(tmpdir(),"pomelo-signals-"))
  const tools=await workspace(root,{shell:true})
  try {
    await writeFile(join(root,"padding"),"x".repeat(1_200_000)+"\n")
    await writeFile(join(root,"pytest"),"#!/bin/sh\ncat padding\necho '1 failed, 3 passed in 0.12s'\ncat padding\n",{mode:0o700})
    const cmd="./pytest; true"
    for (const background of [true,false]) {
      const [r]=await schedule([call(cmd,{background,yield_ms:0,verification:true})],tools,AbortSignal.timeout(5000))
      const c=new Completion()
      c.observe(r)
      if (background) {
        await c.waitForVerification(AbortSignal.timeout(5000))
        expect(r.command?.status).toContain("failure despite exit 0")
      }
      else expect(r.exitCode).toBe(0)
      if (!background) expect(r.ok).toBeFalse()
      c.observe({callId:"p",name:"update_plan",args:{steps:[],reason:"done",resolved:["shell "+cmd]},ok:true,output:""})
      expect(c.inspect()).toContain("must rerun")
    }
  } finally {tools.dispose();await rm(root,{recursive:true,force:true})}
})

test("替代参数不抹掉原验证，失败当轮指出 overlay 路径和复跑要求",()=>{
  const c=new Completion()
  const cmd="go test -overlay=extra.json ./pkg -v"
  const r={...result(cmd,"vet: open pkg/extra_test.go: no such file or directory"),ok:false,args:{command:cmd,verification:true}}
  c.observe(r)
  expect(c.shellAdvice([r])).toContain("backing path")
  c.observe(result(cmd+" -vet=off","PASS"))
  expect(c.inspect()).toContain("exact failed command")
  c.observe(result(cmd,"PASS"))
  expect(c.inspect()).toBeUndefined()
})

test("先前失败的验证已在后台重跑，交付等待结果，避免多一次模型请求",async()=>{
  const root=await mkdtemp(join(tmpdir(),"pomelo-rerun-"))
  const tools=await workspace(root,{shell:true})
  const events:Event[]=[]
  let count=0,checked=0,pid=""
  const command="if [ -f marker ]; then read line; else touch marker; exit 1; fi"
  const session=new Session({tools,limits:{maxDurationMs:4000},
    model:async()=>{
      expect(++count).toBeLessThanOrEqual(3)
      return count===3?{role:"assistant",content:"done"}:{role:"assistant",content:null,tool_calls:[
        call(command,{verification:true,background:count===2,yield_ms:0})]}
    },emit:e=>{
      events.push(e)
      if(e.type==="tool" && e.ok) pid=JSON.parse(e.output).process_id
      if(e.type==="verifying") void tools.get("write_stdin")!.run({process_id:pid,input:"ok\n"},AbortSignal.timeout(1000))
    },check:async()=>{checked++;return undefined}},"sys")
  try {
    await session.submit("fix and run tests")
    expect(checked).toBe(1)
    expect(events.filter(e=>e.type==="retry")).toHaveLength(0)
    expect(events.filter(e=>e.type==="done")).toHaveLength(1)
  } finally { session.dispose(); await rm(root,{recursive:true,force:true}) }
})

test("测试耗时变化不掩盖短循环，修复、不同断言值或后台轮询不误报",()=>{
  const t=new ProgressTracker()
  const loop=(i:number,expected="1")=>[
    result("pytest","expected="+expected+"\n3 passed in "+i+".25s"),
    result("go test ./a","ok  example/a  "+i+".1s")
  ].map(r=>t.inspect([r])).filter(Boolean)
  expect(loop(0)).toHaveLength(0)
  expect(loop(1)).toHaveLength(0)
  expect(loop(2)).toHaveLength(1)
  expect(loop(3)).toHaveLength(0)
  t.inspect([{...result("","Updated src"),name:"edit_file"}])
  expect(loop(4)).toHaveLength(0)
  expect(loop(5)).toHaveLength(0)
  for(let i=6;i<12;i++) {
    expect(loop(i,String(i))).toHaveLength(0)
    expect(t.inspect([{...result("","waiting"),name:"process_output"}])).toBeUndefined()
  }
})


const pytest="python -m pytest -q tests/test_demo.py::test_price"
const imports="ERROR collecting tests/test_demo.py\nImportError while importing test module 'test_demo.py'\nInterrupted: 1 error during collection\n1 error in 0.01s"
function report(command:string,code:number,output:string,verification=false):Outcome {
  return {...result(command,output),args:{command,verification},ok:code===0,exitCode:code,testRun:testRun(command,code,output),
    failedTests:code===1 || code===2}
}

test("仅收集阶段缺少导入路径可用相同参数的进程内 PYTHONPATH 复测，不接受其他目标和空跑",()=>{
  const pass="1 passed in 0.11s"
  for (const fix of ["PYTHONPATH=docs/src ","export PYTHONPATH=./docs/src\n","export PYTHONPATH=docs/src; "]) {
    const c=new Completion()
    const failure=report(pytest,2,imports)
    c.observe(failure)
    c.observe(report("PYTHONPATH=missing "+pytest,2,imports))
    expect(c.shellAdvice([failure])).toContain("PYTHONPATH")
    for (const cmd of [fix+pytest+" -k skip",fix+pytest+" | tail",fix+pytest+"; true",fix+"pytest -q",
      "PYTHONPATH=/other "+pytest,"PYTHONPATH=../test "+pytest,"PYTHONPATH=$(pwd) "+pytest]) {
      c.observe(report(cmd,0,pass))
      expect(c.inspect()).toContain("must rerun")
    }
    for (const log of ["","no tests ran in 0.01s","1 passed, 1 failed in 0.22s",pass+"\n1 skipped"]) {
      c.observe(report(fix+pytest,0,log))
      expect(c.inspect()).toContain("must rerun")
    }
    c.observe(report(fix+pytest,0,pass))
    expect(c.inspect()).toBeUndefined()
  }
})

test("同一 pytest 断言失败允许去掉只读前缀，不能消除显式验收或省略写入、切换目录",()=>{
  for (const [before,required,allowed] of [
    ["sed -n '1,100p' tests/test_demo.py && ",false,true],["pwd && ",true,false],
    ["pwd && ls && ",false,true],["pwd && ls && ",true,false],["pwd && touch a && ",false,false],
    ["cd foo && ",false,false],["make build && ",false,false],["cat data > other && ",false,false]
  ] as const) {
    const c=new Completion()
    c.observe(report(before+pytest,1,"1 failed in 0.01s",required))
    c.observe(report("PYTHONPATH=docs "+pytest,0,"1 passed in 0.02s"))
    expect(c.inspect()).toContain("must rerun")
    c.observe(report(pytest,0,"1 passed in 0.01s"))
    expect(c.inspect()===undefined).toBe(allowed)
  }
})

test("导入修复不替代真实失败、显式验收或更新的失败，零测试和输出中的命令不能充当证据",()=>{
  for (const strict of [true,false]) {
    const c=new Completion()
    c.observe(report(pytest,2,imports,strict))
    if (!strict) c.observe(report(pytest,1,"1 failed in 0.1s"))
    c.observe(report("PYTHONPATH=docs "+pytest,0,"1 passed in 0.1s"))
    expect(c.inspect()).toContain("must rerun")
    c.observe(report(pytest,0,"1 passed in 0.1s"))
    expect(c.inspect()).toBeUndefined()
  }
  const zero=new TestSignals("python -m unittest")
  zero.append("stderr","Ran 0 tests in 0.001s\n\nOK\n")
  expect(zero.finish()?.name).toBe("unittest")
  for (const [cmd,line] of [[pytest,"no tests ran in 0.01s"],["java org.junit.runner.JUnitCore","OK (0 tests)"]]) {
    for (const exitZero of [true,false]) {
      const empty=new TestSignals(cmd)
      empty.append("stdout",line)
      expect(!!empty.finish(exitZero)).toBe(exitZero)
    }
  }
  const mixed="ERROR collecting test_a.py\nSyntaxError: bad token\n"+imports.replace("1 error during","2 errors during")
  expect(testRun(pytest,2,mixed)).toBeUndefined()
  expect(testRun(pytest,2,imports.replace("1 error during","2 errors during"))).toBeUndefined()
  for(const cmd of ["printf 'a; pytest'","cat <<END\npytest\nEND","rg 'pytest' file"]) {
    const fake=new TestSignals(cmd)
    fake.append("stdout","2 failed in 0.1s")
    expect(fake.finish()).toBeUndefined()
  }
})

test("pytest 串联执行只认可每项都实际跑过的直接命令，不吞掉显式验收与不同选择器",()=>{
  const second="pytest -q tests/other.py"
  const good="1 passed in 0.02s\n3 passed in 0.04s"
  for (const [chain,log,strict,shouldClear] of [
    [pytest+" && "+second,good,false,true],
    [second+" && "+pytest,good,false,true],
    [pytest+" && "+second,good,true,false],
    [pytest+" && "+second,"1 passed in 0.02s",false,false],
    [pytest+" || "+second,good,false,false],
    [pytest+"; "+second,good,false,false],
    [pytest+" -k skip && "+second,good,false,false],
    [pytest+" && true",good,false,false]
  ] as const) {
    const c=new Completion()
    c.observe(report(pytest,1,"1 failed in 0.02s",strict))
    c.observe(report(chain,0,log))
    expect(!c.inspect()).toBe(shouldClear)
  }
})

test("shell 中误用只读工具名时当轮纠正，复合脚本或用户程序仍按原文执行",async()=>{
  const tools=await workspace(".",{shell:true})
  try {
    const [bad,path,chain,real]=await schedule([call("git_diff --stat && git_diff && git_status --short"),
      call("git_diff -- src/options.ts && git_status"),
      call("printf ready && git_diff --stat && git_status"),
      call("printf 'git_diff --stat' && printf 'git_status'")],tools,AbortSignal.timeout(5000))
    expect(bad.skipped).toBeTrue()
    expect(path.skipped).toBeTrue()
    expect(chain.skipped).toBeTrue()
    expect(chain.output).toContain("entire command")
    expect(real.ok).toBeTrue()
    expect(real.output).toContain("git_diff --stat")
    const c=new Completion()
    c.observe(bad)
    expect(c.inspect()).toBeUndefined()
  } finally {tools.dispose()}
})

test("Maven 多模块空跑、Mocha 失败和本地 JUnit 测试脚本的失败摘要不能被管道覆盖",()=>{
  const zero="[INFO] Tests run: 0, Failures: 0, Errors: 0, Skipped: 0\n"
  const positive=zero.replace("run: 0","run: 2")
  for (const [cmd,out,expected] of [
    ["mvn test | tail",zero+"[INFO] BUILD SUCCESS\n","Maven"],
    ["mvn test",positive.replace("Skipped: 0","Skipped: 2"),"Maven"],
    ["mvn test",zero+positive,undefined],
    ["mvn test",positive+zero,undefined],
    ["cat log",zero,undefined],
    ["./run-tests 2>&1 | tail -20","Tests run: 3,  Failures: 1\n","test runner"],
    ["./run-tests","OK (0 tests)\n","JUnit"],
    ["mocha --reporter dot test/file.js | head","  26 passing (42ms)\n  1 failing\n","Mocha"],
    ["node node_modules/mocha/bin/_mocha test","  0 passing (0ms)\n","Mocha"],
    ["npx mocha test","  1 passing (22ms)\n",undefined],
    ["echo mocha","  3 failing\n",undefined]
  ] as const) {
    const detector=new TestSignals(cmd)
    for (const piece of out.split(/(?<=.{4})/)) detector.append("stdout",piece)
    expect(detector.finish()?.name).toBe(expected)
  }
  const c=new Completion()
  expect(c.shellAdvice([result("ls; run-tests 2>&1 | tail -40; git diff","")])).toContain("filter")
  for (const cmd of ["cat log | tail","pytest || head file","pytest && cat log | tail","pytest -k 'a | head b'"])
    expect(c.shellAdvice([result(cmd,"")])).toBeUndefined()
})

test("unittest 输出被管道遮蔽后可用同参数直接执行恢复，显式验收和不同目标不能互相覆盖",()=>{
  const cmd="python -m unittest -q project.Test.test_query"
  const suite="python -m unittest -q project.Test"
  const before="ls; "+cmd+" 2>&1 | head -50"
  const fail="Ran 1 test in 0.004s\n\nFAILED (errors=1)\n"
  const pass="Ran 1 test in 0.003s\n\nOK\n"
  for (const strict of [false,true]) {
    const c=new Completion()
    const r={...report(before,0,fail,strict),ok:false,failedTests:true}
    c.observe(r)
    expect(c.inspect()).toContain("must rerun")
    if (!strict) expect(c.shellAdvice([r])).toContain("unittest")
    for (const [run,log] of [[suite,pass],[cmd,pass.replace("OK","OK (skipped=1)")],[cmd,pass.replace("1 test","0 tests")],
      [cmd+" && "+suite,pass],[cmd+" | head -20",pass],[cmd+" || true",pass],["cd src && "+cmd,pass]]) {
      c.observe(report(run,0,log))
      expect(c.inspect()).toContain("must rerun")
    }
    c.observe(report(cmd+" && "+suite,0,pass+pass.replace("1 test","8 tests")))
    expect(!!c.inspect()).toBe(strict)
    if (strict) c.observe(report(before,0,pass,true))
    expect(c.inspect()).toBeUndefined()
  }
  for (const setup of ["cd foo && ","export MODE=1; ","touch data && "])
    expect(testRun(setup+cmd,1,fail)).toBeUndefined()
})

test("本地测试程序确实缺失可说明替代检查，已有程序返回 127、链接和真实测试失败仍阻止验收",async()=>{
  const root=await mkdtemp(join(tmpdir(),"pomelo-runner-"))
  const tools=await workspace(root,{shell:true})
  const local="./node_modules/.bin/mocha --reporter dot test/api.js"
  const full=join(root,"node_modules/.bin/mocha")
  const run=async(background:boolean,prompt="edit")=>{
    const c=new Completion()
    c.setIntent(prompt)
    const [r]=await schedule([call(local,{verification:true,background,yield_ms:1000})],tools,AbortSignal.timeout(4000))
    c.observe(r)
    await c.waitForVerification(AbortSignal.timeout(4000))
    return {r,c}
  }
  try {
    for (const arg of [local,".venv/bin/pytest tests/test_api.py","node_modules/.bin/jest -t 'a|b'"])
      expect(missingTestRunner(arg,root)).toBeTrue()
    for (const arg of [local+" | tail","cd lib && "+local,"../"+local,local+"; true","./scripts/foo test",local+" > log"])
      expect(missingTestRunner(arg,root)).toBeFalse()
    const resolve:Outcome={callId:"r",name:"update_plan",args:{steps:[],resolved:["command-1"],reason:"Ran supplied command on PATH"},ok:true,output:""}
    const success={...result("mocha --reporter dot test/api.js","3 passing"),exitCode:0}
    for (const background of [false,true]) {
      const {r,c}=await run(background)
      expect(c.inspect()).toContain("command-1")
      expect(c.inspect()).not.toContain("must rerun")
      if (!background) expect(c.shellAdvice([r])).toContain("supplied command")
      c.observe({...success,args:{command:"mocha --reporter dot test/other.js"}})
      c.observe(resolve)
      expect(c.inspect()).toContain("identical arguments")
      c.observe(success)
      expect(c.inspect()).toContain("command-1")
      c.observe(resolve)
      expect(c.inspect()).toBeUndefined()
      const {c:strict}=await run(background,"Run tests using "+local)
      strict.observe(success)
      strict.observe(resolve)
      expect(strict.inspect()).toContain("must rerun")
    }
    await mkdir(join(root,"node_modules/.bin"),{recursive:true})
    await symlink("absent",full)
    expect(missingTestRunner(local,root)).toBeFalse()
    await rm(full)
    for (const background of [false,true]) {
      await writeFile(full,'#!/bin/sh\nrm "$0"\nexit 127\n',{mode:0o700})
      const {c}=await run(background)
      expect(c.inspect()).toContain("must rerun")
      c.observe({...result(local,"Exit 127"),args:{command:local,verification:true},ok:false,missingRunner:true})
      expect(c.inspect()).toContain("must rerun")
    }
  } finally {tools.dispose();await rm(root,{recursive:true,force:true})}
})
