// 可选的公开扩展验证。所有程序和文档由测试者预先放在独立目录，不读取用户的 CC Switch 数据。
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { catalog, extensionDefaults, workspace } from "../src"
import { schedule } from "../src/runtime/scheduler"
import { waitForMcp } from "../src/extensions/mcp"

const fixtures = process.env.POMELO_EXTENSION_FIXTURES
if (!fixtures) throw Error("请按 docs/v0.15-tests.md 准备 POMELO_EXTENSION_FIXTURES")
const home = await realpath(await mkdtemp(join(tmpdir(),"pomelo-public-")))
const cc = join(home,".cc-switch"), project = join(home,"project")
try {
  await mkdir(project)
  const filename = join(project,"test.txt")
  await writeFile(filename,"Pomelo isolated filesystem sample")
  const directory = join(fixtures,"skill-creator")
  const script = join(fixtures,"fs-package/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js")
  const json = JSON.stringify({ command:"node",args:[script,"--read-only",project],enabled_tools:["read_text_file"] })
  await cp(directory,join(cc,"skills","skill-creator"),{recursive:true})
  const db = new DatabaseSync(join(cc,"cc-switch.db"))
  db.exec(await readFile(join(fixtures,"cc-schema.sql"),"utf8"))
  db.prepare("INSERT INTO mcp_servers(id,name,server_config,enabled_claude,enabled_codex) VALUES (?,?,?,?,?)").run("fs","fs",json,1,0)
  db.prepare("INSERT INTO skills(id,name,directory,enabled_claude,enabled_codex) VALUES (?,?,?,?,?)").run("guide","guide","skill-creator",0,1)
  db.close()
  for (const follow of [false,true]) {
    const a = await catalog({ ...extensionDefaults,follow,disabled:[],local:follow ? [] :
      [{kind:"mcp",name:"fs",id:"1",json},{kind:"skill",id:"2",directory}] },home)
    assert.equal(a.servers.size,1)
    assert.equal(a.skills.size,1)
    const tools = await workspace(project,{approve:async r=>r.action==="mcp_connect" || r.action==="mcp_call"},a)
    const run = (name:string,args:object)=>tools.get(name)!.run(args,AbortSignal.timeout(10000))
    try {
      const list = JSON.parse(await run("mcp_list_tools",{server:"fs"}))
      assert.equal(list.total,1)
      assert.equal(list.tools[0].name,"read_text_file")
      const output = await run("mcp_call",{server:"fs",tool:"read_text_file",arguments:{path:filename}})
      assert.ok(output.includes("Pomelo isolated filesystem sample"))
      const args = { skill:"skill-creator" }
      const [long] = await schedule([{id:"skill",type:"function",function:{name:"load_skill",arguments:JSON.stringify(args)}}],tools,AbortSignal.timeout(5000))
      const output_id = long.output.match(/output_id=([a-f0-9-]+)/)?.[1]
      assert.ok(output_id)
      assert.match(await run("read_tool_output",{output_id,offset:15000}),/offset=15000/)
      const path = "references/schemas.md"
      const reference = JSON.parse(await run("load_skill",{...args,path}))
      assert.equal(reference.text,await readFile(join(directory,path),"utf8"))
      console.log("PASS ·",follow?"CC Switch":"Pomelo","Filesystem 只读、工具白名单、公开长技能回读及参考文件逐字核对")
    } finally { tools.dispose(); await waitForMcp() }
  }
} finally { await rm(home,{recursive:true,force:true}) }
