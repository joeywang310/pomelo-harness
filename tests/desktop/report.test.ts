import { beforeEach, afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

let cwd: string, dir: string
const script = join(import.meta.dir, "../../scripts/desktop/context-lab/report.mjs")
const run = (...args: string[]) => spawnSync("node", [script, ...args], { cwd, encoding: "utf8" })
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "pomelo-offline-report-"))
  dir = join(cwd, "out/context-lab")
  await mkdir(dir, { recursive: true })
})
afterEach(async () => { await rm(cwd, { recursive: true, force: true }) })

const base = {
  suite: "tools", name: "read", started: "2026-01-01T00:00:00Z", environment: { model: "unit" },
  checks: [{ name: "ticket", category: "fact", ok: true }, { name: "answer", category: "fact", ok: false }],
  actions: [{
    type: "send", elapsed: 50, answer: "</script><img src=x onerror=alert(0)>$&",
    tools: [{ name: "read_file", state: "success" }],
    checkpoints: [{ before: 2000, after: 500, summary: {} }],
    requests: [
      { kind: "summary", status: 200, state: "success", finish: "length", format: "invalid-json",
        tokens: { input: 30, output: 40, reasoning: 28, read: 5, write: 0, total: 75 }, headers: "SENSITIVE_HEADER_MARKER" },
      { kind: "main", state: "cancelled" }
    ]
  }]
}

test("离线报告保留历史失败、无用量取消和错误类别，同一批次只计一次", async () => {
  await writeFile(join(dir, "sample.jsonl"), JSON.stringify(base) + "\n")
  const child = run("sample", "sample")
  expect(child.status).toBe(0)
  const rows = JSON.parse(await readFile(join(dir, "results.json"), "utf8"))
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    batch: "sample", calls: 2, http: 1, cancelled: 1, withoutUsage: 1, correct: 1, facts: 2,
    usage: { total: 75, reasoning: 28 }, saved: [0.75], problems: [{ name: "answer" }]
  })
  expect(rows[0].actions[0].requests[0]).toMatchObject({ finish: "length", format: "invalid-json" })
  const html = await readFile(join(dir, "report.html"), "utf8")
  expect(html).not.toContain("SENSITIVE_HEADER_MARKER")
  expect(html).not.toContain("<img src=x")
  const block = html.match(/id="cases">(.+?)<\/script>/)?.[1]
  expect(JSON.parse(block!)).toEqual(rows)
  expect(rows[0].actions[0].answer).toBe(base.actions[0].answer)
})

test("缺少断言或任务本身报错时不算通过，拒绝读取结果目录以外的名称", async () => {
  const cases = [{ ...base, checks: [] }, { ...base, checks: [], failure: "中断" }]
  await writeFile(join(dir, "empty.jsonl"), cases.map(v => JSON.stringify(v)).join("\n"))
  expect(run().status).toBe(0)
  const rows = JSON.parse(await readFile(join(dir, "results.json"), "utf8"))
  expect(rows[0].problems).toEqual([{ name: "缺少断言" }])
  expect(rows[1].problems).toEqual([{ name: "任务异常", details: "中断" }])
  expect(run("../home").stderr).toContain("非法结果名")
})

test("同一检查重复通过时合并计数，跨类别和未通过项保留独立记录", async () => {
  const checks = [
    { category:"flow", name:"跨页恢复", ok:true, details:"PRIVATE_CHECK_DETAIL" },
    { category:"flow", name:"跨页恢复", ok:true },
    { category:"privacy", name:"跨页恢复", ok:true },
    { category:"flow", name:"跨页恢复", ok:false, details:"第 3 次失败" }
  ]
  await writeFile(join(dir,"stable-sample.jsonl"),JSON.stringify({ ...base,checks }) + "\n")
  expect(run().status).toBe(0)
  const [row] = JSON.parse(await readFile(join(dir,"results.json"),"utf8"))
  expect(row.tests).toBe(4)
  expect(row.passed).toEqual([
    {category:"flow",name:"跨页恢复",count:2},
    {category:"privacy",name:"跨页恢复",count:1}
  ])
  expect(row.problems).toEqual([checks[3]])
  expect(await readFile(join(dir,"report.html"),"utf8")).not.toContain("PRIVATE_CHECK_DETAIL")
})
