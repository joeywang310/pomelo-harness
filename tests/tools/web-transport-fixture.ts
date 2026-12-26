import dns from "node:dns/promises"
import http from "node:http"
import https from "node:https"
import { EventEmitter } from "node:events"
import assert from "node:assert/strict"
import type { RequestOptions } from "node:https"
import pkg from "../../package.json" with { type: "json" }
import { syncBuiltinESMExports } from "node:module"

let last: RequestOptions = {}
let body: string | undefined
let status = 200, mode = "ok", bytes = Buffer.from("正常"), encoding = "utf-8"
const request = (opts: RequestOptions, done: (res: EventEmitter) => void) => {
  last = opts
  const emitter = new EventEmitter()
  return Object.assign(emitter, {
    end(data?: string) {
      body = data
      if (mode === "fail") return emitter.emit("error",Error("offline"))
      const res = Object.assign(new EventEmitter(), {
        statusCode:status, headers:{ "content-type":"text/plain; charset=" + encoding, location:"/next" },
        destroy() { /* 内存模拟的请求没有需要释放的连接。 */ }
      })
      done(res)
      if (mode === "abort") return res.emit("aborted")
      res.emit("data",bytes.subarray(0,1))
      res.emit("data",bytes.subarray(1))
      res.emit("end")
    }
  })
}
Object.assign(dns,{lookup: async () => [{address:"1.1.1.1"}]})
Object.assign(https,{request})
Object.assign(http,{request})
syncBuiltinESMExports()
const moduleURL = new URL("../../src/tools/web/transport.ts",import.meta.url)
const { transport }:typeof import("../../src/tools/web/transport") = await import(moduleURL.href)
const signal = AbortSignal.timeout(2000)
const target = new URL("https://fixture.invalid/v1?topic=test")
const read = () => transport(target,signal)
assert.equal((await read()).body,"正常")
assert.equal(last.hostname,"1.1.1.1")
assert.equal(last.servername,"fixture.invalid")
assert.equal(last.path,"/v1?topic=test")
assert.equal(last.method,"GET")
assert.equal(last.agent,false)
const headers=last.headers as Record<string,string>
assert.equal(headers.Host,"fixture.invalid")
assert.equal(headers["User-Agent"],"Pomelo/"+pkg.version)
assert.equal(headers.Authorization,undefined)
assert.equal(headers.Cookie,undefined)
assert.equal(body,undefined)
status = 302
const redirect = await transport(target,signal,{key:"test-only",body:"query"})
assert.equal(redirect.location,"/next")
assert.equal(redirect.status,302)
assert.equal(redirect.body,"")
assert.equal(last.method,"POST")
assert.equal((last.headers as Record<string,string>).Authorization,"Bearer test-only")
assert.equal(body,"query")
status = 200
mode = "abort"
await assert.rejects(read(),/Incomplete/)
mode = "fail"
await assert.rejects(read(),/offline/)
mode = "ok"
encoding = "unknown-fixture"
await assert.rejects(read(),/Unsupported page encoding/)
encoding = "utf-8"
bytes = Buffer.alloc(2_097_152,97)
assert.equal((await read()).body.length,bytes.length)
bytes = Buffer.alloc(2_097_153,98)
await assert.rejects(read(),/exceeds 2 MiB/)
console.log("PASS")
