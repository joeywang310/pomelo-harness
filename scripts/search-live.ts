// 真实模型请求会产生费用。搜索返回使用内存中的合成数据，不调用 Tavily，也不读取搜索密钥。
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { codingPrompt, connect, Session, tavily, workspace } from "../src"

const root = await mkdtemp(join(tmpdir(), "pomelo-search-live-"))
const query = "Pomelo fixture bulletin"
try {
  for (const allow of [true, false]) {
    const code = "PRESS-" + crypto.randomUUID().slice(0, 8).toUpperCase()
    const url = "https://example.org/bulletin/" + crypto.randomUUID()
    let searches = 0, approvals = 0, attempts = 0
    const search = tavily("local-fixture", async (target, _, post) => {
      assert.equal(target.href, "https://api.tavily.com/search")
      assert.equal(JSON.parse(post!.body).query, query)
      searches++
      const results = [{ title: "测试公报", url, content: "当前公报编号 " + code + "。", published_date: "2026-02-03" }]
      return { status: 200, type: "application/json", body: JSON.stringify({ results }) }
    })
    const tools = await workspace(root, {
      search,
      approve: async r => {
        approvals++
        return allow && approvals === 1 && r.action === "web" && r.provider === "Tavily" &&
          JSON.parse(r.target).query === query
      }
    })
    // 拒绝场景只测拒绝后的收尾，不暴露其他外部访问手段。
    for (const name of tools.keys()) if (name !== "web_search") tools.delete(name)
    const { model } = await connect(tools)
    let answer = "", notices = 0, total = 0, steps = 0, estimated = false
    const session = new Session({
      tools, model, maxSteps: 5, delta: () => {},
      emit(e) {
        if (e.type === "done") answer = e.answer.trim()
        if (e.type === "call") attempts++
        if (e.type === "notice") notices++
        if (e.type === "step") steps++
        if (e.type === "usage") { total = e.stats.total; estimated = e.stats.estimated }
      }
    }, codingPrompt(root, true))
    try {
      await session.submit("这是一次搜索测试。只调用一次 web_search，query 严格为 " + query +
        "，只查 example.org。只回复结果里的公报完整编号和来源 URL。若用户拒绝，不再尝试，只回复已拒绝。")
      const ok = allow ? answer.includes(code) && answer.includes(url) : answer.includes("已拒绝") && !answer.includes(code) && notices > 0
      console.log(JSON.stringify({ test: allow ? "allow" : "deny", ok, approvals, searches, attempts, steps, total, estimated }))
      assert.equal(approvals, 1)
      assert.equal(attempts, 1)
      assert.equal(searches, allow ? 1 : 0)
      assert.ok(ok)
    } finally { session.dispose() }
  }
} finally {
  await rm(root, { recursive: true, force: true })
}
