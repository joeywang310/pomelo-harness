import { expect, test } from "bun:test"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { Message, Reply, ToolCall } from "../../src/providers/model"
import { workspace, Session, type Event } from "../../src"
import { schedule } from "../../src/runtime/scheduler"
import { ChangeRisk } from "../../src/runtime/risk"
import { visibleReads, toolMessage, pruneTools, type Turn } from "../../src/runtime/context/prune"
import { ContextManager } from "../../src/runtime/context/manager"
import { contextBudget } from "../../src/runtime/context/policy"
import { sections } from "../../src/tools/files/sections"
import { estimate } from "../../src/runtime/output/estimate"
import { agentPreset, storedAgent } from "../../desktop/settings/providers"

const call=(name:string,args:unknown):ToolCall=>({id:"id",type:"function",function:{name,arguments:JSON.stringify(args)}})
const batch=(name:string,args:unknown):Reply=>({role:"assistant",content:null,tool_calls:[call(name,args)]})
const answer=(content:string):Reply=>({role:"assistant",content})
const sig=()=>AbortSignal.timeout(5000)

test("ranges sort, merge and preserve line numbers, caps and continuation",()=>{
  const text=Array.from({length:600},(_,i)=>"row"+(i+1)).join("\n")
  const ranges=[{start:8,end:9},{start:1,end:2},{start:2,end:3},{start:4,end:4}]
  expect(sections(text,{ranges},"v").output).toBe("1 | row1\n2 | row2\n3 | row3\n4 | row4\n8 | row8\n9 | row9\n")
  expect(sections(text,{ranges:[{start:1,end:300},{start:380,end:600}]},"v").output).toContain("offset=580 total=600 snapshot=v")
  const clipped=sections(text,{ranges},"v",62)
  expect(clipped.output).toContain("offset=8")
  expect(clipped.output).toContain('next ranges only: [{"start":8,"end":9}]')
  expect(clipped.lines).toEqual([{start:1,end:4}])
  expect(()=>sections(text,{ranges,offset:1},"v")).toThrow("alone")
  expect(()=>sections(text,{ranges:[{start:3,end:2}]},"v")).toThrow("end")
  expect(()=>sections(text,{ranges:[{start:601,end:606}]},"v")).toThrow("600")
})

test("only reuse complete rows still visible in this task, never stale, refreshed or pruned bytes",async()=>{
  const root=await mkdtemp(join(tmpdir(),"pomelo-visible-"))
  const tools=await workspace(root)
  try {
    const text=Array.from({length:60},(_,i)=>"row"+(i+1)+" "+"X".repeat(110)).join("\n")
    await writeFile(join(root,"sample"),text)
    const turn:Turn={id:"t",messages:[]}
    const read=async(args:object)=>{
      const c=call("read_file",{path:"sample",...args})
      const [res]=await schedule([c],tools,sig(),undefined,4,turn.id,undefined,visibleReads(turn))
      turn.messages.push({role:"assistant",content:null,tool_calls:[c]},toolMessage(res))
      return res
    }
    const first=await read({ranges:[{start:1,end:20},{start:25,end:35}]})
    expect(first.ok).toBeTrue()
    const second=await read({ranges:[{start:10,end:30}]})
    expect(second.output).toContain("lines 10-20")
    expect(second.output).toContain("lines 25-30")
    expect(second.output).toContain("row23 ")
    expect(second.output).not.toContain("row12 ")
    expect(estimate(second.output)).toBeLessThan(estimate(first.output)/3)
    expect((await read({offset:1,limit:16,line_numbers:true,refresh:true})).output).toContain("row1 ")
    expect((await read({limit:10})).output).toContain("row1 ")
    expect(JSON.stringify(turn.messages)).not.toContain(root)
    expect(pruneTools([turn],"manual").count).toBeGreaterThan(0)
    expect((await read({ranges:[{start:1,end:16}]})).output).toContain("row1 ")
    await writeFile(join(root,"sample"),text.replace("row1 ","changed "))
    expect((await read({ranges:[{start:1,end:16}]})).output).toContain("changed ")
    expect((await read({ranges:[{start:1,end:16}],snapshot:first.observation!.snapshotId})).ok).toBeFalse()
    expect((await read({ranges:Array(13).fill({start:1,end:1})})).ok).toBeFalse()
  } finally {tools.dispose();await rm(root,{recursive:true,force:true})}
})

test("hot prefix uses measured input, respects the pressure threshold and a finite deferral",()=>{
  const policy=contextBudget("custom",1_048_576)
  const memory=new ContextManager("test")
  expect(memory.stage(86000,policy,true,58589)).toBeUndefined()
  expect(memory.stage(86000,policy,true,81000)).toBe("long")
  expect(memory.stage(120000,policy,true,59000)).toBe("long")
  expect(memory.stage(86000,contextBudget("custom",100000),true,50000)).toBe("auto")
})

test("risk requires a successful production change and avoids reminders for repeated signals",()=>{
  const risk=new ChangeRisk()
  const write=(path:string)=>({name:"write_file",args:{path,content:"x"},ok:true,callId:"id",output:"Updated"})
  for(const row of [write("FooTest.java"),write("tests/a.ts"),write("docs/payment.md"),{...write("a.java"),ok:false},
    {...write("a.java"),output:"Unchanged a.java"},{...write("a.java"),name:"read_file"}])
    expect(risk.observe([row],["修改权限和金额"])).toBeUndefined()
  expect(risk.active).toBeFalse()
  const patch="*** Begin Patch\n*** Update File: app.java\n@@\n-foo\n+bar\n*** Add File: PriceTest.java\n+amount\n*** End Patch"
  risk.observe([{...write(""),name:"apply_patch",args:{patch}}],[])
  expect(risk.active).toBeFalse()
  expect(risk.observe([write("b.java")],["金额"])).toContain("negative")
  expect(risk.observe([write("b.java")],["金额"])).toBeUndefined()
  expect(risk.observe([write("c.java")],["权限"])).toContain("isolation")
  expect(risk.reasons).toContain("多文件")
})

test("build authorization and gradual configuration rollout are not access control or database work",()=>{
  const risk=new ChangeRisk()
  const change={name:"write_file",args:{path:"Contest.java",content:"class Contest {}"},ok:true,callId:"id",output:"Updated"}
  risk.observe([change],["天润分类配置逐步迁移，修复分类树，已授权本次离线 Maven 编译与测试"])
  expect(risk.reasons).toBe("层级与异常节点")
  risk.observe([change],["调整授权策略，数据库迁移"])
  expect(risk.reasons).toContain("权限与身份")
  expect(risk.reasons).toContain("持久化与迁移")
})

test("多输入变更提示检查类型分支和输入顺序，测试命令选项不引出无关的缓存检查",()=>{
  const risk=new ChangeRisk()
  const change={name:"edit_file",args:{path:"input.py",old_string:"foo",new_string:"bar"},ok:true,callId:"id",output:"Updated"}
  expect(risk.observe([change],["Run pytest -p no:cacheprovider"])).toBeUndefined()
  expect(risk.observe([change],["Support multiple input types."])).toContain("reversed order")
  expect(risk.reasons).toBe("多输入与兼容性")
  expect(risk.observe([change],["支持多个字段"])).toBeUndefined()
})

test("old configs drop only step and review controls on load",()=>{
  for (const review of [true,false,"risk"]) {
    const original={mode:"ask",maxSteps:12,continuous:true,review,concurrency:3,limits:{maxTokens:30000}}
    expect(storedAgent.parse(original)).toEqual({mode:"ask",concurrency:3,limits:{maxTokens:30000}})
    expect(agentPreset.safeParse(original).success).toBeFalse()
  }
})

test("mixed tree check keeps prefix stable without a separate review request",async()=>{
  const root=await mkdtemp(join(tmpdir(),"pomelo-boundary-"))
  const tools=await workspace(root,{write:true})
  const requests:Message[][]=[],events:Event[]=[]
  const session=new Session({tools,emit:e=>events.push(e),model:async(messages,_,__,meter)=>{
    requests.push(structuredClone([...messages]))
    expect(meter?.noTools).toBeFalse()
    if (requests.length===1) return batch("write_file",{path:"Categories.java",content:"class Categories {}"})
    if (requests.length===2) return batch("read_file",{path:"Categories.java"})
    return answer("done")
  }},"system")
  try {
    await session.submit("修复分类树混合层级")
    expect(requests[1].at(-1)!.content).toContain("valid siblings")
    expect(requests[2].slice(0,requests[1].length)).toEqual(requests[1])
    expect(requests[2].at(-1)!.content).not.toContain("valid siblings")
    expect(requests.length).toBe(3)
    expect(events.some(e=>e.type==="notice" && e.text.includes("层级与异常节点"))).toBeFalse()
  } finally {session.dispose();await rm(root,{recursive:true,force:true})}
})

test("revisiting the same version suggests ranges once and never schedules extra calls",async()=>{
  const root=await mkdtemp(join(tmpdir(),"pomelo-paging-"))
  const tools=await workspace(root)
  let n=0
  const session=new Session({tools,model:async messages=>{
    if (n>0) expect(messages.at(-1)?.content?.includes("Same file revisited")).toBe(n===2)
    if (++n<=3) return batch("read_file",{path:"a.java",offset:n,limit:1})
    return answer("done")
  }},"system")
  try {
    await writeFile(join(root,"a.java"),"one\ntwo\nthree")
    await session.submit("read a.java")
    expect(n).toBe(4)
  } finally {session.dispose();await rm(root,{recursive:true,force:true})}
})

test("a concrete failure goes back for correction with full delivery instructions",async()=>{
  const root=await mkdtemp(join(tmpdir(),"pomelo-repair-"))
  const tools=await workspace(root,{write:true})
  let main=0
  const session=new Session({tools,model:async messages=>{
    if (++main===1) return batch("write_file",{path:"Amount.java",content:"class Amount {}"})
    if (main===2) return batch("update_plan",{steps:[{text:"verify",status:"pending"}]})
    if (main===4) {
      expect(messages.at(-1)?.content).toContain("self-contained answer")
      return batch("update_plan",{steps:[{text:"verify",status:"completed"}]})
    }
    return answer(main===3?"draft":"finished Amount.java")
  }},"system")
  try {
    await session.submit("修改金额计算")
    expect(main).toBe(5)
  } finally {session.dispose();await rm(root,{recursive:true,force:true})}
})
