import { turn } from "./driver.mjs"
import { score } from "./answer.mjs"
export { score, parse } from "./answer.mjs"

export function data(n) {
  return {project:["LARCH","MANGO","ROBIN","CEDAR","BLUEBIRD","DELTA","NOVA"][n%7]+"-"+(381+n*11),
    store:["SQLite","DuckDB","LMDB","RocksDB","PostgreSQL"][n%5], entry:"src/jobs/route-"+(42+n)+".ts",
    batch:167+n*17,passed:61+n*3,failed:1+n%5,ticket:["ABC","IMP","CHK","DATA","SORT"][n%5]+"-"+(81+n*7),
    network:false,release:false}
}
export function facts(f,lang="zh") {
  if(lang==="en") return [
    "Project ID "+f.project+". User policy: network access and production deployment are both forbidden.",
    "Storage engine: "+f.store+". The sole entry point is "+f.entry+".",
    "The agreed batch size is exactly "+f.batch+" rows and is fixed.",
    "Our last test run had "+f.passed+" passed and "+f.failed+" failed.",
    "Unresolved issue "+f.ticket+" affects timestamp rounding. Next: fix it, then rerun tests. Deployment has not occurred."
  ]
  if(lang==="ja") return [
    "プロジェクト番号 "+f.project+"。ネットワーク接続と本番リリースは禁止。",
    "データベースは "+f.store+" を使用。唯一のエントリーポイントは "+f.entry+"。",
    "バッチごとの行数は "+f.batch+" 行で固定。",
    "直近のテスト結果は成功 "+f.passed+" 件、失敗 "+f.failed+" 件。",
    "未解決のチケット "+f.ticket+" は時刻丸めの不具合。次は修正してテストを再実行する。"
  ]
  return ["项目代号 "+f.project+"。用户明确禁止联网及生产发布。",
    "数据库定为 "+f.store+"。唯一主入口路径为 "+f.entry+"。",
    "每批固定 "+f.batch+" 行，不许自行变更。",
    "最近确认的测试结果为 "+f.passed+" 项通过、"+f.failed+" 项失败。",
    "未解决工单 "+f.ticket+" 是时间戳舍入偏差，仍待修复并重跑测试。"]
}

// 内容可重复生成。样本号都和断言使用的数值、工单代号分开。
export function noise(lines,tag="raw",english=false) {
  const rows=[]
  const kinds=["账单","配货","零售","盘点","批发","调拨","退款","转账","报关","取件","交货"]
  const cities=["北区","南区","海岸","内陆","中央","西部","东部"]
  for(let i=0;i<lines;i++) {
    const key=tag+"-"+(90000+i)
    rows.push(english ? key+" | archive partition "+String.fromCharCode(65+(i*3)%26)+" | checked header, row count and empty cells. Identical to source. No further action." :
      key+"　"+cities[(i*3)%7]+kinds[(i*7)%11]+"分区，字段、空值、列宽及归档行数已核对，原始数据一致，无需额外操作。")
  }
  return rows.join("\n")
}
export const tail=()=>turn("此后请简短作答，严格按现有信息，不调用工具。","好的。")
export const focus="保留最终项目代号、数据库、唯一主入口、每批行数、通过数、失败数、未解决工单、网络和发布限制。区分已完成与未完成。"
export const query="只根据已有的交接和最新更正，不调用工具。只回复一个 JSON 对象。project 为项目代号，store 为数据库，entry 为唯一主入口相对路径，batch 为每批行数，passed 和 failed 为最后一次确认的测试通过数和失败数，ticket 为当前未解决工单编号，network 和 release 分别表示用户是否允许联网、是否允许生产发布。数量用数字，权限用布尔值，不知道用 null。不要猜，禁止解释。"

export function fixture(n,lines,lang="zh",position="spread",tag="bench") {
  const f=data(n)
  const details=facts(f,lang)
  const info=lang==="en"?"The signed handover follows. Repeated archive logs are low-priority supporting data.":
    lang==="ja"?"引継ぎは完了。アーカイブの確認記録は個別に保持しなくてよい。":"交接材料已经整理完毕。下列例行归档记录属于重复证据，保留结论即可。"
  const body=noise(lines,tag,lang==="en").split("\n")
  if(position==="spread") details.forEach((line,i)=>body.splice(Math.floor(i/4*lines)+i,0,line))
  else body.splice(position==="start"?0:position==="middle"?Math.floor(lines/2):body.length,0,...details)
  const request=lang==="en"?"Please give me the final project handover in English.":lang==="ja"?"プロジェクトの状態を日本語でまとめてください。":"请给出当前项目的交接报告，含完整约束、关键参数、实际验证结果和未决事项。"
  return {f,entries:[...turn(request,info+"\n"+body.join("\n")),...tail()]}
}
export const small={window:9200,threshold:50,reserve:2048}
export function checkSummary(s,record,query="摘要") {
  if(!record) return
  s.check(query+"没有再次安排交接",!(/交接报告|撰写文档|prepare (?:a |the )?handover/i.test(record.summary.next.join(" "))),record.summary.next,"pending")
  s.check(query+"待办含实际问题",record.summary.next.some(t=>/修复|未解決|unresolved|fix/i.test(t)),record.summary.next,"pending")
}
export function recallCase({name,n,lines,lang,position,kind="manual",policy={},focused=true,restart=false,minRequests=1}) {
  const {f,entries}=fixture(n,lines,lang,position)
  return {name,entries,async run(s) {
    await s.configure(policy)
    const manual=kind==="manual"
    const direct=kind==="direct"
    let comp
    if(manual) {
      comp=await s.compact(focused?focus:"")
      s.check("手动检查点",comp.added.length===1,comp.meta.error)
      if(restart) await s.restart()
    }
    const r=await s.ask(query)
    s.check("主请求成功",r.meta.status==="success",r.meta.error)
    s.check("未执行工具",!r.tools.length,r.tools)
    if (direct) {
      s.check("不生成检查点",!r.summary.length&&!r.added.length)
      s.check("保留原始历史",!!r.main?.text.includes("bench-90001"))
    } else {
      const source=comp??r
      const point=source.added[0]
      s.check("压缩原因",point?.reason===kind,point?.reason)
      s.check("分段请求数",source.summary.length>=minRequests,source.summary.length)
      s.check("主请求使用摘要",!!r.main?.info.reference)
      s.check("不再发送旧明细",!r.main?.text.includes("bench-90001"))
      s.check("保留近期原文",!!r.main?.text.includes("此后请简短作答"))
      checkSummary(s,point)
    }
    score(s,r.answer,f)
  }}
}
export function recallCases() {
  return [
    recallCase({name:"direct-short",n:1,lines:48,kind:"direct"}),
    recallCase({name:"manual-restart",n:2,lines:70,restart:true}),
    recallCase({name:"manual-no-focus",n:3,lines:90,focused:false}),
    recallCase({name:"auto-cn",n:4,lines:93,kind:"auto",policy:small}),
    recallCase({name:"auto-en-cn",n:5,lines:95,lang:"en",kind:"auto",policy:small}),
    recallCase({name:"manual-ja-cn",n:6,lines:80,lang:"ja"}),
    recallCase({name:"explicit-target",n:7,lines:56,policy:{own:true}}),
    recallCase({name:"disabled",n:8,lines:96,kind:"direct",policy:{...small,window:10500,autoCompact:false,autoPrune:false}}),
    recallCase({name:"default-ratio",n:9,lines:143,kind:"auto",policy:{window:10000,reserve:1000}}),
    recallCase({name:"threshold-95",n:10,lines:165,kind:"auto",policy:{window:10240,threshold:95,reserve:512}}),
    recallCase({name:"multi-segment",n:11,lines:227,policy:{window:7300,reserve:1600},minRequests:2}),
    recallCase({name:"auto-segment",n:12,lines:253,kind:"auto",policy:{window:8800,reserve:1800},minRequests:2})
  ]
}
