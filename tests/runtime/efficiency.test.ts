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
  for (const args of [{start:1,end:2},{ranges:[1,2]},{ranges:[[1,2]]}]) {
    const result=await read(args)
    expect(result.ok).toBeTrue()
    expect(result.args).toEqual({path,ranges:[{start:1,end:2}]})
    expect(result.output).toContain("2 | line2 ")
  }
  const multiple=await read({ranges:[[1,2],[6,7]]})
  expect(multiple.output).toContain("7 | line7 ")
  expect(multiple.output).not.toContain("3 | line3 ")
  for(const args of [{start:1},{start:1,end:2,ranges:[[1,2]]},{start:1,end:2,limit:1},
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
