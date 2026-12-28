import { expect, test } from "bun:test"
import { join } from "node:path"

// Node 内建模块的模拟放在子进程中，防止影响同时运行的模型协议或其他网络测试。
test("公网工具的请求头、跳转、错误、字符编码及 2 MiB 限制", async () => {
  const proc = Bun.spawn(["node", "--experimental-strip-types", join(import.meta.dir,"web-transport-fixture.ts")], {
    stdout:"pipe", stderr:"pipe", env:{ PATH:process.env.PATH }
  })
  const [stdout,stderr,code] = await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited])
  expect(code,stderr.slice(-1200)).toBe(0)
  expect(stdout.trim()).toBe("PASS")
})
