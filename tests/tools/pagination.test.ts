import { expect, test } from "bun:test"
import { OutputStore } from "../../src/runtime/output/store"
import { CommandOutput, RecentText } from "../../src/tools/command/output"
import { ToolSet } from "../../src/tools"
import { clip } from "../../src/tools/shared"
import { webTools } from "../../src/tools/web"

const signal = new AbortController().signal
const body = (page: string) => page.slice(page.indexOf("\n") + 1)

test("web_fetch 的页尾、下页起点、手写起点均不拆开 Unicode 字符", async () => {
  const tools = new ToolSet()
  const source = ("文".repeat(199) + "🍐").repeat(3) + "end"
  let requests = 0
  webTools(tools, { web: true }, async () => {
    requests++
    return { status: 200, body: source, type: "text/plain" }
  })
  const fetch = (offset: number) => tools.get("web_fetch")!.run({ url: "https://example.org", max_length: 200, offset }, signal)
  let result = ""
  while (result.length < source.length) {
    const page = await fetch(result.length)
    const chunk = body(page)
    expect(chunk).toBeTruthy()
    expect(chunk.length).toBeLessThanOrEqual(200)
    expect(chunk).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/)
    result += chunk
    if (result.length < source.length) expect(page).toContain("next_offset=" + result.length + "]")
  }
  expect(result).toBe(source)
  await expect(fetch(200)).rejects.toThrow("Offset")
  expect(requests).toBe(1)
  tools.dispose()
})

test("read_tool_output 的搜索前文和连续读取保留完整字符，最小页也有进展", async () => {
  const store = new OutputStore()
  const output_id = store.put("你🍊ab🍊d")
  const read = (offset: number, limit: number, pattern?: string) => store.reader.run({ output_id, offset, limit, pattern }, signal)
  const hit = await read(0, 4, "ab")
  expect(body(hit)).toBe("🍊ab")
  expect(hit).toContain("offset=1 total=8 next_offset=5")
  expect(body(await read(5, 1))).toBe("🍊")
  expect(body(await read(7, 2))).toBe("d")
  await expect(read(6, 2)).rejects.toThrow("Offset")
})

test("进程输出滚动淘汰和跨块取页不会暴露半个字符", () => {
  const recent = new RecentText(4)
  recent.append("🍐xyz")
  expect(recent.start).toBe(2)
  expect(recent.end).toBe(5)
  expect(recent.read()).toBe("xyz")
  const stream = new RecentText(16000)
  stream.append("a".repeat(8192))
  stream.append("🍊b😄c")
  expect(stream.read(8190, 3)).toBe("aa")
  expect(stream.read(8192, 1)).toBe("🍊")
  expect(stream.read(8194, 2)).toBe("b")
  expect(() => stream.read(8193, 2)).toThrow("Offset")
})

test("前台命令按不同块大小写入时，两端截断与完整字符串截断一致", () => {
  expect(clip("🍊end", 1)).toBe("")
  for (const size of [31, 32, 33, 34, 1024]) {
    for (const prefix of ["", "x"]) {
      const command = new CommandOutput(size)
      let source = prefix
      command.append(prefix)
      for (let i = 0; i < size; i++) {
        const chunk = i % 3 ? "🍊" : "😄"
        command.append(chunk)
        source += chunk
        expect(command.value()).toBe(clip(source, size))
      }
    }
  }
})
