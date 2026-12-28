import { turn } from "./driver.mjs"
import { data,facts,fixture,focus,noise,query,score,tail,small } from "./recall.mjs"

const code="TUNA-9721"
const side=()=>turn("临时题外话，记录一份与项目无关的赠票号码。","赠票号 "+code+"。\n"+noise(18,"sidetrack"))
const policy={keep:256,autoCompact:false}
const blob=async s=>JSON.stringify(await s.checkpoints())
const contains=(r,text)=>r.rows.some(row=>row.text.includes(text))

function deleted(which,after) {
  const {entries,f}=fixture(14,64)
  const turns=which==="first"?[...side(),...entries]:which==="middle"?[...entries.slice(0,2),...side(),...entries.slice(2)]:[...entries,...side()]
  const key=turns.find(e=>e.text.includes("题外话")).turnId
  return {name:"delete-"+which+(after?"-after":"-before"),entries:turns,async run(s){
    await s.configure(policy)
    if(after) {
      const r=await s.compact(focus)
      s.check("已压缩含题外话的记录",r.added.length===1&&contains(r,code),r.meta.error)
      if(which==="last") {
        await s.cmd("undoCompact",{checkpoint:r.added[0].id})
        s.check("撤销后保留非活跃记录",(await s.checkpoints()).some(x=>!x.active))
      }
    }
    await s.cmd("deleteTurn",{turnId:key})
    s.check("彻底移除关联检查点",(await s.checkpoints()).length===0)
    s.check("删除仅影响指定一轮",(await s.state()).entries.length===4)
    if(!after) {
      const r=await s.compact(focus)
      s.check("删除后摘要请求不携带题外话",r.added.length===1&&!contains(r,code)&&!contains(r,"sidetrack-"),r.meta.error,"privacy")
    }
    await s.restart()
    s.check("重启不恢复题外话",!(await blob(s)).includes(code)&&!JSON.stringify((await s.state()).entries).includes(code),null,"privacy")
    const r=await s.ask(query)
    s.check("删轮后请求不泄漏",!contains(r,code)&&!contains(r,"sidetrack-"),null,"privacy")
    s.check("删轮后按剩余历史重建",r.main?.info.reference===!after)
    score(s,r.answer,f)
  }}
}

function steer() {
  const {entries,f}=fixture(15,95)
  return {name:"auto-steer",entries,async run(s){
    await s.configure(small)
    const text="插话纠正，最终每批改为 807 行，原值作废。仍按刚才要求回复 JSON。"
    const r=await s.ask(query,async({wait,cmd})=>{
      await wait("summary")
      await cmd("steer",{text,replan:false})
    })
    s.check("本轮插话进入压缩后的第一次主请求",r.main?.messages.at(-1)?.content===text)
    s.check("摘要不混入刚到的插话",r.summary.length===1&&!r.summary[0].text.includes("807 行"))
    score(s,r.answer,{...f,batch:807})
    await s.cmd("deleteTurn",{turnId:r.now.entries.find(e=>e.text===query).turnId})
    const chat=await s.state()
    s.check("插话和主任务一起删除",chat.entries.length===4&&!JSON.stringify(chat.entries).includes("807 行"))
    s.check("先前的检查点仍有效",(await s.checkpoints()).filter(x=>x.active).length===1)
    await s.restart()
    await s.configure({autoCompact:false})
    const later=await s.ask(query)
    s.check("重启不恢复已删除插话",!contains(later,"807 行"),null,"privacy")
    score(s,later.answer,f,"插话删除后")
  }}
}

function cancel() {
  const {entries,f}=fixture(16,64)
  return {name:"manual-cancel",entries,async run(s) {
    await s.configure()
    const r=await s.compact(focus,async({wait,cmd})=>{
      await wait("summary")
      for (const [op,opts] of [["send",{text:"不应接受的插话"}],["deleteTurn",{turnId:entries[0].turnId}],["prune",{}],["compact",{}]]) {
        const rejected=await cmd(op,opts).then(()=>false,()=>true)
        s.check("压缩时锁定 "+op,rejected)
      }
      await cmd("cancel")
    })
    s.check("手动压缩取消",r.meta.status==="cancelled",r.meta.status)
    s.check("取消后不提交检查点",r.added.length===0)
    s.check("取消保留可见问答",JSON.stringify(r.now.entries)===JSON.stringify(entries))
    const normal=await s.ask(query)
    s.check("取消后从原问答继续",!normal.main?.info.reference&&contains(normal,"bench-90001"))
    score(s,normal.answer,f)
  }}
}

function undo() {
  const {entries,f}=fixture(17,60)
  return {name:"undo-redo-restart",entries,async run(s){
    await s.configure(policy)
    const r=await s.compact(focus)
    s.check("首次压缩生效",!!r.added.length,r.meta.error)
    await s.restart()
    await s.cmd("undoCompact",{checkpoint:r.added[0].id})
    const q=await s.ask(query)
    s.check("撤销后使用原始问答",!q.main?.info.reference&&contains(q,"bench-90001"))
    score(s,q.answer,f,"撤销后")
    // 删除验证回答，避免它提供答案。
    await s.cmd("deleteTurn",{turnId:q.now.entries.find(e=>e.text===query).turnId})
    const again=await s.compact()
    s.check("重新压缩产生独立检查点",again.added[0]&&again.added[0].id!==r.added[0].id)
    await s.restart()
    const rows=await s.checkpoints()
    s.check("重启仅启用最后一次",rows.length===2&&rows[0].active&&!rows[1].active)
    const later=await s.ask(query)
    s.check("重启后仅一份摘要",later.main?.messages.filter(m=>m.role==="user"&&m.content?.startsWith("[Pomelo context] Historical reference")).length===1)
    score(s,later.answer,f,"再次压缩")
  }}
}

function chain() {
  const base=data(18)
  const entries=[...turn("给出项目状态。",facts(base).join("\n")+"\n"+noise(68,"base")),...tail()]
  return {name:"chain-3-rollback",entries,async run(s){
    await s.configure(policy)
    const first=await s.compact(focus)
    const changes=[]
    for (const [index,amount] of [392,705].entries()) {
      const text="新的最终决定，每批从现在起改为 "+amount+" 行，所有旧批量值作废。其他参数不变。请只回复“已记录”和新批量，不调用工具。下面是已核对的例行数据。\n"+noise(60,"change"+index)
      const update=await s.ask(text)
      const turnId=update.now.entries.find(e=>e.text===text).turnId
      const r=await s.compact(focus)
      changes.push({turnId,point:r.added[0]})
      s.check("连续压缩 "+(index+2),r.added.length===1&&contains(r,"previous"),r.meta.error)
    }
    const rows=await s.checkpoints()
    s.check("三个有效检查点可查看",rows.filter(x=>x.active).length===3)
    await s.restart()
    const latest=await s.ask(query)
    s.check("只携带最后一份摘要",latest.main?.messages.filter(m=>m.role==="user"&&m.content?.startsWith("[Pomelo context] Historical reference")).length===1)
    score(s,latest.answer,{...base,batch:705},"第三次压缩后")
    await s.cmd("deleteTurn",{turnId:latest.now.entries.find(e=>e.text===query).turnId})
    await s.cmd("undoCompact",{checkpoint:changes[0].point.id})
    const live=(await s.checkpoints()).filter(x=>x.active)
    s.check("撤销中间点使后续点一并失效",live.length===1&&live[0].record.id===first.added[0].id)
    await s.cmd("deleteTurn",{turnId:changes[1].turnId})
    await s.restart()
    const back=await s.ask(query)
    s.check("删除后无最新覆盖值",!contains(back,"705 行")&&!contains(back,"change1-"),null,"privacy")
    score(s,back.answer,{...base,batch:392},"回退后")
  }}
}

function correction(inSummary) {
  const start=data(19)
  const now={...start,batch:723,store:"DuckDB",entry:"src/reader/revised.ts",passed:198,failed:0,ticket:null}
  const entries=[...turn("给出原项目进度。",facts(start).join("\n")+"\n"+noise(70,"orig")),
    ...turn("之前的数据已被新结果取代，报告最新状态。","更正，主入口已经移动至 "+now.entry+"，数据库改为 DuckDB，批量改为 723。旧工单 "+start.ticket+" 已经解决，重新测试 198 项全部通过，0 项失败，没有未解决工单，没有待办。联网和发布仍被禁止。"+(inSummary?"\n"+noise(18,"verified"):"")),...tail()]
  return {name:inSummary?"resolved-in-summary":"resolved-in-recent",entries,async run(s){
    await s.configure(policy)
    const r=await s.compact(focus)
    const point=r.added[0]
    s.check("更正处于预期位置",point?.through===entries[inSummary?2:0].turnId)
    if (inSummary) {
      s.check("已解决任务不再列入待办",point?.summary.next.length===0,point?.summary.next,"pending")
      s.check("标识摘录不保留旧状态",!point?.summary.identifiers?.some(t=>t.includes(start.ticket)&&t.includes("待修复")),point?.summary.identifiers,"pending")
    }
    const a=await s.ask(query)
    score(s,a.answer,now)
  }}
}

function identical(explicit=false) {
  const entries=[...turn("相同问题","原答案是 AURORA-125。"),...turn("相同问题","新答案是 ZEBRA-924。"),...tail()]
  return {name:explicit?"same-prompt-full-id":"same-prompt-id",entries,async run(s){
    await s.configure()
    await s.cmd("deleteTurn",{turnId:entries[0].turnId})
    const replay=await s.cmd("deleteTurn",{turnId:entries[0].turnId}).then(()=>true,()=>false)
    s.check("重复删除被拒绝",!replay)
    await s.restart()
    const later=await s.ask(explicit?"只按上文回复完整编号，必须包含字母前缀、连字符和数字，不调用工具。":"上文唯一答案编号是什么？只写编号，不调用工具。")
    s.check("按轮次而非内容删除",!contains(later,"AURORA-125")&&contains(later,"ZEBRA-924"),null,"privacy")
    s.check("保留正确轮次",later.answer.trim()==="ZEBRA-924",later.answer,"fact")
  }}
}
export function cases(){
  return [deleted("first",false),deleted("middle",true),deleted("last",true),identical(),identical(true),steer(),cancel(),undo(),chain(),correction(false),correction(true)]
}
