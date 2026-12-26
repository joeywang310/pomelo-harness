import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connect } from "../providers/config"
import { codingPrompt } from "../runtime/prompt"
import { Session } from "../runtime/session"
import { terminal } from "../cli/terminal"
import { workspace } from "../tools"
import { run } from "../tools/command/process"

// npm run demo 使用真实模型。临时仓库里故意留下一个边界错误，正好满 50 元时仍会收运费。
const root = await realpath(await mkdtemp(join(tmpdir(), "pomelo-code-")))
const file = join(root, "src", "shipping.mjs")
const before = `// Free shipping starts at 50, including the threshold.
export function shippingFee(total) {
  return total > 50 ? 0 : 5
}
`
const tests = `import { strict as assert } from "node:assert"
import { shippingFee } from "../src/shipping.mjs"
for (const [total, fee] of [[49, 5], [50, 0], [51, 0]]) assert.equal(shippingFee(total), fee)
`
const verify = "node verify.mjs"
const ui = terminal()
const signal = new AbortController().signal
const opts = { cwd: root, signal, timeout: 10_000 }
try {
  await mkdir(join(root, "src"))
  await writeFile(file, before)
  await writeFile(join(root, "verify.mjs"), tests)
  await writeFile(join(root, "README.md"), "订单满 50 元免运费，否则收取 5 元。执行 node verify.mjs 验证。")
  await run("git", ["init", "-q"], opts)
  // 将初始版本放进暂存区，后面用 git diff 就能看到模型对工作区的修改，无需提交。
  await run("git", ["add", "."], opts)
  const tools = await workspace(root, {
    // 演示没有人工审批。只允许修改指定文件，只有源码仍是初始版或预期修复版时才运行测试。
    async approve(request) {
      if (request.action === "write") return request.target === file
      if (request.action !== "shell" || request.command !== verify) return false
      const current = await readFile(file, "utf8")
      return current === before || current === before.replace("> 50", ">= 50")
    }
  })
  const { label, model } = await connect(tools)
  console.log(label, "· 临时 Git 仓库，真实模型调用")
  const session = new Session({
    tools, model, maxSteps: 18, emit: ui.emit,
    // 模型即使声称已通过测试，仍要从磁盘核对改动范围，再独立验证功能和 Git 差异格式。
    async check(_, signal) {
      if (await readFile(file, "utf8") !== before.replace("> 50", ">= 50")) return "只需对原有比较运算符做最小修改。"
      await run("node", ["verify.mjs"], { ...opts, signal })
      await run("git", ["diff", "--check"], { ...opts, signal })
    }
  }, codingPrompt(root, false))
  await session.submit("这个项目的包邮临界值有 bug。请在仓库里找到规则和实现，先运行 node verify.mjs 复现，再用 edit_file 只改比较运算符，重跑相同测试并查看 Git 差异。演示环境只允许该条命令。简短总结。")
  console.log("本地独立验收通过 ✓")
} finally {
  await rm(root, { recursive: true, force: true })
}
