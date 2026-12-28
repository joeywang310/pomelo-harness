import { strict as assert } from "node:assert"
import { createServer } from "node:http"
import { mkdir,mkdtemp,writeFile,rm,readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _electron } from "playwright"

const temp=await mkdtemp(join(tmpdir(),"pomelo-desktop-java-"))
const root=join(temp,"demo")
const home=join(temp,"data")
await mkdir(root)
await mkdir(home)
await writeFile(join(root,"pom.xml"),"<project><artifactId>fixture</artifactId></project>")
await writeFile(join(root,"Demo.java"),"class Demo { void known() {} }\n")
await writeFile(join(root,"mvnw"),"#!/bin/sh\necho '[ERROR] COMPILATION ERROR'\necho '[ERROR] Demo.java:[2,8] cannot find symbol'\nexit 1\n",{mode:0o755})
const calls=[]
const server=createServer(async (req,res)=>{
  let raw=""
  for await(const chunk of req.setEncoding("utf8")) raw+=chunk
  const body=JSON.parse(raw)
  calls.push(body)
  const batch=[]
  function call(name,args={}) {
    batch.push({id:"tool-"+batch.length,type:"function",function:{name,arguments:JSON.stringify(args)}})
  }
  if (calls.length===1) {
    call("project_info")
    call("repo_map",{query:"known"})
    call("Read",{path:"Demo.java",limit:510})
    call("run_tests",{goal:"compile"})
  }
  if (calls.length===3) call("read_file",{path:"Demo.java"})
  if (calls.length===4) call("write_file",{path:"should-not-exist",content:"no"})
  const message=batch.length?{role:"assistant",tool_calls:batch,content:null}:{role:"assistant",content:"编译失败，已完成审查"}
  res.writeHead(200,{"Content-Type":"application/json"})
  res.end(JSON.stringify({choices:[{finish_reason:batch.length?"tool_calls":"stop",message}]}))
})
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
const executablePath=process.env.POMELO_APP
let app
try {
  app=await _electron.launch({executablePath,args:executablePath?[]:["."],env:{...process.env,
    POMELO_TEST_HOME:home,POMELO_PROVIDER:"openai",OPENAI_BASE_URL:"http://127.0.0.1:"+server.address().port,
    OPENAI_API_KEY:"local-only",OPENAI_MODEL:"offline",SHELL:"/bin/sh"}})
  await app.evaluate(({dialog},dir)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[dir]})},root)
  const page=await app.firstWindow()
  page.setDefaultTimeout(12_000)
  const click=text=>page.getByText(text,{exact:true}).first().click()
  const submit=async text=>{
    await page.locator("#prompt").fill(text)
    await page.locator("#prompt").press("Enter")
  }
  await page.getByTitle("打开项目 ⌘ O").click()
  await page.getByTitle("设置 ⌘ ,").click()
  await click("Agent 预设")
  await click("当前项目 · Java 与 Maven")
  await page.getByLabel(/Maven 可执行文件/).fill(join(root,"mvnw"))
  await page.locator("#limit").fill("2")
  await click("保存预设")
  await page.getByText("已保存 Agent 预设",{exact:true}).waitFor()
  await page.getByTitle("关闭",{exact:true}).click()
  await submit("审查代码，验证能否编译")
  await click("允许一次")
  await page.getByText("编译失败，已完成审查",{exact:true}).waitFor()
  const names=calls[0].tools.map(t=>t.function.name)
  for (const name of ["repo_map","code_nav","diagnostics","run_tests","test_results","project_info","review_context"]) assert.ok(names.includes(name))
  assert.equal(calls[1].tools,undefined)
  const results=calls[1].messages.filter(m=>m.role==="tool").map(m=>JSON.parse(m.content))
  assert.deepEqual(results.map(r=>r.ok),[true,true,true,false])
  assert.equal(JSON.parse(results[0].output).evidence.maven.source,"project settings")
  assert.match(results[1].output,/known/)
  assert.match(results[2].output,/capped at 500/)
  assert.match(results[3].output,/Demo\.java:\[2,8\]/)
  const history=page.locator(".tool-history").first()
  await history.waitFor()
  assert.equal(await history.evaluate(el=>el.open),false)
  assert.match(await history.locator(":scope > summary").innerText(),/用时 .*次工具调用.*异常/)
  await history.locator(":scope > summary").click()
  const buildRow=page.locator(".tool.error").filter({hasText:"构建与测试"})
  await buildRow.waitFor()
  assert.equal(await buildRow.count(),1)
  assert.match(await buildRow.locator("summary").innerText(),/构建与测试 · 失败/)
  await buildRow.locator("summary").click()
  assert.match(await buildRow.locator(".tool-fact").innerText(),/Demo\.java:\[2,8\]/)
  await page.getByText("步数 2 / 2",{exact:true}).waitFor()
  await submit("再核对一下代码")
  await page.getByText(/阶段结果 · 尚未确认完成/).first().waitFor()
  assert.equal(calls[3].tools,undefined)
  await assert.rejects(readFile(join(root,"should-not-exist")))
  await click("核对并继续")
  await page.getByText(/工具证据 · 最近/).first().waitFor()
  await page.getByText("已用 2 / 2 步",{exact:true}).waitFor()
  await click("核对并生成续办草稿")
  assert.match(await page.locator("#prompt").inputValue(),/历史证据/)
  console.log("PASS · Java 项目设置、语法索引、别名、构建失败、收尾禁用工具和续办证据")
}finally{
  await app?.close()
  server.close()
  await rm(temp,{recursive:true,force:true})
}
