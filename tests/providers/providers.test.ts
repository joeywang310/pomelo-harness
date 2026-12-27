import { test, expect } from "bun:test"
import { customProvider, listModels } from "../../src/providers/catalog"
import { endpoint, presets } from "../../desktop/settings/providers"
import { connect, Session, workspace } from "../../src"

test("provider address normalization and preset binding", () => {
  const official = { ...presets[0], preset: true }
  expect(endpoint(official)).toBe("https://api.deepseek.com")
  expect(() => endpoint({ ...official, base: "https://other.example" })).toThrow("预设")
  const custom = { ...official, preset: false }
  expect(endpoint({ ...custom, base: "http://localhost:8765/v1/chat/completions/" })).toBe("http://localhost:8765/v1")
  for (const base of ["http://untrusted.example", "https://user:secret@api.example", "https://api.example/?key=test", "file:///tmp"]) {
    expect(() => endpoint({ ...custom, base })).toThrow()
  }
})

test("model catalogs use protocol-specific authentication and pagination", async () => {
  const observed: string[] = []
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
    const { pathname, search } = new URL(req.url)
    observed.push(pathname + search)
    if (pathname === "/gemini/v1beta/models" && req.headers.get("x-goog-api-key") === "g-test") {
      if (search) return Response.json({ models: [{ name: "models/g2" }] })
      return Response.json({ nextPageToken:"second", models: [
        { name:"models/g1", supportedGenerationMethods:["generateContent"] },
        { name:"models/embedding", supportedGenerationMethods:["embedContent"] }
      ] })
    }
    if (pathname === "/anthropic/v1/models" && req.headers.get("x-api-key") === "a-test" && req.headers.has("anthropic-version")) {
      return Response.json({ data:[{id:search ? "a2" : "a1"}], has_more:!search, last_id:"a1" })
    }
    if (pathname === "/local/models" && !req.headers.has("authorization")) return Response.json({ data:[{id:"local"}] })
    return new Response("untrusted body",{ status:401 })
  } })
  const base = server.url.href
  try {
    expect(await listModels({protocol:"gemini",base:base+"gemini/v1beta"},"g-test")).toEqual(["g1","g2"])
    expect(await listModels({protocol:"anthropic",base:base+"anthropic"},"a-test")).toEqual(["a1","a2"])
    expect(await listModels({protocol:"openai",base:base+"local"},"")).toEqual(["local"])
    await expect(listModels({protocol:"openai",base:base+"local"},"key")).rejects.toThrow("401")
    expect(observed).toContain("/anthropic/v1/models?after_id=a1")
    expect(observed).toContain("/gemini/v1beta/models?pageToken=second")
  } finally { server.stop(true) }
})

test("Gemini round trip preserves signed parts, paired IDs and sequential tool results", async () => {
  const requests: any[] = []
  const parts = [
    { thought:true, text:"hidden-gemini-part-7830" },
    { thoughtSignature:"opaque", functionCall:{ name:"read_file", id:"one", args:{path:"package.json"} } },
    { functionCall:{ name:"shell", args:{command:"disabled"} } }
  ]
  const server = Bun.serve({ port:0, hostname:"127.0.0.1", async fetch(req) {
    requests.push({path:new URL(req.url).pathname, key:req.headers.get("x-goog-api-key"), body:await req.json()})
    const content = { role:"model", parts: requests.length === 1 ? parts : [{text:"checked"}] }
    return Response.json({ candidates:[{ content, finishReason:"STOP" }] })
  } })
  try {
    const tools = await workspace(process.cwd())
    const source = customProvider({ name:"g", base:server.url.href+"v1beta", models:["example"], key:"test", protocol:"gemini" })
    const { model } = await connect(tools,"example",source)
    const events: unknown[] = []
    const log: unknown[] = []
    await new Session({ tools, model, emit:event=>events.push(event), observe:e=>log.push(e) },"system").submit("read")
    expect(log).toHaveLength(4)
    expect(JSON.stringify(log)).toContain("functionResponse")
    expect(JSON.stringify(log)).not.toContain("hidden-gemini-part-7830")
    expect(JSON.stringify(log)).not.toContain("opaque")
    expect(JSON.stringify(log)).not.toContain("thoughtSignature")
    expect(requests).toHaveLength(2)
    expect(requests[0].path).toBe("/v1beta/models/example:generateContent")
    expect(requests[0].key).toBe("test")
    expect(requests[0].body.tools[0].functionDeclarations.length).toBe(tools.size)
    const contents = requests[1].body.contents
    expect(contents[1].parts).toEqual(parts)
    expect(contents[2].parts[0].functionResponse).toMatchObject({ name:"read_file", id:"one", response:{ok:true} })
    expect(contents[2].parts[1].functionResponse).toMatchObject({ name:"shell", response:{ok:false} })
    expect(contents[2].parts[1].functionResponse.id).toBeUndefined()
    expect(events.at(-2)).toEqual({type:"done",answer:"checked"})
    expect(events.at(-1)).toMatchObject({type:"turn_ended",result:{status:"completed",steps:{main:2}}})
    expect(JSON.stringify(events)).not.toContain("hidden-gemini-part-7830")
  } finally { server.stop(true) }
})
