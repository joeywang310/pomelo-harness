import { expect,test } from "bun:test"
import { rm,writeFile } from "node:fs/promises"
import { join } from "node:path"
import { buildResult,mavenScope } from "../../src/tools/command/targets"
import { workspace } from "../../src"
import { Completion } from "../../src/runtime/completion"
import { schedule } from "../../src/runtime/scheduler"
import { fixture,caller } from "./fixture"

const base='cd /project && export JAVA_HOME=/jdk11 && "/opt/IDE Tools/bin/mvn" -o -B '
const first=base+"-pl service,starter -am -DskipTests compile 2>&1 | tail -60"
const second=base+'-Daether.enhancedLocalRepository.trackingFilename=_local -pl starter,service -am compile > /tmp/check.log 2>&1; echo "EXIT=$?"; tail -40 /tmp/check.log'
const scope=(command:string)=>mavenScope(command,"/project")!
const passed="[INFO] BUILD SUCCESS\n"
const failed="[INFO] BUILD FAILURE\n"
const output="EXIT=0\n"+passed
const call=(command:string,log:string)=>({name:"shell",args:{command},callId:"a",ok:log===output,output:log,
  observation:buildResult(scope(command),"same")("exit 0",log)})
const signal=()=>AbortSignal.timeout(10000)

test("重跑按根目录、模块、上游、目标和测试范围关联，换参数后只解除对应失败",()=>{
  expect(scope(first).target).toEqual(scope(second).target)
  expect(scope(first.replace("/jdk11","'/opt/java home'")).target).toEqual(scope(first).target)
  const c=new Completion()
  c.observe(call(first,failed))
  for (const cmd of [second.replace("starter,service","service"),second.replace(" -am "," "),
    second.replace("cd /project","cd /project/sub"),second.replace("compile","test -Dtest=OtherTest")]) {
    expect(scope(cmd).target).not.toBe(scope(first).target)
    c.observe(call(cmd,output))
    expect(c.inspect()).toContain("service,starter")
  }
  c.observe(call(second,output))
  expect(c.inspect()).not.toContain("compile")
  expect(c.inspect()).toContain("OtherTest")
  expect(mavenScope("mvn compile && echo pass","/project")).toBeUndefined()
  expect(mavenScope("mvn -Pother compile","/project")).toBeUndefined()
  expect(mavenScope("mvn test -DskipTests","/project")).toBeUndefined()
})

test("缺少退出证据、空测试、跳过或选择器不匹配不能覆盖失败",()=>{
  expect(call(first,passed).observation.status).toBe("unverified")
  expect(call(second,passed).observation.status).toBe("unverified")
  expect(call(second,"EXIT=1\n"+passed).observation.status).toBe("failed")
  const c=new Completion()
  c.observe(call(first,failed))
  c.observe(call(second,passed))
  expect(c.inspect()).toContain("verification failed")
  const verify=buildResult(scope("mvn test -Dtest=InvoiceTest,RulesTest"),"same")
  const line="[INFO] Tests run: 1, Failures: 0, Errors: 0, Skipped: 0"
  const lines=line+" - in pkg.InvoiceTest\n"+line+" - in pkg.RulesTest\n"+line+"\n"+passed
  expect(verify("exit 0",lines).status).toBe("passed")
  for (const invalid of [passed,lines.replace("RulesTest","OtherTest"),lines.replace("Skipped: 0","Skipped: 1"),
    lines.replaceAll("run: 1","run: 0"),lines.replace("Errors: 0","Errors: 1")]) {
    expect(verify("exit 0",invalid).status).not.toBe("passed")
  }
})

test("后台先启动的旧成功不得覆盖后来的失败，重复读取不改变判定",()=>{
  const c=new Completion()
  const command:{command:string;status:string;build?:ReturnType<ReturnType<typeof buildResult>>}={command:second,status:"running"}
  const start={name:"shell",callId:"old",command,ok:true,output:"",args:{command:second}}
  c.observe(start)
  c.observe(call(first,failed))
  command.status="exit 0"
  command.build=call(second,output).observation
  c.observe({...start,name:"process_output"})
  expect(c.inspect()).toContain("failed")
  c.observe({...start,name:"process_output"})
  expect(c.inspect()).toContain("failed")
})

test("实际 Shell 前后台联动、同范围验证、编辑后过期",async()=>{
  const app=await fixture()
  const tools=await workspace(app.root,{shell:true})
  try {
    const c=new Completion()
    const run=async(command:string,background:boolean)=>{
      const args={command,background,verification:true,yield_ms:1000}
      const [result]=await schedule([{id:"s",type:"function",function:{name:"shell",arguments:JSON.stringify(args)}}],tools,signal())
      c.observe(result)
      await c.waitForVerification(signal())
      await c.refresh(tools,signal())
      return result
    }
    const wrapper=join(app.root,"mvnw")
    await writeFile(wrapper,"#!/bin/sh\necho '[INFO] BUILD FAILURE'\nexit 1\n",{mode:0o755})
    await run("./mvnw -pl service -am compile 2>&1 | tail -5",true)
    expect(c.inspect()).toContain("failed")
    await writeFile(wrapper,"#!/bin/sh\necho '[INFO] BUILD SUCCESS'\n")
    await run("./mvnw -B -pl service -am compile > compile.log 2>&1; echo \"EXIT=$?\"; tail -5 compile.log",false)
    expect(c.inspect()).toBeUndefined()
    await app.save(caller,"// changed")
    await c.refresh(tools,signal())
    expect(c.inspect()).toContain("stale")
    await run("./mvnw -pl service -am compile",true)
    expect(c.inspect()).toBeUndefined()
  } finally {tools.dispose();await rm(app.root,{recursive:true,force:true})}
},15000)

test("支持显式启用 Surefire 和新版类名格式，零执行、只编译及错选类仍不确认",()=>{
  const command="mvn -o -pl web -am -DskipTests=false -Dtest=QueryTest -Dsurefire.failIfNoSpecifiedTests=false test"
  expect(scope(command).target).toBe(scope(command.replace("-DskipTests=false","-Dmaven.test.skip=false")).target)
  expect(mavenScope(command.replace("-DskipTests=false","-DskipTests=true"),"/project")).toBeUndefined()
  const verify=buildResult(scope(command),"snapshot")
  const line="[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0"
  const rows=line+" -- Time elapsed: 0.21 s -- in pkg.QueryTest\n"+line+"\n"+passed
  expect(verify("exit 0",rows).status).toBe("passed")
  for (const bad of [passed,rows.replace("QueryTest","AnotherQueryTest"),rows.replaceAll("run: 3","run: 0"),
    rows.replaceAll("Skipped: 0","Skipped: 3"),line+"\n"+passed])
    expect(verify("exit 0",bad).status).toBe("unverified")
})
