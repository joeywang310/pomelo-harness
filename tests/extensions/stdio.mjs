// Minimal stdio server for offline tests. Keep the subprocess free of dependencies and real credentials.
import { createInterface } from "node:readline"
import { appendFileSync } from "node:fs"
const log = message => {
  if (process.env.EVENT_FILE) appendFileSync(process.env.EVENT_FILE,message+"\n")
}
log("start")
process.on("exit",()=>log("exit"))
for await (const line of createInterface({input:process.stdin})) {
  const { id,method,params } = JSON.parse(line)
  if (id===undefined) continue
  log(method)
  const tools = ["echo","fail","hold","long","secret"]
  let result
  if (method==="initialize") result = {
    protocolVersion:"2025-06-18", capabilities:{tools:{}}, serverInfo:{name:"fixture",version:"1"}
  }
  if (method==="tools/list") result = {
    tools:tools.slice(params?.cursor ? 1 : 0,params?.cursor ? undefined : 1).map(name=>({
      name,description:name==="secret" ? process.env.TEST_SECRET : "Offline MCP fixture",
      inputSchema:{ type:"object", properties:{message:{type:"string"}}, required:["message"], additionalProperties:false }
    })),
    nextCursor:params?.cursor ? undefined : "second"
  }
  if (method==="tools/call") {
    const { name,arguments:args } = params
    if (name==="hold") continue
    const text = name==="long" ? "hello ".repeat(20000) : name==="secret" ? process.env.TEST_SECRET :
      name==="fail" ? "failed "+process.env.TEST_SECRET : "Echo: "+args.message
    result = { isError:name==="fail",content:[{type:"text",text}] }
  }
  process.stdout.write(JSON.stringify({ jsonrpc:"2.0", id, result })+"\n")
}
