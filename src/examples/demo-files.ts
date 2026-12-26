import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connect } from "../providers/config"
import { Session } from "../runtime/session"
import { workspace } from "../tools"

// npm run demo:files 每次生成新的随机输入。提示里只有文件名，模型需要读取原文才能完成转换。
const root = await mkdtemp(join(tmpdir(), "pomelo-"))
const input = crypto.randomUUID()
const output = join(root, "answer.txt")
try {
  await writeFile(join(root, "input.txt"), input)
  const tools = await workspace(root, { write: true })
  const { label, model } = await connect(tools)
  console.log(label)
  const session = new Session({
    tools, model, maxSteps: 6,
    check: async () => {
      // 直接比对输出文件。文件缺失也算验收失败，返回纠正消息让模型有机会补写。
      const actual = await readFile(output, "utf8").catch(() => "")
      if (actual.trim() !== input.toUpperCase()) return "answer.txt 内容不正确，请读取 input.txt 再修正。"
    },
    emit(event) {
      if (event.type === "step") console.log("Step", event.number)
      if (event.type === "tool") console.log(event.name, event.ok ? "✓" : "✗")
      if (event.type === "retry") console.log(event.reason)
      if (event.type === "done") console.log(event.answer, "\n本地验收通过 ✓")
    }
  }, "使用工具完成文件操作。")
  await session.submit("读取 input.txt，将其中的 UUID 转成大写后写入 answer.txt。只回复完成状态。")
} finally {
  await rm(root, { recursive: true, force: true })
}
