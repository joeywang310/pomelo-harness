// V0.5 的集成测试。模型来自回环地址，搜索请求在审批处拒绝，不发送任何真实查询。
import { strict as assert } from "node:assert"
import { createServer } from "node:http"
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _electron } from "playwright"

const temp = await mkdtemp(join(tmpdir(), "pomelo-runtime-"))
const home = join(temp, "data"), root = join(temp, "project")
await mkdir(home)
await mkdir(root)
await writeFile(join(root, "a"), "alpha\n")
await writeFile(join(root, "b"), "beta\n")
const key = "tvly-secret-test-only-305"
const requests = []
const server = createServer(async (req, res) => {
  let raw = ""
  for await (const chunk of req) raw += chunk
  const body = JSON.parse(raw)
  requests.push(body)
  const last = body.messages.at(-1)
  const calls = []
  const call = (name, args) => calls.push({
    id: "fixture-" + calls.length, type: "function", function: { name, arguments: JSON.stringify(args) }
  })
  if (last.role === "user") {
    if (last.content === "并发") {
      call("read_file", { path: "a" })
      call("read_file", { path: "b" })
      call("apply_patch", { patch: "*** Begin Patch\n*** Update File: a\n@@\n-alpha\n+changed\n*** Add File: c\n+third\n*** End Patch" })
    }
    if (last.content === "搜索") call("web_search", { query: "public test" })
    if (last.content === "后台") call("shell", { command: "printf ready; read input; echo \"$input\"; sleep 60", background: true, tty: true })
    if (last.content === "退出清理") call("shell", {
      command: "trap '' TERM; printf ready; sleep 1.6; echo leak > leaked", background: true
    })
    if (last.content === "超额") {
      call("list_dir", {})
      call("read_file", { path: "a" })
    }
  }
  const answer = body.tools ? "已收到结果" : '{"status":"completed"}'
  const message = { role: "assistant", content: calls.length ? null : answer, tool_calls: calls }
  res.writeHead(200, { "Content-Type": "application/json" })
  res.end(JSON.stringify({
    choices: [{ message, finish_reason: calls.length ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 }
  }))
})
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))

const errors = []
const executablePath = process.env.POMELO_APP
let app, page
async function launch() {
  app = await _electron.launch({ executablePath, args: executablePath ? [] : ["."], env: {
    ...process.env, POMELO_TEST_HOME: home, POMELO_PROVIDER: "openai", TAVILY_API_KEY: "",
    OPENAI_BASE_URL: "http://127.0.0.1:" + server.address().port, OPENAI_MODEL: "local-test", OPENAI_API_KEY: "fixture"
  } })
  await app.evaluate(({ dialog }, root) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] })
  }, root)
  page = await app.firstWindow()
  page.setDefaultTimeout(8000)
  page.on("pageerror", error => errors.push(error.message))
  await page.evaluate(async () => {
    window.pomelo.watch(e => { if (e.type === "state") window.view = e.view })
    // 模拟首屏加载与快速重连重叠。一次初始化要让所有等待者都拿到成功响应。
    await Promise.all([window.pomelo.send({ type: "init" }), window.pomelo.send({ type: "init" })])
  })
}
const text = name => page.getByText(name, { exact: true }).first()
const click = name => text(name).click()
const open = () => page.getByTitle("设置 ⌘ ,").click()
const close = () => page.getByTitle("关闭", { exact: true }).click()
const current = () => page.evaluate(() => window.view)
const submit = async task => {
  await page.locator("#prompt").fill(task)
  await page.locator("#prompt").press("Enter")
  await page.locator(".bubble.user").filter({ hasText: task }).waitFor()
}
const idle = () => page.waitForFunction(() => window.view.chat.status === "idle")
const config = async () => JSON.parse(await readFile(join(home, "providers.json"), "utf8"))
const shot = async name => {
  if (process.env.POMELO_CAPTURE) await page.screenshot({ path: "out/" + name + ".png", scale: "css" })
}

try {
  await launch()
  await page.getByTitle("打开项目 ⌘ O").click()
  await open()
  await click("联网工具")
  await page.getByPlaceholder("请输入密钥").fill(key)
  await click("在本机加密保存搜索密钥")
  await click("保存搜索配置")
  await text("已保存搜索配置").waitFor()
  assert.equal((await current()).search.ready, true)
  assert.ok(!JSON.stringify(await current()).includes(key))
  assert.ok(!JSON.stringify(await config()).includes(key))
  assert.equal((await readdir(home)).filter(f => f.endsWith(".key")).length, 1)
  await click("Agent 预设")
  await page.setViewportSize({ width: 900, height: 620 })
  await page.getByLabel("只读工具并发数").fill("3")
  await page.getByLabel("累计 Token").fill("80000")
  await page.getByLabel("普通输入").fill("2")
  await page.getByLabel("输出", { exact: true }).fill("4")
  await page.getByLabel("模型费用（美元）").fill("1.5")
  await page.getByLabel(/复杂任务交付前/).check()
  await click("保存预设")
  await text("已保存 Agent 预设").waitFor()
  assert.equal((await config()).agent.prices[0].model, "local-test")
  assert.equal(await page.locator(".settings-page").evaluate(el => el.scrollWidth <= el.clientWidth + 1), true)
  await shot("preset")
  await page.setViewportSize({ width: 1360, height: 870 })
  await close()

  await submit("并发")
  await text("允许应用整批补丁？").waitFor()
  const diff = await page.locator(".approval .patch").innerText()
  assert.match(diff, /--- a/)
  assert.match(diff, /\+\+\+ c/)
  assert.equal(await readFile(join(root, "a"), "utf8"), "alpha\n")
  await shot("batch")
  await click("允许一次")
  await idle()
  assert.equal(await readFile(join(root, "c"), "utf8"), "third\n")
  const { chat } = await current()
  assert.equal(chat.stats.total, 300)
  assert.equal(chat.stats.costUSD, 0.00072)
  assert.equal(chat.stats.toolCalls, 3)
  assert.equal(chat.step, 3)
  assert.equal(requests[2].tools, undefined)
  assert.equal(requests[0].tools.length, 19)
  assert.ok(requests[0].max_tokens > 0)
  const outputs = chat.entries.filter(e => e.type === "tool")
  assert.deepEqual(outputs.map(e => e.state), ["success", "success", "success"])
  assert.deepEqual(outputs.slice(0, 2).map(e => e.output), ["alpha\n", "beta\n"])
  const logs = await page.evaluate(async () => {
    const id = window.view.chat.id
    const read = async extra => JSON.parse(await window.pomelo.send({ type: "logs", id, ...extra }))
    const { items } = await read({})
    return Promise.all(items.filter(row => row.kind === "tool").map(row => read({ entry: row.id })))
  })
  assert.equal(logs.length, 3)
  for (const [i, row] of logs.entries()) {
    assert.equal(JSON.parse(row.input).callId, JSON.parse(row.output).callId)
    assert.equal(JSON.parse(row.output).output, outputs[i].output)
  }

  await submit("后台")
  await text("允许执行命令？").waitFor()
  await click("允许一次")
  await idle()
  await page.getByTitle("停止后台进程").waitFor()
  await page.locator(".meter summary").click()
  await page.setViewportSize({ width: 900, height: 620 })
  assert.equal(await page.locator(".activity").evaluate(el => el.scrollWidth <= el.clientWidth + 1), true)
  await shot("process")
  await page.setViewportSize({ width: 1360, height: 870 })
  await page.getByTitle("停止后台进程").click()
  await page.waitForFunction(() => !window.view.chat.running?.length)
  await app.close()
  await launch()
  assert.equal((await current()).search.ready, true)
  await submit("搜索")
  await text("允许联网请求？").waitFor()
  assert.match(await page.locator(".approval").innerText(), /public test/)
  await click("拒绝")
  await idle()
  assert.ok(!JSON.stringify(requests).includes(key))
  await open()
  await click("联网工具")
  await click("关闭并清除密钥")
  await text("已关闭网页搜索").waitFor()
  assert.equal((await readdir(home)).filter(f => f.endsWith(".key")).length, 0)
  await click("Agent 预设")
  await page.getByLabel("工具调用次数").fill("1")
  await click("保存预设")
  await text("已保存 Agent 预设").waitFor()
  await close()
  await page.getByTitle("工具权限").click()
  await page.getByRole("menuitem", { name: /完全权限/ }).click()
  await submit("超额")
  await text("允许增加本次预算？").waitFor()
  await click("拒绝")
  await idle()
  assert.match((await current()).chat.entries.at(-1).text, /预算不足/)
  assert.equal(requests.at(-1).tools.length, 18)
  await submit("退出清理")
  await idle()
  assert.equal((await current()).chat.running.length, 1)
  await app.close()
  app = undefined
  // 该命令刻意忽略 TERM。若 worker 提前退出，孤儿进程将在临时目录留下文件。
  await new Promise(resolve => setTimeout(resolve, 1750))
  await assert.rejects(readFile(join(root, "leaked")), { code: "ENOENT" })
  assert.deepEqual(errors, [])
  console.log("PASS · 搜索密钥、预算、并发工具与日志配对、补丁审批、语义复核、后台伪终端、手动停止和退出清理")
} finally {
  await app?.close()
  server.close()
  await rm(temp, { recursive: true, force: true })
}
