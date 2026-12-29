import { test, expect } from "bun:test"
import { Session, workspace, type Event } from "../../src"
import type { Reply } from "../../src/providers/model"
import { Completion } from "../../src/runtime/completion"
import { schedule, type Outcome } from "../../src/runtime/scheduler"
import { lookupMiss } from "../../src/tools/command/targets"
import { failedTests } from "../../src/tools/command/verification"

const probe="ls -l absent-local-runner && sed -n '1,160p' absent-local-runner"
const failed=(command:string, verification=false):Outcome=>({
  name:"shell",args:{command,verification},callId:"id",ok:false,output:"Exit 1"
})
const resolve=(...resolved:string[]):Outcome=>({
  name:"update_plan",args:{steps:[{text:"done",status:"completed"}],reason:"superseded",resolved},
  callId:"p",ok:true,output:"done"
})

test("仅静态只读探测并且退出原因匹配才算未找到",()=>{
  const output="ls: absent-local-runner: No such file or directory\n"
  expect(lookupMiss(probe,"exit 1",output)).toBeTrue()
  const locate="pwd && git status --short && ls -l absent-local-runner"
  expect(lookupMiss(locate,"exit 1","/work dir\n"+output)).toBeTrue()
  expect(lookupMiss(locate,"exit 1","/work\nfatal: git failed\n"+output)).toBeFalse()
  expect(lookupMiss(locate+" && make test","exit 1","/work\n"+output)).toBeFalse()
  expect(lookupMiss("ls -l absent","exit 2","ls: cannot access 'absent': No such file or directory")).toBeTrue()
  expect(lookupMiss("command -v not-present","exit 1","")).toBeTrue()
  expect(lookupMiss("which not-present","exit 1","")).toBeTrue()
  for(const cmd of ["ls foo && javac A.java","ls foo | cat","ls foo || false","cat foo; exit 1",
    "ls $(echo foo)","ls foo >log","sed -i s/a/b/ file","ls foo && sed -n '1e' foo","test -e file","grep -q x file"])
    expect(lookupMiss(cmd,"exit 1",output)).toBeFalse()
  for(const msg of ["","ls: x: Permission denied",output+"cat: q: Permission denied","not found"])
    expect(lookupMiss(probe,"exit 1",msg)).toBeFalse()
  expect(lookupMiss(probe,"exit 127",output)).toBeFalse()
})

test("前后台均保留探测失败日志，显式验收不能靠计划说明抹除",async()=>{
  const tools=await workspace(".",{shell:true})
  try {
    for (const background of [false,true]) for(const verification of [false,true]) {
      const [result]=await schedule([{id:"cmd",type:"function",function:{
        name:"shell",arguments:JSON.stringify({command:probe,verification,background,yield_ms:1000})
      }}],tools,AbortSignal.timeout(5000))
      const c=new Completion()
      if (!background) expect(result.ok).toBeFalse()
      else expect(result.command?.status).toMatch(/^exit [12]$/)
      c.observe(result)
      expect(!!c.inspect()).toBe(verification)
      c.observe(resolve("shell "+probe,"command-1"))
      expect(!!c.inspect()).toBe(verification)
      c.observe({...failed(probe,true),ok:true})
      expect(c.inspect()).toBeUndefined()
    }
  } finally {tools.dispose()}
})

test("可执行文件不在当前目录也可直接完成，不触发额外模型请求",async()=>{
  const tools=await workspace(".",{shell:true})
  const events:Event[]=[]
  const calls=[probe,"command -v sh"]
  let n=0
  const session=new Session({tools,emit:e=>events.push(e),model:async messages=>{
    if(n===1) expect(messages.at(-1)?.content).not.toContain("update_plan")
    const command=calls[n++]
    const reply:Reply=command ? {role:"assistant",content:null,tool_calls:[
      {type:"function",id:"call"+n,function:{name:"shell",arguments:JSON.stringify({command})}}
    ]} : {role:"assistant",content:"resolved"}
    return reply
  }},"test")
  try {
    await session.submit("定位命令")
    expect(n).toBe(3)
    expect(events.filter(e=>e.type==="retry")).toHaveLength(0)
    expect(events.some(e=>e.type==="tool" && !e.ok && e.observation?.status==="observed")).toBeTrue()
  } finally {session.dispose()}
})

test("辅助脚本当轮收到短编号，不同命令不互相清除，编号不跨失败复用",()=>{
  const c=new Completion()
  const first=failed("node probe.js")
  c.observe(first)
  expect(c.shellAdvice([first])).toContain("command-1")
  c.observe({...failed("git status"),ok:true})
  expect(c.inspect()).toContain("node probe.js")
  c.observe(resolve("command-1"))
  expect(c.inspect()).toBeUndefined()
  c.observe(first)
  c.observe(resolve("command-1"))
  expect(c.inspect()).toContain("command-2")
  c.observe({...first,ok:true})
  expect(c.inspect()).toBeUndefined()
})

test("JUnit 失败不能被声明已解决，报告在大段输出中也能被识别",async()=>{
  expect(failedTests("[ERROR] Tests run: 20, Failures: 0, Errors: 1")).toBeTrue()
  expect(failedTests("Tests run: 20, Failures: 0, Errors: 0")).toBeFalse()
  const tools=await workspace(".",{shell:true})
  const command="printf '%9000s\\nTests run: 10,  Failures: 1\\n%9000s' a b; exit 1"
  try {
    const [result]=await schedule([{type:"function",id:"cmd",function:{name:"shell",arguments:JSON.stringify({command})}}],tools,AbortSignal.timeout(5000))
    expect(result.failedTests).toBeTrue()
    const c=new Completion()
    c.observe(result)
    c.observe(resolve("shell "+command))
    expect(c.inspect()).toContain("must rerun")
    c.observe({...result,ok:true,failedTests:false})
    expect(c.inspect()).toBeUndefined()
  } finally {tools.dispose()}
})

test("旧后台结果晚到，不能抹掉新失败也不能推翻新成功",()=>{
  for(const ok of [false,true]) {
    const c=new Completion()
    const command={command:"npm test",verification:true,status:"running"}
    c.observe({...failed(command.command),ok:true,command})
    c.observe({...failed(command.command,true),ok})
    command.status=ok?"exit 1":"exit 0"
    expect(!!c.inspect()).toBe(!ok)
  }
})
