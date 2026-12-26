import { expect, test } from "bun:test"
import { workspace, tavily, type Request } from "../../src"
import { ToolSet } from "../../src/tools"
import { webTools } from "../../src/tools/web"
import { publicURL, addressFor, type Page } from "../../src/tools/web/transport"
import { pageText } from "../../src/tools/web/content"
import type { lookup } from "node:dns/promises"

const signal = new AbortController().signal
const html = "<html><head><title>metadata</title></head><body><nav>nav text</nav>" +
  "<h2>Chapter</h2><script>hidden</script><a href='/api'>API</a><p>A &amp; B</p>" +
  "<pre>if (v) {\n  run()\n}</pre><footer>advert</footer></body></html>"
const page = (body: string, type = "text/html"): Page => ({ status: 200, type, body })

test("only approved public web calls are available, search registration requires its own credential", async () => {
  const provider = tavily("placeholder-key")
  const ro = await workspace(".", { search: provider })
  expect(ro.has("web_search")).toBeFalse()
  expect(ro.has("web_fetch")).toBeFalse()
  const web = await workspace(".", { web: true })
  expect(web.get("web_fetch")?.lane).toBe("network")
  expect(web.has("web_search")).toBeFalse()
  const tools = new ToolSet()
  let count = 0
  webTools(tools, { approve: async () => false, search: { name: "fixture", async search() { count++; return [] } } },
    async () => { count++; return page(html) })
  expect(tools.get("web_search")?.lane).toBe("exclusive")
  await expect(tools.get("web_fetch")!.run({ url: "https://example.com" }, signal)).rejects.toThrow("denied")
  await expect(tools.get("web_search")!.run({ query: "test" }, signal)).rejects.toThrow("denied")
  expect(count).toBe(0)
})

test("local, reserved and ambiguous DNS destinations are rejected before connecting", async () => {
  for (const url of ["file:///etc/hosts", "http://localhost", "http://LOCALHOST.", "http://0", "http://127.1",
    "http://0x7f000001", "http://169.254.169.254/", "http://192.168.1.1", "https://login:pw@example.org",
    "http://[::]", "https://[::1]", "http://[::ffff:127.0.0.1]/", "http://[fc00::1]", "http://[fe80::1]",
    "http://10.0.0.2:80", "https://example.org:9000", "https://example.internal"]) {
    expect(() => publicURL(url), url).toThrow()
  }
  const dns = (values: string[]) => (async () => values.map(address => ({ address }))) as unknown as typeof lookup
  const target = publicURL("https://example.org/docs#api")
  expect(target.hash).toBe("")
  await expect(addressFor(target, signal, dns(["8.8.8.8", "10.0.0.1"]))).rejects.toThrow("Non-public")
  expect(await addressFor(target, signal, dns(["1.1.1.1"]))).toBe("1.1.1.1")
})

test("HTML extraction keeps useful content and links, drops scripts and hidden nodes", () => {
  const text = pageText(html, new URL("https://example.org/"), true)
  for (const part of ["## Chapter", "[API](https://example.org/api)", "A & B", "  run()"]) expect(text).toContain(part)
  for (const hidden of ["advert", "nav text", "hidden", "metadata"]) expect(text).not.toContain(hidden)
  expect(pageText(html, new URL("https://example.org/"), false)).not.toContain("##")
})

test("redirects are revalidated and reapproved, cache is session-local and still needs permission", async () => {
  const requests: Request[] = []
  const connections: string[] = []
  const tools = new ToolSet()
  const next = "https://second.example/docs"
  const first = "https://first.example"
  let allow = true
  webTools(tools, { approve: async r => { requests.push(r); return allow } }, async url => {
    connections.push(url.href)
    if (url.hostname === "first.example") return { ...page(""), status: 302, location: next }
    if (url.hostname === "unsafe.example") return { ...page(""), status: 302, location: "http://127.0.0.1/" }
    return page("a".repeat(200) + "next page", "text/plain")
  })
  const fetch = (url: string, offset = 0) => tools.get("web_fetch")!.run({ url, offset, max_length: 200 }, signal)
  expect(await fetch(first)).toContain("next_offset=200")
  expect(await fetch(next, 200)).toContain("next page")
  expect(requests.map(r => r.target)).toEqual([first + "/", next, next])
  expect(connections).toHaveLength(2)
  allow = false
  await expect(fetch(next)).rejects.toThrow("denied")
  allow = true
  tools.dispose()
  await fetch(next)
  expect(connections).toHaveLength(3)
  await expect(fetch("https://unsafe.example")).rejects.toThrow()
  expect(connections.at(-1)).toBe("https://unsafe.example/")
})

test("Tavily uses the bound host, forwards filters, and does not expose credentials or error bodies", async () => {
  const key = "tvly-secret-fixture"
  const search = tavily(key, async (url, _, post) => {
    expect(url.href).toBe("https://api.tavily.com/search")
    expect(post?.key).toBe(key)
    const body = JSON.parse(post!.body)
    expect(body).toMatchObject({ query: "test", max_results: 2, include_domains: ["example.org"] })
    expect(body.start_date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    return page(JSON.stringify({ results: [
      { title: "API", url: "https://example.org/docs", content: "hello " + key, published_date: "2026-01-02" },
      { title: "invalid", url: "http://localhost", content: "bad" }
    ] }))
  })
  const result = await search.search({ query: "test", max_results: 2, domains: ["example.org"], recency_days: 5 }, signal)
  expect(result).toHaveLength(1)
  expect(result[0].published_at).toBe("2026-01-02")
  expect(JSON.stringify(result)).not.toContain(key)
  const bad = tavily(key, async () => ({ ...page(key), status: 403 }))
  await expect(bad.search({ query: "test" }, signal)).rejects.toThrow(/^Tavily HTTP 403$/)
})

test("web_search validates options before approval and caps, redacts and labels results", async () => {
  const key = "tavily-local-fixture"
  const approvals: Request[] = []
  let sent = 0
  const search = tavily(key, async (_url, _, post) => {
    sent++
    expect(JSON.parse(post!.body)).toMatchObject({
      query: "模块部署", max_results: 2, include_domains: ["example.org"], search_depth: "basic"
    })
    return page(JSON.stringify({ results: [
      { title: "界".repeat(310), url: "https://example.org/a#part", content: key + "🍊".repeat(700) },
      { title: "release", url: "https://example.org/b", content: "v1", published_date: "2025-01-01" },
      { title: "ignored", url: "https://example.org/c", content: "v2" }
    ] }))
  })
  const tools = new ToolSet()
  webTools(tools, { search, approve: async r => { approvals.push(r); return true } })
  const run = async (args: object) => tools.get("web_search")!.run(args, signal)
  for (const args of [{ query: " " }, { query: "q", domains: ["https://example.org"] },
    { query: "q", max_results: 11 }, { query: "q", recency_days: 0 }, { query: "q", extra: "?" }]) {
    await expect(run(args)).rejects.toThrow()
  }
  const result = JSON.parse(await run({ query: "  模块部署  ", max_results: 2, domains: ["example.org"], recency_days: 7 }))
  expect(sent).toBe(1)
  expect(approvals).toHaveLength(1)
  expect(approvals[0]).toMatchObject({ action: "web", provider: "Tavily" })
  expect(JSON.parse(approvals[0].target)).toMatchObject({ query: "模块部署", recency_days: 7 })
  expect(JSON.stringify([approvals, result])).not.toContain(key)
  expect(result).toMatchObject({ source: "Tavily", untrusted: true })
  expect(result.results).toHaveLength(2)
  expect(result.results[0].title.length).toBeLessThanOrEqual(300)
  expect(result.results[0].snippet.length).toBeLessThanOrEqual(1200)
  expect(result.results[0].url).toBe("https://example.org/a")
  expect(result.results[1].published_at).toBe("2025-01-01")
  tools.dispose()
})

test("Tavily malformed payloads, redirections and connection errors stay local to the tool", async () => {
  const key = "fixture-offline"
  for (const invalid of [" ", "a\nb"]) expect(() => tavily(invalid)).toThrow("Invalid Tavily key")
  for (const payload of ["", "{", "{}", JSON.stringify({ results: [{ title: key }] })]) {
    const provider = tavily(key, async () => page(payload))
    await expect(provider.search({ query: "test" }, signal)).rejects.toThrow(/^Invalid Tavily response$/)
  }
  const redirect = tavily(key, async () => ({ ...page(key), status: 302, location: "https://example.org" }))
  await expect(redirect.search({ query: "test" }, signal)).rejects.toThrow(/^Tavily HTTP 302$/)
  const failed = tavily(key, async () => { throw Error(key) })
  await expect(failed.search({ query: "test" }, signal)).rejects.toThrow(/^Tavily connection failed$/)
})
