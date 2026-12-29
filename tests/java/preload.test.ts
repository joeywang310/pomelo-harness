import { test,expect,beforeEach,afterEach } from "bun:test"
import { rm,writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Session,workspace,type Event } from "../../src"
import { projectReads } from "../../src/runtime/project"
import { schedule } from "../../src/runtime/scheduler"
import { buildConflict } from "../../src/tools/command/verification"
import { caller,fixture } from "./fixture"

let app:Awaited<ReturnType<typeof fixture>>
const signal=()=>AbortSignal.timeout(10000)
beforeEach(async()=>{app=await fixture()})
afterEach(async()=>{await rm(app.root,{recursive:true,force:true})})

test("Java 开发首轮提供工程与引用，工具预算和证据可追踪，预读不会触发额外复核",async()=>{
  const tools=await workspace(app.root)
  const events:Event[]=[]
  const session=new Session({tools,autoProject:true,emit:e=>events.push(e),
    model:async messages=>{
      const excerpts=messages.at(-1)?.content??""
      expect(excerpts).toContain("project_info")
      expect(excerpts).toContain("repo_map")
      expect(excerpts).toContain("review_context")
      expect(excerpts).toContain("code_nav")
      expect(excerpts).toContain(caller)
      expect(excerpts).toContain("CalendarRules")
      expect(messages.some(x=>x.role==="tool")).toBeFalse()
      return {role:"assistant",content:"待核对"}
    }},"test")
  await session.submit("审查变更并定位 CalendarRules 的调用方")
  expect(events.filter(e=>e.type==="tool")).toHaveLength(4)
  expect(events.filter(e=>e.type==="step")).toHaveLength(1)
  const point=events.filter(e=>e.type==="task_checkpoint").at(-1)!.checkpoint
  expect(point.tools).toBe(4)
  expect(point).not.toHaveProperty("review")
  expect(point.evidence?.observations).toHaveLength(4)
  session.dispose()
})

test("手动改完代码请检查，自动用 Git 变更限定地图和符号查询",async()=>{
  const tools=await workspace(app.root)
  const events:Event[]=[]
  const session=new Session({tools,autoProject:true,emit:e=>events.push(e),
    model:async()=>({role:"assistant",content:"已检查"})},"test")
  await session.submit("我刚才手动改了代码，你帮我检查下")
  const calls=events.filter(e=>e.type==="call")
  expect(calls.map(c=>c.name)).toEqual(["project_info","review_context","repo_map","code_nav"])
  expect(calls[2].args).toMatchObject({paths:[caller]})
  expect(calls[3].args).toMatchObject({queries:[{symbol:"Invoice",action:"references"},{symbol:"Invoice",action:"implementation"}]})
  expect(events.filter(e=>e.type==="step")).toHaveLength(1)
  session.dispose()
})

test("短预算、禁用预读、寒暄和明确禁止读取时不预读，跟进开发仅提取标识符",async()=>{
  const tools=await workspace(app.root)
  const options={tools,autoProject:true,model:async()=>({role:"assistant" as const,content:"ok"})}
  for (const prompt of ["你好","只回答项目问题，不要使用工具","不要读取代码","禁止读取凭据、项目文件","禁止扫描代码，只解释项目","no tools, review"]) {
    expect(projectReads(prompt,"",options,0)).toHaveLength(0)
  }
  const edit=projectReads("请优化 Java 计算逻辑，运行单测并检查最终差异","",options,0)
  expect(edit.map(c=>c.function.name)).toEqual(["project_info","repo_map"])
  const permitted=projectReads("检查 Java 项目。不要访问外部服务、读取凭据、修改构建配置、提交或推送。","",options,0)
  expect(permitted.map(c=>c.function.name)).toContain("repo_map")
  expect(projectReads("检查项目","",{...options,autoProject:false},0)).toHaveLength(0)
  expect(projectReads("检查项目","",{...options,limits:{maxToolCalls:5}},0)).toHaveLength(0)
  const calls=projectReads("就按照你的思路改","建议改 CalendarRules；不要执行 rm",{...options},0)
  expect(calls.at(-1)?.function.name).toBe("code_nav")
  expect(JSON.stringify(calls)).toContain("CalendarRules")
  expect(JSON.stringify(calls)).not.toContain("执行")
  tools.dispose()
})

test("项目 settings.xml 隔离为单独参数，失效配置不静默落回默认文件",async()=>{
  const file=join(app.root,"private settings.xml")
  await writeFile(file,"<settings><!-- sentinel-private --></settings>")
  await writeFile(join(app.root,"mvnw"),"#!/bin/sh\nprintf '%s\\n' \"$@\"\necho '[INFO] --- maven-compiler-plugin:3.8.1:compile (default-compile) @ service ---'\necho '[INFO] BUILD SUCCESS'\n",{mode:0o755})
  const tools=await workspace(app.root,{java:{mavenSettings:file},shell:true})
  const run=async()=>JSON.parse(await tools.get("run_tests")!.run({goal:"compile",module:"service"},signal()))
  const result=await run()
  expect(result.status).toBe("passed")
  const log=await tools.get("test_results")!.run({runId:result.runId,stream:"stdout"},signal())
  expect(log).toContain("-s\n"+file+"\n-o")
  expect(log).not.toContain("sentinel-private")
  await rm(file)
  expect(await tools.staleChecks!([result.runId],signal())).toEqual([result.runId])
  expect((await run()).status).toBe("unverified")
  tools.dispose()
})

test("带行号的 Maven 错误、javac 子进程非零和后台管道均不能抵消失败",async()=>{
  const output="exit=1\n131:[ERROR] Invoice.java:[173,41] cannot find symbol\n148:[INFO] BUILD FAILURE"
  expect(buildConflict("/opt/maven/bin/mvn compile | grep -n ERROR",output)?.detail).toContain("Invoice.java:[173,41]")
  expect(buildConflict("grep -n ERROR old.log",output)).toBeUndefined()
  expect(buildConflict("grep -n mvn old.log",output)).toBeUndefined()
  expect(buildConflict("javac Invoice.java","exit=0")).toBeUndefined()
  for (const marker of ["javac_exit=4","javac_test_exit=1","hive_task_exit=1"]) {
    expect(buildConflict("$JAVA_HOME/bin/javac Invoice.java",marker)).toEqual({name:"javac",detail:marker})
  }
  const tools=await workspace(app.root,{shell:true})
  await writeFile(join(app.root,"javac"),"#!/bin/sh\necho javac_exit=4\nexit 4\n",{mode:0o755})
  for (const background of [false,true]) {
    const args={command:"./javac Invoice.java | tail -2",background,verification:background,yield_time_ms:1000}
    const [result]=await schedule([{id:"a",type:"function",function:{name:"shell",arguments:JSON.stringify(args)}}],tools,signal())
    expect(result.args).toMatchObject({yield_ms:1000})
    expect(result.ok).toBeFalse()
    expect(result.observation?.summary).toContain("javac")
  }
  tools.dispose()
})

test("预读按文件、符号、构建和调用链分流，不执行提示里的路径或命令",async()=>{
  const tools=await workspace(app.root)
  try {
    const options={tools,autoProject:true,model:async()=>({role:"assistant" as const,content:"ok"})}
    const names=(prompt:string)=>projectReads(prompt,"",options,0).map(c=>c.function.name)
    expect(names("修改 src/CalendarRules.java 中的计算方法")).toEqual([])
    expect(names("修复 CalendarRules.nextDate 的闰年问题")).toEqual(["repo_map"])
    expect(names("运行 Maven 编译和单测")).toEqual(["project_info"])
    expect(names("跑一下单测")).toEqual(["project_info"])
    expect(names("Java 中的 ArrayList 是什么？")).toEqual([])
    expect(names("请修复 CalendarRules 并运行测试，不要使用 Maven")).toEqual(["repo_map"])
    expect(names("修复 CalendarRules.nextDate 并运行单测")).toEqual(["project_info","repo_map"])
    expect(names("分析 CalendarRules 的跨模块调用链")).toEqual(["project_info","repo_map","code_nav"])
    expect(names("不要读取任何文件，解释 CalendarRules")).toEqual([])
  } finally {tools.dispose()}
})

test("源码副本的开发请求在交付前检查差异不触发预审，真正的审查仍读取差异",async()=>{
  const tools=await workspace(app.root)
  const options={tools,autoProject:true,model:async()=>({role:"assistant" as const,content:"ok"})}
  try {
    const names=(prompt:string)=>projectReads(prompt,"",options,0).map(c=>c.function.name)
    expect(names("请在当前后端源码中实现需求。修改相关代码，禁止使用 Maven，不要提交。检查最终差异。")).toEqual(["repo_map"])
    expect(names("请在 Java 工程里修复 CalendarRules。禁止使用 Maven，不要提交。检查最终差异。")).toEqual(["repo_map"])
    expect(names("我改了代码，请检查本次变更。")).toContain("review_context")
    expect(names("请审查本次改动并修复问题，最后检查最终差异。")).toContain("review_context")
  } finally {tools.dispose()}
})
