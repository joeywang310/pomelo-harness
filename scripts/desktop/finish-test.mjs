import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp,rm,readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _electron } from "playwright"

const home=await mkdtemp(join(tmpdir(),"pomelo-finish-"))
const requests=[]
let finish
const server=createServer(async(req,res)=>{
  let raw=""
  for await (const chunk of req.setEncoding("utf8")) raw+=chunk
  const body=JSON.parse(raw)
  requests.push(body)
  const i=requests.length
  const call=(name,args,id)=>({id,type:"function",function:{name,arguments:JSON.stringify(args)}})
  if (i===1 || i===4) {
    const tool_calls=i===1 ? [call("list_dir",{path:"."},"a"),call("git_status",{},"b")] :
      [call("update_plan",{steps:[{text:"编译",status:"blocked"}]},"c")]
    res.writeHead(200,{"Content-Type":"application/json"})
    return res.end(JSON.stringify({choices:[{finish_reason:"tool_calls",message:{role:"assistant",content:null,tool_calls}}]}))
  }
  res.writeHead(200,{"Content-Type":"text/event-stream"})
  const send=(content,finish_reason=null)=>res.write("data: "+JSON.stringify({choices:[{delta:{content},finish_reason}]})+"\n\n")
  const end=()=>{send("","stop");res.end("data: [DONE]\n\n")}
  if (i===3) {
    finish=()=>{send('{"status":"completed"}');end()}
    return
  }
  send(i===2?"检查结果只展示一次":"阶段结论保留在这里")
  setTimeout(end,250)
})
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
const executablePath=process.env.POMELO_APP
let app
const launch=async()=>{
  app=await _electron.launch({executablePath,args:executablePath?[]:["."],env:{...process.env,
    POMELO_TEST_HOME:home,POMELO_PROVIDER:"openai",OPENAI_BASE_URL:"http://127.0.0.1:"+server.address().port,
    OPENAI_API_KEY:"local-test",OPENAI_MODEL:"offline"}})
  const page=await app.firstWindow()
  page.setDefaultTimeout(10000)
  return page
}
try {
  const page=await launch()
  const click=t=>page.getByText(t,{exact:true}).first().click()
  const submit=async text=>{
    await page.locator("#prompt").fill(text)
    await page.locator("#prompt").press("Enter")
  }
  await click("试用示例项目")
  await page.getByTitle("设置 ⌘ ,").click()
  const {version}=JSON.parse(await readFile(new URL("../../package.json",import.meta.url),"utf8"))
  await page.getByText("Pomelo v"+version,{exact:true}).waitFor()
  await click("Agent 预设")
  await click("深入 · 80 步")
  assert.equal(await page.getByLabel(/复杂任务交付前/).isChecked(),false)
  await page.getByLabel(/复杂任务交付前/).check()
  await click("保存预设")
  await page.getByText("已保存 Agent 预设",{exact:true}).waitFor()
  await page.getByTitle("关闭",{exact:true}).click()
  await page.evaluate(()=>{
    window.early=[]
    new MutationObserver(()=>{
      for (const node of document.querySelectorAll(".messages article")) window.early.push(node.innerText)
    }).observe(document.body,{childList:true,subtree:true,characterData:true})
  })
  await submit("检查目录")
  await page.locator(".thinking").filter({hasText:"正在复核"}).waitFor()
  assert.equal(requests[1].stream,true)
  assert.equal(requests[2].tools,undefined)
  assert.deepEqual(await page.evaluate(()=>window.early),[])
  assert.equal(await page.locator(".tool:visible").count(),2)
  finish()
  await page.locator("article").filter({hasText:"检查结果只展示一次"}).waitFor()
  const group=page.locator(".tool-history")
  await group.waitFor()
  assert.equal(await page.locator(".tool:visible").count(),0)
  assert.match(await group.innerText(),/用时 .*2 次工具调用/)
  await group.locator(":scope > summary").click()
  await group.locator(".tool").first().waitFor()
  assert.equal(await page.locator(".tool:visible").count(),2)
  await group.locator(":scope > summary").click()
  await submit("开始开发")
  await page.locator(".stage-draft").filter({hasText:"阶段结论保留在这里"}).waitFor()
  await page.locator(".bubble.error").filter({hasText:"任务受阻"}).waitFor()
  assert.equal(requests.length,5)
  assert.equal(await page.locator("article").count(),1)
  assert.equal(await page.locator(".tool-history:not([open])").count(),2)
  await app.close()
  const restored=await launch()
  await restored.locator(".stage-draft").waitFor()
  assert.equal(await restored.locator(".tool-history:not([open])").count(),2)
  assert.equal(await restored.locator("article").count(),1)
  console.log("PASS · 复核前无候选闪现、复核中可查工具、成功和受阻按轮折叠、重启保留未验收答复")
} finally {
  await app?.close()
  server.closeAllConnections()
  server.close()
  await rm(home,{recursive:true,force:true})
}
