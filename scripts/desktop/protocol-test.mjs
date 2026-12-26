// 走四种模型 API 的真实表单、模型目录、测试按钮、发送消息和 IPC。HTTP 只连本机。
import { strict as assert } from "node:assert"
import { createServer } from "node:http"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { _electron } from "playwright"

const home=await mkdtemp(join(tmpdir(),"pomelo-protocol-"))
const key="fixture-credential-999"
const modes=["openai","responses","anthropic","gemini"]
const requests=[],errors=[]
let app,p,mode="normal",release
const pathFor={openai:"/v1/chat/completions",responses:"/v1/responses",anthropic:"/v1/messages",gemini:"/v1beta"}
function catalog(protocol,next){
  if(protocol==="gemini")return {models:next?[{name:"models/final"}]:[
    {name:"models/shared"},{name:"models/embed",supportedGenerationMethods:["embedContent"]}],
    nextPageToken:next?undefined:"page2"}
  return {data:(next?["shared","final"]:["shared","bad name",key]).map(id=>({id})),has_more:!next,last_id:"page2"}
}
function answer(protocol,text){
  if(protocol==="responses")return {status:"completed",output:[{type:"message",content:[{type:"output_text",text}]}]}
  if(protocol==="anthropic")return {stop_reason:"end_turn",content:[{type:"text",text}]}
  if(protocol==="gemini")return {candidates:[{finishReason:"STOP",content:{parts:[{text}]}}]}
  return {choices:[{finish_reason:"stop",message:{role:"assistant",content:text}}]}
}
function events(protocol,first,last){
  if(protocol==="responses")return [[{type:"response.output_text.delta",delta:first}],
    [{type:"response.completed",response:answer(protocol,first+last)}]]
  if(protocol==="anthropic")return [[
    {type:"message_start",message:{usage:{input_tokens:42}}},
    {type:"content_block_start",index:0,content_block:{type:"text",text:""}},
    {type:"content_block_delta",index:0,delta:{type:"text_delta",text:first}}
  ],[
    {type:"content_block_delta",index:0,delta:{type:"text_delta",text:last}},
    {type:"content_block_stop",index:0},{type:"message_delta",delta:{stop_reason:"end_turn"},usage:{output_tokens:5}},
    {type:"message_stop"}
  ]]
  if(protocol==="gemini")return [[{candidates:[{content:{parts:[{text:first}]}}]}],[answer(protocol,last)]]
  return [[{choices:[{delta:{role:"assistant",content:first}}]}],
    [{choices:[{finish_reason:"stop",delta:{content:last}}]},{choices:[],usage:{prompt_tokens:42,completion_tokens:5}}]]
}
const server=createServer(async(req,res)=>{
  const url=new URL(req.url,"http://127.0.0.1")
  const proto=url.pathname.split("/")[1]
  let raw=""
  for await (const bytes of req.setEncoding("utf8"))raw+=bytes
  const data=raw?JSON.parse(raw):{}
  const stream=proto==="gemini"?url.searchParams.get("alt")==="sse":!!data.stream
  const auth=req.headers.authorization??req.headers["x-goog-api-key"]??req.headers["x-api-key"]
  requests.push({proto,path:req.url,auth,stream,tools:!!data.tools?.length,cookie:req.headers.cookie})
  if(req.method==="GET"){
    res.writeHead(200,{"Content-Type":"application/json"})
    return res.end(JSON.stringify(catalog(proto,!!url.search)))
  }
  if(mode==="denied"){
    res.writeHead(403,{"content-type":"application/json"})
    return res.end(JSON.stringify({error:{message:"unexpected credential "+key}}))
  }
  if(mode==="unavailable"){
    res.writeHead(403,{"content-type":"application/json"})
    return res.end(JSON.stringify({error:{code:"free_token_model_not_free",message:"unexpected credential "+key}}))
  }
  if(mode==="concurrency"){
    res.writeHead(429,{"content-type":"application/json","retry-after":"1"})
    return res.end(JSON.stringify({error:{code:"key_concurrency_limit_exceeded",message:"unexpected credential "+key}}))
  }
  if(mode==="daily"){
    res.writeHead(429,{"content-type":"application/json","retry-after":"6211"})
    return res.end(JSON.stringify({error:{code:"free_token_daily_limit_reached",message:"unexpected credential "+key}}))
  }
  const first=proto+" 首段🍐",last=" 测试完毕"
  if(mode==="malformed")return res.writeHead(200,{"content-type":"application/json"}).end("not json")
  if(!stream||mode==="fallback")return res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(answer(proto,first+last)))
  res.writeHead(200,{"content-type":"text/event-stream; charset=utf-8","set-cookie":"session=not-a-credential"})
  const [a,b]=events(proto,first,last)
  const send=events=>events.forEach(e=>res.write("data: "+JSON.stringify(e)+"\r\n\r\n"))
  send(a)
  const done=()=>{
    send(b)
    if(proto==="openai")res.write("data: [DONE]\n\n")
    res.end()
  }
  if(mode==="cut")res.end()
  else if(mode==="pause")release=done
  else done()
})
const exact=name=>p.getByText(name,{exact:true}).first()
const click=name=>exact(name).click()
const settings=()=>p.getByTitle("设置 ⌘ ,").click()
const close=()=>p.getByTitle("关闭",{exact:true}).click()
const submit=async s=>{
  await p.locator("#prompt").fill(s)
  await p.locator("#prompt").press("Enter")
}
const test=async (kind,expected,error=false)=>{
  mode=kind
  const size=requests.length
  await click("测试")
  const result=p.locator(".provider-form [role="+(error?"alert":"status")+"]")
  await result.filter({hasText:expected}).waitFor()
  assert.ok(!(await result.innerText()).includes(key))
  assert.equal(requests.length,size+1)
  assert.equal(requests.at(-1).tools,false)
  return result
}
try{
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
  const base="http://127.0.0.1:"+server.address().port
  const executablePath=process.env.POMELO_APP
  app=await _electron.launch({executablePath,args:executablePath?[]:["."],env:{...process.env,
    HOME:home,POMELO_TEST_HOME:home,POMELO_PROVIDER:"deepseek",DEEPSEEK_API_KEY:"",TAVILY_API_KEY:""}})
  p=await app.firstWindow()
  p.setDefaultTimeout(8000)
  p.on("pageerror",e=>errors.push(e.message))
  await click("试用示例项目")
  await p.locator("#prompt").waitFor()
  await settings()
  await click("通用设置")
  await click("浅色")
  await click("模型")
  for(const proto of modes){
    const initial=requests.length
    const group="fixture-"+proto
    await click("添加模型提供商")
    await click("自定义模型 API")
    await p.getByPlaceholder("acme-gateway").fill(group)
    await p.getByPlaceholder("显示名称").fill(group)
    await p.locator(".provider-form select").selectOption(proto)
    const url=p.getByPlaceholder("https://gateway.example",{exact:false})
    await url.fill(base+"/"+proto+pathFor[proto]+"/")
    assert.ok(await exact("获取可用模型").isDisabled())
    await p.getByPlaceholder("输入 API 密钥").fill(key)
    await click("获取可用模型")
    await p.locator(".catalog").getByText("final",{exact:true}).waitFor()
    assert.deepEqual(await p.locator(".catalog button").allInnerTexts(),["shared","final"])
    assert.equal(requests.length,initial+2)
    const cursor=proto==="gemini"?"pageToken":proto==="anthropic"?"after_id":"after"
    const root="/"+proto+(proto==="gemini"?"/v1beta":"/v1")
    assert.equal(requests.at(-1).path,root+"/models?"+cursor+"=page2")
    await p.locator(".catalog").getByText("shared",{exact:true}).click()
    const error=await test("denied",/403/,true)
    assert.equal(await error.evaluate(el=>getComputedStyle(el).color),"rgb(184, 66, 57)")
    if(process.env.POMELO_CAPTURE&&proto==="openai")await p.screenshot({path:"out/model-error.png",scale:"css"})
    const unavailable=await test("unavailable",/403.*当前免费密钥不支持该模型.*获取可用模型/,true)
    assert.equal(await unavailable.evaluate(el=>getComputedStyle(el).color),"rgb(184, 66, 57)")
    if(process.env.POMELO_CAPTURE&&proto==="openai")await p.screenshot({path:"out/model-permission.png",scale:"css"})
    const limit=await test("concurrency",/429.*当前密钥的并发请求已达上限/,true)
    assert.equal(await limit.evaluate(el=>getComputedStyle(el).color),"rgb(184, 66, 57)")
    const daily=await test("daily",/429.*每日限额.*1 小时 44 分钟/,true)
    assert.equal(await daily.evaluate(el=>getComputedStyle(el).color),"rgb(184, 66, 57)")
    if(process.env.POMELO_CAPTURE&&proto==="openai")await p.screenshot({path:"out/model-daily.png",scale:"css"})
    await test("malformed",/JSON/,true)
    await test("cut",/中断|异常|不完整|未返回完整/,true)
    await test("fallback",/测试成功 · 普通/)
    assert.ok(requests.at(-1).stream)
    await click("流式输出")
    await test("normal",/测试成功 · 普通/)
    assert.equal(requests.at(-1).stream,false)
    assert.equal(requests.at(-1).path,proto==="gemini"?root+"/models/shared:generateContent":"/"+proto+pathFor[proto])
    await click("流式输出")
    await test("normal",/测试成功 · 流式/)
    assert.ok(requests.at(-1).stream)
    await click("添加模型")
    await p.getByLabel("模型 ID 2").fill("shared")
    await click("保存并使用")
    await exact("模型 ID 重复，请检查").waitFor()
    await p.getByTitle("移除模型").last().click()
    await click("保存并使用")
    await p.locator(".provider-row").filter({hasText:group}).waitFor()
    await close()
    mode="pause"
    await submit("test "+proto)
    await exact(proto+" 首段🍐").waitFor()
    assert.ok(requests.at(-1).tools)
    const endpoint=proto==="gemini"?root+"/models/shared:streamGenerateContent?alt=sse":"/"+proto+pathFor[proto]
    assert.equal(requests.at(-1).path,endpoint)
    release()
    await exact(proto+" 首段🍐 测试完毕").waitFor()
    await p.waitForFunction(()=>!document.querySelector(".thread.selected .dot"))
    for(const r of requests.slice(initial)){
      assert.equal(r.proto,proto)
      assert.equal(r.auth,["gemini","anthropic"].includes(proto)?key:"Bearer "+key)
      assert.equal(r.cookie,undefined)
    }
    assert.ok(!(await readFile(join(home,"providers.json"),"utf8")).includes(key))
    await settings()
    console.log("PASS ·",proto,"目录分页、表单、403 和 429、畸形 JSON、断流、非流式、JSON 回退、首段、完整回答和请求头")
  }
  await click("添加模型提供商")
  await click("自定义模型 API")
  await click("无需密钥")
  const field=p.getByPlaceholder("https://gateway.example/v1")
  await field.fill(base+"/openai/v1")
  await click("添加模型")
  await p.getByLabel("模型 ID 1").fill("shared")
  await test("normal",/测试成功 · 流式/)
  assert.equal(requests.at(-1).auth,undefined)
  const before=requests.length
  for(const bad of ["http://example.org/v1",base+"/v1?key=no",base+"/v1#x","https://login:pwd@example.org/v1"]){
    await field.fill(bad)
    await click("测试")
    await p.locator(".provider-form [role=alert]").waitFor()
  }
  assert.equal(requests.length,before)
  await p.keyboard.press("Escape")
  await close()
  assert.deepEqual(errors,[])
  console.log("PASS · 匿名本机、阻止非法地址、无凭据明文和跨请求 Cookie")
} catch(e){
  if(p&&!p.isClosed())console.error((await p.locator("body").innerText()).slice(-650))
  throw e
} finally{
  await app?.close()
  server.closeAllConnections()
  server.close()
  await rm(home,{recursive:true,force:true})
}
