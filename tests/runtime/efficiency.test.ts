import { test, expect, beforeEach, afterEach } from "bun:test"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { workspace, type Event } from "../../src"
import { schedule } from "../../src/runtime/scheduler"
import { toolMessage, visibleReads, type Turn } from "../../src/runtime/context/prune"
import { estimate } from "../../src/runtime/output/estimate"

let root:string, tools:Awaited<ReturnType<typeof workspace>>, turn:Turn, events:Event[]
const path="sample.java"
const row=(i:number)=>"line"+i+" "+"X".repeat(75)
beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),"pomelo-efficiency-"))
  tools=await workspace(root,{shell:true})
  turn={id:"task",messages:[]}
  events=[]
  await writeFile(join(root,path),Array.from({length:120},(_,i)=>row(i+1)).join("\n"))
})
afterEach(async()=>{tools.dispose();await rm(root,{recursive:true,force:true})})

async function request(name:string,args:object) {
  const raw=JSON.stringify(args)
  const call={id:String(turn.messages.length),type:"function" as const,function:{name,arguments:raw}}
  const [result]=await schedule([call],tools,AbortSignal.timeout(5000),e=>events.push(e),4,turn.id,undefined,visibleReads(turn))
  expect(call.function.arguments).toBe(raw)
  turn.messages.push({role:"assistant",content:null,tool_calls:[call]},toolMessage(result))
  return result
}
const read=(args:object={})=>request("read_file",{path,...args})

test("兼容常用区间写法，保留原始模型消息，拒绝歧义和越界",async()=>{
  for (const args of [{start:1,end:2},{offset:1,end:2},{ranges:[1,2]},{ranges:[[1,2]]}]) {
    const result=await read(args)
    expect(result.ok).toBeTrue()
    expect(result.args).toEqual({path,ranges:[{start:1,end:2}]})
    expect(result.output).toContain("2 | line2 ")
  }
  const multiple=await read({ranges:[[1,2],[6,7]]})
  expect(multiple.output).toContain("7 | line7 ")
  expect(multiple.output).not.toContain("3 | line3 ")
  for(const args of [{start:1},{end:2},{offset:1,end:2,limit:1},{start:1,end:2,ranges:[[1,2]]},{start:1,end:2,limit:1},
    {ranges:[1,2,3]},{ranges:[[2,1]]},{ranges:[[0,2]]},{ranges:[["1",2]]},
    {ranges:Array(13).fill([1,2])},{ranges:[1,2],bad:true},{path:"../sample",start:1,end:2}])
    expect((await read(args)).ok).toBeFalse()
})

test("搜索上下文超限可见，Shell 不会把其他工作目录静默改为根目录",async()=>{
  const result=await request("grep",{path,pattern:"^line9 ",context:15})
  expect(result.args).toMatchObject({context:8})
  expect(result.output).toContain("context capped at 8")
  expect(result.output).toContain("17- line17 ")
  expect(result.output).not.toContain("18- line18 ")
  expect((await request("grep",{path,pattern:"line",context:-1})).ok).toBeFalse()
  expect((await request("shell",{command:"echo ok",workdir:"."})).ok).toBeTrue()
  expect((await request("shell",{command:"echo ok",workdir:"sub"})).ok).toBeFalse()
})

test("跨工具只复用已显示的完整行，翻页、刷新、历史移除和版本变化后可重新获取",async()=>{
  const result=await request("grep",{path,pattern:"line",offset:5,limit:7})
  expect(result.matches?.length).toBe(7)
  const partial=await read({ranges:[[1,14]]})
  expect(partial.output).toContain("lines 5-11")
  expect(partial.output).toContain(row(4))
  expect(partial.output).toContain(row(12))
  expect(partial.output).not.toContain(row(9))
  expect((await read({refresh:true,limit:14})).output).toContain(row(9))
  expect((await read()).output).toContain("lines 1-14")
  turn.messages.splice(0)
  expect((await read({limit:14})).output).toContain(row(9))
  turn.messages.splice(0)
  await request("grep",{path,pattern:"line",limit:10})
  await writeFile(join(root,path),Array.from({length:10},(_,i)=>row(i+1)).join("\n")+"\nextra")
  expect((await read()).output).toContain(row(9))
  expect(JSON.stringify(turn.messages)).not.toContain(root)
})

test("搜索省略的尾空白和长行不能视作已读，跨文件不复用",async()=>{
  const source="hit"+"A".repeat(700)+"\n"+"hit"+"B".repeat(420)+"   \n"
  await writeFile(join(root,path),source)
  await writeFile(join(root,"second"),source)
  const result=await request("grep",{pattern:"hit"})
  expect(result.matches).toBeUndefined()
  expect((await read()).output).toBe(source)
  expect((await read({path:"second"})).output).toBe(source)
})

test("默认读过的文件再切换区间和分页只发新行，行号偏好、刷新和历史移除仍生效",async()=>{
  const page=await read()
  const last=page.coverage!.lines.at(-1)!.end
  expect(last).toBeGreaterThan(12)
  expect(last).toBeLessThan(90)
  const next=await read({offset:last+1,limit:10})
  expect(next.output).toContain(row(last+10))
  const section=await read({ranges:[[1,last+20]]})
  expect(section.output).toContain("lines 1-"+(last+10))
  expect(section.output).toContain((last+11)+" | "+row(last+11))
  expect(section.coverage?.lines).toEqual([{start:last+11,end:last+20}])
  const resumed=await read({offset:last+11,limit:18})
  expect(resumed.output).toContain("lines "+(last+11)+"-"+(last+20))
  expect(resumed.output).toContain(row(last+21))
  expect((await read({offset:last+11,limit:8,line_numbers:false})).output).toContain(row(last+11))
  expect((await read({ranges:[[1,10]],line_numbers:true})).output).toContain("1 | "+row(1))
  expect((await read({ranges:[[1,10]],refresh:true})).output).toContain(row(1))
  // 仅保留第二页的消息。首屏消失后不再跨格式省略。
  turn.messages=turn.messages.slice(2,4)
  expect((await read({ranges:[[last+1,last+10]]})).output).toContain(row(last+1))
  turn.messages=[]
  await read()
  await writeFile(join(root,path),"changed\n"+Array.from({length:20},(_,i)=>row(i+2)).join("\n"))
  const changed=await read({ranges:[[1,12]]})
  expect(changed.output).toContain("1 | changed")
  expect(changed.output).toContain(row(10))
})

test("接近首屏大小的单行文件仍完整送达，避免额外续读",async()=>{
  const text="中文".repeat(1000)
  await writeFile(join(root,path),text)
  expect((await read()).output).toBe(text)
})

test("宽泛首屏保留续读位置，显式范围可读更多，长命令结果可按 ID 找回",async()=>{
  const first=await read()
  expect(estimate(first.output)).toBeLessThanOrEqual(1800)
  const next=/offset=(\d+) total=120 snapshot=(\w+)/.exec(first.output)!
  const rest=await read({offset:Number(next[1]),snapshot:next[2]})
  expect(first.output.split("[more lines:")[0]+rest.output).toBe(Array.from({length:120},(_,i)=>row(i+1)).join("\n"))
  const search=await request("grep",{pattern:"line"})
  expect(estimate(search.output)).toBeLessThanOrEqual(1500)
  expect(search.output).toContain("more results: offset=")
  const shell=await request("shell",{command:"cat "+path})
  const id=/output_id=([a-f0-9-]+)/.exec(shell.output)![1]
  expect(estimate(shell.output)).toBeLessThanOrEqual(1600)
  expect((await request("read_tool_output",{output_id:id,offset:4200})).output).toContain(row(60))
  const metric=events.find(e=>e.type==="tool" && e.name==="shell")
  expect(metric).toMatchObject({truncated:true,sentTokens:estimate(shell.output)})
})

test("带行号的 Shell 重读按实际内容复用，变更行和回读原文保留",async()=>{
  await read({ranges:[[1,30]]})
  const command="nl -ba sample.java | sed -n '1,30p'"
  await writeFile(join(root,path),Array.from({length:30},(_,i)=>i===15?"changed":row(i+1)).join("\n")+"\n")
  const result=await request("shell",{command})
  expect(result.output).toContain("Already visible: lines 1-15")
  expect(result.output).toContain("changed")
  expect(result.output).toContain("Already visible: lines 17-30")
  const output_id=result.output.match(/output_id=([\da-f-]+)/)?.[1]
  expect(output_id).toBeDefined()
  const original=await request("read_tool_output",{output_id,limit:4000})
  expect(original.output).toContain(row(1))
  expect(original.output).toContain("changed")
  expect(original.output).toContain(row(30))
  expect(estimate(result.output)).toBeLessThan(estimate(original.output)/4)
  for (const args of [{command,verification:true},{command:command+"; printf done"}])
    expect((await request("shell",args)).output).toContain(row(1))
  turn.messages=[]
  expect((await request("shell",{command})).output).toContain(row(1))
  expect((await request("shell",{command})).output).toContain("Already visible")
})

test("单文件 cat、head、sed 只引用同路径完整原文，尾部换行、变化行和隐式输出保持可查",async()=>{
  const command="sed -n '12,40p' "+path
  await read({offset:12,limit:29})
  const repeated=await request("shell",{command})
  expect(repeated.output).toContain("Already visible: lines 12-40")
  const original=await request("read_tool_output",{output_id:repeated.output.match(/output_id=([\da-f-]+)/)![1]})
  const expected=Array.from({length:29},(_,i)=>row(i+12)+"\n").join("")
  expect(original.output).toBe("[offset=0 total="+expected.length+"]\n"+expected)
  const text=Array.from({length:35},(_,i)=>i===25?"changed":row(i+1)).join("\n")
  await writeFile(join(root,path),text)
  await writeFile(join(root,"copy"),text)
  const revised=await request("shell",{command:"cat "+path})
  expect(revised.output).toContain("Already visible: lines 12-25")
  expect(revised.output).toContain("changed")
  expect(revised.output).toContain("Already visible: lines 27-34")
  expect(revised.output).toContain(row(35))
  expect((await request("shell",{command:"cat copy"})).output).toBe(text)
  expect((await request("shell",{command:"head -n 25 copy"})).output).toContain("Already visible: lines 1-25")
  expect((await request("shell",{command:"sed -n 10,20p copy"})).output).toContain("Already visible: lines 10-20")
  for (const args of [{command:"cat copy",verification:true},{command:"cat copy && echo done"},{command:"cat copy | head -n 25"}])
    expect((await request("shell",args)).output).toContain(row(15))
  turn.messages=[]
  expect((await request("shell",{command:"head -n 25 copy"})).output).toContain(row(15))
})

test("被截断、部分列和省略的行不能当作完整源码",async()=>{
  await request("shell",{command:"cat "+path})
  expect((await request("shell",{command:"sed -n 59,80p "+path})).output).toContain(row(65))
  turn.messages=[]
  await read({column:2,limit:40})
  expect((await request("shell",{command:"head -n 25 "+path})).output).toContain(row(20))
})

test("多语言首屏只给出真实声明的行号，显式分页、原文和刷新不混入提示",async()=>{
  const samples=[
    ["py","# def fake(): pass","def amount():\n    return 123"],
    ["go","// func fake() {}","func (s Service) amount() int {\n  return 123\n}"],
    ["ts","// function fake() {}","export const amount = (): number => {\n  return 123\n}"],
    ["tsx","// function fake() {}","function amount() {\n  return <b>123</b>\n}"],
    ["js","// function fake() {}","class Owner {\n  amount() { return 123 }\n}"]
  ]
  for(const [suffix,comment,fn] of samples) {
    const name="source."+suffix
    const text=(comment+" "+"a".repeat(90)+"\n").repeat(90)+fn+"\n"
    await writeFile(join(root,name),text)
  }
  const pages=await Promise.all(samples.map(([suffix])=>read({path:"source."+suffix})))
  for (const [i,page] of pages.entries()) {
    const [suffix]=samples[i]
    const name="source."+suffix
    expect(page.output).toContain("Function ranges")
    expect(page.output).toContain(suffix==="js"?"amount 92-92":"amount 91-")
    expect(page.output.split("Function ranges").at(-1)).not.toContain("fake")
    expect(page.output).not.toContain("return 123")
    expect(estimate(page.output)).toBeLessThanOrEqual(1800)
    expect(page.coverage?.lines.at(-1)?.end).toBeLessThan(91)
    expect((await read({path:name,offset:91,limit:4})).output).toContain("123")
    expect((await read({path:name,line_numbers:false,refresh:true})).output).not.toContain("Function ranges")
  }
})
