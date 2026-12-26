import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { ContextStore } from "../../desktop/agent/context-store"
import { ContextManager } from "../../src/runtime/context/manager"
import { defaults } from "../../src/runtime/context/policy"
import type { Checkpoint } from "../../src/runtime/context/summary"

const dbs: DatabaseSync[] = []
function fixture() {
  const db = new DatabaseSync(":memory:")
  dbs.push(db)
  return { db, store:new ContextStore(db) }
}
afterEach(()=>{ for (const db of dbs.splice(0)) db.close() })

function checkpoint(through: string, partial = false): Checkpoint {
  return {
    id:randomUUID(), through, partial, reason:"auto", created:Date.now(), duration:40,
    model:"summary", requests:1, tokens:200, costUSD:0.005, estimated:false, before:2000, after:250, kept:2,
    summary:{ goal:"goal " + through,constraints:[],decisions:[],progress:[],files:[],verification:[],next:[],risks:[] },
    quotes:[]
  }
}

test("SQLite 按会话和游标分页，撤销后允许新压缩，旧记录留在计费中",()=>{
  const {db,store} = fixture()
  const many = Array.from({length:13},(_,i)=>checkpoint("t"+i))
  many[0].costUSD = undefined
  for (const record of many) store.insert("a",record)
  const other = checkpoint("t1")
  store.insert("b",other)
  expect(store.overview("a")).toMatchObject({total:13,active:13,tokens:2600,unknown:1,latestId:many[12].id})
  expect(store.overview("a").cost).toBeCloseTo(0.06,8)
  const page = store.page("a")
  const tail = store.page("a",page.next)
  expect(page.rows).toHaveLength(10)
  expect(tail.rows).toHaveLength(3)
  expect(tail.next).toBeUndefined()
  expect(page.rows.concat(tail.rows).map(r=>r.record)).toEqual([...many].reverse())
  expect(()=>store.undo("a",other.id)).toThrow()
  store.undo("a",many[4].id)
  expect(store.seed("a").prefix?.id).toBe(many[3].id)
  expect(store.overview("a")).toMatchObject({active:4,total:13,tokens:2600})
  expect(()=>store.undo("a",many[4].id)).toThrow()
  const next = checkpoint("t12")
  store.insert("a",next)
  const restored = new ContextStore(db)
  expect(restored.seed("a").prefix).toEqual(next)
  expect(restored.overview("a")).toMatchObject({active:5,total:14,tokens:2800})
  expect(restored.seed("b").prefix).toEqual(other)
})

test("重启只注入有效前缀和每轮最新的轮内摘要，清理同时移除停用的后继",()=>{
  const {store,db} = fixture()
  const first = checkpoint("a"), second = checkpoint("b",true), newest = checkpoint("b",true)
  newest.summary.goal = "newest"
  const cancelled = checkpoint("c",true)
  for (const record of [first,second,newest,cancelled]) store.insert("chat",record)
  store.abandon("chat","c")
  const seed = new ContextStore(db).seed("chat")
  expect(seed).toEqual({prefix:first,partials:[newest]})
  const memory = new ContextManager("system",undefined,["a","b","d"].map(id=>({id,prompt:"ask "+id,answer:"reply "+id})),seed)
  const raw = JSON.stringify(memory.project().messages)
  expect(raw).toContain("goal a")
  expect(raw).toContain("newest")
  expect(raw).not.toContain("ask a")
  expect(raw).not.toContain("goal b")
  expect(raw).not.toContain("goal c")
  const messages=memory.project().messages
  const index=messages.findIndex(m=>m.content?.includes("newest"))
  expect(messages[index].content).toContain("Partial tool history from a completed turn")
  expect(messages[index].content).toContain("Later tool outputs were not restored")
  expect(messages[index].content).not.toContain("More recent results follow")
  expect(messages[index+1]).toEqual({role:"assistant",content:"reply b"})
  expect(messages.some(m=>m.role==="tool")).toBe(false)
  expect(messages.find(m=>m.content?.includes("goal a"))?.content).not.toContain("Partial tool history")
  store.forget("chat",new Set(["b","c","d"]))
  expect(store.overview("chat")).toMatchObject({active:1,total:1})
  expect(store.page("chat").rows.map(r=>r.record)).toEqual([first])
  store.forget("chat")
  expect(store.overview("chat")).toMatchObject({active:0,total:0})
})

test("损坏数据和不相符的边界不进入模型，也不妨碍读取与撤销较早的记录",()=>{
  const {db,store} = fixture()
  const valid = checkpoint("a")
  for (const record of [valid,checkpoint("b"),checkpoint("c")]) store.insert("chat",record)
  db.exec("UPDATE context_checkpoints SET body='bad' WHERE through_turn='b';" +
    "UPDATE context_checkpoints SET through_turn='wrong-turn' WHERE through_turn='c'")
  expect(store.seed("chat").prefix).toEqual(valid)
  expect(store.page("chat")).toMatchObject({skipped:2,rows:[{record:valid,active:true}]})
  expect(store.overview("chat")).toMatchObject({active:1,total:3,unknown:2})
  store.undo("chat",valid.id)
  expect(store.seed("chat").prefix).toBeUndefined()
})

test("上下文设置和窗口可持久化，同名模型按供应商隔离",()=>{
  const {db,store} = fixture()
  store.setWindow("p","same",8000)
  store.setWindow("q","same",20000)
  store.save({...defaults,threshold:55,keep:2048,reserve:4096})
  const restored = new ContextStore(db)
  expect(restored.budget("p","same")).toMatchObject({window:8000,trigger:4400,reserve:2000,inputLimit:6000,keep:2048})
  expect(restored.budget("q","same")).toMatchObject({window:20000,trigger:11000,reserve:4096,keep:2048})
  restored.setWindow("p","same")
  expect(new ContextStore(db).budget("p","same").window).toBe(128000)
})

test("100 个会话分别执行 40 步交错压缩、撤销、删除、取消及重载，不复活失效记录",()=>{
  const {db,store}=fixture()
  const chats=Array.from({length:100},(_,i)=>({id:"chat-"+i,history:[] as {record:Checkpoint;active:boolean}[]}))
  let state=629
  function random(n:number){return ((state=(Math.imul(1664525,state)+1013904223)>>>0)>>>8)%n}
  let current=store
  for(let step=0;step<40;step++) {
    if(step%5===0) current=new ContextStore(db)
    for(const chat of chats) {
      const {id}=chat
      const index=random(12)
      const turn="turn-"+index
      const op=random(10)
      const active=chat.history.filter(h=>h.active)
      if(op<6||!active.length){
        const record=checkpoint(turn,!!random(2))
        current.insert(id,record)
        chat.history.push({record,active:true})
      } else if(op<8){
        const cut=active[random(active.length)]
        current.undo(id,cut.record.id)
        for(const row of chat.history.slice(chat.history.indexOf(cut))) row.active=false
      } else if(op===8){
        const affected=new Set(Array.from({length:12-index},(_,j)=>"turn-"+(index+j)))
        current.forget(id,affected)
        chat.history=chat.history.filter(h=>!affected.has(h.record.through))
      } else {
        current.abandon(id,turn)
        for(const row of chat.history) if(row.record.partial&&row.record.through===turn) row.active=false
      }
      const valid=chat.history.filter(h=>h.active).map(h=>h.record)
      const all=current.overview(id)
      expect([all.total,all.active,all.tokens]).toEqual([chat.history.length,valid.length,200*chat.history.length])
      const seed=current.seed(id)
      expect(seed.prefix?.id).toBe(valid.findLast(r=>!r.partial)?.id)
      const expected=new Map(valid.filter(r=>r.partial).map(r=>[r.through,r.id]))
      expect(new Map(seed.partials!.map(r=>[r.through,r.id]))).toEqual(expected)
    }
  }
  const reloaded=new ContextStore(db)
  for(const chat of chats) {
    const ids:string[]=[]
    let next:number|undefined
    do {
      const page=reloaded.page(chat.id,next)
      ids.push(...page.rows.map(row=>row.record.id))
      next=page.next
    }while(next)
    expect(ids).toEqual(chat.history.map(h=>h.record.id).reverse())
  }
})
