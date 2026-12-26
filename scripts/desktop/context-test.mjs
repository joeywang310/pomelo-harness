// 独立目录和本地 HTTP，检查 UI 改动是否真正影响下一次请求。
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { _electron } from "playwright"

const tmp = await mkdtemp(join(tmpdir(),"pomelo-context-"))
const home = join(tmp,"user")
const root = join(tmp,"project")
await mkdir(root)
await mkdir(home)
await writeFile(join(root,"large.txt"), "仅测试的工具内容".repeat(250))
const requests = []
const paused = Promise.withResolvers()
const server = createServer(async (req,res) => {
  let raw = ""
  for await (const chunk of req.setEncoding("utf8")) raw += chunk
  const body = JSON.parse(raw)
  requests.push(body)
  const last = body.messages.at(-1)
  if (body.messages[0].content.startsWith("Write a Pomelo context checkpoint")) {
    const content = JSON.stringify({
      goal:"验证摘要恢复",constraints:["只用 SQLite"],decisions:["保留最近的完整问答"],
      progress:["已完成工具结果清理"],files:["a.ts"],verification:["已执行本地测试"],next:["L1"],risks:[]
    })
    if (last.content.includes("等待取消")) {
      paused.resolve()
      return // 等待客户端取消，本次响应没有正文和用量。
    }
    const bad = last.content.includes("故意失败")
    res.writeHead(200,{"Content-Type":"application/json"})
    return res.end(JSON.stringify({choices:[{finish_reason:"stop",message:{role:"assistant",content:bad ? "bad json" : content}}],
      usage:{prompt_tokens:3500,completion_tokens:100,total_tokens:3600}}))
  }
  const read = last.role === "user" && last.content.startsWith("重复读取")
  const message = read ? { role:"assistant", content: null, tool_calls:[
    { type:"function",id:"read",function:{name:"read_file",arguments:'{"path":"large.txt"}'} }
  ] } : {role:"assistant",content:last.content.startsWith("大型任务") ? "原文标记"+"旧资料".repeat(900)+"\n继续实现管理面板" : last.content === "临时的题外话" ? "这一句随题外话删除" : "已完成"}
  res.writeHead(200,{"Content-Type":"application/json"})
  res.end(JSON.stringify({choices:[{finish_reason:read ? "tool_calls" : "stop",message}]}))
})
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
const url = "http://127.0.0.1:"+server.address().port
await writeFile(join(home,"providers.json"),JSON.stringify({
  defaultId:"@local",agent:{mode:"ask",maxSteps:32,prices:[{providerId:"small",model:"writer",price:{input:1,output:2}}]},
  profiles:[{id:"small",name:"独立摘要",protocol:"openai",models:["writer"],auth:"none",preset:false,base:url+"/summary"}]
}))
const errors = []
let app, page
async function launch(executablePath = process.env.POMELO_APP) {
  app = await _electron.launch({executablePath,args:executablePath ? [] : ["."],env:{
    ...process.env, POMELO_TEST_HOME:home, POMELO_PROVIDER:"openai",
    OPENAI_BASE_URL:url, OPENAI_MODEL:"primary", OPENAI_API_KEY:"fixture-key"
  }})
  await app.evaluate(({dialog},root)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]})},root)
  page = await app.firstWindow()
  page.on("pageerror",e=>errors.push(e.message))
  page.setDefaultTimeout(8000)
  await page.evaluate(async ()=>{
    window.pomelo.watch(e=>{if(e.type==="state") window.view=e.view})
    await window.pomelo.send({type:"init"})
  })
}
const chat = ()=>page.evaluate(()=>window.view.chat)
const click = name=>page.getByText(name,{exact:true}).first().click()
const shot = async name=>{
  if (process.env.POMELO_CAPTURE) await page.screenshot({path:"out/ctx-"+name+".png",scale:"css"})
}
async function submit(text) {
  const count = (await chat()).entries.length
  await page.locator("#prompt").fill(text)
  await page.locator("#prompt").press("Enter")
  await page.waitForFunction(count=>window.view.chat.status==="idle" && window.view.chat.entries.length>count,count)
  assert.notEqual((await chat()).entries.at(-1).type,"error")
}
const assertForgotten = () => {
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/临时的题外话|随题外话删除/)
  assert.match(JSON.stringify(requests.at(-1)),/重复读取 A/)
  assert.match(JSON.stringify(requests.at(-1)),/重复读取 B/)
}
async function startChat() {
  await page.evaluate(()=>window.pomelo.send({type:"new",id:window.view.chat.id}))
  await page.waitForFunction(()=>window.view.chat.entries.length===0)
}
async function openProject() {
  await page.getByTitle("打开项目 ⌘ O").click()
  await page.locator("#prompt").waitFor()
}

// 可选，复用同一份隔离数据目录检查真实历史版本间的迁移。常规回归无需旧安装包。
async function upgrade() {
  const packaged = version=>resolve("release",version,"mac-arm64/Pomelo.app/Contents/MacOS/Pomelo")
  await launch(packaged("0.7.0"))
  await openProject()
  await submit("大型任务 · 升级前的历史")
  await submit("临时的题外话")
  await submit("升级前的下一轮")
  assert.ok(!(await chat()).entries[0].turnId)
  await page.locator(".ctx-trigger").click()
  await page.getByTitle("设置上下文窗口").click()
  await page.getByLabel("窗口上限（Token）").fill("25000")
  await page.getByRole("button",{name:"保存",exact:true}).click()
  await app.close()

  await launch(packaged("0.8.0"))
  await page.waitForFunction(()=>Object.values(window.view?.windows ?? {}).includes(25000))
  const firstId = (await chat()).entries[0].turnId
  assert.ok(firstId)
  await page.locator(".turn-question").filter({hasText:"临时的题外话"}).getByTitle("删除这轮对话").click()
  await click("确认删除本轮")
  await page.waitForFunction(()=>window.view.chat.entries.length===4)
  await app.close()

  await launch()
  await page.locator("#prompt").waitFor()
  assert.equal((await chat()).entries[0].turnId,firstId)
  assert.ok(await page.evaluate(()=>Object.values(window.view.windows).includes(25000)))
  await submit("升级后检查")
  const body = JSON.stringify(requests.at(-1))
  assert.doesNotMatch(body,/临时的题外话|随题外话删除/)
  assert.match(body,/升级前的历史/)
  assert.match(body,/升级前的下一轮/)
  await page.locator("#prompt").fill("/compact 升级后压缩")
  await page.locator("#prompt").press("Enter")
  await page.waitForFunction(()=>window.view.checkpoints.active===1 && window.view.chat.status==="idle")
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/临时的题外话|随题外话删除/)
  await startChat()
  console.log("PASS · v0.7 原始数据 → v0.8 窗口迁移和整轮删除 → 当前版本稳定 ID 与首次压缩")
}

try {
  if (process.env.POMELO_UPGRADE) await upgrade()
  else {
    await launch()
    await openProject()
  }
  await submit("重复读取 A")
  await submit("临时的题外话")
  await submit("重复读取 B")
  assert.ok((await chat()).context.reclaimable > 1000)
  const count = requests.length
  await page.locator(".ctx-trigger").click()
  await shot("manage")
  await click("清理工具结果")
  await page.waitForFunction(()=>window.view.chat.context.pruned > 0)
  assert.equal(requests.length,count)
  await page.keyboard.press("Escape")
  await submit("检查清理")
  assert.match(JSON.stringify(requests.at(-1)),/Duplicate file read/)
  const del = page.locator(".turn-question").filter({hasText:"临时的题外话"}).getByTitle("删除这轮对话")
  await del.click()
  await shot("delete")
  await click("取消")
  assert.equal((await chat()).entries.length,10)
  await del.click()
  await click("确认删除本轮")
  await del.waitFor({state:"detached"})
  assert.doesNotMatch(JSON.stringify((await chat()).entries),/临时的题外话|随题外话删除/)
  await submit("删除后检查")
  assertForgotten()
  assert.equal(requests.at(-1).messages.filter(m=>m.role==="tool").length,2)
  assert.match(JSON.stringify(requests.at(-1)),/仅测试的工具内容/)
  await app.close()
  await launch()
  await submit("重启后检查")
  assertForgotten()
  await page.getByTitle("设置 ⌘ ,").click()
  await click("上下文管理")
  await shot("settings")
  await page.getByLabel("预留输出（Token）").fill("4096")
  await page.getByLabel("压缩模型",{exact:true}).selectOption({label:"独立摘要 · writer"})
  await click("保存上下文设置")
  await page.waitForFunction(()=>window.view.contextSettings.reserve===4096)
  await assert.rejects(page.evaluate(()=> {
    const settings = structuredClone(window.view.contextSettings)
    settings.summary.base += "/changed"
    return window.pomelo.send({type:"contextSettings",settings})
  }), /目标地址已变化/)
  await page.getByTitle("关闭",{exact:true}).click()
  const command = async value=>{
    await page.locator("#prompt").fill(value)
    await page.locator("#prompt").press("Enter")
  }
  await startChat()
  await submit("大型任务 · 保留约束")
  await submit("继续当前任务")
  await page.locator(".ctx-trigger").click()
  await click("立即压缩")
  await page.getByPlaceholder(/例如保留数据库/).fill("保留验证情况")
  await shot("compact")
  await click("开始压缩")
  await page.getByText("查看摘要").waitFor()
  const view = await page.evaluate(()=>window.view)
  assert.equal(view.checkpoints.total,1)
  assert.equal(view.checkpoints.tokens,3600)
  assert.equal(view.checkpoints.cost,0.0037)
  assert.equal(view.chat.entries.length,4)
  assert.equal(requests.at(-1).model,"writer")
  assert.equal(requests.at(-1).tools,undefined)
  assert.match(JSON.stringify(requests.at(-1)),/保留验证情况/)
  await click("查看摘要")
  await page.getByText("验证摘要恢复",{exact:true}).waitFor()
  await page.getByText("继续实现管理面板",{exact:true}).waitFor()
  await shot("history")
  await page.setViewportSize({width:900,height:620})
  await page.evaluate(()=>document.documentElement.dataset.theme="dark")
  await shot("narrow")
  const rect = await page.locator(".history-dialog").boundingBox()
  assert.ok(rect && rect.x>=0 && rect.y>=0 && rect.x+rect.width<=900 && rect.y+rect.height<=620)
  assert.ok(await page.locator(".history-dialog").evaluate(el=>el.scrollWidth<=el.clientWidth))
  await page.keyboard.press("Escape")
  await app.close()
  await launch()
  await submit("恢复后继续")
  assert.match(JSON.stringify(requests.at(-1)),/验证摘要恢复/)
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/原文标记/)
  assert.match(JSON.stringify(requests.at(-1)),/继续当前任务/)
  await command("/context")
  await page.locator(".ctx-manage .link").click()
  await click("撤销此次及后续压缩")
  await click("确认撤销")
  await page.waitForFunction(()=>window.view.checkpoints.active===0)
  await submit("撤销后继续")
  assert.match(JSON.stringify(requests.at(-1)),/原文标记/)
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/验证摘要恢复/)
  const beforeCancel = await chat()
  await command("/compact 等待取消")
  await page.locator(".stop").waitFor()
  await Promise.race([paused.promise, new Promise((_,reject)=>{
    const timer = setTimeout(()=>reject(Error("未收到压缩请求")),5000)
    timer.unref()
  })])
  assert.ok(await page.locator("#prompt").isDisabled())
  assert.ok(await page.locator(".turn-delete").first().isDisabled())
  await assert.rejects(page.evaluate(()=>window.pomelo.send({
    type:"deleteTurn",id:window.view.chat.id,turnId:window.view.chat.entries[0].turnId
  })), /任务进行中/)
  await page.locator(".stop").click()
  await page.waitForFunction(()=>window.view.chat.status==="idle" && window.view.chat.contextNotice?.text.includes("已取消"))
  assert.equal(await page.evaluate(()=>window.view.checkpoints.active),0)
  assert.deepEqual((await chat()).entries,beforeCancel.entries)
  await submit("取消之后")
  assert.match(JSON.stringify(requests.at(-1)),/原文标记/)
  await command("/compact 故意失败")
  await page.locator(".ctx-notice[role=alert]").waitFor()
  assert.equal(await page.evaluate(()=>window.view.checkpoints.active),0)
  await command("/compact 测试手动压缩")
  await page.waitForFunction(()=>window.view.checkpoints.active===1 && window.view.chat.status==="idle")
  await page.locator(".turn-question").filter({hasText:"大型任务"}).getByTitle("删除这轮对话").click()
  await click("确认删除本轮")
  await page.waitForFunction(()=>window.view.checkpoints.total===0)
  await submit("删除摘要后检查")
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/原文标记|验证摘要恢复|大型任务/)
  await app.close()
  await launch()
  await submit("删除后再次重启")
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/原文标记|验证摘要恢复|大型任务/)
  await startChat()
  await submit("大型任务 · 自动压缩")
  await page.locator(".ctx-trigger").click()
  await page.getByTitle("设置上下文窗口").click()
  await page.getByLabel("窗口上限（Token）").fill("8500")
  await page.getByRole("button",{name:"保存",exact:true}).click()
  await page.keyboard.press("Escape")
  await submit("切到更小的窗口")
  assert.equal(await page.evaluate(()=>window.view.checkpoints.latest?.reason),"auto")
  assert.equal(requests.at(-2).model,"writer")
  assert.equal(requests.at(-1).model,"primary")
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/原文标记/)
  assert.match(JSON.stringify(requests.at(-1)),/验证摘要恢复/)
  await shot("auto")
  const {before,after} = await page.evaluate(()=>window.view.checkpoints.latest)
  const active = await chat()
  const turnId = active.entries.find(e=>e.type==="user" && e.turnId).turnId
  const control = input=>page.evaluate(cmd=>window.pomelo.send(cmd),{id:active.id,turnId,...input})
  await control({type:"turnContext",excluded:true})
  assert.equal(await page.evaluate(()=>window.view.checkpoints.active),0)
  await submit("排除已压缩的历史")
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/验证摘要恢复|原文标记|大型任务/)
  await control({type:"turnContext",excluded:false})
  await control({type:"pin",decision:"项目决定-123"})
  await control({type:"pin",decision:"项目决定-456"})
  await submit("决定变更后继续")
  assert.match(JSON.stringify(requests.at(-1)),/项目决定-456/)
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/项目决定-123/)
  await control({type:"deleteTurn"})
  await submit("移除来源后检查")
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/项目决定-|验证摘要恢复|原文标记|大型任务/)
  console.log("自动压缩示例 · 消息估算",before,"→",after,"Token")
  assert.deepEqual(errors,[])
  console.log("PASS · 清理工具、整轮删除与取消、实际请求、预算设置、手动与自动压缩、跨模型计费、撤销与重启恢复")
} catch (error) {
  await page?.screenshot({path:"out/ctx-failed.png",scale:"css"}).catch(()=>{})
  throw error
} finally {
  await app?.close()
  server.close()
  await rm(tmp,{recursive:true,force:true})
}
