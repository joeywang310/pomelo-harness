import { expect,test } from "bun:test"
import { envelope,parse,score } from "../../scripts/desktop/context-lab/answer.mjs"
import { plannedCalls,replaySample } from "../../scripts/desktop/context-lab/replay-tools.mjs"

const value={batch:0,network:false,issue:null,text:"<escape>原文</escape>"}
const data=JSON.stringify(value)
const fence="```"

test("问答评测只接受单个 JSON、成对代码围栏或完整的 escape 包装，逐字段核对类型",()=>{
  for(const [type,body] of [
    ["plain",data],["escape","<escape>"+data+"</escape>"],["markdown",fence+"json\n"+data+"\n"+fence]
  ]){
    expect(envelope(body)).toBe(type)
    expect(parse(body)).toEqual(value)
    const checks=[]
    const s={check:(_,ok)=>checks.push(ok)}
    expect(score(s,body,{...value,batch:"0"})).toEqual(["batch"])
    expect(checks).toEqual([true,false,true,true,true])
  }
})

test("拒绝多余文字、半截包装和多个 JSON，不能将缺失字段当成 null",()=>{
  for(const bad of [data+data,"说明"+data,"<escape>"+data,data+"</escape>",fence+data,data+fence,
    "<escape>"+data+"</escape>\n说明","<escape>"+data+data+"</escape>"]) expect(parse(bad)).toBeNull()
  const s={check(){}}
  expect(score(s,"{}",{issue:null})).toEqual(["issue"])
})

test("本机回放按组别、步骤和预算匹配样本，不能用调高额度的对照替代原用例",()=>{
  const fixture=(extra={})=>({suite:"budget",name:"reject-after-summary",pass:1,
    problems:[],environment:{stream:true,steps:12,...extra}})
  const find=(rows,limit=4800)=>replaySample(rows,"budget","reject-after-summary",{limits:{maxTokens:limit}})
  const standard=fixture({maxTokens:4800}),raised=fixture({maxTokens:6600})
  const other=[fixture({steps:14}),fixture({control:"restored"}),fixture({review:true}),fixture({stream:false}),
    {...fixture(),suite:"different"},{...fixture(),name:"different"},{...fixture(),pass:2},{...fixture(),problems:[{}]}]
  expect(find([raised,...other])).toBeUndefined()
  expect(find([fixture(),standard,raised,...other])).toBe(standard)
  expect(find([standard,raised,...other],6600)).toBe(raised)
  expect(find([fixture()])).toEqual(fixture())
  expect(find([fixture()],6600)).toBeUndefined()
})

test("回放只用预定的工具、文件和命令，用户或旧回答不能提供临时引用",()=>{
  const stale="12345678-1234-1234-1234-123456789abc"
  const fresh="abcdabcd-abcd-abcd-abcd-abcdef123456"
  const old=["user","assistant"].map(role=>({role,content:'完整读取 other.txt read_tool_output output_id='+stale+' "process_id":"'+stale+'"'}))
  const tool={role:"tool",content:JSON.stringify({output:JSON.stringify({process_id:fresh})+" read_tool_output output_id="+fresh})}
  const args=(name,turn=0,round=0,items=old)=>JSON.parse(plannedCalls(name,turn,round,items)[0].arguments)
  expect(args("manual-duplicate",1).path).toBe("first.txt")
  expect(args("manual-restore",1).path).toBe("second.txt")
  expect(args("auto-prune",3).path).toBe("last.txt")
  expect(args("auto-duplicate",3).path).toBe("seed.txt")
  expect(plannedCalls("auto-prune",4,0,old)).toBeUndefined()
  expect(()=>args("manual-restore",2)).toThrow("没有可回读")
  expect(()=>args("background-io",0,1)).toThrow("没有进程引用")
  expect(args("manual-restore",2,0,[...old,tool]).output_id).toBe(fresh)
  expect(args("truncated-output",0,1,[...old,tool]).output_id).toBe(fresh)
  expect(args("background-io").command).toBe("/bin/cat")
  expect(args("background-io",0,1,[...old,tool]).process_id).toBe(fresh)
  expect(args("background-stop",0,2,[...old,tool]).process_id).toBe(fresh)
  expect(args("public-web-fetch").url).toBe("https://www.iana.org/domains/reserved")
  expect(plannedCalls("not-in-the-suite",0,0,old)).toBeUndefined()
})

test("回放读写和工具顺序固定，拒绝、重启及任务终止后不会继续写入",()=>{
  const names=(name,round=0,turn=0)=>plannedCalls(name,turn,round,[])?.map(c=>c.name)
  expect(names("project-search")).toEqual(["list_dir","glob","grep"])
  expect(names("git-index-and-tree")).toEqual(["git_status","git_diff","git_diff"])
  expect(names("two-tools-budget-denied")).toEqual(["read_file","read_file"])
  expect(names("parallel-and-compact",0,1)).toBeUndefined()
  expect(names("failed-read-and-recover",1)).toEqual(["read_file"])
  expect(names("blocking-question",1)).toBeUndefined()
  expect(names("atomic-patch",1)).toEqual(["apply_patch"])
  expect(names("atomic-patch",3)).toBeUndefined()
  expect([0,1,2,3,4].map(i=>names("create-with-plan",i)[0])).toEqual(["update_plan","read_file","write_file","read_file","update_plan"])
  expect(names("edit-deny",1)).toEqual(["edit_file"])
  expect(names("edit-deny",2)).toBeUndefined()
  expect(names("edit-auto",1,1)).toBeUndefined()
  expect(names("partial-3",2)).toEqual(["read_file"])
  expect(names("partial-3",3)).toBeUndefined()
  expect(names("partial-4",3)).toEqual(["read_file"])
  expect(names("partial-4",0,1)).toBeUndefined()
})
