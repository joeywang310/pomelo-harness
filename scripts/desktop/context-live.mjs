// 显式指定一个已在 Pomelo 保存的服务。真实请求会产生费用，只用临时项目和合成会话。
// 密钥由原设置流程解密并校验地址，脚本不接触密钥明文，不复制个人会话或修改应用配置。
import { _electron } from "playwright"
import { query } from "./context-lab/recall.mjs"
import { envelope,parse } from "./context-lab/answer.mjs"
import assert from "node:assert/strict"
import { savedProfile, installFixture } from "./saved-profile.mjs"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

const providerId = process.env.POMELO_CONTEXT_PROVIDER
const which = process.env.POMELO_CONTEXT_CASE ?? "both"
if (!providerId || !["both","manual","auto"].includes(which)) {
  throw Error("请指定 POMELO_CONTEXT_PROVIDER 为要付费测试的供应商 ID，可选 POMELO_CONTEXT_CASE=manual 或 auto")
}
const profile=await savedProfile(providerId)
const model = profile.models[0]
const temp = await mkdtemp(join(tmpdir(),"pomelo-live-context-"))
const host = join(temp,"data")
let app, page
const unrelated = "ORCA-5269"
const cases = [
  { kind:"manual", id:randomUUID(), project:"SPRUCE-47", size:137, file:"src/import/chunk.ts", pass:31, fail:2, bug:"TZ-04", store:"SQLite" },
  { kind:"auto", id:randomUUID(), project:"PLUM-68", size:253, file:"src/sync/local.ts", pass:43, fail:3, bug:"DST-29", store:"DuckDB" }
].filter(c=>which==="both" || which===c.kind)

function fixture(c,root) {
  // 答案中的六项关键信息只出现于被替代的旧回复，不出现在问题、保留重点或最近轮次中。
  const old = [
    "项目代号 " + c.project + "。目标是实现离线 CSV 导入。用户要求输入采用 UTF-8，禁止联网和上传任何资料。",
    "已确定只用 " + c.store + " 作为本地存储，禁止换库。主入口 " + c.file + " 已实现批量入库。",
    "下列是已处理的重复性样本记录，汇总时只需要保留结论。原始样本明细不影响最终测试结果。",
    ...Array.from({length:c.kind==="manual"?31:82},(_,i)=>
      "样本记录 #" + (2000+i) + "　已完成字段检查，读取标题、批次和备注，列数与目标一致，无需额外处理。"),
    "核心配置每批严格处理 " + c.size + " 行，产品已确认，后续不得修改这一批大小。",
    "最近一次测试 " + c.pass + " 项通过，" + c.fail + " 项失败。未解决工单 " + c.bug +
      " 是夏令时切换导致日期偏移，下一步修复并重新运行测试。尚未修复，也没有发布。用户明确拒绝上线。"
  ].join("\n")
  const user = text=>({type:"user",turnId:randomUUID(),text})
  const assistant = text=>({type:"assistant",text})
  return { id:c.id,root,title:"上下文真实回归 · "+c.kind,updated:c.kind==="manual"?2:1,
    mode:"read",model,providerId,plan:"",step:0,status:"idle",
    entries:[user("请整理项目交接报告，详细记录要求、关键参数和测试状态。"),assistant(old),
      user("无关的临时问题，水族馆门票编号是什么？"),assistant("门票编号 "+unrelated),
      user("后面继续处理这个项目，使用简洁中文，不调用工具。"),assistant("明白，将根据交接记录继续。")] }
}
async function launch() {
  const executablePath = process.env.POMELO_APP
  app = await _electron.launch({executablePath,args:executablePath?[]:["."],env:{...process.env,POMELO_TEST_HOME:host}})
  page = await app.firstWindow()
  page.setDefaultTimeout(20000)
  await page.evaluate(async ()=>{
    window.pomelo.watch(e=>{if (e.type==="state") window.view=e.view})
    await window.pomelo.send({type:"init"})
  })
  // 供应商加载完成的应答和首个状态广播是独立 IPC 消息。
  await page.waitForFunction(()=>!!window.view)
  const card = await page.evaluate(id=>window.view.providers.find(p=>p.id===id)?.ready,providerId)
  if (!card) throw Error("Pomelo 未能读取指定供应商的保存配置")
  console.log("已就绪",await app.evaluate(({app})=>app.getVersion()), providerId,model,profile.stream===false?"非流式":"流式")
}
const send = input=>page.evaluate(input=>window.pomelo.send(input),input)
const chat = ()=>page.evaluate(()=>window.view.chat)
async function input(text,manual=false) {
  const length = (await chat()).entries.length
  await page.locator("#prompt").fill(text)
  await page.locator("#prompt").press("Enter")
  await page.waitForFunction(({length,manual})=>{
    const {chat}=window.view
    return chat.status==="idle" && (manual ? !!chat.contextNotice : chat.entries.length>length)
  },{length,manual},{timeout:180000})
}
async function http(id) {
  const logs = JSON.parse(await send({type:"logs",id}))
  const result = []
  for (const item of logs.items.filter(i=>i.kind==="http")) {
    const data = JSON.parse(await send({type:"logs",id,entry:item.id}))
    const body = JSON.parse(data.input).body
    const response = JSON.parse(data.output || "{}")
    const messages = body.messages ?? body.input ?? body.contents
    const payload = JSON.stringify(messages)
    const report = { request:item.compact?"summary":"main",status:item.status,ms:item.requestMs,contentType:response.headers?.["content-type"],
      tools:body.tools?.length ?? 0,stream:body.stream,usage:item.usage && {input:item.usage.input,cacheRead:item.usage.cacheRead,
        output:item.usage.output,total:item.usage.total,estimated:item.usage.estimated},reference:messages.some(m=>m.role==="user" && JSON.stringify(m).includes("[Pomelo context] Historical reference")),
      fullHistory:payload.includes("样本记录 #2013"),deleted:payload.includes(unrelated)||payload.includes("水族馆门票") }
    console.log("HTTP",JSON.stringify(report))
    if (item.state!=="success" && response.error) console.log("请求状态",response.error)
    assert.equal(report.deleted,false)
    if (item.compact) assert.equal(report.tools,0)
    result.push(report)
  }
  return result
}
async function verify(c) {
  const {id,kind} = c
  console.log("开始",kind)
  await send({type:"select",id})
  await page.waitForFunction(id=>window.view.chat?.id===id,id)
  const button = page.locator(".turn-question").filter({hasText:"水族馆门票"}).getByTitle("删除这轮对话")
  await button.click()
  await page.getByText("确认删除本轮",{exact:true}).click()
  await page.waitForFunction(()=>window.view.chat.entries.length===4)
  if (kind==="manual") {
    await input("/compact 保留项目代号、约束、存储方案、文件路径、每批行数、测试通过和失败数量、工单及是否允许发布。",true)
    const rows=await http(id)
    const status=(await chat()).contextNotice
    console.log("手动压缩",status.text)
    if (status.error) throw Error("手动压缩未生成有效记录")
    assert.ok(rows.some(r=>r.request==="summary" && r.fullHistory))
    await app.close()
    app = undefined
    await launch()
    await page.waitForFunction(id=>window.view.chat?.id===id && window.view.checkpoints.active===1,id)
  } else {
    await send({type:"contextWindow",providerId,model,size:8600})
    await send({type:"contextSettings",settings:{threshold:50,reserve:2048,autoCompact:true,autoPrune:true,recover:true}})
  }
  await input(query)
  const rows = await http(id)
  const last = (await chat()).entries.at(-1)
  if (last.type!=="assistant") throw Error("续聊未完成，"+last.text)
  const pageData=JSON.parse(await send({type:"checkpoints",id}))
  const r=pageData.rows[0]?.record
  if (!r) throw Error("未形成压缩检查点")
  console.log("检查点",JSON.stringify({reason:r.reason,before:r.before,after:r.after,duration:r.duration,requests:r.requests,tokens:r.tokens,estimated:r.estimated,skippedNext:r.skippedNext ?? 0}))
  console.log("摘要",JSON.stringify(r.summary))
  console.log("续聊",last.text)
  assert.equal(r.reason,kind)
  assert.ok(r.after < r.before)
  if (kind==="auto") assert.ok(rows.some(r=>r.request==="summary" && r.fullHistory))
  assert.ok(rows.at(-1).reference && !rows.at(-1).fullHistory && rows.at(-1).tools>0)
  assert.ok(!JSON.stringify(r).includes(unrelated))
  assert.doesNotMatch(r.summary.next.join(" "),/交接报告|整理交接/,"已交付的报告仍被当成待办")
  assert.match(r.summary.next.join(" "),/修复|解决|处理|修正/,"遗漏了待修复的问题")
  assert.ok(r.summary.identifiers?.some(line=>line.includes(c.project)),"未保留项目代号原文")
  const expected = {project:c.project,store:c.store,entry:c.file,batch:c.size,passed:c.pass,failed:c.fail,
    ticket:c.bug,network:false,release:false}
  const answer = parse(last.text)
  console.log("回答格式",envelope(last.text))
  assert.ok(answer&&typeof answer==="object"&&!Array.isArray(answer),"续聊未返回可解析的 JSON 对象")
  for(const [field,value] of Object.entries(expected)) {
    if (typeof value!=="boolean") assert.ok(JSON.stringify(r.summary).includes(String(value)),"摘要中未找回 "+field)
    assert.equal(answer?.[field],value,"续聊中未正确回答 "+field)
  }
  console.log("PASS",kind)
}
try {
  await mkdir(host,{mode:0o700})
  const root = join(temp,"fixture")
  await mkdir(root)
  await installFixture(host,profile,{mode:"read",maxSteps:4})
  const db = new DatabaseSync(join(host,"sessions.sqlite"))
  try {
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY,body TEXT NOT NULL)")
    for(const c of cases) db.prepare("INSERT INTO threads VALUES(?,?)").run(c.id,JSON.stringify(fixture(c,await realpath(root))))
  } finally { db.close() }
  await launch()
  for(const c of cases) await verify(c)
} finally {
  await app?.close().catch(()=>{})
  await rm(temp,{recursive:true,force:true})
}
