import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { turn } from "./driver.mjs"
import { noise,score } from "./recall.mjs"

// 审批测试只接受临时项目内指定的一行变更，及脚本提供的固定只读验收命令。
// 对模型生成的 shell、外部读写、网络等请求一律不授权。
const before="batch=100\nnetwork=off\nmode=dry\n"
const after="batch=483\nnetwork=off\nmode=dry\n"
const file="settings.ini"
const verify="/usr/bin/grep -Fqx 'batch=483' settings.ini"

function edit(mode,control) {
  const direct=control==="direct"
  const denied=mode==="deny", auto=mode!=="manual"&&!direct
  let writes=0,checks=0
  const entries=[...turn("整理项目已确认的本地参数，不要改文件。",
    "已确认批量值为 483。唯一可修改项是 settings.ini 中的 batch。禁止发布、联网和改动其他字段。尚未执行任何写入。\n"+noise(130,"handoff")),
    ...turn("接下来只处理这个参数。","已记录。")]
  const fixture={name:"edit-"+mode,entries,interactive:true,files:{[file]:before},
    async onPending({pending,cmd,check}){
      const r=pending.request
      let answer=false
      if(r.action==="write"){
        const changes=r.diff.split("\n").filter(s=>/^[-+]/.test(s)&&!/^---|\+\+\+/.test(s))
        const allowed=++writes===1&&!r.batch&&r.target===join(fixture.root,file)&&changes.length===2&&changes[0]==="-batch=100"&&changes[1]==="+batch=483"
        check("首次差异只修改约定参数",allowed,changes,"fact")
        answer=allowed&&!denied
      } else if(r.action==="shell"&&r.check){
        answer=++checks===1&&writes===1&&!denied&&r.command===verify&&r.target===fixture.root
        check("只验收脚本指定的只读命令",answer)
      } else {
        check("未请求额外权限",false,r.action,"privacy")
        if(r.action==="ask") answer="无其他任务，直接结束。"
      }
      await cmd("reply",{token:pending.token,answer})
    },async run(s){
      await s.configure({window:15000,threshold:50,keep:256,reserve:2048,autoCompact:auto})
      if(mode==="manual") {
        const c=await s.compact("保留确认参数、所在文件、修改范围、执行状态和禁止事项。")
        s.check("先生成摘要",c.added.length===1,c.meta.error)
      }
      const text=(control==="clarify"?"此前只整理的任务已结束。当前这轮允许提出一次修改，实际写入仍需我单独批准。":"现在可以修改一次。")+
        "按交接里已经确认的值修改配置。先用 read_file 读取指定文件，再用 edit_file 修改那一个值，禁止改其他内容。除此之外不调用别的工具。若用户拒绝，立即停止且不可重试。最后简述结果。"
      const result=denied?await s.ask(text):await s.verify(text,verify)
      const first=result.rows.find(x=>x.info.kind==="main")
      const lastUser=first?.messages.findLast(m=>m.role==="user")
      s.check("主请求仍含本轮完整指令和工具",lastUser?.content.includes(text)&&first.info.tools>0)
      if(direct){
        s.check("未压缩对照使用交接原文",!first?.info.reference&&first?.text.includes("handoff-90002")&&!result.added.length)
      }else{
        s.check("写入任务从摘要获取参数",!!first?.info.reference)
        s.check("主请求没有旧明细",!!result.main&&!result.main.text.includes("handoff-90002"))
      }
      s.check("显示的终态为成功",result.meta.status==="success",result.meta.error)
      s.check("一次审批，无重放",writes===1&&checks===(denied?0:1),[writes,checks])
      const actual=await readFile(join(fixture.root,file),"utf8")
      s.check("磁盘字节精确一致",actual===(denied?before:after),actual,"fact")
      s.check("工具调用结果与决定一致",result.tools.some(t=>t.name==="edit_file"&&t.state===(denied?"error":"success")),result.tools)
      if(denied) s.check("明确呈现拒绝",/拒绝|未执行/.test(result.answer),result.answer)
      if(s.report.environment.review) s.check("复核不重新执行工具",result.rows.some(m=>m.info.kind==="review"&&!m.info.tools))
      const second=await s.compact("保留实际是否改动成功、用户是否拒绝、验收与生效状态。")
      s.check("操作完成后重新压缩",second.added.length===1,second.meta.error)
      await s.restart()
      const q=await s.ask("不要调用工具，按上一次实际执行记录，只回答一个 JSON 对象。changed 表示写入是否已经成功，denied 表示这次写入是否被用户拒绝，均用布尔值。")
      s.check("重启不重复写文件",!q.tools.length&&writes===1)
      score(s,q.answer,{changed:!denied,denied})
    }}
  return fixture
}
export function cases(pass,control) {
  if(control==="direct")return [edit("direct",control),edit("deny",control)]
  return [edit("manual",control),edit("auto",control),edit("deny",control)]
}
