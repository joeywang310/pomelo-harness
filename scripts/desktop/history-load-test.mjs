// 独立本地压力场景，不调用付费服务。验证窗口、SQLite 恢复与实际请求中三份历史一致。
import { _electron } from "playwright"
import { DatabaseSync } from "node:sqlite"
import { createServer } from "node:http"
import { strict as assert } from "node:assert"
import { mkdtemp, mkdir, rm, realpath } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { tmpdir } from "node:os"

const temp = await mkdtemp(join(tmpdir(),"pomelo-history-"))
const home = join(temp,"home")
const id = randomUUID()
const deleted = 92
const oldExcerpt = "每批固定 434 行，旧批量全部失效；其余事实、限制和 SORT-704 工单保持原样。"
const errors = [], requests = []
const number = n => String(n).padStart(4,"0")
const entry = n => {
  const key = number(n)
  return [
    {type:"user",turnId:randomUUID(),text:"问题 TURN-"+key+" "+(n===deleted?"文".repeat(146)+"🍐结尾":"请复核这一轮的测试结果。")},
    ...n===deleted?[
      {type:"tool",name:"read_file",label:"SIDE_FILE",state:"success",output:"SIDE_RESULT"},
      {type:"user",text:"SIDE_NOTE"}
    ]:[],
    {type:"assistant",text:"核对 **RUN-"+key+"** 已完成。共 32 项通过，0 项失败。"}
  ]
}
const entries = Array.from({length:500},(_,i)=>entry(i+1))
async function setup(){
  await mkdir(home)
  const root = await realpath(await mkdir(join(temp,"项目"),{recursive:true}))
  const db = new DatabaseSync(join(home,"sessions.sqlite"))
  try {
    db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,body TEXT NOT NULL);"+
      "CREATE TABLE selection(slot INTEGER PRIMARY KEY,id TEXT NOT NULL);"+
      "CREATE TABLE context_checkpoints(seq INTEGER PRIMARY KEY AUTOINCREMENT,chat TEXT NOT NULL,id TEXT UNIQUE NOT NULL,"+
      "through_turn TEXT NOT NULL,partial INTEGER NOT NULL,body TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1);BEGIN")
    const chats = db.prepare("INSERT INTO threads VALUES(?,?)")
    for(let i=0;i<100;i++){
      const uid=i?randomUUID():id
      const thread={id:uid,title:"压力测试 "+i,root,providerId:"@local",model:"local",mode:"read",step:0,plan:"",
        status:"idle",updated:Date.now()-i*1000,entries:i?entry(i+1000):entries.flat()}
      chats.run(uid,JSON.stringify(thread))
    }
    db.prepare("INSERT INTO selection VALUES(1,?)").run(id)
    const insert=db.prepare("INSERT INTO context_checkpoints(chat,id,through_turn,partial,body) VALUES(?,?,?,0,?)")
    for(let i=1;i<=37;i++){
      const point={id:randomUUID(),through:entries[i*10-1][0].turnId,reason:"manual",created:Date.now()+i,
        duration:500,partial:false,model:"local",requests:1,tokens:800,estimated:false,before:4500,after:600,kept:1,
        quotes:[],summary:{goal:"CHECKPOINT-"+number(i),constraints:[],decisions:[],progress:[],files:[],verification:[],risks:[],next:[]}}
      // 旧版本可能在标识摘录里夹带已经被用户更正的数字。
      if(i===9||i===37) Object.assign(point.summary,{decisions:["第 10 次调整，每批 693 行。"],
        next:["工单 SORT-704 待处理。"],identifiers:[oldExcerpt,"项目代号 DELTA-1360。"]})
      insert.run(id,point.id,point.through,i===32?"damaged-record":JSON.stringify(point))
    }
    db.exec("COMMIT")
  } finally {db.close()}
}
const server=createServer(async(req,res)=>{
  let text=""
  for await(const chunk of req.setEncoding("utf8"))text+=chunk
  const request=JSON.parse(text)
  requests.push(request)
  const content=request.tools?"DONE":JSON.stringify({
    goal:"UNCOMMITTED",constraints:[],decisions:[],progress:[],files:[],verification:[],risks:[],next:[]
  })
  res.writeHead(200,{"content-type":"application/json"})
  res.end(JSON.stringify({choices:[{finish_reason:"stop",message:{role:"assistant",content}}]}))
})
const executablePath=process.env.POMELO_APP
let app,page
const now = () => Math.round(performance.now())
const click = text => page.getByText(text,{exact:true}).click()
const count = (selector,n) => page.waitForFunction(([s,n])=>document.querySelectorAll(s).length===n,[selector,n])
const waitFor = (total,active)=>page.waitForFunction(([t,a]) =>
  window.view.checkpoints?.total===t && window.view.checkpoints?.active===a,[total,active])
// 只向本测试创建的临时数据库注入失败。两个失败点分别发生在摘要写入时和删除旧摘要之后。
async function failWrite(table,run) {
  const db=new DatabaseSync(join(home,"sessions.sqlite"))
  try{
    db.exec("CREATE TRIGGER fixture_write_error BEFORE INSERT ON "+table+" BEGIN SELECT RAISE(ABORT,'qa-write-error'); END")
    try{ await run() }finally{ db.exec("DROP TRIGGER fixture_write_error") }
    const row=db.prepare("SELECT body FROM threads WHERE id=?").get(id)
    assert.equal(JSON.parse(row.body).entries.length,1002)
    assert.equal(db.prepare("SELECT COUNT(*) n FROM context_checkpoints WHERE chat=?").get(id).n,37)
    assert.equal(await page.evaluate(()=>window.view.chat.entries.length),1002)
  }finally{db.close()}
}
async function start(n) {
  const t=now()
  app=await _electron.launch({executablePath,args:executablePath?[]:["."],env:{ ...process.env,
    POMELO_TEST_HOME:home,POMELO_PROVIDER:"openai",OPENAI_API_KEY:"local-only",OPENAI_MODEL:"local",
    OPENAI_BASE_URL:"http://127.0.0.1:"+server.address().port,TAVILY_API_KEY:""}})
  page=await app.firstWindow()
  page.setDefaultTimeout(20000)
  page.on("pageerror",e=>errors.push(e.message))
  await page.evaluate(async()=>{
    window.pomelo.watch(e=>{if(e.type==="state")window.view=e.view})
    await window.pomelo.send({type:"init"})
  })
  await count(".turn-question",n)
  await count("article",n)
  console.log("READY",n,"turns",now()-t,"ms")
  assert.equal(await page.evaluate(()=>window.view.chat.id),id)
}
try {
  await setup()
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
  await start(500)
  await waitFor(37,36)
  await failWrite("context_checkpoints",async()=>{
    await page.evaluate(id=>window.pomelo.send({type:"compact",id}),id)
    await page.waitForFunction(()=>window.view.chat.status==="idle"&&window.view.chat.contextNotice?.error)
    assert.match(await page.evaluate(()=>window.view.chat.contextNotice.text),/qa-write-error/)
    assert.equal(requests.length,1)
    assert.ok(!requests[0].tools)
    const prior=JSON.stringify(requests[0].messages)
    assert.ok(prior.includes("693 行")&&prior.includes("DELTA-1360")&&prior.includes("SORT-704"))
    assert.ok(!prior.includes("434 行"))
    await waitFor(37,36)
  })
  await page.setViewportSize({width:900,height:620})
  const t=now()
  await page.locator(".ctx-trigger").click()
  await page.locator(".ctx-manage .link").click()
  await count(".checkpoint",9)
  await page.getByText(/跳过 1 条损坏/).waitFor()
  for(const n of [19,29,36]){
    await click("加载更早记录")
    await count(".checkpoint",n)
  }
  assert.equal(await page.getByText("加载更早记录",{exact:true}).count(),0)
  const points=await page.locator(".checkpoint section").filter({has:page.getByText("目标",{exact:true})}).locator("div").allTextContents()
  assert.equal(await page.locator(".checkpoint blockquote").filter({hasText:oldExcerpt}).count(),2)
  assert.equal(new Set(points).size,36)
  assert.equal(points[0],"CHECKPOINT-0037")
  assert.equal(points.at(-1),"CHECKPOINT-0001")
  const target=page.locator(".checkpoint").filter({hasText:"CHECKPOINT-0017"})
  await target.locator("summary").click()
  await target.getByText("撤销此次及后续压缩").click()
  await click("确认撤销")
  await waitFor(37,16)
  console.log("PAGINATION + UNDO",now()-t,"ms")
  await failWrite("threads",async()=>{
    const command={type:"deleteTurn",id,turnId:entries[deleted-1][0].turnId}
    await assert.rejects(page.evaluate(c=>window.pomelo.send(c),command),/qa-write-error/)
    const first=await page.evaluate(id=>window.pomelo.send({type:"checkpoints",id}),id)
    assert.equal(JSON.parse(first).rows[0].record.summary.goal,"CHECKPOINT-0037")
    await waitFor(37,16)
  })
  console.log("PASS · 模拟检查点写入失败和删轮落盘失败，内存与 SQLite 均保留原问答和 37 份记录")
  const d=now()
  const turn=page.locator(".turn-question").filter({hasText:"TURN-0092"})
  await turn.hover()
  await turn.locator(".turn-delete").click()
  const preview=await page.locator(".turn-dialog blockquote").innerText()
  assert.doesNotMatch(preview,/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|\uFFFD/)
  await click("确认删除本轮")
  await count(".turn-question",499)
  await waitFor(9,9)
  console.log("DELETE",now()-d,"ms")
  await app.close()
  await start(499)
  await waitFor(9,9)
  await page.evaluate(()=>window.pomelo.send({type:"contextSettings",settings:{autoCompact:false}}))
  await page.locator("#prompt").fill("继续")
  await page.locator("#prompt").press("Enter")
  await page.waitForFunction(()=>window.view.chat.status==="idle"&&window.view.chat.entries.at(-1)?.text==="DONE")
  assert.equal(requests.length,2)
  const text=JSON.stringify(requests[1].messages)
  for(const item of ["UNCOMMITTED","TURN-0092","RUN-0092","TURN-0090","SIDE_","CHECKPOINT-0010","CHECKPOINT-0037"])assert.ok(!text.includes(item),item)
  assert.deepEqual(text.match(/CHECKPOINT-\d+/g),["CHECKPOINT-0009"])
  assert.ok(text.includes("693 行")&&text.includes("DELTA-1360")&&!text.includes("434 行"))
  assert.deepEqual(text.match(/SORT-704/g),["SORT-704"])
  console.log("PASS · 旧摘要的标识原文仍可查阅，续压和重启后主请求仅保留最新批量和缺失的编号")
  const expected=Array.from({length:410},(_,i)=>i+91).filter(n=>n!==deleted)
  for(const type of ["TURN","RUN"]){
    assert.deepEqual(text.match(new RegExp(type+"-\\d+","g")),expected.map(n=>type+"-"+number(n)))
  }
  assert.deepEqual(errors,[])
  console.log("PASS · 100 会话、500 轮、37 份摘要（1 份损坏）、4 页、跨页撤销、删除与重启，逐项核验剩余 409 轮原文")
} finally {
  await app?.close().catch(()=>{})
  server.closeAllConnections()
  server.close()
  await rm(temp,{recursive:true,force:true})
}
