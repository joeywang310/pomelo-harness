import { fixture,focus,noise,query,score,small } from "./recall.mjs"

function parallel(){
  const a=fixture(84,78,"zh","start","threadA"),b=fixture(86,85,"zh","middle","threadB")
  const other={name:"peer-B",entries:b.entries}
  return {name:"two-active-chats",entries:a.entries,peers:[other],async run(s){
    await s.configure(small)
    const peer=s.peer(other)
    let answer
    const compact=await s.compact(focus,async({wait})=>{
      await wait("summary")
      await peer.select()
      try { answer=await peer.ask(query) }
      finally { await s.select() }
    })
    s.check("两个会话各自提交",compact.added.length===1&&answer.added.length===1)
    s.check("A 不向 B 泄漏",answer.rows.every(m=>!m.text.includes("threadA-")&&!m.text.includes(a.f.project)),null,"privacy")
    score(s,answer.answer,b.f,"B")
    const q=await s.ask(query)
    s.check("B 不向 A 泄漏",[...compact.rows,...q.rows].every(m=>!m.text.includes("threadB-")&&!m.text.includes(b.f.project)),null,"privacy")
    score(s,q.answer,a.f,"A")
    await s.cmd("deleteTurn",{turnId:a.entries[0].turnId})
    await peer.restart()
    s.check("A 的删除不影响 B 的检查点",!(await s.checkpoints()).length&&(await peer.checkpoints()).length===1)
    const result=await peer.ask(query)
    s.check("重启后 B 仍使用检查点",result.main?.info.reference)
    score(s,result.answer,b.f,"B 重启")
  }}
}

function abort(late){
  const original=fixture(87,late?95:256)
  return {name:late?"cancel-main-after-summary":"cancel-second-segment",entries:original.entries,async run(s){
    await s.configure(small)
    const hook=async({wait,cmd})=>{
      await wait(late?"after-summary":"second-segment")
      await cmd("cancel")
    }
    const task=late?await s.ask("只需要回复 CANCEL_MARKER，不调用工具。",hook):await s.compact(focus,hook)
    s.check("首段请求成功",task.summary[0]?.info.state==="success")
    s.check("第二次请求取消",task.meta.status==="cancelled"&&task.rows.at(-1)?.info.state==="cancelled",task.meta.error)
    s.check("仅完整提交的摘要保留",task.added.length===Number(late))
    await s.restart()
    await s.configure({autoCompact:false})
    const next=await s.ask(query)
    s.check("重启后未恢复中断请求",!next.main?.text.includes("CANCEL_MARKER"),null,"privacy")
    s.check("重启后使用正确边界",next.main?.info.reference===late&&next.main?.text.includes("bench-90001")!==late)
    score(s,next.answer,original.f)
  }}
}

function move(){
  const {f,entries}=fixture(88,82)
  return {name:"live-two-corrections",entries,async run(s){
    await s.configure(small)
    const one="补充更正，最终批量改为 318 行。"
    const two="再次确定，每批改为 927 行，替代全部历史值。仍按前述 JSON 格式回复。"
    const a=await s.ask(query,async({wait,cmd})=>{
      await wait("summary")
      for(const text of [one,two]) await cmd("steer",{text,replan:false})
    })
    s.check("两条插话均在首个主请求末尾",a.main?.messages.at(-2)?.content===one&&a.main?.messages.at(-1)?.content===two)
    score(s,a.answer,{...f,batch:927})
    await s.restart()
    await s.cmd("deleteTurn",{turnId:a.now.entries.find(e=>e.text===query).turnId})
    const again=await s.ask(query)
    s.check("整轮删除移除连续插话",!again.main?.text.includes(one)&&!again.main?.text.includes(two),null,"privacy")
    score(s,again.answer,f,"删除后")
  }}
}

function rolling(pass){
  const {entries,f}=fixture(88+pass,90)
  return {name:"rolling-11",entries,async run(s){
    await s.configure({keep:256,autoCompact:false})
    const saved=[]
    const initial=await s.compact(focus)
    s.check("初始检查点",initial.added.length===1)
    for(let i=1;i<=10;i++){
      const batch=323+37*i
      const update="更正项目最新决定，第 "+i+" 次调整，从现在起每批固定为 "+batch+" 行。旧批量全部失效。其余事实、限制和工单原样保持。只回答收到，不使用工具。附已完成归档。\n"+noise(44,"delta"+i)
      const result=await s.ask(update)
      const id=result.now.entries.find(e=>e.text===update)?.turnId
      const c=await s.compact(focus)
      const p=c.added[0]
      s.check("完整合并第 "+i+" 次更新",p?.through===id&&c.summary.some(r=>r.text.includes("previous")),c.meta.error)
      s.check("更正来自摘要，非原文摘录 "+i,!!p&&!p.quotes.some(t=>t.includes("第 "+i+" 次调整")))
      s.check("第 "+i+" 次仍保留原工单",p?.summary.next.some(t=>t.includes(f.ticket)),p?.summary.next,"pending")
      saved.push({batch,id,p})
      if(i===5) await s.restart()
    }
    await s.restart()
    const checkpoints=await s.checkpoints()
    s.check("分页读取十一份记录",checkpoints.length===11&&checkpoints.every(row=>row.active))
    const answer=await s.ask(query)
    s.check("重启只用最新检查点",answer.main?.messages.filter(m=>m.role==="user"&&m.content.startsWith("[Pomelo context]")).length===1)
    score(s,answer.answer,{...f,batch:saved.at(-1).batch},"连续压缩")
    await s.cmd("deleteTurn",{turnId:answer.now.entries.find(e=>e.text===query).turnId})
    await s.cmd("undoCompact",{checkpoint:saved[7].p.id})
    const items=await s.checkpoints()
    s.check("撤销第九份，同时停用后续两份",items.length===11&&items.filter(x=>x.active).length===8)
    for(const k of [9,8]) await s.cmd("deleteTurn",{turnId:saved[k].id})
    await s.restart()
    const back=await s.ask(query)
    s.check("删除两轮并重启不恢复其原文",!back.main?.text.includes("delta9-")&&!back.main?.text.includes("delta10-"),null,"privacy")
    s.check("保留撤销后仍存在的第八次原文",back.main?.text.includes("delta8-90001"))
    score(s,back.answer,{...f,batch:saved[7].batch},"回退")
  }}
}
export function cases(pass=1){
  return [abort(false),abort(true),move(),parallel(),rolling(pass)]
}
