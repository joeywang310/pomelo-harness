// 在独立目录中驱动真实 Electron。替换模型 HTTP 和系统弹框，实际执行文件操作、Shell、SQLite 和 PTY。
import { strict as assert } from "node:assert"
import { createServer } from "node:http"
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { _electron } from "playwright"

const temp = await mkdtemp(join(tmpdir(),"pomelo-test-"))
const root = join(temp,"project")
const file = join(root,"[id]","route.ts")
const before = "export const value = 1\n"
await mkdir(join(root,"[id]"), { recursive:true })
await mkdir(join(temp,"data"))
await writeFile(file,before)
const calls = []
const server = createServer(async (req,res) => {
  let json = ""
  for await (const chunk of req.setEncoding("utf8")) json += chunk
  const body = JSON.parse(json)
  calls.push(body)
  const last = body.messages.at(-1)
  const prompt = body.messages.findLast(m => m.role === "user" && !m.content.startsWith("Acceptance check failed") && !m.content.startsWith("Completion check failed")).content
  const result = body.messages.at(-1).role === "tool"
  const batch = []
  function tool(name,args) {
    batch.push({id:"id-"+batch.length,type:"function",function:{ name, arguments:JSON.stringify(args) }})
  }
  if (last.content?.startsWith("Completion check failed")) {
    assert.match(last.content,/修改返回值/)
    tool("update_plan",{steps:[{status:"completed",text:"修改返回值"}]})
  } else if (!result && prompt === "改动") {
    tool("update_plan",{steps:[{status:"in_progress",text:"修改返回值"}]})
    tool("grep",{pattern:"value",glob:"**/[id]/*.ts"})
    tool("read_file",{path:"[id]/route.ts"})
    tool("edit_file",{path:"[id]/route.ts",old_string:"1",new_string:"2"})
    tool("shell",{command:"node --version && cat '[id]/route.ts'"})
  }
  if (!result && prompt === "询问") tool("ask_user",{question:"输入期望值"})
  if (last.role === "user" && last.content.startsWith("Acceptance check failed")) {
    tool("write_file",{path:"verified.txt",content:"42"})
  }
  if (!result && ["拒绝","停止","中断","只读验证"].includes(prompt)) tool("write_file",{path:"guard.txt",content:"blocked"})
  const message = batch.length ? {role:"assistant",content:null,tool_calls:batch} :
    {role:"assistant",content:prompt === "运算符" ? ">=" : "已处理 "+prompt+"\n\n```ts\nconst safe = 2\n```"}
  res.writeHead(200,{"Content-Type":"application/json"})
  res.end(JSON.stringify({choices:[{finish_reason:batch.length?"tool_calls":"stop",message}]}))
})
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
const executablePath = process.env.POMELO_APP
let app, p
const errors = []
async function launch() {
  app = await _electron.launch({executablePath,args:executablePath?[]:["."],env:{
    ...process.env, TAVILY_API_KEY:"", POMELO_TEST_HOME:join(temp,"data"), POMELO_PROVIDER:"openai",
    OPENAI_BASE_URL:"http://127.0.0.1:"+server.address().port, OPENAI_MODEL:"test-model",OPENAI_API_KEY:"local-only",SHELL:"/bin/sh"
  }})
  await app.evaluate(({dialog},root) => {
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]})
    dialog.showMessageBox=async()=>({response:0})
    dialog.showMessageBoxSync=()=>1
  }, root)
  p=await app.firstWindow()
  p.setDefaultTimeout(8000)
  p.on("pageerror",e=>errors.push(e.message))
}
const click = text=>p.getByText(text,{exact:true}).first().click()
const wait = text=>p.getByText(text,{exact:true}).first().waitFor()
async function submit(text) {
  await p.locator("#prompt").fill(text)
  await p.locator("#prompt").press("Enter")
}

try {
  await launch()
  await p.getByText("打开项目",{exact:false}).first().click()
  await p.evaluate(() => {
    window.pomelo.watch(event => {
      const chat = event.view?.chat
      if (chat?.pending) window.lastRequest = { type:"reply", id:chat.id, token:chat.pending.token, answer:true }
    })
  })
  await submit("改动")
  await wait("允许写入文件？")
  assert.equal(await readFile(file,"utf8"),before)
  assert.ok((await p.locator(".approval .patch").innerText()).includes("+export const value = 2"))
  const first = await p.evaluate(() => window.lastRequest)
  await click("允许一次")
  await wait("允许执行命令？")
  // 模拟用户重复点击第一条批准，第二个请求必须继续等待。
  await assert.rejects(p.evaluate(stale => window.pomelo.send(stale),first),/失效/)
  await click("允许一次")
  await wait("已处理 改动")
  assert.equal(await readFile(file,"utf8"),before.replace("1","2"))
  assert.equal(calls[0].tools.length,20)
  for (const name of ["project_info","review_context"]) assert.ok(calls[0].tools.some(t=>t.function.name===name))
  assert.ok(calls.some(call=>call.messages.at(-1)?.content?.startsWith("Completion check failed")))
  const outputs=calls[1].messages.filter(m=>m.role==="tool").map(m=>JSON.parse(m.content))
  assert.ok(outputs.every(o=>o.ok),JSON.stringify(outputs))
  assert.ok(outputs[1].output.includes("[id]/route.ts"))
  await click("计划")
  await wait("修改返回值")
  await submit("询问")
  await p.getByPlaceholder("输入答复…").fill("my answer")
  await click("答复")
  await wait("已处理 询问")
  assert.equal(JSON.parse(calls.at(-1).messages.at(-1).content).output,"my answer")
  await submit("拒绝")
  await p.locator(".approval").getByText("拒绝",{exact:true}).click()
  await wait("已处理 拒绝")
  assert.equal(JSON.parse(calls.at(-1).messages.at(-1).content).ok,false)
  await submit("停止")
  await click("停止任务")
  await wait("已停止任务，已执行的改动仍保留。")
  await p.getByTitle("在此项目新建会话").click()
  await p.locator(".greeting").waitFor()
  await submit("中断")
  await wait("允许写入文件？")
  await app.close()
  await launch()
  await p.locator(".note").first().waitFor()
  assert.equal(await p.locator(".approval").count(),0)
  await assert.rejects(readFile(join(root,"guard.txt")))
  await p.locator(".thread-name").filter({hasText:"改动"}).click()
  await submit("续聊")
  await wait("已处理 续聊")
  const history = calls.at(-1).messages
  assert.ok(history.some(m=>m.role==="assistant" && m.content.includes("已处理 改动")))
  assert.equal(history.filter(m=>m.role==="tool").length,0)
  assert.equal(history.filter(m=>m.content==="停止").length,0)
  await click("文件")
  await click("[id]")
  await click("route.ts")
  await p.locator(".monaco-editor").first().waitFor()
  await p.keyboard.insertText("// manual ")
  await click("保存")
  await wait("已保存 [id]/route.ts")
  assert.equal(await readFile(file,"utf8"),"// manual "+before.replace("1","2"))

  // 手动编辑期间模拟其他进程写入同一文件。保存应被拒绝，并保留磁盘上的新内容。
  await p.keyboard.insertText("more ")
  await writeFile(file,"// changed externally\n")
  await click("保存")
  await wait("文件已被修改，请保留你的更改并重新打开文件")
  assert.equal(await readFile(file,"utf8"),"// changed externally\n")
  await p.getByTitle("关闭文件").click()
  await wait("再次关闭将放弃编辑")
  await p.getByTitle("关闭文件").click()
  await p.locator('button[title^="终端"]').click()
  await p.locator(".xterm").waitFor()
  await p.waitForTimeout(400)
  await p.keyboard.type("printf POMELO_PTY")
  await p.keyboard.press("Enter")
  await p.waitForFunction(()=>document.querySelector(".xterm-rows")?.innerText.split("POMELO_PTY").length >= 3)
  await p.getByTitle("结束终端").click()

  // 第一份候选回答不能提前显示。让验收失败驱动一次修复，再次验收后才交付。
  await p.getByTitle("设置本次验收命令").click()
  await p.locator(".check-command input").fill("grep -q 42 verified.txt")
  await submit("独立验收")
  for (const request of ["允许运行验收命令？","允许写入文件？","允许运行验收命令？"]) {
    await wait(request)
    assert.equal(await p.getByText("已处理 独立验收").count(),0)
    await click("允许一次")
  }
  await wait("已处理 独立验收")
  assert.equal(await readFile(join(root,"verified.txt"),"utf8"),"42")
  await p.locator(".tool-history > summary").last().click()
  await p.locator(".tool.success").filter({hasText:"任务验收"}).waitFor()
  assert.equal(await p.locator(".tool.success").filter({hasText:"任务验收"}).count(),1)
  await p.getByTitle("工具权限").click()
  await click("只读 · 禁用写入和命令")
  await submit("只读验证")
  await wait("已处理 只读验证")
  assert.deepEqual(calls.at(-1).tools.map(t=>t.function.name).sort(),
    ["git_diff","git_status","glob","grep","list_dir","project_info","read_file","read_tool_output","review_context","update_plan"])
  assert.equal(JSON.parse(calls.at(-1).messages.at(-1).content).ok,false)
  await assert.rejects(readFile(join(root,"guard.txt")))
  assert.ok(await p.locator('button[title^="终端"]').isDisabled())
  await submit("运算符")
  await wait(">=")
  assert.deepEqual(errors,[])
  console.log("PASS · 文件、搜索、一次性审批与拒绝、Shell、提问、取消、多会话、重启、编辑冲突、PTY、验收纠错和只读模式")
} finally {
  await app?.close()
  server.close()
  await rm(temp,{recursive:true,force:true})
}
