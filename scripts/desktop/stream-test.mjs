import assert from "node:assert/strict"
import { createServer } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _electron } from "playwright"

const home = await mkdtemp(join(tmpdir(),"pomelo-stream-"))
await mkdir(join(home,".cc-switch"))
const db = new DatabaseSync(join(home,".cc-switch","cc-switch.db"))
db.exec("CREATE TABLE providers(id TEXT, app_type TEXT, name TEXT, settings_config TEXT)")
const requests = []
let finish
const server = createServer(async (req,res) => {
  let raw = ""
  for await (const chunk of req.setEncoding("utf8")) raw += chunk
  const body = JSON.parse(raw)
  if (req.headers.authorization === "Bearer expired-token") return res.writeHead(403).end("{}")
  requests.push({ path:req.url, auth:req.headers.authorization, stream:body.stream })
  res.writeHead(200, { "Content-Type":"text/event-stream" })
  const send = data => res.write("data: "+JSON.stringify(data)+"\r\n\r\n")
  send({ type:"response.output_text.delta", delta:"流式首段" })
  const done = () => {
    send({ type:"response.completed", response:{ status:"completed",output:[
      { type:"message",content:[{type:"output_text",text:"流式首段 完整回复"}] }
    ] } })
    res.end()
  }
  if (body.input.length === 1) done()
  else finish = done
})
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
const base = "http://127.0.0.1:"+server.address().port
function configure(key, url = base) {
  db.exec("DELETE FROM providers")
  db.prepare("INSERT INTO providers VALUES('demo','codex','Demo',?)").run(JSON.stringify({
    auth:{ OPENAI_API_KEY:key },
    config:'model = "demo"\nmodel_provider = "demo"\n[model_providers.demo]\nbase_url = "'+url+'"\nwire_api = "responses"'
  }))
}
configure("original-token")
let app
try {
  app = await _electron.launch({ executablePath:process.env.POMELO_APP, args:process.env.POMELO_APP ? [] : ["."],
    env:{...process.env, HOME:home, POMELO_TEST_HOME:home, POMELO_PROVIDER:"deepseek", DEEPSEEK_API_KEY:""} })
  const page = await app.firstWindow()
  page.setDefaultTimeout(7000)
  const click = name => page.getByText(name,{exact:true}).first().click()
  await click("试用示例项目")
  await page.getByTitle("设置 ⌘ ,").click()
  await click("通用设置")
  await click("跟随系统")
  await click("模型")
  await click("从 CC Switch 导入")
  await click("Demo · Codex")
  configure("expired-token")
  await click("测试")
  const error = page.locator('.cc-list [role="alert"]').filter({ hasText:"HTTP 403" })
  await error.waitFor()
  for (const [colorScheme, color] of [["light","rgb(184, 66, 57)"], ["dark","rgb(255, 146, 136)"]]) {
    await page.emulateMedia({ colorScheme })
    await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, colorScheme)
    assert.equal(await error.evaluate(el => getComputedStyle(el).color), color)
    if (process.env.POMELO_CAPTURE) await page.screenshot({ path:"out/cc-error-"+colorScheme+".png",scale:"css" })
  }
  configure("original-token")
  await click("测试")
  await page.getByText(/测试成功 · 流式/).waitFor()
  assert.equal(await error.count(), 0)
  await click("关联所选（1）")
  await click("使用")
  await page.getByText("使用",{exact:true}).waitFor({state:"hidden"})
  await page.getByTitle("关闭",{exact:true}).click()
  assert.ok(!(await readFile(join(home,"providers.json"),"utf8")).includes("original-token"))
  configure("updated-token")
  const prompt = page.locator("#prompt")
  await prompt.fill("hello")
  await prompt.press("Enter")
  await page.getByText("流式首段",{exact:true}).waitFor()
  finish()
  await page.getByText("流式首段 完整回复",{exact:true}).waitFor()
  assert.equal(await page.locator("article").count(),1)
  assert.deepEqual(requests,["original-token","updated-token"].map(key=>({
    path:"/v1/responses",auth:"Bearer "+key,stream:true
  })))
  configure("updated-token",base+"/changed")
  await prompt.fill("again")
  await prompt.press("Enter")
  await page.getByText(/地址已变化/).waitFor()
  assert.equal(requests.length,2)
  console.log("PASS · CC Switch 关联、密钥轮换、目标绑定、流式首段及最终回答")
} finally {
  await app?.close()
  db.close()
  server.close()
  await rm(home,{recursive:true,force:true})
}
