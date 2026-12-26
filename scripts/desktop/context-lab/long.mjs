import { turn } from "./driver.mjs"
import { checkSummary, data, facts, focus, noise, query, recallCase, score, tail } from "./recall.mjs"

// 让五条决策分别出现在最早、中间、末尾的真实问答边界，不在当前问题里泄露答案。
function turns(n,count,kind) {
  const f=data(n), entries=[], points=facts(f)
  for (let i=0;i<count;i++) {
    const piece=points.filter((_,j)=>Math.floor((count-1)*j/4)===i)
    const request=piece.length?"请报告第 "+(i+1)+" 组核对与确认的项目决策。":"第 "+(i+1)+" 组的核对结果是什么？"
    entries.push(...turn(request,[...piece,noise(4,"archive"+i)].join("\n")))
  }
  entries.push(...tail())
  return {name:"turns-"+count+"-"+kind,entries,async run(s){
    await s.configure({keep:256,autoCompact:kind==="auto",window:kind==="auto"?36000:128000,threshold:55})
    let compact
    if(kind==="manual") compact=await s.compact(focus)
    const a=await s.ask(query)
    s.check("最后一次请求成功",a.meta.status==="success",a.meta.error)
    if(kind==="direct") {
      s.check("完整历史未压缩",!a.added.length&&!a.main?.info.reference&&a.main?.text.includes("archive0-90000"))
    } else {
      const source=compact??a, point=source.added[0]
      s.check("目标轮次均被覆盖",point?.through===entries.at(-4).turnId,point?.kept)
      s.check("仅保留近期轮次",point?.kept===(kind==="auto"?2:1)&&a.main?.text.includes("此后请简短作答"))
      s.check("仅主请求携带参考",a.main?.info.reference&&!a.main.messages.some(m=>m.role==="assistant"&&m.content?.includes("archive0-90000")))
      s.check("覆盖首尾和中段", [0,Math.floor(count/2),count-1].every(i=>source.summary.some(r=>r.text.includes("archive"+i+"-90001"))))
      checkSummary(s,point)
    }
    score(s,a.answer,f)
  }}
}
export function cases(pass=1) {
  const seed=25+(pass-1)*16
  const cases=[]
  for (const [i,lines,position] of [[0,224,"start"],[1,373,"middle"],[2,730,"end"],[3,1450,"spread"]]) {
    for(const kind of ["direct","manual"]) cases.push(recallCase({name:"archive-"+lines+"-"+position+"-"+kind,
      n:seed+i,lines,position,kind}))
  }
  cases.push(recallCase({name:"default-below",n:seed+4,lines:2350,kind:"direct"}))
  cases.push(recallCase({name:"default-trigger",n:seed+5,lines:2540,kind:"auto"}))
  cases.push(recallCase({name:"default-hard",n:seed+6,lines:2800,kind:"auto",minRequests:2}))
  cases.push(recallCase({name:"four-segments",n:seed+7,lines:673,kind:"auto",policy:{window:10900,reserve:2000},minRequests:4}))
  cases.push(recallCase({name:"six-segments",n:seed+8,lines:940,policy:{window:10800,reserve:2000},minRequests:6}))
  for(const count of [25,50,100,200]) {
    cases.push(turns(seed+9+count,count,"direct"))
    cases.push(turns(seed+9+count,count,count<100?"manual":"auto"))
  }
  return cases
}
