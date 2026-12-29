import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Session, type Event, type TurnResult, workspace } from "../../src"
import type { Reply } from "../../src/providers/model"

const answer = (content:string):Reply => ({ role:"assistant", content })
const batch = (...jobs:[string,object][]):Reply => ({
  role:"assistant", content:null,
  tool_calls:jobs.map(([name,args],i)=>({ id:String(i),type:"function",function:{ name,arguments:JSON.stringify(args) } }))
})

test("验收失败期间的插话不会冲掉失败证据或提前交付", async () => {
  for (const fail of [false,true]) for (const steer of [false,true]) {
    const history:string[][] = [], events:Event[] = []
    let checks = 0
    const session = new Session({
      tools:new Map(), emit:e=>events.push(e),
      model:async h=>{ history.push(h.map(m=>m.content ?? "")); return answer("draft"+history.length) },
      check:async()=>{
        if (!checks++) {
          if (steer) session.steer("补充","A")
          if (fail) return "bad"
        }
      }
    },"sys")
    await session.submit("start","A")
    expect(history.length).toBe(steer || fail ? 2 : 1)
    expect(history.at(-1)!.filter(v=>v==="补充")).toHaveLength(Number(steer))
    expect(history.at(-1)!.filter(v=>v.includes("failed: bad"))).toHaveLength(Number(fail))
    expect(events.filter(e=>e.type==="done")).toEqual([{type:"done",answer:"draft"+history.length}])
    expect(events.filter(e=>e.type==="turn_ended").map(e=>e.result)).toEqual([{
      turnId:"A",status:"completed",acceptance:"passed",pendingJobs:0,
      steps:{main:history.length,summary:0}
    }])
  }
})

test("普通插话继续当前批次，重判保留配对并跳过未开始的写入", async()=>{
  const root = await mkdtemp(join(tmpdir(),"pomelo-turn-"))
  try {
    for (const mode of ["steer","replan"] as const) {
      const file = join(root,"a")
      await writeFile(file,"old")
      const tools = await workspace(root,{ write:true })
      let step = 0
      const session = new Session({tools, model:async h=>{
        if (!step++) return batch(["read_file",{path:"a"}],["write_file",{path:"a",content:"new"}])
        expect(h.slice(-3).map(m=>m.role)).toEqual(["tool","tool","user"])
        expect(JSON.parse(h.at(-2)!.content!).skipped).toBe(mode==="replan" ? true : undefined)
        expect(h.at(-1)?.content).toBe("先别写")
        return answer("ok")
      }, emit:e=>{ if(e.type==="tool" && e.name==="read_file") session.steer("先别写","A",mode) }},"test")
      await session.submit("start","A")
      expect(await readFile(file,"utf8")).toBe(mode==="replan" ? "old" : "new")
      expect(step).toBe(2)
    }
  } finally { await rm(root,{recursive:true,force:true}) }
})

test("请求返回前重判使整批失效，过期任务不能控制下一项",async()=>{
  let step = 0
  const session = new Session({tools:new Map(),model:async h=>{
    if (!step++) {
      session.steer("换方向","A","replan")
      return batch(["shell",{command:"noop"}])
    }
    if (step===2) expect(JSON.parse(h.at(-2)!.content!).skipped).toBeTrue()
    if (step===3) {
      expect(()=>session.cancel("A")).toThrow("原任务")
      expect(()=>session.steer("错误","A")).toThrow("原任务")
    }
    return answer("ok")
  }},"sys")
  await session.submit("first","A")
  await session.submit("second","B")
  expect(step).toBe(3)
})

test("取消或失败后交互队列暂停，显式恢复，每个任务只发一次终态",async()=>{
  for (const cancel of [true,false]) {
    const results:TurnResult[] = []
    const s = new Session({tools:new Map(),pauseOnError:true,
      emit:e=>{if(e.type==="turn_ended")results.push(e.result)},
      model:async h=>{
        if (h.at(-1)?.content==="first") {
          await s.submit("second","B")
          if (cancel) s.cancel("A")
          else throw Error("failed")
        }
        return answer("ok")
      }},"sys")
    await expect(s.submit("first","A")).rejects.toThrow()
    expect(s.queuePaused).toBeTrue()
    expect(s.pending).toEqual(["second"])
    await s.resume()
    expect(results.map(t=>[t.turnId,t.status])).toEqual([["A",cancel?"cancelled":"failed"],["B","completed"]])
    expect(s.pending).toHaveLength(0)
  }
})

test("后台验证等待实际退出，错误退出码返回模型，常驻服务不阻塞",async()=>{
  for (const verification of [true,false]) {
    const tools = await workspace(".",{shell:true})
    let pid = "", step = 0
    const events:Event[] = []
    const session = new Session({tools,limits:{maxDurationMs:3000}, model:async()=>{
      if (!step++) return batch(["shell",{command:"echo ready; read line; exit 9",background:true,verification,yield_ms:500}])
      return answer("ok")
    },emit:e=>{
      events.push(e)
      if (e.type==="tool") pid=JSON.parse(e.output).process_id
      if (e.type==="verifying") void tools.get("write_stdin")!.run({process_id:pid,input:"go\n"},AbortSignal.timeout(1000))
    }},"sys")
    try {
      if (verification) {
        await expect(session.submit("test")).rejects.toThrow("exit 9")
        expect(events.some(e=>e.type==="done")).toBeFalse()
        expect(events.some(e=>e.type==="verifying")).toBeTrue()
      } else {
        await session.submit("test")
        expect(events.filter(e=>e.type==="turn_ended")[0].result.pendingJobs).toBe(1)
      }
    } finally { session.dispose() }
  }
})

test("后台验证通过才发布，等待期间可取消，进程随后清理",async()=>{
  for (const cancel of [false,true]) {
    const tools = await workspace(".",{ shell:true })
    const events:Event[]=[]
    let pid="", n=0
    const s = new Session({ tools,limits:{maxDurationMs:3000},
      model:async()=>n++ ? answer("finished") : batch(["shell",{
        command:"echo ready; read line; exit 0",background:true,verification:true,yield_ms:500
      }]),emit:e=>{
        events.push(e)
        if(e.type==="tool") pid=JSON.parse(e.output).process_id
        if(e.type==="verifying") {
          if(cancel) s.cancel()
          else void tools.get("write_stdin")!.run({process_id:pid,input:"ready\n"},AbortSignal.timeout(1000))
        }
      }},"sys")
    try {
      if(cancel) await expect(s.submit("test")).rejects.toThrow()
      else await s.submit("test")
      expect(events.filter(e=>e.type==="done")).toHaveLength(cancel?0:1)
      expect(events.filter(e=>e.type==="turn_ended").map(e=>e.result.status)).toEqual([cancel?"cancelled":"completed"])
      expect(events.some(e=>e.type==="verifying")).toBeTrue()
      const processes=await tools.get("process_list")!.run({},AbortSignal.timeout(1000))
      expect(processes).not.toContain("running")
    } finally { s.dispose() }
  }
})

test("禁用 Maven 后跳过专用工具及直接命令，明确重新允许后恢复",async()=>{
  const root=await mkdtemp(join(tmpdir(),"pomelo-maven-limit-"))
  await writeFile(join(root,"pom.xml"),"<project/>")
  const tools=await workspace(root,{shell:true})
  try {
    let count=0
    const session=new Session({tools,model:async h=>{
      count++
      if (count===1) {
        expect(h[0].content).toContain("User excluded Maven")
        return batch(["run_tests",{goal:"test"}],["shell",{command:"cd . && ./mvnw test"}],
          ["shell",{command:"git_status"}],["shell",{command:"printf 'mvn test'",yield_time_ms:20000}])
      }
      const results=h.filter(m=>m.role==="tool").map(m=>JSON.parse(m.content!))
      expect(results.slice(0,3).every(r=>r.skipped && !r.ok)).toBeTrue()
      expect(results[3]).toMatchObject({ok:true,output:"mvn test"})
      expect(h[0].content).toContain("prefer run_tests")
      return answer("done")
    },emit:e=>{if(e.type==="tool" && e.output==="mvn test") session.steer("现在允许使用 Maven","A")}},"test")
    await session.submit("请不要使用 Maven","A")
    expect(count).toBe(2)
  } finally {tools.dispose();await rm(root,{recursive:true,force:true})}
})
