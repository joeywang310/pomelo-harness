// Choose a local app build with POMELO_APP, or use "npm run build" first.
// The HTTP responses are scripted. The approval UI, Maven, JDT LS and file edits are real.
import { strict as assert } from "node:assert"
import { createServer } from "node:http"
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { _electron } from "playwright"
import { fixture, caller, contract, implementation, fixedContract, fixedImpl } from "../../tests/java/fixture.ts"

const settings=[
  [/Maven 可执行文件/, "MAVEN_BIN"], [/项目编译 JDK/, "JAVA_HOME"],
  [/JDT LS 安装目录/,"JDTLS_HOME"], [/语言服务 JDK 目录/,"JDTLS_JAVA_HOME"]
]
for (const [,name] of settings) assert.ok(process.env[name]?.startsWith("/"),"Set an absolute path for "+name)

const temp=await mkdtemp(join(tmpdir(),"pomelo-java-app-"))
const home=join(temp,"data")
await mkdir(home)
const {root,git}=await fixture(temp)
const oldFiles=await Promise.all([contract,implementation].map(path=>readFile(join(root,path),"utf8")))
const test={goal:"test",module:"service",test:"InvoiceTest#history"}
const nav={queries:[{action:"definition",path:caller,line:4,column:18}]}
let stage=0,requests=0,runId,problem
const server=createServer(async(req,res)=>{
  const calls=[]
  function call(name,args={}) {
    calls.push({id:"t"+requests+"-"+calls.length,type:"function",function:{name,arguments:JSON.stringify(args)}})
  }
  try {
    let raw=""
    for await (const chunk of req.setEncoding("utf8")) raw+=chunk
    const {messages}=JSON.parse(raw)
    requests++
    const results=messages.slice(messages.findLastIndex(m=>m.role==="assistant")+1)
      .filter(m=>m.role==="tool").map(m=>JSON.parse(m.content))
    const result=results.at(-1)
    switch(stage) {
      case 0:
        call("project_info")
        call("read_file",{path:contract})
        call("read_file",{path:implementation})
        stage++
        break
      case 1:
        assert.equal(JSON.parse(results[0].output).evidence.modules.length,8)
        assert(results.every(r=>r.ok))
        call("edit_file",{path:contract,old_string:oldFiles[0],new_string:fixedContract})
        call("edit_file",{path:implementation,old_string:oldFiles[1],new_string:fixedImpl})
        stage++
        break
      case 2:
        assert.equal(results.length,2)
        assert(results.every(r=>r.ok))
        call("code_nav",nav)
        stage++
        break
      case 3: {
        assert(result.ok,result.output)
        const symbol=JSON.parse(result.output).evidence[0]
        if (symbol.source!=="jdtls") {
          assert(requests<16,"Language server not ready: "+result.output)
          call("code_nav",nav)
          break
        }
        assert.equal(symbol.matches[0].path,contract)
        call("run_tests",test)
        stage++
        break
      }
      case 4: {
        assert(result.ok,result.output)
        const execution=JSON.parse(result.output)
        assert.equal(execution.exit,0)
        assert.equal(execution.evidence.counts.passed,1)
        runId=execution.runId
        call("test_results",{runId})
        stage++
        break
      }
      case 5:
        assert(result.ok,result.output)
        assert.equal(JSON.parse(result.output).status,"passed")
        stage++
        break
      default: throw Error("Unexpected additional model request")
    }
  } catch(e) {
    problem=e
    res.writeHead(400)
    res.end()
    return
  }
  const message=calls.length ? {role:"assistant",content:null,tool_calls:calls} : {role:"assistant",content:"定向验证通过"}
  res.writeHead(200,{"Content-Type":"application/json"})
  res.end(JSON.stringify({choices:[{finish_reason:calls.length?"tool_calls":"stop",message}]}))
})

let app
try {
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
  const executablePath=process.env.POMELO_APP
  app=await _electron.launch({executablePath,args:executablePath?[]:["."],env:{...process.env,
    POMELO_TEST_HOME:home,POMELO_PROVIDER:"openai",OPENAI_BASE_URL:"http://127.0.0.1:"+server.address().port,
    OPENAI_API_KEY:"local-only",OPENAI_MODEL:"offline",SHELL:"/bin/sh"}})
  await app.evaluate(({dialog},dir)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[dir]})},root)
  const page=await app.firstWindow()
  page.setDefaultTimeout(12000)
  const click=text=>page.getByText(text,{exact:true}).first().click()
  await page.getByTitle("打开项目 ⌘ O").click()
  await page.getByTitle("设置 ⌘ ,").click()
  await click("Agent 预设")
  await click("当前项目 · Java 与 Maven")
  for (const [label,name] of settings) await page.getByLabel(label).fill(process.env[name])
  await click("保存预设")
  await page.getByText("已保存 Agent 预设",{exact:true}).waitFor()
  await page.getByTitle("关闭",{exact:true}).click()
  await page.locator("#prompt").fill("完成接口和实现，验证历史时间边界")
  await page.locator("#prompt").press("Enter")
  const approvals=[]
  const end=Date.now()+75000
  const approved=page.getByRole("button",{name:"允许一次"})
  const success=page.getByText("定向验证通过",{exact:true})
  while (Date.now()<end && !problem && !await success.isVisible()) {
    if (await approved.isVisible()) {
      const command=await page.locator(".approval").innerText()
      assert(/Rules\.java|启动 Java 语言服务|InvoiceTest#history/.test(command),command)
      approvals.push(command)
      await approved.click()
    }
    await page.waitForTimeout(100)
  }
  if (problem) throw problem
  assert.equal(stage,6)
  await success.waitFor()
  assert.equal(approvals.length,4)
  assert.match(approvals[2],/启动 Java 语言服务/)
  assert.match(approvals[3],/InvoiceTest#history/)
  await page.locator(".tool-history > summary").click()
  await page.locator(".tool.success").filter({hasText:"构建与测试 · 通过"}).waitFor()
  assert.equal(await page.locator(".tool.success").filter({hasText:"构建与测试 · 通过"}).count(),1)
  assert.equal(await page.locator(".tool.success").filter({hasText:"查看验证结果 · 通过"}).count(),1)
  assert.equal(await readFile(join(root,contract),"utf8"),fixedContract)
  assert.equal(await readFile(join(root,implementation),"utf8"),fixedImpl)
  assert.equal(git("diff","--cached","--name-only").toString().trim(),"design.md")
  console.log("PASS · 真实桌面审批 4 次、两处写入、JDT LS 唯一定义、Maven 目标测试通过和同次报告回读")
} finally {
  await app?.close()
  server.close()
  await rm(temp,{recursive:true,force:true})
}
