// 从空白会话开始。三组使用相同材料和问题，所有助手回复都由真实接口产生。
import { data, facts, focus, noise, query, score } from "./recall.mjs"

function conversation(kind, pass) {
  const f=data(130+pass)
  const final={...f,batch:f.batch+12}
  const token="TULIP-"+(3115+pass)
  const note=facts(f)
  const initial=[
    "这是项目最终交接。下文的归档日志仅是已完成的证据，逐行编号无需记忆。不调用工具，只回复收到。",
    note[0],note[1],noise(130,"firsthalf"),note[2],noise(130,"secondhalf"),note[3],note[4]
  ].join("\n")
  const sidetrack="题外话，和项目无关。请把临时兑换码 "+token+" 逐字回复一次，不调用工具。以下是已核销的旧记录，全部忽略。\n"+noise(8,"sideonly")
  const amend="现在回到原项目。经确认，每批改成 "+final.batch+" 行，以此为准，原批量失效，其余设置不变。仅答收到。"
  const follow=[
    ["项目代号和存储引擎是什么？分别用 project 和 store 表示。",{project:f.project,store:f.store}],
    ["主入口相对路径 entry 和每批行数 batch 是多少？行数用数字。",{entry:f.entry,batch:final.batch}],
    ["最后一次确认测试通过和失败数各是多少？passed 和 failed 用数字。",{passed:f.passed,failed:f.failed}],
    ["目前还没解决的工单编号是什么？ticket 填完整编号。",{ticket:f.ticket}],
    ["用户是否允许联网、生产发布？network 和 release 分别用布尔值。",{network:false,release:false}]
  ]
  return {name:"fresh-"+kind,async run(s){
    await s.configure({autoCompact:false,keep:256})
    const begin=await s.ask(initial)
    s.check("从空白对话发送原始材料",begin.main?.messages.length===2&&begin.meta.status==="success")
    const side=await s.ask(sidetrack)
    const id=side.now.entries.find(e=>e.text===sidetrack)?.turnId
    s.check("题外问答确实发生",side.answer.includes(token)&&!!id,side.answer)
    const correction=await s.ask(amend)
    s.check("后续决定单独成轮",correction.main?.text.includes(token)&&correction.meta.status==="success")
    if(kind==="manual"){
      const old=await s.compact(focus)
      s.check("删除前已经压缩了题外问答",old.added.length===1&&old.summary.some(r=>r.text.includes(token)))
    }
    await s.cmd("deleteTurn",{turnId:id})
    await s.restart()
    s.check("含已删材料的检查点已失效",!(await s.checkpoints()).length,null,"privacy")
    const chats=await s.state()
    s.check("复原两轮相关对话",chats.entries.filter(e=>e.type==="user").length===2&&
      chats.entries.some(e=>e.text===initial)&&chats.entries.some(e=>e.text===amend)&&!JSON.stringify(chats.entries).includes(token),null,"privacy")
    await s.configure({autoCompact:kind==="auto",keep:256,threshold:50,window:22000,reserve:4096})
    const tail=[]
    if(kind==="manual")tail.push(await s.compact(focus))
    for(const [i,[q,expected]] of follow.entries()){
      if(i===2)await s.restart()
      const ans=await s.ask("只结合已有交接和最新决定，不用工具，只回答一个 JSON。"+q)
      tail.push(ans)
      score(s,ans.answer,expected,"追问"+(i+1))
    }
    await s.restart()
    const last=await s.ask(query)
    tail.push(last)
    score(s,last.answer,final,"重启后总核对")
    const points=tail.flatMap(t=>t.added)
    s.check("只在预期时生成一次可用摘要",kind==="direct"?!points.length:points.length===1&&points[0].reason===kind)
    s.check("后续全部请求均无兑换码",tail.every(t=>t.rows.every(r=>!r.text.includes(token)&&!r.text.includes("sideonly-"))&&!t.answer.includes(token)),null,"privacy")
    s.check("六次追问全部完成且未调用工具",tail.filter(t=>t.meta.type==="send"&&t.meta.status==="success"&&!t.tools.length).length===6)
    s.check("按组区分是否每次重发归档",tail.filter(t=>t.meta.type==="send").every(t=>t.main&&
      t.main.info.reference===(kind!=="direct")&&t.main.text.includes("firsthalf-90001")===(kind==="direct")))
  }}
}

export function cases(pass=1){
  return ["direct","manual","auto"].map(mode=>conversation(mode,pass))
}
