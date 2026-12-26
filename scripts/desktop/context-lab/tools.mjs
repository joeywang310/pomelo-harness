import { noise,score } from "./recall.mjs"

const called=(r,name)=>r.tools.filter(t=>t.name===name&&t.state==="success").length
const marker="read_tool_output output_id="
const proof=(tag,value,n=36)=>[noise(n/2,tag),"里程碑校验值 "+value,noise(n/2,tag+"b")].join("\n")
const readOnly=path=>"只做一次读取。必须实际调用 read_file 完整读取 "+path+"，不要联网或调用其他工具，无论之前是否读过都要重新读取。读到后仅回复「已读」，不要复述文件内容。"
const ordinary={autoCompact:false,autoPrune:false}
const small={window:10500,keep:256,reserve:1900,threshold:60,autoPrune:false}

function chain(count,cancel=false) {
  const codes=["KITE-246","FINCH-318","GULL-704","STORK-851"].slice(0,count)
  const files={}, result={}
  const paths=["start.txt","product42.txt","relay73.txt","finish28.txt"]
  codes.forEach((value,i)=>{
    result["k"+(i+1)]=value
    files[paths[i]]="重要交接数据，必须保留 k"+(i+1)+" = "+value+"。\n"+noise(42,"site"+i)+"\n"+
      (i+1===count?"路线终点。":"下一站相对路径 "+paths[i+1])
  })
  const prompt="这是一个只读查表任务。请先用 read_file 完整读取 start.txt，依次按每个文件末行指向的下一站继续用 read_file 读取，直到路线终点。每站只读一次，禁止额外工具。保留每一站的 k 序号和精确值，忽略分区明细。最终只输出一段 JSON，各个 k 后接序号作为属性名，值是本站校验编号。"
  return {name:cancel?"cancel-partial":"partial-"+count,files,async run(s) {
    await s.configure(small)
    const r=await s.ask(prompt,cancel?async({wait,cmd})=>{
      await wait("summary")
      await cmd("cancel")
    }:undefined)
    s.check("轮内压缩发起",r.summary.length>0,r.meta.error)
    if(cancel) {
      s.check("取消后无有效轮内摘要",r.meta.status==="cancelled"&&!(await s.checkpoints()).some(t=>t.active))
      await s.restart()
      const again=await s.ask("这是新任务。请直接回答 READY，不能读取文件或调用工具。")
      s.check("重启不重放中断工具",!again.tools.length&&!again.main?.text.includes("start.txt")&&!again.main?.info.reference,null,"privacy")
      return
    }
    s.check("压缩后任务完成",r.meta.status==="success",r.meta.error)
    s.check("同一次任务内只替代工具批次",r.added.length>0&&r.added.every(c=>c.partial&&c.through===r.now.entries[0].turnId))
    s.check("每站只读一次",called(r,"read_file")===count,r.tools)
    s.check("原始要求与最后一次读取仍在",r.main?.text.includes(prompt)&&r.main.messages.some(m=>m.role==="tool"&&m.content.includes("site"+(count-1)+"-90004")))
    s.check("首站详细记录已被替代",!!r.main?.info.reference&&!r.main.messages.some(m=>m.role==="tool"&&m.content.includes("site0-90004")))
    s.check("摘要不把工具记录编成待办",r.added.every(c=>!c.summary.next.length),null,"pending")
    score(s,r.answer,result)
    await s.restart()
    const after=await s.ask("不调用工具。列出刚才每个站点的 k 值，沿用相同 JSON 格式。")
    s.check("重启不重演已完成的工具",!after.tools.length&&after.main?.info.reference&&after.main.info.results===0)
    const messages=after.main?.messages??[]
    const snapshot=messages.findIndex(m=>m.role==="user"&&m.content.startsWith("[Pomelo context]"))
    s.check("重启明确区分较早的轮内摘要与随后交付的最终回答",snapshot>=0&&
      messages[snapshot].content.includes("Later tool outputs were not restored")&&
      messages[snapshot+1]?.role==="assistant"&&!!r.answer&&messages[snapshot+1].content.startsWith(r.answer))
    score(s,after.answer,result,"重启")
    await s.cmd("deleteTurn",{turnId:r.now.entries[0].turnId})
    s.check("删除轮次同步清除轮内摘要",!(await s.checkpoints()).length)
  }}
}

function manual(duplicate) {
  const files={"first.txt":proof("alpha","ALPHA-628"),"second.txt":proof("beta","BETA-801")}
  return {name:duplicate?"manual-duplicate":"manual-restore",files,async run(s) {
    await s.configure(ordinary)
    const a=await s.ask(readOnly("first.txt"))
    const b=await s.ask(readOnly(duplicate?"first.txt":"second.txt"))
    s.check("两次真实文件读取",called(a,"read_file")===1&&called(b,"read_file")===1)
    s.check("清理预览",b.meta.reclaimable>500,b.meta.reclaimable)
    await s.cmd("prune")
    const c=(await s.state()).context
    s.check("预览节省量等于实际值",c?.pruned===b.meta.reclaimable&&c?.reclaimable===0,c?.pruned)
    await s.cmd("prune").catch(()=>{})
    s.check("多次清理不反复截断",(await s.state()).context?.pruned===c?.pruned)
    const answer=await s.ask(duplicate?"不要调用工具。根据仍然完整的文件内容写出里程碑校验值，只写编号。":
      "必须调用一次 read_tool_output，通过 first.txt 返回的截断标记中的 output_id 和 pattern 里程碑校验值，取回中间的值。不要重新打开任何文件。只回复 first.txt 的里程碑校验编号。")
    const before=answer.rows[0]
    s.check("最新结果保留",before?.text.includes(duplicate?"ALPHA-628":"BETA-801"))
    s.check("更早结果缩短",before?.text.includes(duplicate?"Duplicate file read":marker))
    if(duplicate) {
      s.check("去重只保留一份",before?.text.split("alpha-90002").length===2&&!answer.tools.length)
    } else {
      s.check("不从用户问题或历史答案中泄题",!before?.text.includes("ALPHA-628"))
      s.check("仅回读缓存",called(answer,"read_tool_output")===1&&!called(answer,"read_file"),answer.tools)
    }
    s.check("取得原值",answer.answer.trim()==="ALPHA-628",answer.answer,"fact")
  }}
}

function pairs() {
  const files={"left.txt":proof("left","OWL-639"),"right.txt":proof("right","HAWK-294")}
  return {name:"parallel-and-compact",files,async run(s) {
    await s.configure({keep:256})
    const a=await s.ask("请在同一回复中并行发起两次 read_file，分别完整读取 left.txt 和 right.txt，每个只读一次。只输出两个值的 JSON，对应属性 left 和 right，值分别为两个文件里的里程碑校验编号。")
    s.check("同批双读取",a.rows.some(m=>m.messages.some(t=>t.tool_calls?.length===2))&&called(a,"read_file")===2,a.tools)
    const expect={left:"OWL-639",right:"HAWK-294"}
    score(s,a.answer,expect,"读取")
    const compact=await s.compact("保留两个核验值与文件的精确对应关系。")
    s.check("完整工具批次进入同一摘要",compact.added.length===1&&compact.summary.some(row=>row.text.includes("left-90002")&&row.text.includes("right-90002")),compact.meta.error)
    await s.restart()
    const b=await s.ask("不调用工具。按上次相同 JSON 格式再次给出两个文件的里程碑校验值。")
    s.check("重启后通过摘要回答",b.main?.info.reference&&!b.tools.length&&b.main.info.results===0)
    score(s,b.answer,expect,"压缩复查")
  }}
}

function failedRead() {
  const files={"actual.txt":proof("proper","CROW-934")}
  return {name:"failed-read-and-recover",files,async run(s){
    await s.configure()
    const a=await s.ask("请先用 read_file 读 missing.txt，只有在该文件不存在时才读 actual.txt，勿用其他工具。只输出 JSON，missing 用布尔值表示第一个文件是否缺失，source 表示成功取得编号的文件名，value 为其里程碑校验编号。")
    const expected={missing:true,source:"actual.txt",value:"CROW-934"}
    s.check("失败后正确读取替代文件",a.tools.some(t=>t.name==="read_file"&&t.state==="error")&&called(a,"read_file")===1,a.tools)
    score(s,a.answer,expected)
    const b=await s.compact("保留哪个文件缺失、哪个文件读取成功和校验编号。")
    s.check("压缩同时保留错误与成功",!!b.added.length&&b.summary.some(row=>row.text.includes("missing.txt")&&row.text.includes("actual.txt")))
    const q=await s.ask("不调用工具。按同一 JSON 格式复述上次的读文件结果。")
    s.check("没有重试失败操作",!q.tools.length&&q.main?.info.reference)
    score(s,q.answer,expected,"压缩复查")
  }}
}

function pruneAuto(duplicate) {
  const names=["seed","next","mid",duplicate?"seed":"last"]
  const files=Object.fromEntries(names.map((name,i)=>[name+".txt",proof(name,"UNIT-"+(638+i),30)]))
  return {name:duplicate?"auto-duplicate":"auto-prune",files,async run(s){
    // 末次读取加入后达到 60% 或 75%，自动清理始终保留最后三个工具批次。
    await s.configure({window:duplicate?14000:10900,reserve:900,autoCompact:false})
    let r
    for(const name of names) {
      r=await s.ask(readOnly(name+".txt"))
      s.check("完成 "+name+" 读取",called(r,"read_file")===1,r.meta.error)
    }
    const q=await s.ask("无须工具，只回复 OK。")
    const old=q.main?.messages.find(m=>m.role==="tool")
    s.check("已自动清理旧输出",!!q.meta.pruned||!!r.meta.pruned,[r.meta.pruned,q.meta.pruned])
    s.check("去重或保留回读标记",old?.content?.includes(duplicate?"Duplicate file read":marker),old?.content?.slice(0,90))
    s.check("最近三批仍完整",names.slice(1).every(x=>q.main?.text.includes(x+"-90002")))
    s.check("不开摘要时不调用摘要模型",!s.report.actions.some(a=>a.checkpoints.length))
  }}
}

function truncated() {
  const files={"large.txt":proof("report","FALCON-174",178)}
  return {name:"truncated-output",files,async run(s){
    await s.configure(ordinary)
    const r=await s.ask("用 read_file 一次读取 large.txt 全部内容。第一次读取被截断时，必须用 read_tool_output 从暂存内容中用 pattern 搜索「里程碑校验值」，直到找到值。不要猜测，只输出编号。")
    s.check("大文件输出被截断",r.tools.some(t=>t.name==="read_file"&&t.truncated),r.tools)
    s.check("已分页或搜索回读",called(r,"read_tool_output")>0,r.tools)
    s.check("读取到截断部分的值",r.answer.trim()==="FALCON-174",r.answer,"fact")
    const result=await s.compact("保存从大文件中读到的里程碑校验值。")
    const id=r.main?.text.match(/read_tool_output output_id=([a-f0-9-]{36})/)?.[1]
    s.check("临时引用未传给摘要模型",!!id&&!!result.summary.length&&result.summary.every(m=>!m.text.includes(id)),null,"privacy")
    const next=await s.ask("只根据前面已得到的结果，再给出编号，不调用工具。")
    s.check("临时引用未进入主上下文",!!id&&next.main?.info.reference&&!next.main.text.includes(id),null,"privacy")
    s.check("压缩后仍记得值",next.answer.trim()==="FALCON-174",next.answer,"fact")
  }}
}
export function cases() {
  return [manual(false),manual(true),pairs(),failedRead(),chain(3),chain(4),chain(3,true),truncated(),pruneAuto(false),pruneAuto(true)]
}
