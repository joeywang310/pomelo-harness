import { turn } from "./driver.mjs"
import { fixture,focus,noise,query,score } from "./recall.mjs"

const reject=async fn=>fn().then(()=>false,()=>true)

function noOp(name,entries,policy,pattern,question,extraFocus="") {
  return {name,entries,async run(s) {
    await s.configure(policy)
    const result=question?await s.ask(question):await s.compact(extraFocus)
    s.check("在本地停止，不发 HTTP",!result.rows.length,result.meta.error)
    s.check("原因可诊断",result.meta.status==="error"&&pattern.test(result.meta.error),result.meta.error)
    s.check("未写检查点",!(await s.checkpoints()).length)
    s.check("保留之前全部问答",entries.every((entry,i)=>result.now.entries[i]?.text===entry.text))
  }}
}

function inputs(){
  return {name:"invalid-inputs",entries:[],async run(s){
    await s.configure()
    s.check("空会话压缩被拒绝",await reject(()=>s.cmd("compact")))
    s.check("空问题被拒绝",await reject(()=>s.ask(" ")))
    s.check("超过十万字的提问被拒绝",await reject(()=>s.ask("字".repeat(100001))))
    for(const [i,opts] of [{window:1023},{window:1000000001},{threshold:49},{threshold:96},{keep:255},{reserve:255}].entries()){
      s.check("拦截越界设置 "+i,await reject(()=>s.configure(opts)))
    }
    s.check("没有执行模型任务",JSON.parse(await s.cmd("logs")).tasks.length===0)
  }}
}

function oversizeRecovery(){
  const {entries,f}=fixture(53,84)
  return {name:"too-large-recover",entries,async run(s){
    await s.configure({window:8300,reserve:1800})
    const request=await s.ask("BIG_REQUEST_ONLY\n"+noise(200,"big"))
    s.check("问题本身超窗，不付费压缩",!request.rows.length&&request.meta.error?.includes("未压缩历史"),request.meta.error)
    await s.restart()
    await s.configure({autoCompact:false})
    const q=await s.ask(query)
    s.check("恢复原问答，不重放失败任务",q.main?.text.includes("bench-90001")&&!q.main.text.includes("BIG_REQUEST_ONLY"),null,"privacy")
    score(s,q.answer,f)
  }}
}

function single(){
  const {entries,f}=fixture(54,74)
  return {name:"manual-repeat-no-new-turn",entries:entries.slice(0,2),async run(s){
    await s.configure()
    const r=await s.compact(focus)
    s.check("单轮长问答可压缩",r.added[0]?.through===entries[0].turnId,r.meta.error)
    const q=await s.compact(focus)
    s.check("没有新内容不会重复付费",!q.rows.length&&!q.added.length&&q.meta.error?.includes("无需压缩"),q.meta.error)
    const a=await s.ask(query)
    s.check("仅引用原有检查点",a.main?.info.reference&&(await s.checkpoints()).length===1)
    score(s,a.answer,f)
  }}
}

function manualThenDelete(){
  const {entries}=fixture(55,58)
  return {name:"delete-only-turn",entries:entries.slice(0,2),async run(s){
    await s.configure()
    const run=await s.compact()
    s.check("单轮产生有效记录",run.added.length===1)
    await s.cmd("deleteTurn",{turnId:entries[0].turnId})
    await s.restart()
    const empty=await s.state()
    s.check("删除后重启仍为空",!empty.entries.length&&!(await s.checkpoints()).length)
    const a=await s.ask("不要调用任何工具。若这是第一条问题，仅回复 NEW。")
    s.check("没有把删除的记录发给模型",!a.main?.info.reference&&a.main?.messages.length===2&&!a.main?.text.includes("bench-"),null,"privacy")
    s.check("可重新使用",a.answer.trim()==="NEW",a.answer)
  }}
}

function simultaneous() {
  const {entries,f}=fixture(56,85)
  return {name:"manual-busy-guard",entries,async run(s) {
    await s.configure()
    const result=await s.compact(focus,async({wait,cmd})=>{
      await wait("summary")
      const chat=await s.state()
      s.check("手动压缩忙状态",chat.compressing==="manual"&&chat.status==="busy")
      for(const [type,opts] of [["prune"],["deleteTurn",{turnId:entries[0].turnId}],["compact"],["send",{text:"IGNORED_WORK"}],["mode",{mode:"read"}]]) {
        s.check("互斥 "+type,await reject(()=>cmd(type,opts)))
      }
    })
    s.check("只有一个压缩任务",result.summary.length===1&&result.added.length===1)
    const after=await s.ask(query)
    s.check("未夹带被拒绝的其他请求",!after.main?.text.includes("IGNORED_WORK"),null,"privacy")
    score(s,after.answer,f)
  }}
}

function soft(){
  const {entries,f}=fixture(57,7)
  return {name:"soft-ineffective",entries,async run(s){
    await s.configure({window:6600,threshold:50,reserve:1200})
    const a=await s.ask(query)
    s.check("仅尝试一次压缩",a.summary.length===1,[a.summary.length,a.meta.error])
    s.check("不能缩短时原文继续",a.meta.status==="success"&&
      (a.added.length?a.main?.info.reference:a.main?.text.includes("bench-90001")),a.meta.error)
    score(s,a.answer,f)
  }}
}

export function cases(){
  const {entries}=fixture(52,104)
  return [
    inputs(),
    noOp("manual-too-short",turn("你好","你好！"),{},/无需压缩/),
    noOp("smallest-window",[],{window:1024},/必须保留/,"只回复 OK。"),
    noOp("no-room-for-focus",entries,{window:1024},/输入空间不足/,undefined,"保存".repeat(490)),
    noOp("too-many-segments",fixture(52,1370).entries,{window:7900,reserve:1700},/最多分 8 段/),
    noOp("disabled-hard",entries,{window:6400,autoCompact:false,autoPrune:false},/超过可用输入/,query),
    oversizeRecovery(),single(),manualThenDelete(),simultaneous(),soft()
  ]
}
