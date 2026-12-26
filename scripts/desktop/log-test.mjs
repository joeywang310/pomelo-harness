// 在独立目录里验证完整交互。只有模型回复由本机 HTTP 提供，文件、Shell、验收、IPC、SQLite 均实际执行。
import { _electron } from "playwright"
import { createServer } from "node:http"
import { mkdtemp, mkdir, realpath, readFile, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import assert from "node:assert/strict"

const temp = await realpath(await mkdtemp(join(tmpdir(), "pomelo-logs-")))
const home = join(temp,"data"), root = join(temp,"order-demo")
const file = join(root,"shipping.js"), external = join(temp,"note.txt")
await mkdir(home)
await mkdir(root)
await writeFile(file,"export const fee = total => total > 50 ? 0 : 5\n")
await writeFile(external,"external fixture")
const secret = "local-test-credential-941", privateText = "internal-hidden-237"
const prompt = "修复满 50 元免运费的边界问题"
const calls = []
const server = createServer(async (req,res) => {
  let text = ""
  for await (const chunk of req.setEncoding("utf8")) text += chunk
  const body = JSON.parse(text)
  calls.push(body)
  const last = body.messages.at(-1)
  const batch = []
  function tool(id,name,args) {
    batch.push({id,type:"function",function:{name,arguments:JSON.stringify(args)}})
  }
  if (last.content === "中止") return
  if (last.content === "限流") { res.writeHead(429); res.end("private error " + secret); return }
  if (last.content === "提问") tool("question","ask_user",{question:"请提供一个金额"})
  if (last.content === "外部") {
    tool("outside-read","read_file",{path:external})
    tool("outside-write","write_file",{path:external,content:"updated"})
  }
  if (last.content === prompt) tool("read-1","read_file",{path:"shipping.js"})
  if (last.tool_call_id === "read-1") {
    tool("edit-1","edit_file",{path:"shipping.js",old_string:"> 50",new_string:">= 50"})
    tool("test-1","shell",{command:"grep '>= 50' shipping.js"})
  }
  if (last.content?.startsWith("Acceptance check failed")) tool("retry-1","write_file",{path:"flag",content:"done"})
  await new Promise(resolve => setTimeout(resolve,180))
  const content = batch.length ? null : last.tool_call_id === "test-1" ? "已将免运费条件修正为 **大于等于 50 元**。已检查修改后的比较运算符。" : "已处理"
  const message = {role:"assistant",content,reasoning_content:privateText,tool_calls:batch}
  res.writeHead(200,{"Content-Type":"application/json","X-Request-Id":"fixture-"+calls.length,"Set-Cookie":"private-cookie"})
  res.end(JSON.stringify({model:body.model,choices:[{finish_reason:batch.length?"tool_calls":"stop",message}],
    usage:{prompt_tokens:182,completion_tokens:30,total_tokens:212}, metadata:{echo:secret}}))
})
await new Promise(resolve => server.listen(0,"127.0.0.1",resolve))
const executablePath = process.env.POMELO_APP
let app, p
const errors = []
async function launch() {
  app = await _electron.launch({executablePath,args:executablePath?[]:["."],env:{...process.env,POMELO_TEST_HOME:home,
    POMELO_PROVIDER:"openai",OPENAI_API_KEY:secret,OPENAI_MODEL:"local-test",OPENAI_BASE_URL:"http://127.0.0.1:"+server.address().port+"/v1",SHELL:"/bin/sh"}})
  await app.evaluate(({dialog},root) => {
    dialog.showOpenDialog = async () => ({canceled:false,filePaths:[root]})
    globalThis.prompts = 0
    dialog.showMessageBox = async () => { globalThis.prompts++; return {response:1} }
  },root)
  p = await app.firstWindow()
  p.on("pageerror",e => errors.push(e.message))
  p.setDefaultTimeout(6000)
  await p.evaluate(() => window.pomelo.watch(e => {
    if (e.type === "state") {
      window.chat = e.view.chat
      if (window.chat?.pending) window.questions = (window.questions || []).concat(window.chat.pending.request.action)
    }
  }))
  await p.evaluate(() => window.pomelo.send({type:"init"}))
}
const click = name => p.getByText(name,{exact:true}).first().click()
const dashboard = () => p.evaluate(async()=>JSON.parse(await window.pomelo.send({type:"metrics",days:0,page:0})))
const logs = (extra={}) => p.evaluate(async extra => JSON.parse(await window.pomelo.send({type:"logs",id:window.chat.id,...extra})),extra)
async function submit(text, done=true) {
  const size = await p.locator(".bubble.user").count()
  await p.locator("#prompt").fill(text)
  await p.locator("#prompt").press("Enter")
  await p.waitForFunction(({size,done}) => document.querySelectorAll(".bubble.user").length > size &&
    (!done || window.chat?.status === "idle"), {size,done})
}
async function capture(name) {
  if (!process.env.POMELO_CAPTURE) return
  await p.waitForTimeout(200)
  await p.screenshot({path:"out/"+name+".png"})
}

try {
  await launch()
  await p.getByTitle("打开项目 ⌘ O").click()
  await click("日志")
  await p.locator(".log-empty").waitFor()
  await p.getByTitle("工具权限").click()
  await p.getByRole("menuitem",{name:/完全权限/}).click()
  await p.locator(".full-mode").waitFor()
  await p.getByTitle("设置本次验收命令").click()
  await p.locator(".check-command input").fill("grep -q '>= 50' shipping.js")
  await submit(prompt)
  await p.locator(".log-row.kind-result").waitFor()
  assert.ok((await readFile(file,"utf8")).includes(">= 50"))
  assert.deepEqual(await p.evaluate(()=>window.questions || []),[])
  const {tasks,items} = await logs()
  const requests = items.filter(i=>i.kind==="http")
  assert.deepEqual(requests.map(i=>[i.step,i.status,i.tokens]),[[1,200,212],[2,200,212],[3,200,212]])
  assert.deepEqual(items.filter(i=>i.kind==="tool").map(i=>i.label),["read_file","edit_file","shell"])
  assert.equal(items.filter(i=>i.kind==="approval" && i.label==="自动允许").length,3)
  assert.equal(items.find(i=>i.kind==="check").state,"success")
  const details = await Promise.all([tasks[0],...items].map(i=>logs({entry:i.id})))
  for (const s of [secret,privateText,"reasoning_content","private-cookie"]) assert.ok(!JSON.stringify(details).includes(s))
  assert.ok(JSON.stringify(calls[2]).includes(privateText))
  const req = await logs({entry:requests[1].id})
  assert.equal(JSON.parse(req.input).body.messages.at(-1).tool_call_id,"read-1")
  assert.equal(JSON.parse(req.output).body.choices[0].message.tool_calls[0].id,"edit-1")
  assert.equal(JSON.parse(req.output).headers["x-request-id"],"fixture-2")
  await capture("logs")
  await p.locator(".log-filters").getByText("HTTP",{exact:true}).click()
  assert.equal(await p.locator(".log-row").count(),3)
  await p.locator(".log-filters").getByText("全部",{exact:true}).click()
  await p.locator(".kind-http").nth(1).click()
  await p.locator(".log-messages").waitFor()
  await capture("log-messages")
  await click("请求参数")
  await p.locator(".log-content pre").filter({hasText:"read-1"}).waitFor()
  await click("响应结果")
  await p.locator(".log-content pre").filter({hasText:"edit-1"}).waitFor()
  await capture("log-response")
  await p.getByTitle("关闭日志详情").click()
  await p.locator(".log-row.kind-tool").nth(1).click()
  await p.locator(".log-content pre").filter({hasText:"old_string"}).waitFor()
  await click("执行结果")
  await p.locator(".log-content pre").filter({hasText:"Updated shipping.js"}).waitFor()
  await p.keyboard.press("Escape")
  await p.setViewportSize({width:900,height:640})
  await p.evaluate(()=>document.documentElement.dataset.theme="dark")
  await capture("log-narrow")
  assert.ok(await p.evaluate(()=>[...document.querySelectorAll(".controls,.log-stats,.tabs")].every(el=>el.scrollWidth<=el.clientWidth+1)))
  await p.setViewportSize({width:1360,height:870})
  await p.evaluate(()=>document.documentElement.dataset.theme="light")
  await click("文件")
  await p.locator(".file").getByText("shipping.js",{exact:true}).click()
  await p.locator(".monaco-editor").first().waitFor()
  await p.keyboard.insertText("// manual ")
  await click("保存")
  await p.getByText("已保存 shipping.js",{exact:true}).waitFor()
  assert.ok((await readFile(file,"utf8")).startsWith("// manual "))
  await p.getByTitle("关闭文件").click()
  await p.locator('button[title^="终端"]').click()
  await p.locator(".xterm").waitFor()
  await p.getByTitle("结束终端").click()
  assert.equal(await app.evaluate(()=>globalThis.prompts),0)
  await click("日志")
  await submit("外部")
  assert.equal(await readFile(external,"utf8"),"updated")
  await submit("提问",false)
  await p.getByPlaceholder("输入答复…").fill("49")
  await click("答复")
  await p.waitForFunction(()=>window.chat.status==="idle")
  assert.deepEqual(await p.evaluate(()=>window.questions),["ask"])
  await p.getByTitle("设置本次验收命令").click()
  await p.locator(".check-command input").fill("test -f flag")
  await submit("重试")
  assert.ok((await logs()).items.some(i=>i.kind==="retry"))
  const summary = await dashboard()
  assert.equal(summary.checked,2)
  assert.equal(summary.passed,2)
  assert.equal(summary.firstPassed,1)
  assert.equal(summary.totals.priced,0)
  for (const s of [secret,privateText,"private-cookie"]) assert.ok(!JSON.stringify(summary).includes(s))
  await submit("限流")
  assert.equal((await logs()).items[0].status,429)
  await submit("中止",false)
  await p.locator(".kind-http.state-active").waitFor()
  await assert.rejects(p.evaluate(()=>window.pomelo.send({type:"mode",id:window.chat.id,mode:"read"})),/运行中/)
  await p.getByTitle("停止任务").click()
  await p.waitForFunction(()=>window.chat.status==="idle")
  assert.equal((await logs()).items[0].state,"cancelled")
  await p.getByTitle("设置 ⌘ ,").click()
  await click("Agent 预设")
  await p.locator(".theme-options").getByText("完全权限",{exact:true}).click()
  await click("保存预设")
  await p.getByText("已保存 Agent 预设",{exact:true}).waitFor()
  assert.equal(JSON.parse(await readFile(join(home,"providers.json"),"utf8")).agent.mode,"full")
  await app.close()
  await launch()
  await p.locator(".full-mode").waitFor()
  await click("日志")
  await p.locator(".log-pick").waitFor()
  await p.getByLabel("选择任务日志").selectOption(tasks[0].run)
  await p.locator(".log-row.kind-tool").nth(2).waitFor()
  assert.equal((await logs({run:tasks[0].run})).items.length,items.length)
  await p.getByTitle("在此项目新建会话").click()
  await p.locator(".log-empty").waitFor()
  assert.equal((await logs()).items.length,0)
  await assert.rejects(logs({entry:requests[0].id}),/找不到这条日志/)
  assert.equal(await p.getByTitle("工具权限").innerText(),"完全权限")
  // 删除旧会话后，确认 SQLite 不会残留能被后续会话读取的日志记录。
  const old = await p.evaluate(()=>window.chat.id)
  const before = await dashboard()
  assert.equal(before.checked,2)
  assert.equal(before.states.cancelled,1)
  assert.ok(before.issues.some(([key])=>key==="HTTP 429"))
  await submit("临时任务")
  assert.equal((await dashboard()).count,before.count+1)
  await p.evaluate(id=>window.pomelo.send({type:"delete",id}),old)
  await assert.rejects(logs({id:old}),/会话不存在/)
  assert.equal((await dashboard()).count,before.count)
  await app.close()
  app = undefined
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(join(home,"sessions.sqlite"),{readOnly:true})
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM logs WHERE chat=?").get(old).n,0)
    assert.ok(db.prepare("SELECT COUNT(*) AS n FROM logs").get().n>0)
  } finally { db.close() }
  assert.deepEqual(errors,[])
  console.log("PASS · 完全权限、实际 HTTP 载荷与脱敏、逐轮日志、拒绝跨会话读取、验收、停止、重启和窄屏")
} finally {
  await app?.close()
  server.closeAllConnections()
  server.close()
  await rm(temp,{recursive:true,force:true})
}
