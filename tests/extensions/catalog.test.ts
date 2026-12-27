import { test, expect, afterEach } from "bun:test"
import { DatabaseSync } from "node:sqlite"
import { mkdir, writeFile, mkdtemp, readFile, rm, symlink, link } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { catalog, extensionPrompt, workspace, Session, type Event } from "../../src"
import { defaults as options, type ExtensionConfig } from "../../src/extensions/settings"
import { parseServer } from "../../src/extensions/config"
import { cliExtensions } from "../../src/cli/extensions"

const homes:string[] = []
async function temp() {
  const home = await mkdtemp(join(tmpdir(),"pomelo-skills-"))
  homes.push(home)
  return home
}
afterEach(async()=>{ for (const home of homes.splice(0)) await rm(home,{ recursive:true,force:true }) })
const config:ExtensionConfig = { ...options, follow:true, disabled:[], local:[] }
async function writeSkill(root:string,name="design",body="secret body") {
  await mkdir(root,{recursive:true})
  await writeFile(join(root,"SKILL.md"),"---\r\nname: "+name+"\r\ndescription: >\r\n  design\r\n  tips\r\n---\r\n"+body)
}

test("未开启时不依赖 CC Switch，缺库、缺表和坏行分别隔离",async()=>{
  const home = await temp()
  expect((await catalog(undefined,home)).view.warnings).toHaveLength(0)
  expect((await catalog(config,home)).view.warnings).toHaveLength(1)
  const folder = join(home,".cc-switch")
  await mkdir(folder)
  const db = new DatabaseSync(join(folder,"cc-switch.db"))
  db.exec("CREATE TABLE mcp_servers(id,name,server_config,enabled_claude,enabled_codex)")
  db.prepare("INSERT INTO mcp_servers VALUES (?,?,?,?,?)").run("id","bad","{",1,0)
  db.prepare("INSERT INTO mcp_servers VALUES (?,?,?,?,?)").run("ok","ok",'{"command":"node"}',0,1)
  db.close()
  const a = await catalog(config,home)
  expect(a.servers.has("ok")).toBe(true)
  expect(a.view.cards.find(c=>c.name==="bad")?.error).toContain("JSON")
  expect(a.view.warnings[0]).toContain("Skills")
  expect((await catalog({...config,skills:false,codex:false},home)).servers.size).toBe(0)
})

test("CC Switch 读两端并集、按 ID 去重，独立停用、凭据变化、统一技能目录和同名消歧",async()=>{
  const home = await temp(), folder = join(home,".cc-switch")
  await mkdir(folder)
  const path = join(folder,"cc-switch.db")
  const db = new DatabaseSync(path)
  db.exec("CREATE TABLE mcp_servers(id,name,server_config,enabled_claude,enabled_codex); CREATE TABLE skills(id,name,directory,enabled_claude,enabled_codex)")
  const spec = (key:string)=>JSON.stringify({type:"http",url:"https://example.org/mcp?key="+key,headers:{Authorization:"Bearer "+key}})
  db.prepare("INSERT INTO mcp_servers VALUES (?,?,?,?,?)").run("both","github",spec("token-private"),1,1)
  db.prepare("INSERT INTO mcp_servers VALUES (?,?,?,?,?)").run("neither","disabled",spec("off"),0,0)
  db.prepare("INSERT INTO skills VALUES (?,?,?,?,?)").run("guide","guide","guide",1,0)
  db.prepare("INSERT INTO skills VALUES (?,?,?,?,?)").run("escape","escape","../outside",1,1)
  await writeFile(join(folder,"settings.json"),'{"skillStorageLocation":"unified"}')
  await writeSkill(join(home,".agents","skills","guide"))
  const native = join(home,"native")
  await writeSkill(native)
  const nativeAndCc:ExtensionConfig = { ...config,local:[
    { kind:"mcp",id:"l",name:"github",json:spec("local-private") },{ kind:"skill",id:"s",directory:native }
  ] }
  const before = await readFile(path)
  const a = await catalog(nativeAndCc,home)
  expect([...a.servers.keys()]).toEqual(["local:github","cc:github"])
  expect([...a.skills.keys()]).toEqual(["local:design","cc:design"])
  expect(a.view.cards.find(c=>c.name==="escape")?.error).toBeTruthy()
  expect(a.servers.get("cc:github")?.card.apps).toEqual(["Claude Code","Codex"])
  expect(JSON.stringify(a.view)).not.toContain("-private")
  expect(extensionPrompt(a,true)).not.toContain("-private")
  expect(extensionPrompt(a,false)).not.toContain("github")
  expect(await readFile(path)).toEqual(before)
  const id = a.servers.get("cc:github")!.card.id
  const filtered = await catalog({ ...nativeAndCc,disabled:[id] },home)
  expect([...filtered.servers.keys()]).toEqual(["github"])
  expect(filtered.servers.get("github")?.card.source).toBe("local")
  db.prepare("UPDATE mcp_servers SET server_config=? WHERE id='both'").run(spec("new-private"))
  expect((await catalog(nativeAndCc,home)).fingerprint).not.toEqual(a.fingerprint)
  expect((await catalog({...config,claude:false},home)).skills.size).toEqual(0)
  db.close()
  const tools = await workspace(home,{},a)
  const run = (skill:string) => tools.get("load_skill")!.run({skill},AbortSignal.timeout(2000))
  await expect(run("design")).rejects.toThrow("同名")
  expect(await run("cc:design")).toContain("secret body")
  expect(tools.has("mcp_call")).toBe(false)
  tools.dispose()
})

test("目录边界、延迟读取、显式技能和预算，参考文件不跨链接，内容更新在新任务生效",async()=>{
  const home = await temp(), directory = join(home,"custom")
  await writeSkill(directory,"review","only-after-load")
  await writeFile(join(directory,"notes.md"),"readable")
  const outside = join(home,"outside.md")
  await writeFile(outside,"external")
  await symlink(outside,join(directory,"link.md"))
  await link(outside,join(directory,"hard.md"))
  const config:ExtensionConfig = { ...options,disabled:[],local:[{ kind:"skill",id:"1",directory }] }
  const a = await catalog(config,home)
  const prompt = extensionPrompt(a,true)
  expect(prompt).toContain("design tips")
  expect(prompt).not.toContain("only-after-load")
  const tools = await workspace(home,{},a)
  const run = (path?:string)=>tools.get("load_skill")!.run({ skill:"review",path },AbortSignal.timeout(2000))
  for (const path of ["link.md","hard.md","../outside.md",outside,".env","notes.js"]) await expect(run(path)).rejects.toThrow()
  expect(await run("notes.md")).toContain("readable")
  const events:Event[] = []
  let request = ""
  const session = new Session({ tools,emit:e=>events.push(e),model:async messages=>{
    request = JSON.stringify(messages)
    return { role:"assistant",content:"ok" }
  } },prompt)
  await session.submit("使用 $review 检查文档 $review")
  expect(request).toContain("only-after-load")
  expect(events.filter(e=>e.type==="call" && e.name==="load_skill")).toHaveLength(1)
  expect(events.some(e=>e.type==="usage" && e.stats.toolCalls===1)).toBe(true)
  await writeSkill(directory,"review","changed body")
  await expect(run()).rejects.toThrow("已更新")
  expect((await catalog(config,home)).fingerprint).not.toBe(a.fingerprint)
  session.dispose()
})

test("CLI 相对目录以配置文件为准，传输类型和不安全地址有明确提示",async()=>{
  const home = await temp()
  await writeSkill(join(home,"guide"))
  const file = join(home,"extensions.json")
  await writeFile(file,JSON.stringify({ skills:["guide"],mcpServers:{ good:{url:"http://127.0.0.1:4123/mcp"},legacy:{type:"sse"} } }))
  const a = await cliExtensions(file)
  expect(a.servers.has("good")).toBe(true)
  expect(a.skills.has("design")).toBe(true)
  expect(a.view.cards.find(c=>c.name==="legacy")?.error).toContain("SSE")
  for (const config of [{url:"http://external.test"},{url:"https://user:secret@localhost"},{url:"file:///tmp"},{command:"foo",cwd:".."},{type:"unknown",command:"foo"}]) {
    expect(()=>parseServer(JSON.stringify(config))).toThrow()
  }
})

test("服务端配置字段映射以明确单位为准，环境变量只按指定名称读取",()=>{
  process.env.POMELO_UNIT_HEADER = "local-test-only-credential"
  try {
    const http = parseServer(JSON.stringify({
      url:"https://example.org/mcp",bearer_token_env_var:"POMELO_UNIT_HEADER",env_http_headers:{ "X-Extra":"POMELO_UNIT_HEADER" },
      startup_timeout_sec:2.5,toolCallTimeoutMs:600,tool_timeout_sec:1.2
    }))
    expect(http.type==="http" && http.headers.authorization).toBe("Bearer local-test-only-credential")
    expect(http.type==="http" && http.headers["x-extra"]).toBe("local-test-only-credential")
    expect(http.startupMs).toBe(2500)
    expect(http.callMs).toBe(1200)
    const local = parseServer(JSON.stringify({command:"node",env_vars:["POMELO_UNIT_HEADER"],timeout:1}))
    expect(local.type==="stdio" && local.env).toEqual({ POMELO_UNIT_HEADER:"local-test-only-credential" })
    expect(local.callMs).toBe(60000)
  } finally { delete process.env.POMELO_UNIT_HEADER }
})

test("索引容量有限，列表仍能找到末尾技能，中文紧邻 $ 引用不漏读，坏 YAML 单项失败",async()=>{
  const home = await temp()
  const many:ExtensionConfig = { ...options,disabled:[],local:[] }
  for (let i=0;i<30;i++) {
    const directory = join(home,"skill"+i)
    await mkdir(directory)
    const data = i===0 ? "---\nname: first\nname: second\n---\nbroken" :
      "---\nname: skill"+i+"\ndescription: "+"a".repeat(300)+"\n---\nbody"
    await writeFile(join(directory,"SKILL.md"),data)
    many.local.push({kind:"skill",id:String(i),directory})
  }
  const a = await catalog(many,home)
  expect(a.view.cards.filter(c=>c.error)).toHaveLength(1)
  expect(extensionPrompt(a,false)).not.toContain("skill29")
  const tools = await workspace(home,{},a)
  expect(await tools.get("load_skill")!.run({},AbortSignal.timeout(1000))).toContain("skill29")
  expect(tools.skillMentions!("请用$skill29完成，另用 $skill21。")).toEqual(["skill29","skill21"])
  expect(tools.skillMentions!("$skill2999 $skill29-x")).toEqual([])
  tools.dispose()
})
