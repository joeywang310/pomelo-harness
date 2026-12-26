// 使用真实快捷键、Monaco 与 Git。隔离配置和项目，剪贴板只保存在本测试的 renderer。
import { _electron } from "playwright"
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"

const tmp = await mkdtemp(join(tmpdir(),"pomelo-navigation-"))
const home = join(tmp,"data")
const root = join(tmp,"Alpha 项目")
const other = join(tmp,"另一个项目 Beta")
const folder = "[管理]"
const path = folder+"/demo test.ts"
const file = join(root,path)
const git = (...args) => execFileSync("git",["-c","user.name=Fixture","-c","user.email=test@example.invalid",
  "-c","commit.gpgsign=false","-c","core.hooksPath=/dev/null",...args],{cwd:root})
const calls = [], errors = [], external = []
const content = [
  "### 回答", "", "| 名字 | 结果 |", "| --- | --- |", "| 测试 | 通过 |",
  "", "```typescript", "const alpha = 300", "```", "", "```unknownlang", "raw example", "```", "",
  "[参考资料](https://example.com/doc) ![图片说明](https://example.com/disabled.png)"
].join("\n")
const server = createServer(async (req,res) => {
  let body = ""
  for await(const chunk of req.setEncoding("utf8")) body += chunk
  calls.push(JSON.parse(body))
  res.writeHead(200,{"content-type":"application/json"})
  res.end(JSON.stringify({ choices:[{ finish_reason:"stop",message:{ role:"assistant",content } }] }))
})
let app,p
const key = process.platform === "darwin" ? "Meta+" : "Control+"
const press = cmd => p.keyboard.press(key+cmd)
const text = s => p.getByText(s,{exact:true}).first()
const click = s => text(s).click()
const title = s => p.getByTitle(s,{exact:true}).first()
const count = (selector,n) => p.waitForFunction(([s,n])=>document.querySelectorAll(s).length===n,[selector,n])
const value = s => p.waitForFunction(s=>document.querySelector("#prompt")?.value===s,s)
const waitTheme = theme => p.waitForFunction(t=>localStorage.theme===t && document.documentElement.dataset.theme===
  (t==="auto"?(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"):t),theme)
async function start(){
  const executablePath = process.env.POMELO_APP
  app = await _electron.launch({executablePath,args:executablePath?[]:["."],env:{
    ...process.env, TAVILY_API_KEY:"", POMELO_TEST_HOME:home, POMELO_PROVIDER:"openai",
    OPENAI_BASE_URL:"http://127.0.0.1:"+server.address().port, OPENAI_API_KEY:"local-only", OPENAI_MODEL:"nav-test", SHELL:"/bin/sh"
  }})
  await app.evaluate(({dialog},roots)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[roots.shift()]})
    dialog.showMessageBox=async()=>({response:0})
    dialog.showMessageBoxSync=()=>1
  },[root,other])
  p=await app.firstWindow()
  p.setDefaultTimeout(9000)
  p.on("pageerror",e=>errors.push(e.message))
  p.on("request",r=>{if(/^https?:/.test(r.url()))external.push(r.url())})
  await p.evaluate(()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async s=>{window.clip=s}}}))
}
async function action(name) {
  await p.locator(".thread.selected").hover()
  await p.locator('.thread.selected [title="会话操作"]').click()
  await p.locator(".menu").getByText(name,{exact:true}).click()
  await p.locator(".dialog").waitFor()
}
async function rename(name){
  await action("重命名")
  const field=p.locator(".dialog input")
  await field.fill("   ")
  assert.ok(await p.locator(".dialog .primary").isDisabled())
  await field.fill(name)
  await field.press("Enter")
  await p.locator(".thread.selected .thread-name").filter({hasText:name}).waitFor()
}
async function search(query){
  await press("k")
  const field=p.locator(".dialog input")
  await field.fill("no-such-session")
  await text("没有找到会话").waitFor()
  await field.press("Enter")
  assert.ok(await field.isVisible())
  await field.fill(query)
  await count(".search-results button",1)
  await field.press("Enter")
  await count(".dialog",0)
}
try{
  await Promise.all([mkdir(home),mkdir(join(root,folder),{recursive:true}),mkdir(other)])
  git("init","-q")
  await writeFile(file,"export const sample = 1\n")
  git("add","--",path)
  git("commit","-qm","fixture")
  await writeFile(file,"export const sample = 2\n")
  git("add","--",path)
  await writeFile(file,"export const sample = 3\n")
  await writeFile(join(root,"新文件.md"),"untracked\n")
  await new Promise(done=>server.listen(0,"127.0.0.1",done))
  await start()
  await text("欢迎使用 Pomelo").waitFor()
  await press("b")
  await title("展开侧栏").waitFor()
  await press("b")
  await p.locator(".sidebar").waitFor()
  await press(",")
  await click("通用设置")
  for(const [label,t] of [["深色","dark"],["跟随系统","auto"],["浅色","light"],["深色","dark"]]){
    await click(label)
    await waitTheme(t)
  }
  await p.keyboard.press("Escape")
  await count(".settings",0)
  await press("o")
  const input=p.locator("#prompt")
  await input.waitFor()
  for(const [name,phrase] of [["了解项目","项目结构"],["排查问题","失败用例"],["审查改动","Git 工作区"]]){
    await click(name)
    assert.ok((await input.inputValue()).includes(phrase))
  }
  await rename("ALPHA-会话")
  await input.fill("保留草稿")
  await press("n")
  await count(".thread",2)
  await value("")
  await rename("第二轮-123")
  await input.fill("第二份")
  await press("o")
  await count(".folder-button",2)
  await value("")
  await rename("Beta记录")
  if(!await p.locator(".project").count())await title("项目面板").click()
  await click("变更")
  await text("当前项目不是 Git 仓库").waitFor()
  await search("alpha-会话")
  await value("保留草稿")
  await p.locator(".folder-button").filter({hasText:"Alpha"}).click()
  await count(".thread",1)
  await p.locator(".folder-button").filter({hasText:"Alpha"}).click()
  await count(".thread",3)
  await search("另一个项目 bETA")
  await value("")
  await title("第二轮-123").click()
  await value("第二份")
  await action("删除会话")
  await click("取消")
  await count(".thread",3)
  await action("删除会话")
  await p.locator(".dialog .destructive").click()
  await count(".thread",2)
  await title("ALPHA-会话").click()
  await value("保留草稿")
  console.log("PASS · 快捷键、外观、草稿、项目切换、会话搜索、折叠、改名和删除")
  await click("变更")
  await text("工作区变更 · 2").waitFor()
  await text("已暂存 · 1").waitFor()
  const changes=p.locator(".tree .change").filter({hasText:"demo test.ts"})
  assert.equal(await changes.count(),2)
  for(const [i,from,to] of [[0,2,3],[1,1,2]]){
    await changes.nth(i).click()
    await p.locator(".editor .patch .add").waitFor()
    const patch=await p.locator(".editor .patch").innerText()
    assert.ok(patch.includes("-export const sample = "+from),patch)
    assert.ok(patch.includes("+export const sample = "+to),patch)
    await p.keyboard.press("Escape")
    await count(".editor",0)
  }
  await p.locator(".change").filter({hasText:"新文件.md"}).click()
  await p.locator(".monaco-editor").first().waitFor()
  await click("引用")
  await value("保留草稿 `新文件.md` ")
  await click("计划")
  await text("模型制定计划后会在这里展示").waitFor()
  await click("文件")
  await title(folder).click()
  const entry = p.locator(".basename").filter({hasText:"demo test.ts"})
  await entry.hover()
  await entry.locator("..").getByTitle("引用路径").click()
  await value("保留草稿 `新文件.md`  `"+path+"` ")
  await entry.click()
  await p.locator(".monaco-editor").first().waitFor()
  await p.keyboard.insertText("// 手动编辑 ")
  await press("s")
  await text("已保存 "+path).waitFor()
  const saved="// 手动编辑 export const sample = 3\n"
  assert.equal(await readFile(file,"utf8"),saved)
  // 先让系统确认框悬停，验证重复保存不会多次写入，确认期间的输入仍在编辑器里。
  await app.evaluate(({dialog})=>{
    globalThis.prompts=0
    dialog.showMessageBox=()=>new Promise(resolve=>{
      globalThis.prompts++
      globalThis.resolveSave=response=>resolve({response})
    })
  })
  await p.keyboard.insertText("第一笔 ")
  await press("s")
  await p.locator('.editor [title="关闭文件"]:disabled').waitFor()
  await press("s")
  await p.keyboard.insertText("第二笔 ")
  await p.keyboard.press("Escape")
  assert.equal(await p.locator(".editor").count(),1)
  assert.equal(await readFile(file,"utf8"),saved)
  const respond = async response=>{
    for(let i=0;i<100;i++) {
      if(await app.evaluate(()=>!!globalThis.resolveSave)) {
        return app.evaluate((_,response)=>{
          globalThis.resolveSave(response)
          delete globalThis.resolveSave
          return globalThis.prompts
        },response)
      }
      await p.waitForTimeout(20)
    }
    throw Error("未收到保存确认")
  }
  assert.equal(await respond(0),1)
  await p.locator('.editor [title="关闭文件"]:enabled').waitFor()
  const first=saved.replace("编辑 ","编辑 第一笔 ")
  assert.equal(await readFile(file,"utf8"),first)
  await p.locator(".editor .primary:enabled").waitFor()
  await press("s")
  assert.equal(await respond(1),2)
  await text("已取消").waitFor()
  assert.equal(await readFile(file,"utf8"),first)
  await press("s")
  assert.equal(await respond(0),3)
  await text("已保存 "+path).waitFor()
  const both=first.replace("第一笔 ","第一笔 第二笔 ")
  assert.equal(await readFile(file,"utf8"),both)
  await p.keyboard.insertText("不要丢失")
  await p.keyboard.press("Escape")
  await text("再次关闭将放弃编辑").waitFor()
  await p.keyboard.insertText("新内容")
  await count(".editor .danger",0)
  await p.keyboard.press("Escape")
  await text("再次关闭将放弃编辑").waitFor()
  await title("关闭文件").click()
  assert.equal(await readFile(file,"utf8"),both)
  await writeFile(join(root,"外部新增.txt"),"refreshed")
  await title("刷新").click()
  await title("外部新增.txt").waitFor()
  await title("项目面板").click()
  await count(".project",0)
  console.log("PASS · Git 暂存与未暂存差异、非仓库、文件引用、Monaco 保存、刷新和项目面板")
  await input.fill("第一行")
  await input.press("Shift+Enter")
  await p.keyboard.insertText("第二行")
  await value("第一行\n第二行")
  assert.equal(calls.length,0)
  await input.press("Enter")
  await p.locator("article .highlight .shiki").waitFor()
  assert.equal(calls.length,1)
  assert.equal(calls[0].messages.at(-1).content,"第一行\n第二行")
  assert.equal(await p.locator("article table tbody").innerText(),"测试\t通过")
  assert.equal(await p.locator("article .highlight").last().locator("pre").innerText(),"raw example")
  await title("复制代码").click()
  await p.waitForFunction(()=>window.clip==="const alpha = 300")
  await title("复制网址 · https://example.com/doc").click()
  await p.waitForFunction(()=>window.clip==="https://example.com/doc")
  await text("图片说明").waitFor()
  assert.equal(await p.locator("article .prose img").count(),0)
  assert.deepEqual(external,[])
  await app.close()
  await start()
  await waitTheme("dark")
  await count(".thread",2)
  assert.equal(await p.locator('[title="第二轮-123"]').count(),0)
  await title("ALPHA-会话").click()
  await p.locator("article .highlight .shiki").waitFor()
  assert.deepEqual(errors,[])
  assert.deepEqual(external,[])
  console.log("PASS · 多行提交、表格、代码高亮与降级、复制、远程图片拦截和重启保留")
} catch(e){
  if(p&&!p.isClosed())console.error((await p.locator("body").innerText()).slice(-1200))
  throw e
} finally {
  await app?.close().catch(()=>{})
  server.close()
  await rm(tmp,{recursive:true,force:true})
}
