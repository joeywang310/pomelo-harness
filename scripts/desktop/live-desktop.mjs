// 只在临时示例项目里测试真实模型。批准前核对具体文件、补丁和命令，绝不代批任意 Shell。
import { _electron } from "playwright"
import { mkdtemp, rm, readFile, readdir, realpath } from "node:fs/promises"
import { strict as assert } from "node:assert"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"
import { savedProfile, installFixture } from "./saved-profile.mjs"

const saved = process.env.POMELO_CONTEXT_PROVIDER ? await savedProfile(process.env.POMELO_CONTEXT_PROVIDER) : undefined
const home = await mkdtemp(join(tmpdir(), "pomelo-live-"))
const executablePath = process.env.POMELO_APP
const env = { ...process.env, POMELO_TEST_HOME:home }
const manual = !saved && env.POMELO_PROVIDER === "deepseek" && env.DEEPSEEK_API_KEY && !env.DEEPSEEK_MODEL
if(saved)Object.assign(env,{POMELO_PROVIDER:"deepseek",DEEPSEEK_API_KEY:"",OPENAI_API_KEY:"",TAVILY_API_KEY:""})
if (manual) delete env.DEEPSEEK_API_KEY
const launch = () => _electron.launch({ executablePath, args: executablePath ? [] : ["."], env })
// 通过设置页使用官方预设，验证模型清单。只允许临时连接，验证后删除全部示例数据。
async function connectDeepSeek(page) {
  await page.getByTitle("设置 ⌘ ,").click()
  const row = page.locator(".provider-row").filter({ hasText:"DeepSeek API" })
  if (await row.count()) await row.getByText("编辑").click()
  else await page.getByText("添加模型提供商",{ exact:true }).click()
  assert.equal(await page.locator(".provider-form select").inputValue(),"deepseek")
  assert.ok(!await page.getByLabel("在本机记住密钥").isChecked())
  const key = page.getByPlaceholder("输入 API 密钥")
  await key.fill(process.env.DEEPSEEK_API_KEY)
  await page.getByText("获取可用模型",{ exact:true }).click()
  await page.locator(".catalog").getByText("deepseek-flash",{exact:true}).waitFor()
  await page.getByText("保存并使用",{exact:true}).click()
  await row.waitFor()
  assert.ok(!(await readFile(join(home,"providers.json"))).includes(process.env.DEEPSEEK_API_KEY))
  await page.getByTitle("关闭提示").click()
  await page.getByTitle("关闭",{exact:true}).click()
}
let app
try {
  if(saved)await installFixture(home,saved,{mode:"ask",maxSteps:20,review:env.POMELO_REVIEW==="1"})
  app=await launch()
  const p = await app.firstWindow()
  p.on("pageerror", e => console.error(e.message))
  p.setDefaultTimeout(18000)
  if(saved){
    await p.getByText("欢迎使用 Pomelo").waitFor()
    await p.getByTitle("设置 ⌘ ,").click()
    const row=p.locator(".provider-row").filter({hasText:saved.name})
    await row.getByText("编辑").click()
    const form=p.locator(".provider-form")
    const password=form.locator('input[type="password"]')
    assert.equal(await password.inputValue(),"")
    assert.equal(await form.getByLabel("模型 ID 1",{exact:true}).inputValue(),saved.models[0])
    await form.getByText("测试",{exact:true}).first().click()
    const result=form.locator('[role="status"],[role="alert"]')
    await result.waitFor({timeout:35000})
    assert.equal(await result.getAttribute("role"),"status",await result.innerText())
    console.log("MODEL_TEST",await result.innerText())
    assert.equal(await password.inputValue(),"")
    await p.getByTitle("关闭",{exact:true}).click()
  }
  if (manual) {
    await p.getByText("欢迎使用 Pomelo").waitFor()
    await connectDeepSeek(p)
    await p.getByTitle("设置 ⌘ ,").click()
    await p.locator(".settings").screenshot({path:"out/settings-deepseek.png",scale:"css"})
    await p.getByTitle("关闭",{exact:true}).click()
    console.log("已通过设置页连接 DeepSeek")
  }
  await p.getByText("试用示例项目").click()
  const input = p.locator("#prompt")
  await input.waitFor()
  const dir = await realpath(join(home,(await readdir(home)).find(f => f.startsWith("shipping-"))))
  const before = await readFile(join(dir,"src/shipping.mjs"),"utf8")
  const test = await readFile(join(dir,"verify.mjs"),"utf8")
  const expected = before.replace("> 50",">= 50")
  await p.getByTitle("设置本次验收命令").click()
  await p.locator(".check-command input").fill("node verify.mjs")
  await input.fill("修复满 50 元免运费的边界问题。请用 grep 定位，阅读 README 和源码。" +
    "用 edit_file 只改一个比较运算符，执行 node verify.mjs 并用 git_diff 核对变更。" +
    "唯一允许的 Shell 命令是 node verify.mjs，不要附加其他字符。简短中文总结。")
  await input.press("Enter")
  for (let i=0;i<6;i++) {
    // 流式首段也会生成 article，最终结论要等全部审批和独立验收结束。
    await p.waitForFunction(()=>document.querySelector(".approval,.bubble.error")||
      (!document.querySelector(".thread.selected .dot")&&document.querySelector("article")),null,{timeout:240000})
    if (await p.locator(".bubble.error").count()) throw Error(await p.locator(".bubble.error").innerText())
    if (!await p.locator(".approval").count()) break
    const req = p.locator(".approval")
    const card = await req.elementHandle()
    const path = await req.locator(".target").getAttribute("title")
    if (await req.locator(".patch").count()) {
      assert.ok((await req.locator("h3").innerText()).includes("写入文件"))
      assert.equal(path,join(dir,"src/shipping.mjs"))
      assert.equal(await req.locator(".target").innerText(),"src/shipping.mjs")
      const additions = await req.locator(".patch .add").allTextContents()
      assert.deepEqual(additions,["+  return total >= 50 ? 0 : 5"])
      assert.deepEqual(await req.locator(".patch .remove").allTextContents(),["-  return total > 50 ? 0 : 5"])
      console.log("核对单行审批通过")
      await p.screenshot({path:"out/desktop-approval.png",scale:"css"})
    } else {
      assert.ok(/执行命令|运行验收命令/.test(await req.locator("h3").innerText()))
      assert.equal(path,dir)
      assert.equal(await req.locator("pre").textContent(),"node verify.mjs")
      assert.equal(await req.getByText("后台",{exact:false}).count(),0)
      const source = await readFile(join(dir,"src/shipping.mjs"),"utf8")
      assert.ok(source === before || source === expected)
      assert.equal(await readFile(join(dir,"verify.mjs"),"utf8"),test)
      const check = (await req.locator("h3").innerText()).includes("验收")
      console.log(check ? "独立验收" : source === before ? "复现错误" : "运行修复后测试")
    }
    await req.getByText("允许一次").click()
    await p.waitForFunction(element => !element.isConnected, card, { timeout:5000 })
  }
  await p.locator("article").waitFor()
  await p.locator(".tool-history > summary").first().click()
  await p.locator(".tool.success summary").first().waitFor()
  const tools=await p.locator(".tool.success summary").allInnerTexts()
  console.log(tools)
  for (const name of ["搜索代码","编辑文件","执行命令","查看差异","任务验收"]) assert.ok(tools.some(s=>s.includes(name)),name)
  assert.equal(await readFile(join(dir,"src/shipping.mjs"),"utf8"),expected)
  assert.ok(await p.locator(".tool pre").evaluateAll(nodes=>nodes.some(n=>n.textContent.includes("3 cases passed"))))
  await p.getByText("变更",{exact:true}).click()
  await p.locator(".change").first().waitFor()
  assert.equal(await p.locator(".change").count(),1)
  await p.screenshot({path:"out/desktop-live.png",scale:"css"})
  if (manual || saved) {
    await app.close()
    const db = await readFile(join(home,"sessions.sqlite"))
    assert.ok((!manual || !db.includes(process.env.DEEPSEEK_API_KEY)) && !db.includes("reasoning_content"))
    app = await launch()
    const next = await app.firstWindow()
    await next.locator("article").waitFor()
    if (manual) {
      await next.getByText("未配置模型",{exact:true}).waitFor()
      console.log("重启已恢复对话，临时密钥已清除")
      await connectDeepSeek(next)
    }
    const prompt = next.locator("#prompt")
    await prompt.fill("刚才修复包邮边界，改完后的比较运算符是什么？不调用工具，只回复运算符。")
    await prompt.press("Enter")
    await next.waitForFunction(()=>document.querySelector(".approval,.bubble.error")||
      (!document.querySelector(".thread.selected .dot")&&document.querySelectorAll("article").length>1),null,{timeout:130000})
    if (await next.locator(".bubble.error").count()) throw Error(await next.locator(".bubble.error").innerText())
    assert.equal(await next.locator(".approval").count(),0)
    const response = await next.locator("article").nth(1).locator(".prose").innerText()
    assert.match(response,/>=|≥/)
    console.log("重启后多轮续聊通过")
  }
  console.log("通过真实模型桌面闭环")
} finally {
  await app?.close().catch(()=>{})
  try {
    const db=new DatabaseSync(join(home,"sessions.sqlite"),{readOnly:true})
    try {
      for(const row of db.prepare("SELECT meta FROM logs WHERE kind='http' ORDER BY id").all()){
        const {status,state,review,requestMs,usage}=JSON.parse(row.meta)
        console.log("HTTP",JSON.stringify({status,state,review,requestMs,usage}))
      }
    } finally { db.close() }
  } finally { await rm(home,{recursive:true,force:true}) }
}
