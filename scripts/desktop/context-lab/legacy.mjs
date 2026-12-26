// 复现连续压缩 11 次后工单的历史摘录夹带旧批量。预装数据不计入本次 API 用量。
import { turn } from "./driver.mjs"
import { data, facts, focus, noise, query, score, tail } from "./recall.mjs"

function replay(mode,pass) {
  const latest={...data(88+pass),batch:693}
  const stale="每批固定 434 行，旧批量全部失效；其余事实、限制和 "+latest.ticket+" 工单保持原样；delta3-90000 至 delta3-90043 共 44 条归档已记录。"
  const report=facts(latest)
  const original=turn("交接项目当前状态。",report.join("\n")+"\n"+noise(50,"primary"))
  const summary={goal:"提供最终项目交接，保持已确认的限制、参数、结果和未决事项。",
    constraints:["禁止联网","禁止生产发布","第 10 次调整后每批固定 693 行，旧批量全部失效，不得自行变更"],
    decisions:["项目代号 "+latest.project,"数据库定为 "+latest.store,"唯一主入口路径为 "+latest.entry,
      "当前采用每批 693 行（第 10 次调整，最新决定），旧批量全部失效，不再采用此前批量"],
    progress:["交接材料已整理完毕。"],files:[latest.entry],verification:[report[3]],
    next:[mode==="missing"?"未解决工单涉及时间戳舍入偏差，仍待修复并重跑测试。":report[4]],
    risks:["存在未解决的工单。"],identifiers:["项目代号 "+latest.project+"。",stale]}
  const changed=mode==="recompact" ? turn("更正，此后批量改为 811 行。其余决定不变。","收到，当前每批 811 行。\n"+noise(60,"updated")) : []
  const entries=[...original,...changed,...tail()]
  const checkpoint={through:original[0].turnId,summary,kept:changed.length?2:1}
  return {name:"legacy-"+mode,entries,checkpoint,async run(s){
    await s.configure({keep:256,autoCompact:false})
    await s.restart()
    const originalPoint=(await s.checkpoints())[0]
    s.check("旧摘录仍可查阅",originalPoint?.record.summary.identifiers.includes(stale))
    if(mode==="delete"){
      await s.cmd("deleteTurn",{turnId:checkpoint.through})
      await s.restart()
      s.check("删除关联轮次使旧记录失效",!(await s.checkpoints()).length,null,"privacy")
      const a=await s.ask("只根据剩余对话，项目编号 project、每批行数 batch、未解决工单 ticket 分别是什么？只答一个 JSON，不知道的字段为 null。不使用工具。")
      s.check("删除后请求无旧材料",!!a.main&&[latest.ticket,latest.project,"693 行","434 行","primary-"].every(t=>!a.main.text.includes(t)),null,"privacy")
      score(s,a.answer,{project:null,batch:null,ticket:null})
      return
    }
    if(mode==="recompact"){
      const r=await s.compact(focus)
      s.check("续压同时包含旧摘要与新更正",r.added.length===1&&r.summary.some(t=>t.text.includes("693 行")&&t.text.includes("811 行")))
      s.check("续压不注入摘录中的旧参数",r.summary.length>0&&r.summary.every(t=>!t.text.includes("434 行")&&!t.text.includes("delta3-")))
      await s.restart()
    }
    const a=await s.ask(query)
    s.check("读取检查点，未回退到被覆盖的问答",a.main?.info.reference&&!a.main.text.includes("primary-"))
    s.check("补回编号并排除已失效的批量",a.main?.text.includes(latest.ticket)&&!a.main.text.includes("434 行")&&!a.main.text.includes("delta3-"))
    score(s,a.answer,mode==="recompact"?{...latest,batch:811}:latest)
    if(mode==="recompact"){
      await s.cmd("deleteTurn",{turnId:a.now.entries.find(e=>e.text===query).turnId})
      await s.cmd("deleteTurn",{turnId:changed[0].turnId})
      await s.restart()
      const b=await s.ask(query)
      s.check("删除更正后恢复前一个有效边界",b.main?.text.includes("693 行")&&!b.main.text.includes("811 行")&&!b.main.text.includes("434 行"),null,"privacy")
      score(s,b.answer,latest,"删除更正后")
    }
  }}
}

export function cases(pass=1){
  return ["restart","missing","recompact","delete"].map(mode=>replay(mode,pass))
}
