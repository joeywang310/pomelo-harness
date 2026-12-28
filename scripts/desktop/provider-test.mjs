// 端到端测试仅使用独立的用户目录、本机 HTTP 服务和测试令牌。绝不修改真实用户配置。
import { strict as assert } from "node:assert"
import { createServer } from "node:http"
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _electron } from "playwright"

const home = await mkdtemp(join(tmpdir(), "pomelo-sources-"))
const config = join(home, "providers.json")
const requests = []
const secret = "test-credential-42"
const server = createServer(async (req, res) => {
  let raw = ""
  for await (const chunk of req.setEncoding("utf8")) raw += chunk
  const body = raw && JSON.parse(raw)
  const host = req.url.split("/")[1]
  const authorized = req.headers.authorization === "Bearer " + secret
  requests.push({ path: req.url, host, authorized, model: body?.model })
  if (host === "redirect") {
    res.writeHead(307, { Location: "/other/v1/models" })
    return res.end()
  }
  res.writeHead(authorized ? 200 : 401, { "Content-Type": "application/json" })
  if (req.method === "GET") return res.end(JSON.stringify({data:[{id:"shared"},{id:"another"}]}))
  const message = { role:"assistant", content:"回答来自 " + host }
  res.end(JSON.stringify({ choices:[{finish_reason:"stop",message}] }))
})
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
const url = "http://127.0.0.1:" + server.address().port
const executablePath = process.env.POMELO_APP
let app, page
const errors = []
const exact = name => page.getByText(name, { exact:true }).first()
const click = name => exact(name).click()
const open = () => page.getByTitle("设置 ⌘ ,").click()
const close = () => page.getByTitle("关闭",{exact:true}).click()
const row = name => page.locator(".provider-row").filter({ hasText:name })
async function launch() {
  const env = { ...process.env, POMELO_TEST_HOME:home, POMELO_PROVIDER:"deepseek" }
  delete env.DEEPSEEK_API_KEY
  app = await _electron.launch({ executablePath, args:executablePath ? [] : ["."], env })
  page = await app.firstWindow()
  page.setDefaultTimeout(6500)
  page.on("pageerror",error=>errors.push(error.message))
}
async function submit(text, host) {
  const input = page.locator("#prompt")
  const count = await page.locator("article").count()
  await input.fill(text)
  await input.press("Enter")
  const reply = page.locator("article").nth(count)
  await reply.waitFor()
  assert.ok((await reply.innerText()).includes("回答来自 " + host))
  assert.deepEqual(requests.at(-1),{ path:"/"+host+"/v1/chat/completions",host,authorized:true,model:"shared" })
}

try {
  await launch()
  await click("试用示例项目")
  await page.locator("#prompt").waitFor()
  await assert.rejects(page.evaluate(({ url, secret }) => window.pomelo.send({
    type:"settings", input:{ action:"list", key:secret, editing:false, anonymous:false,
      connection:{ id:"redirect", name:"test", preset:false, protocol:"openai", base:url+"/redirect/v1" } }
  }), { url, secret }))
  assert.ok(requests.some(r => r.host === "redirect" && r.authorized))
  assert.ok(!requests.some(r => r.host === "other"))
  await open()
  await app.evaluate(({shell}) => {
    shell.openPath = async path => { globalThis.openedConfig = path; return "" }
  })
  await click("打开配置文件")
  await exact("打开配置文件").waitFor()
  await page.waitForFunction(() => document.querySelector(".settings"))
  assert.equal(await app.evaluate(()=>globalThis.openedConfig),config)
  const localKey = join(home,"credentials.bin")
  assert.ok(!(await readdir(home)).includes("credentials.bin"))
  for (const host of ["alpha", "beta"]) {
    await click("添加模型提供商")
    await click("自定义模型 API")
    await page.getByPlaceholder("acme-gateway").fill(host)
    await page.getByPlaceholder("显示名称").fill(host)
    await page.getByPlaceholder("https://gateway.example/v1").fill(url + "/" + host + "/v1")
    await page.getByPlaceholder("输入 API 密钥").fill(secret)
    if (host === "alpha") {
      await click("在本机记住密钥")
      await click("获取可用模型")
      await click("shared")
    } else {
      await click("添加模型")
      await page.getByPlaceholder("输入模型 ID").fill("shared")
    }
    await click("测试")
    await page.getByText(/shared 测试成功/).waitFor()
    assert.deepEqual(requests.at(-1),{ path:"/"+host+"/v1/chat/completions",host,authorized:true,model:"shared" })
    await click("保存并使用")
    await row(host).waitFor()
    await page.getByTitle("关闭提示").click()
    await close()
    await submit(host,host)
    await open()
  }
  const saved = await readFile(config,"utf8")
  assert.ok(!saved.includes(secret))
  const keys = (await readdir(home)).filter(file => file.endsWith(".key"))
  assert.equal(keys.length,1)
  const credential = join(home,keys[0])
  assert.ok(!(await readFile(credential)).includes(secret))
  assert.equal((await stat(localKey)).size,32)
  if (process.platform !== "win32") {
    for (const file of [localKey,credential]) assert.equal((await stat(file)).mode & 0o777,0o600)
  }
  await close()
  await page.getByTitle("选择模型").click()
  await page.getByRole("group").filter({hasText:"alpha"}).getByRole("menuitem",{name:"shared"}).click()
  await submit("再切换到第一个服务","alpha")
  await app.close()

  await launch()
  await page.locator("#prompt").waitFor()
  await submit("重启后的请求","alpha")
  await open()
  assert.ok((await row("beta").innerText()).includes("需要密钥"))
  // 旧版密文不尝试系统解密，重新保存后再清理旧文件。
  await writeFile(credential,"v10-legacy-credential")
  await click("通用设置")
  await click("重新读取")
  await exact("已重新读取配置").waitFor()
  await click("模型")
  await row("alpha").getByText("需要密钥").waitFor()
  assert.equal(await readFile(credential,"utf8"),"v10-legacy-credential")
  await row("alpha").getByText("编辑").click()
  await page.getByPlaceholder("输入 API 密钥").fill(secret)
  await click("保存并使用")
  await row("alpha").waitFor()
  assert.ok(!(await readdir(home)).includes(keys[0]))
  await row("alpha").getByText("编辑").click()
  const key = page.getByPlaceholder("已设置，留空保持不变")
  assert.equal((await key.inputValue()).length,0)
  await page.getByPlaceholder("显示名称").fill("alpha-edit")
  await click("保存并使用")
  await row("alpha-edit").getByText("编辑").click()
  await page.getByPlaceholder("https://gateway.example/v1").fill(url + "/other/v1")
  assert.ok(await exact("获取可用模型").isDisabled())
  await click("保存并使用")
  await page.getByRole("alert").waitFor()
  assert.ok(!requests.some(r => r.host === "other"))
  await click("取消")

  const original = await readFile(config,"utf8")
  await writeFile(config,"{")
  await click("通用设置")
  await click("重新读取")
  await page.getByText("请检查 providers.json 的格式",{exact:true}).waitFor()
  assert.equal(await readFile(config,"utf8"),"{")
  await writeFile(config,JSON.stringify({...JSON.parse(original),agent:{mode:"ask",maxSteps:15,continuous:true,review:"risk"}}))
  await click("重新读取")
  await exact("已重新读取配置").waitFor()
  await click("Agent 预设")
  await click("只读")
  await click("保存预设")
  await exact("已保存 Agent 预设").waitFor()
  assert.deepEqual(JSON.parse(await readFile(config,"utf8")).agent, {mode:"read"})

  // 文件层也要校验密钥与目标绑定，单改 JSON 不能把原凭据转发到另一个地址。
  const current = await readFile(config, "utf8")
  await writeFile(config, current.replace("/alpha/v1","/other/v1"))
  await click("通用设置")
  await click("重新读取")
  await click("模型")
  await row("alpha-edit").getByText("需要密钥").waitFor()
  await row("alpha-edit").getByText("编辑").click()
  await click("删除")
  await click("确认删除")
  await row("alpha-edit").waitFor({state:"detached"})
  assert.ok(!(await readdir(home)).some(name=>name.endsWith(".key")))
  assert.ok(!requests.some(r => r.host === "other"))
  assert.deepEqual(errors,[])
  console.log("PASS · 供应商增删改、拉取与手填、同名模型切换、加密保存、重启恢复、临时密钥、目标绑定、拒绝重定向")
} catch (error) {
  await page?.screenshot({ path:"out/provider-test-failed.png", scale:"css" }).catch(()=>{})
  throw error
} finally {
  await app?.close()
  server.close()
  await rm(home,{ recursive:true, force:true })
}
