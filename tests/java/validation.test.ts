import { test,expect,beforeEach,afterEach } from "bun:test"
import { rm,writeFile,readFile } from "node:fs/promises"
import { join } from "node:path"
import { Session,workspace,shell,type Event } from "../../src"
import { schedule } from "../../src/runtime/scheduler"
import type { ToolCall,Reply } from "../../src/providers/model"
import { cases } from "../../src/tools/project/reports"
import { fixture,caller } from "./fixture"

let app:Awaited<ReturnType<typeof fixture>>
let tools:Awaited<ReturnType<typeof workspace>>
const sig=()=>AbortSignal.timeout(10000)
const request=(name:string,args:object):ToolCall=>({id:"m",type:"function",function:{name,arguments:JSON.stringify(args)}})
const check={goal:"test",module:"service",test:"InvoiceTest#history"}
const checkResult=async (input:object=check)=>JSON.parse(await tools.get("run_tests")!.run(input,sig()))
const report="service/target/surefire-reports/TEST-demo.InvoiceTest.xml"
const xml=(name="history",skip=false)=>`<testsuite tests="1" skipped="${skip?1:0}" failures="0" errors="0">
<testcase classname="demo.InvoiceTest" name="${name}">${skip?"<skipped/>":""}</testcase></testsuite>`
async function runner(content:string) {
  await writeFile(join(app.root,"mvnw"),"#!/bin/sh\n"+content+"\n",{mode:0o755})
}
const emitReport=(text:string)=>`mkdir -p service/target/surefire-reports
printf '%s' '${text}' > ${report}
echo '[INFO] BUILD SUCCESS'`

beforeEach(async()=>{
  app=await fixture()
  tools=await workspace(app.root,{shell:true})
})
afterEach(async()=>{
  tools.dispose()
  await rm(app.root,{recursive:true,force:true})
})

test("Maven tool validates module, selector, launch approval and cancellation before effects",async()=>{
  await runner("touch marker")
  const denied=await workspace(app.root,{approve:async req=>{
    expect(req.action).toBe("shell")
    if (req.action==="shell") expect(req.command).toContain("'-pl' 'service' '-am'")
    return false
  }})
  const [result]=await schedule([request("run_tests",check)],denied,sig())
  expect(result.refused).toBeTrue()
  for (const bad of [{module:"invalid"},{test:"Injected;touch x"},{goal:"deploy"},{root:"/tmp"},{goal:"compile"}]) {
    await expect(checkResult({...check,...bad})).rejects.toThrow()
  }
  expect(await Bun.file(join(app.root,"marker")).exists()).toBeFalse()
  denied.dispose()
  await runner("sleep 1; touch marker")
  const timed=await checkResult({...check,timeout_ms:100})
  expect(timed.status).not.toBe("passed")
  const stop=new AbortController()
  setTimeout(()=>stop.abort(),80)
  await expect(tools.get("run_tests")!.run(check,stop.signal)).rejects.toThrow()
  await Bun.sleep(1100)
  expect(await Bun.file(join(app.root,"marker")).exists()).toBeFalse()
})

test("one Maven invocation checks every requested selector and normalizes target order",async()=>{
  const second=emitReport(xml("lookup")).replaceAll("InvoiceTest","PricingTest")
  await runner(emitReport(xml())+"\n"+second)
  const passed=await checkResult({...check,test:"PricingTest,demo.InvoiceTest#history"})
  expect(passed.status).toBe("passed")
  expect(passed.evidence.counts.matched).toBe(2)
  const reversed=await checkResult({...check,test:"demo.InvoiceTest#history,PricingTest"})
  expect(reversed.target).toBe(passed.target)
  await runner(emitReport(xml()))
  const missing=await checkResult({...check,test:"InvoiceTest,PricingTest"})
  expect(missing.status).toBe("unverified")
  expect(missing.summary).toContain("PricingTest")
  await runner(emitReport(xml())+"\n"+second.replace('skipped="0"','skipped="1"').replace("</testcase>","<skipped/></testcase>"))
  expect((await checkResult({...check,test:"InvoiceTest,PricingTest"})).status).toBe("unverified")
  for (const test of ["A,,B","A,-DskipTests","A,B#*","A, B",Array(17).fill("A").join(",")])
    await expect(checkResult({...check,test})).rejects.toThrow()
})

test("no false green for skipped, unrelated, zero, inconsistent, malformed, old reports or nonzero exit",async()=>{
  await app.save(report,xml())
  for (const text of ["",xml("pending"),xml("history",true),'<testsuite tests="0"/>',
      xml().replace('tests="1"','tests="2"'),xml().slice(0,-3)]) {
    await runner(text?emitReport(text):"echo '[INFO] BUILD SUCCESS'")
    const [result]=await schedule([request("run_tests",check)],tools,sig())
    expect(result.ok).toBeFalse()
    expect(JSON.parse(result.output).status).toBe("unverified")
  }
  await runner(emitReport(xml())+"\nexit 5")
  expect(await checkResult()).toMatchObject({status:"failed",exit:5})
  expect(()=>cases('<!DOCTYPE testsuite SYSTEM "file:///etc/passwd"><testsuite tests="0"/>',"demo")).toThrow("DOCTYPE")
  await runner("echo '[INFO] BUILD SUCCESS'")
  expect((await checkResult({goal:"compile"})).status).toBe("unverified")
})

test("captured argv, target counts, separated log streams and source drift",async()=>{
  await runner("printf '%s\\n' \"$@\" > args\necho diagnostic >&2\n"+emitReport(xml()))
  const result=await checkResult()
  expect(result.status).toBe("passed")
  expect(result.evidence.counts).toEqual({total:1,matched:1,passed:1,skipped:0,failed:0})
  expect((await readFile(join(app.root,"args"),"utf8")).split("\n")).toEqual([
    "-B","-ntp","-o","-pl","service","-am","-Dtest=InvoiceTest#history","-Dsurefire.failIfNoSpecifiedTests=false","test",""])
  const resultOf=(stream?:string)=>tools.get("test_results")!.run({runId:result.runId,stream},sig())
  expect(await resultOf("stderr")).toContain("diagnostic")
  expect(await resultOf("stdout")).not.toContain("diagnostic")
  await app.save(caller,"// different")
  expect(JSON.parse(await resultOf()).status).toBe("stale")
  tools.dispose()
  await expect(resultOf()).rejects.toThrow(/expired/i)
})

test("pipeline status zero cannot hide Maven errors, review can deliver findings, explicit acceptance cannot be bypassed",async()=>{
  await runner("echo '[ERROR] COMPILATION ERROR'; echo '[ERROR] Invoice.java:[4,17] cannot find symbol'; exit 1")
  const command="./mvnw -o compile 2>&1 | tail -30"
  await expect(shell(command,app.root,sig())).rejects.toThrow("NOT passed")
  for (const name of ["shell","run_tests"]) for (const required of [false,true]) {
    let turn=0
    const events:Event[]=[]
    const model=async():Promise<Reply>=>{
      if (!turn++) return {role:"assistant",content:null,tool_calls:[request(name,name==="shell"?{command:"./mvnw compile"}:{goal:"compile"})]}
      if (turn===2) return {role:"assistant",content:null,tool_calls:[request("update_plan",{steps:[{text:"编译失败",status:"blocked"}]})]}
      return {role:"assistant",content:"Invoice.java:4 编译失败，尚未完成"}
    }
    const session=new Session({model,tools,maxSteps:5,emit:e=>events.push(e),check:required?async()=>"must pass":undefined},"test")
    if (required) {
      await expect(session.submit("审查变更")).rejects.toThrow()
      expect(events.some(e=>e.type==="done")).toBeFalse()
      expect(events.filter(e=>e.type==="notice").at(-1)?.text).toContain("Invoice.java")
    } else {
      await session.submit("审查变更")
      expect(events.some(e=>e.type==="done")).toBeTrue()
      expect(events.find(e=>e.type==="tool")?.ok).toBeFalse()
      expect(events.filter(e=>e.type==="notice").at(-1)?.text).toContain("验证未通过")
    }
  }
})

test("a stale check or failing assertion cannot be dismissed through update_plan resolved",async()=>{
  for (const stale of [true,false]) {
    await runner(emitReport(xml())+(stale?"":"\nexit 1"))
    let turn=0
    const events:Event[]=[]
    const session=new Session({tools,maxSteps:4,emit:e=>events.push(e),model:async()=>{
      if (!turn++) return {role:"assistant",content:null,tool_calls:[request("run_tests",check)]}
      if (turn===2) {
        if (stale) await app.save(caller,"// changed since test")
        return {role:"assistant",content:null,tool_calls:[request("update_plan",{reason:"ignore",
          resolved:["run_tests"],steps:[{text:"ok",status:"completed"}]})]}
      }
      return {role:"assistant",content:"all done"}
    }},"test")
    await expect(session.submit("implement and test")).rejects.toThrow()
    expect(events.some(e=>e.type==="done")).toBeFalse()
    expect(events.find(e=>e.type==="retry")?.reason).toContain(stale?"stale":"failed")
  }
})

test("an upstream compiler alone cannot confirm a skipped downstream compile", async()=>{
  const compile={goal:"compile",module:"service"}
  const success="echo '[INFO] BUILD SUCCESS'"
  const goal=(artifact:string)=>"echo '[INFO] --- maven-compiler-plugin:3.8.1:compile (default-compile) @ "+artifact+" ---'\n"
  await runner(goal("api")+success)
  expect((await checkResult(compile)).status).toBe("unverified")
  await runner(goal("api")+goal("service")+success)
  expect((await checkResult(compile)).status).toBe("passed")
})
