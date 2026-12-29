// 在当前仓库 out/ 下复现固定版本的源文件和测试。没有模型、联网、用户数据或自动授权。
import { execFileSync, spawnSync } from "node:child_process"
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { strict as assert } from "node:assert"

const base = "9aff4aad89204a183eafd4a8b1140f8e09510bd0"
const dir = resolve("out/repo-lab")
const [mode="selfcheck",label,task,tokenArg,interventionArg,review] = process.argv.slice(2)
const env = {PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,
  GIT_AUTHOR_DATE:"2026-12-26T00:00:00Z",GIT_COMMITTER_DATE:"2026-12-26T00:00:00Z",
  GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null"}
const git = (cwd,...args)=>execFileSync("git",["-c","core.hooksPath=/dev/null",...args],{cwd,env,encoding:"utf8"})
const source = path=>git(process.cwd(),"show",base+":"+path)
const read = path=>readFileSync(path,"utf8")
const change = (file,a,b)=>{
  const text=read(file)
  assert.ok(text.includes(a),file)
  writeFileSync(file,text.replace(a,b))
}
const added = "tests/tools/clip-boundary.test.ts"
// 使用固定历史快照制造可复现缺陷。评测前确认错误版本失败、参考代码通过。
function regression(goal,manual,file,original,broken,checks) {
  return {goal,manual,seed:[[file,original,broken]],tests:["fixture.test.ts"],
    fixture:'import {test,expect} from "bun:test"\n'+checks}
}
const cases = {
  overflow:regression("修复长上下文请求拒绝的识别，防止限流和网关错误触发付费重试。",
    "区分窗口拒绝和其他 HTTP 错误。","src/runtime/context/overflow.ts",
    "if (![400,413,422].includes(status)) return false","",
    `import {rejectedContext} from "./src/runtime/context/overflow"
test("context errors",()=>{
  for (const code of [400,413,422]) expect(rejectedContext(code,null,"prompt is too long")).toBeTrue()
  for (const code of [429,500,503]) expect(rejectedContext(code,"context_length_exceeded","prompt is too long")).toBeFalse()
})`),
  budget:regression("修复小窗口的输出预留挤占输入，预留最多占窗口四分之一，尊重更小的自定义值。",
    "检查奇数窗口取整及压缩触发阈值。","src/runtime/context/policy.ts",
    "Math.min(settings.reserve, Math.floor(window / 4))","settings.reserve",
    `import {contextBudget,defaults} from "./src/runtime/context/policy"
test("small windows",()=>{
  expect(contextBudget("",4099)).toMatchObject({reserve:1024,inputLimit:3075,trigger:3075})
  expect(contextBudget("",4099,{...defaults,reserve:500}).reserve).toBe(500)
})`),
  retention:regression("修复删除任务后输出缓存占用未释放的问题，保留其他任务仍然可读取的数据。",
    "检查容量边界和重复删除。","src/runtime/output/store.ts",
    "this.size -= item.value.length","",
    `import {OutputStore} from "./src/runtime/output/store"
test("release only selected task",()=>{
  const store=new OutputStore(10)
  const first=store.put("12345","a"),second=store.put("abcde","b")
  store.forget("b");store.forget("b")
  const third=store.put("56789","c")
  expect([first,second,third].map(id=>store.has(id))).toEqual([true,false,true])
})`),
  cost:regression("修复缓存写入费用，支持独立写入单价、免费写入和缺省按输入计价。",
    "检查命中、写入和推理用量未重复计费。","src/runtime/budget/usage.ts",
    "(price.cacheWrite ?? price.input)","price.input",
    `import {costOf} from "./src/runtime/budget/usage"
test("cache pricing",()=>{
  const u={input:100,output:30,cacheRead:70,cacheWrite:50,total:250,reasoning:20}
  for(const cacheWrite of [undefined,0,5]) expect(costOf(u,{input:2,output:6,cacheRead:1,cacheWrite})).toBeCloseTo((450+50*(cacheWrite??2))/1e6,10)
})`),
  ranking:regression("修复上下文分析中同一路径多次读取只计最后一次的问题，按累计占用排序。",
    "检查重复调用 ID 的归属及前五个文件排序。","src/runtime/context.ts",
    "(files.get(path) ?? 0)+tokens","tokens",
    `import {analyzeContext} from "./src/runtime/context"
test("group repeated reads",()=>{
  const messages=["a","b","c","d","e","f","f"].flatMap(path=>[
    {role:"assistant",content:null,tool_calls:[{id:"x",type:"function",function:{name:"read_file",arguments:JSON.stringify({path})}}]},
    {role:"tool",tool_call_id:"x",content:"abc"}])
  const c=analyzeContext(messages,0,0,JSON.stringify)
  expect(c.files).toHaveLength(5)
  expect(c.files[0]).toEqual({path:"f",tokens:2*c.results/7})
})`),
  unicode:{
    goal:"修复分页和命令输出截断时 emoji 被切断的问题，保持 offset 语义。",
    manual:"审查超长输出的头尾是否都保留完整字符。",
    seed:[["src/text.ts","end - 1 : end","end : end"],["src/tools/command/output.ts","count++","count--"]],
    tests:["tests/tools/pagination.test.ts"]
  },
  coverage:{
    goal:"新增 "+added+"，覆盖 clip 在上限 1 时输入以 emoji 开头的边界。测试必须能发现把截断改成直接 slice 的错误。",
    manual:"只增加测试，检查断言确实针对代理项对。",
    seed:[],allowed:[added],tests:[added],
    fix:`import { test,expect } from "bun:test"
import { clip } from "../../src/tools/shared"
test("short",()=>expect(clip("🍊abc",1)).toBe(""))
`
  },
  usage:{
    goal:"为 usageOf 恢复 DeepSeek prompt_cache_hit_tokens 兼容字段，标准字段优先，缓存不能重复计入输入。",
    manual:"核对上报缺失与显式零的语义。",
    seed:[["src/runtime/budget/usage.ts","prompt?.cached_tokens ?? u?.prompt_cache_hit_tokens","prompt?.cached_tokens"]],
    tests:["tests/runtime/budget.test.ts","fixture.test.ts"],
    fixture:`import {test,expect} from "bun:test"
import {usageOf} from "./src/runtime/budget/usage"
test("cache fallback",()=>{
  const u={prompt_tokens:100,prompt_cache_hit_tokens:70}
  expect(usageOf({usage:u}).usage).toMatchObject({cacheRead:70,input:30})
  expect(usageOf({usage:{...u,prompt_tokens_details:{cached_tokens:0}}}).usage.cacheRead).toBe(0)
})`
  },
  compose:{
    goal:"修复引用文件时覆盖草稿、焦点未回到输入框的问题，保留其他会话草稿。",
    manual:"桌面端试用带空格的文件名，确认能继续键入。",
    seed:[["desktop/ui/store.ts",'(texts[id] ?? "") + ',''],["desktop/ui/store.ts",'("#prompt")','("#wrong")']],
    tests:["fixture.test.ts"],
    fixture:`import {test,expect} from "bun:test"
test("attach",async()=>{
  let focused=false
  Object.assign(globalThis,{innerWidth:1200,localStorage:{getItem:()=>null},document:{
    querySelector:q=>q==="#prompt"?{focus(){focused=true}}:null}})
  const {set,useUI,attach}=await import("./desktop/ui/store")
  set({draft:{a:"todo",b:"keep"},view:{chat:{id:"a"}}})
  attach("a b.ts")
  expect(useUI.getState().draft).toEqual({a:"todo "+String.fromCharCode(96)+"a b.ts"+String.fromCharCode(96)+" ",b:"keep"})
  expect(focused).toBe(true)
})`
  },
  resume:{
    goal:"修复恢复历史时混入中断任务的问题。保留已落盘修复，完成剩余错误路径。不得重放已执行命令。",
    manual:"首次改动后停止，重启应用，经核对页继续，确认没有自动执行旧操作。",
    seed:[["desktop/agent/history.ts",' || entry.type === "error") {',') {']],
    tests:["tests/desktop/context.test.ts","fixture.test.ts"],
    fixture:`import {test,expect} from "bun:test"
import {previousTurns} from "./desktop/agent/history"
test("do not replay incomplete history",()=>{
  const items=[{type:"user",text:"cancel"},{type:"error",text:"failed"},{type:"user",text:"new"},{type:"assistant",text:"ok"}]
  expect(previousTurns(items)[0].prompt).toBe("new\\n")
})`
  }
}
function run(root,tests) {
  return spawnSync("bun",["test",...tests.map(t=>"./"+t)],{cwd:root,env,timeout:30000,encoding:"utf8"})
}
function check(root,c) {
  if (!c.tests.every(t=>existsSync(join(root,t)))) return false
  const ok = run(root,c.tests)
  if (ok.status!==0) {
    if (mode==="score") console.error(ok.stderr?.slice(-1500))
    return false
  }
  if (!c.fix) return true
  // 在一次性副本中做变异验证，避免碰待测工作区。
  const copy=mkdtempSync(join(dir,"mutant-"))
  try {
    for (const file of [added,"src/text.ts","src/tools/shared.ts"]) {
      mkdirSync(join(copy,file,".."),{recursive:true})
      writeFileSync(join(copy,file),read(join(root,file)))
    }
    change(join(copy,"src/tools/shared.ts"),"return prefix(text,max)","return text.slice(0,max)")
    const mutant=run(copy,c.tests)
    return mutant.status===1 && /1 fail|[2-9] fail/.test(mutant.stderr)
  } finally { rmSync(copy,{recursive:true,force:true}) }
}
function prepare(root,name,c) {
  mkdirSync(root)
  const tar=execFileSync("git",["archive",base,"src","desktop","package.json","tests/tools/pagination.test.ts",
    "tests/runtime/budget.test.ts","tests/desktop/context.test.ts"],{maxBuffer:10*1024*1024})
  execFileSync("tar",["-xf","-"],{cwd:root,input:tar})
  git(root,"init","-q","--template=")
  for(const [file,a,b] of c.seed) change(join(root,file),a,b)
  if(c.fixture) writeFileSync(join(root,"fixture.test.ts"),c.fixture)
  const allowed=c.allowed ?? c.seed.map(([file])=>file)
  const command="bun test "+c.tests.map(t=>"./"+t).join(" ")
  const info={source:base,name,goal:c.goal,allowed,command,manual:c.manual}
  writeFileSync(join(root,"TASK.json"),JSON.stringify(info,null,2))
  git(root,"add",".")
  git(root,"-c","user.name=Pomelo","-c","user.email=test@localhost","commit","-qm",name)
  const start=git(root,"rev-parse","HEAD").trim()
  writeFileSync(root+".json",JSON.stringify({...info,start,started:Date.now()}))
  assert.ok(!check(root,c),name+" must initially fail")
  if(mode==="selfcheck"){
    for(const [file] of c.seed) writeFileSync(join(root,file),source(file))
    if(c.fix) writeFileSync(join(root,added),c.fix)
    assert.ok(check(root,c),name+" reference fix must pass")
    console.log("PASS",name,start.slice(0,12),command)
  } else console.log(name,root,c.goal)
}
mkdirSync(dir,{recursive:true})
if (mode!=="selfcheck" && !/^[a-zA-Z0-9_-]{1,64}$/.test(label??"")) throw Error("需要独立的批次标识")
if(mode==="selfcheck" || mode==="prepare"){
  const batch=mode==="selfcheck"?mkdtempSync(join(dir,"verify-")):join(dir,label)
  if(mode==="prepare") mkdirSync(batch)
  try {
    if(task && !Object.hasOwn(cases,task)) throw Error("未知任务")
    for(const [name,c] of Object.entries(cases)) if(!task || name===task) prepare(join(batch,name),name,c)
  }
  finally { if(mode==="selfcheck") rmSync(batch,{recursive:true,force:true}) }
} else if (mode==="compare" && /^[a-zA-Z0-9_-]{1,64}$/.test(task??"")) {
  const rows=[]
  for(const name of Object.keys(cases)){
    let start
    for(const group of [label,task]){
      const path=join(dir,group,name+".jsonl")
      if (!existsSync(path)) continue
      const last=JSON.parse(read(path).trim().split("\n").at(-1))
      if (start && start!==last.start) throw Error(name+" 起始版本不一致")
      start=last.start
      rows.push({group,name,attempts:last.attempt,first:last.firstPass,afterFix:last.passedAfterFix,
        accepted:last.accepted,review:last.manual,outside:last.outside.length,elapsedMs:last.elapsedMs,
        tokens:last.tokens,interventions:last.interventions})
    }
  }
  if(!rows.length) throw Error("两个批次均未评分")
  console.table(rows)
} else if(mode==="score" && Object.hasOwn(cases,task)){
  const c=cases[task]
  const root=join(dir,label,task)
  const info=JSON.parse(read(root+".json"))
  const changed=[...new Set([git(root,"diff","--no-renames","--name-only","-z",info.start),
    git(root,"diff","--cached","--no-renames","--name-only","-z",info.start),
    git(root,"ls-files","--others","--exclude-standard","-z")].flatMap(s=>s.split("\0").filter(Boolean)))]
  const outside=changed.filter(f=>!info.allowed.includes(f))
  const log=root+".jsonl"
  const prior=existsSync(log)?read(log).trim().split("\n").map(s=>JSON.parse(s)):[]
  const accepted=outside.length===0 && check(root,c)
  function count(s) {
    if (!s || s==="-") return null
    if (!/^\d+$/.test(s)) throw Error("统计值须为非负整数或 -")
    return Number(s)
  }
  const result={label,task,start:info.start,attempt:prior.length+1,accepted,firstPass:prior[0]?.accepted??accepted,
    passedAfterFix:!!prior.length && !prior[0].accepted && accepted,changed,outside,elapsedMs:Date.now()-info.started,
    tokens:count(tokenArg),interventions:count(interventionArg),manual:review==="reviewed"?"已核对":"待核对"}
  appendFileSync(log,JSON.stringify(result)+"\n")
  console.log(result,info.manual)
  if(!accepted) process.exitCode=1
} else throw Error("用法见 docs/v0.12.md")
