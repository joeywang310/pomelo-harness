import { fixture,focus,query,score } from "./recall.mjs"

// 仅适用于这次临时应用的测试限额。所有模拟答复只允许回应预算类请求。
export const options={limits:{maxTokens:4800,maxToolCalls:1}}
function budget(name,action) {
  const after=name==="reject-after-summary"
  const {entries,f}=fixture(82,after?52:111)
  let asked=0
  return {name,entries,async onPending({pending,cmd,check}){
    if(pending.request.action!=="budget"||++asked>3) throw Error("预算测试意外中断")
    check("等待预算决定",pending.request.target.includes("预算不足"))
    if(action==="cancel") await cmd("cancel")
    else await cmd("reply",{token:pending.token,answer:action==="accept"})
  },async run(s){
    const manual=name.includes("manual")
    await s.configure({window:9300,reserve:1860,threshold:50})
    const result=manual?await s.compact(focus):await s.ask(query)
    s.check("触发预算确认",asked>0,asked)
    if(action==="accept") {
      s.check("增加预算后压缩并继续",result.meta.status==="success"&&result.added.length===1&&result.main?.info.reference,result.meta.error)
      score(s,result.answer,f)
    } else if(after) {
      s.check("拒绝后未发送主请求",!result.main&&result.summary.length===1&&result.meta.error?.includes("预算不足"),result.meta.error)
      s.check("已落盘摘要仍有效",result.added.length===1)
      await s.restart()
      await s.configure({autoCompact:false})
      const fresh=await s.ask(query)
      s.check("新任务重置累计预算",fresh.meta.status==="success"&&fresh.main?.info.reference&&asked===1,fresh.meta.error)
      score(s,fresh.answer,f)
    } else {
      s.check("没有发出请求",!result.rows.length&&!result.added.length)
      s.check("取消或拒绝正确退出",action==="cancel"?result.meta.status==="cancelled":result.meta.error?.includes("预算不足"),result.meta.error)
    }
  }}
}
function tool(){
  const files={"a.txt":"A","b.txt":"B"}
  let asked=0
  return {name:"two-tools-budget-denied",files,async onPending({pending,cmd,check}){
    if(pending.request.action!=="budget"||++asked>1) throw Error("工具预算测试意外中断")
    check("收到整批工具额度请求",pending.request.target.includes("工具调用次数"))
    await cmd("reply",{token:pending.token,answer:false})
  },async run(s){
    await s.configure()
    const r=await s.ask("必须在同一条回复里发起两次并行 read_file，分别读取 a.txt 和 b.txt，不用其他工具，再给出拼接内容。")
    s.check("拒绝后没有执行半批",asked===1&&r.meta.status==="error"&&r.rows.length===1&&!r.tools.length,r.meta.error)
  }}
}
export function cases(){
  return [budget("manual-reject","reject"),budget("auto-cancel","cancel"), budget("reject-after-summary","reject"),budget("auto-accept","accept"),tool()]
}
