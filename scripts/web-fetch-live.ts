// 读取四个指定公开页面，不使用模型，不携带搜索或模型密钥。
import { strict as assert } from "node:assert"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { workspace } from "../src"

const pages = [
  ["https://www.iana.org/domains/reserved","Reserved Domains"],
  ["https://nodejs.org/en","Node.js"],
  ["https://registry.npmjs.org/ping/latest","ping"],
  ["https://www.bun.sh/","Bun"]
]
const allow = new Set([...pages.map(([url]) => url),"https://bun.sh/"])
const root = await mkdtemp(join(tmpdir(),"pomelo-fetch-"))
const approved: string[] = []
const tools = await workspace(root,{approve:async r => {
  if (r.action !== "web" || !allow.has(r.target)) return false
  approved.push(r.target)
  return true
}})
async function download(url: string, max_length: number) {
  let content = ""
  let count = 0
  do {
    const part = await tools.get("web_fetch")!.run({ url, offset:content.length, max_length },AbortSignal.timeout(22_000))
    count++
    assert.ok(part.startsWith("[Untrusted web content"))
    const index = part.indexOf("\n")
    const chunk = part.slice(index+1)
    assert.ok(chunk.length > 0 && chunk.length <= max_length)
    assert.doesNotMatch(chunk,/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/)
    content += chunk
    url = approved.at(-1)!
    const next = part.slice(0,index).match(/\bnext_offset=(\d+)/)
    if (!next) return { url,content,count }
    assert.equal(Number(next[1]),content.length)
  } while (count < 1500)
  throw Error("页数超限")
}
try {
  for (const [url,expected] of pages) {
    const begin = Date.now(), prior = approved.length
    try {
      const full = await download(url,32000)
      const paged = await download(full.url,1600)
      assert.ok(full.content.toLowerCase().includes(expected.toLowerCase()))
      assert.ok(paged.content === full.content,"翻页内容与整页不同")
      const approvals = approved.length-prior
      assert.ok(approvals >= full.count + paged.count)
      console.log(JSON.stringify({url,final:full.url,ms:Date.now()-begin,pages:paged.count,approvals,bytes:Buffer.byteLength(full.content)}))
    } catch (error) {
      process.exitCode = 1
      console.error("FAIL",url,error instanceof Error ? error.message.slice(0,180) : "网页读取失败")
    }
  }
} finally {
  tools.dispose()
  await rm(root,{recursive:true,force:true})
}
