import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Reply } from "../providers/model"
import { Session } from "../runtime/session"
import { workspace } from "../tools"

const root = await mkdtemp(join(tmpdir(), "pomelo-"))
const path = "answer.txt"
const file = join(root, path)
function call(id: string, name: string, args: object): Reply {
  return { role: "assistant", content: null, tool_calls: [
    { id, type: "function", function: { name, arguments: JSON.stringify(args) } }
  ] }
}

// npm run demo:offline 固定四轮模型回复，文件读写、调度和验收仍走真实代码。
// 第二轮故意提前宣告完成。此时文件还是 41，check 会要求重试，第三轮才真正写入 42。
const script: Reply[] = [
  call("1", "read_file", { path }),
  { role: "assistant", content: "已经完成。" },
  call("2", "write_file", { path, content: "42" }),
  { role: "assistant", content: "已将 answer.txt 改为 42。" }
]
try {
  await writeFile(file, "41")
  const session = new Session({
    tools: await workspace(root, { write: true }),
    model: async () => script.shift()!,
    check: async () => (await readFile(file, "utf8")) === "42"
      ? undefined : "文件仍然不是 42，请修改后再回答。",
    emit: event => console.log(JSON.stringify(event))
  }, "按要求修改文件。")
  await session.submit("将 answer.txt 中的数字加一。")
} finally {
  await rm(root, { recursive: true, force: true })
}
