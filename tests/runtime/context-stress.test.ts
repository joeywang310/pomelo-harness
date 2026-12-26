import { test,expect } from "bun:test"
import type { Message } from "../../src/providers/model"
import { pruneTools,toolMessage,type Turn } from "../../src/runtime/context/prune"
import { splitActive } from "../../src/runtime/context/cut"
import { contextBudget,defaults } from "../../src/runtime/context/policy"
import { messageSize, reference, summarize, type Summary } from "../../src/runtime/context/summary"
import { OutputStore } from "../../src/runtime/output/store"

// 固定种子便于重放。独立构造必须保留的集合，不依赖切分器的实现细节。
function rng(seed:number) {
  return (n:number)=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)>>>8)%n
}

test("一万组相近编号只补缺失项，过期参数不会进入主请求或后续压缩",async()=>{
  const random=rng(791)
  for(let i=0;i<10_000;i++){
    const ticket="W"+String.fromCharCode(65+random(26))+"-"+String(random(9999)).padStart(4,"0")
    const project="PJ-"+(1000+i)
    const current=(10000+random(8000))+" 行", stale=(41000+random(12000))+" 行"
    const summary:Summary={
      goal:"继续交接",constraints:["每批固定 "+current],progress:[],files:[],verification:[],risks:[],next:[],
      decisions:[i%2?"工单 "+ticket+" 尚未解决。":"相似编号 "+ticket+"0 已关闭。"],
      identifiers:["项目代号 "+project+"。","工单 "+ticket+" 批量曾为 "+stale+"。"]
    }
    const check=(text:string)=>{
      expect(text.match(new RegExp("\\b"+ticket+"\\b","g"))).toHaveLength(1)
      expect(text).toContain(current)
      expect(text).toContain(project)
      expect(text).not.toContain(stale)
    }
    check(reference({summary,partial:false,quotes:[]}).content!)
    if(i%20<2) await summarize("补充验证",summary,"",12000,async messages=>{
      check(messages[1].content!)
      return summary
    })
    expect(summary.identifiers![1]).toContain(stale)
  }
})

function paired(list:Message[]) {
  const ids:string[]=[]
  for(const m of list) {
    if(m.role==="tool") {
      if(ids.shift()!==m.tool_call_id) return false
    } else {
      if(ids.length) return false
      if(m.role==="assistant") ids.push(...(m.tool_calls??[]).map(call=>call.id))
    }
  }
  return ids.length===0
}

test("500 条随机工具链：同批多调用、跨批同 ID、失败、计划、插话、清理、切分和回读",()=>{
  for(let seed=1;seed<=500;seed++) {
    const random=rng(seed)
    const store=new OutputStore()
    const goal:Message={role:"user",content:"request"}
    const turn:Turn={id:String(seed),messages:[goal]}
    const pinned=new Set<Message>([goal])
    let plan:Message|undefined,latest:Message|undefined
    const amounts=3+random(13)
    for(let batch=0;batch<amounts;batch++) {
      if(random(4)===0) {
        const interrupt:Message={role:"user",content:"new "+batch}
        turn.messages.push(interrupt)
        pinned.add(interrupt)
      }
      const calls=Array.from({length:1+random(4)},(_,i)=>({
        id:"slot-"+i,type:"function" as const,function:{
          name:["read_file","grep","ask_user","update_plan","shell","write_file"][random(6)],arguments:'{"path":"file"}'}
      }))
      const assistant:Message={role:"assistant",content:null,tool_calls:calls,reasoning_content:"opaque"}
      latest=assistant
      if(calls.some(c=>c.function.name==="update_plan")) plan=assistant
      if(calls.some(c=>c.function.name==="ask_user")) pinned.add(assistant)
      turn.messages.push(assistant)
      for(const c of calls) {
        const ok=random(5)!==0
        const result=toolMessage({callId:c.id,ok,output:"数据🌿".repeat([30,175,350][random(3)])})
        turn.messages.push(result)
        if(!ok) { pinned.add(assistant);pinned.add(result) }
      }
    }
    if(plan) pinned.add(plan)
    if(latest) pinned.add(latest)
    const prior=turn.messages.slice()
    const before=messageSize(prior)
    const mode=(["manual","auto","duplicates"] as const)[random(3)]
    const preview=pruneTools([turn],mode,store,true)
    expect(turn.messages.every((m,i)=>prior[i]===m)).toBe(true)
    const applied=pruneTools([turn],mode,store)
    expect(applied).toEqual(preview)
    expect(pruneTools([turn],mode,store).count).toBe(0)
    expect(messageSize(turn.messages)).toBeLessThanOrEqual(before)
    expect(paired(turn.messages)).toBe(true)
    const {removed,tail}=splitActive(turn,random(4000))
    expect(paired(removed)&&paired(tail)).toBe(true)
    expect(removed.length+tail.length).toBe(turn.messages.length)
    expect([...pinned].every(m=>tail.includes(m))).toBe(true)
    expect(removed.every(m=>m.role==="assistant"||m.role==="tool"&&JSON.parse(m.content).ok)).toBe(true)
    for(const m of turn.messages) {
      const id=m.content?.match(/read_tool_output output_id=([a-f0-9-]+)/)?.[1]
      if(id)expect(store.has(id)).toBe(true)
    }
    store.forget(turn.id)
    expect(turn.messages.some(m=>{
      const id=m.content?.match(/read_tool_output output_id=([a-f0-9-]+)/)?.[1]
      return !!id&&store.has(id)
    })).toBe(false)
  }
})

test("一万组配置：最小与最大窗口、阈值和预留极值均遵守输入上界",()=>{
  const random=rng(2699)
  for(let i=0;i<10000;i++) {
    const window=[1024,1025,8192,128000,1000000000,1024+random(1000000)][random(6)]
    const bounds=contextBudget("",window,{...defaults,reserve:256+random(999745),threshold:50+random(46),keep:256+random(999745)})
    expect(bounds.inputLimit+bounds.reserve===window&&bounds.inputLimit>=window*0.75&&
      bounds.trigger<=bounds.inputLimit&&bounds.trigger>=Math.floor(window/2)&&bounds.keep<=bounds.trigger/2).toBe(true)
  }
})
