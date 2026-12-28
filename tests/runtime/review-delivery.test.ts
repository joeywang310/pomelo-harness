import { test,expect } from "bun:test"
import { Completion } from "../../src/runtime/completion"
import { Session,workspace,type Event } from "../../src"
import { schedule } from "../../src/runtime/scheduler"
import { searchMiss } from "../../src/tools/command/targets"

const prompt="我刚才手动改了代码，你帮我检查下"
const plan={name:"update_plan",ok:true,callId:"p",output:"",args:{
  steps:[{text:"Maven 编译与单测",status:"unverified"}],reason:"未找到可执行文件"}}
const fail={name:"run_tests",ok:false,callId:"b",output:"",args:{goal:"compile"},
  observation:{target:"service",status:"failed" as const,summary:"编译错误"}}

test("审查报告可带验证缺口交付，要求修复、强制验证或真实写入时仍阻塞",()=>{
  for (const text of [prompt,"只审查代码，不要修改","审查未提交改动，允许执行离线编译。","review my changes"]) {
    const c=new Completion()
    c.setIntent(text)
    c.observe(plan)
    expect(c.inspect()).toBeUndefined()
    expect(c.limitation).toContain("未找到可执行文件")
    c.observe(fail)
    expect(c.limitation).toContain("编译错误")
    expect(c.hasFindings).toBeTrue()
    c.setIntent("并修复问题")
    expect(c.inspect()).toContain("Maven verification failed")
  }
  for (const text of ["检查代码并修改","检查代码并跑通测试","审查代码，编译必须通过","review and fix","review and run tests"]) {
    const c=new Completion()
    c.setIntent(text)
    c.observe(fail)
    expect(c.inspect()).toContain("failed")
  }
  const c=new Completion()
  c.setIntent(prompt)
  c.observe({...plan,args:{...plan.args,steps:[{text:"核对业务入口",status:"unverified"}]}})
  expect(c.inspect()).toContain("核对业务入口")
  c.observe({name:"edit_file",ok:true,args:{path:"a"},output:"written",callId:"e"})
  c.observe(fail)
  expect(c.inspect()).toContain("failed")
})

test("仅简单的只读检索无匹配可以继续，明确验证、错误和混合写入保持阻塞",async()=>{
  const command='cd . && echo "--- classes ---"; grep -n "noSuchInterfaceABCD" README.md | head -5; ls src | grep -i "nosuchaabb"; grep -n "notAnActualFunctionXYZ" README.md'
  expect(searchMiss(command,"exit 1")).toBeTrue()
  for (const unsafe of ["npm test | grep passed","echo test > a; grep b a","rg --pre=helper x","grep -q flag file",
    "grep $(command) file","grep a b || exit 1","git checkout file; grep x file"]) expect(searchMiss(unsafe,"exit 1")).toBeFalse()
  expect(searchMiss("grep x file","exit 2")).toBeFalse()
  const tools=await workspace(".",{shell:true})
  for (const verification of [false,true]) {
    const [result]=await schedule([{id:"a",type:"function",function:{name:"shell",arguments:JSON.stringify({command,verification})}}],tools,AbortSignal.timeout(5000))
    expect(result.ok).toBeFalse()
    const c=new Completion()
    c.observe(result)
    expect(!!c.inspect()).toBe(verification)
  }
  tools.dispose()
})

test("同一原因连续三次才终止，不同阻塞各自获得修正机会",()=>{
  const c=new Completion()
  for (const reason of ["搜索","缺少依赖","编译错误","搜索","编译错误","编译错误"]) expect(c.retry(reason)).toContain(reason)
  expect(()=>c.retry("编译错误")).toThrow("同一问题")
})

test("审查遇到搜索未命中后仍交给模型复核，正式答复包含完整发现",async()=>{
  const tools=await workspace(".",{shell:true})
  let n=0
  const events:Event[]=[]
  const session=new Session({tools,review:true,emit:e=>events.push(e),model:async(_,__,___,meter)=>{
    if (meter?.review) return {role:"assistant",content:'{"status":"completed"}'}
    if (!n++) return {role:"assistant",content:null,tool_calls:[
      {id:"a",type:"function",function:{name:"shell",arguments:JSON.stringify({command:"grep NoSuchEntryAAAA README.md"})}},
      {id:"b",type:"function",function:{name:"update_plan",arguments:JSON.stringify(plan.args)}}
    ]}
    return {role:"assistant",content:"保留审查发现，未运行编译。"}
  }},"test")
  await session.submit(prompt)
  expect(events.filter(e=>e.type==="retry")).toHaveLength(0)
  expect(events.filter(e=>e.type==="step" && e.review)).toHaveLength(1)
  expect(events.find(e=>e.type==="done")?.answer).toContain("保留审查发现")
  expect(events.find(e=>e.type==="notice")?.text).toContain("未找到可执行文件")
  session.dispose()
})
