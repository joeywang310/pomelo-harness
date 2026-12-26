import { expect, test } from "bun:test"
import { logEncoder, traceRequest, type ObserveHttp } from "../../src/providers/trace"
import { chatModel } from "../../src/providers/model"

test("HTTP logs allowlist headers, remove echoed credentials and private fields, and leave model bodies intact", () => {
  const log: Parameters<ObserveHttp>[0][] = []
  const observe: ObserveHttp = e => log.push(e)
  const headers = { Authorization:"Bearer random_fixture_key", "anthropic-version":"2023-06-01" }
  const input = { model:"test", messages:[{role:"user", content:"hello"},{role:"assistant",reasoning_content:"internal"}] }
  const end = traceRequest(observe,"https://user:private@example.org/test?key=forbidden",headers,input)
  end(new Response("",{headers:{"Set-Cookie":"secret-cookie","X-Request-Id":"request-7"}}),
    {usage:{input_tokens:8,output_tokens:5},signature:"internal",ignored:"random_fixture_key",content:"hello"})
  expect(log[0]).toMatchObject({type:"request",url:"https://example.org/test"})
  expect(log[1]).toMatchObject({type:"response",ok:true,status:200,tokens:13})
  const text = JSON.stringify(log)
  for (const forbidden of ["internal","random_fixture_key","secret-cookie","private","forbidden","reasoning_content"]) {
    expect(text).not.toContain(forbidden)
  }
  expect(text).toContain("request-7")
  expect(input.messages[1].reasoning_content).toBe("internal")
})

test("text secrets and nested tool arguments are masked before clipping", () => {
  const encode = logEncoder(["hidden-key-fixture"])
  const raw = encode({
    search:"tvly-opensearch-12345678", Authorization:"auth", CONTENT:"Bearer bearer-fixture", password:"my pwd",
    api_key:"api-fixture", content:"DEEPSEEK_API_KEY=env-fixture",
    arguments:JSON.stringify({password:"two words private",user:"john"}),
    items:[{thought:true,text:"thought-fixture"},{type:"redacted_thinking",data:"redacted-fixture"}]
  })
  for (const forbidden of ["tvly-opensearch-12345678","auth","bearer-fixture","my pwd","api-fixture","env-fixture","words private","thought-fixture","redacted-fixture"]) {
    expect(raw).not.toContain(forbidden)
  }
  expect(raw).toContain("john")
  const large = JSON.parse(encode({message:"hello" + "x".repeat(512_100) + "hidden-key-fixture end"}))
  expect(large.truncated).toBe(true)
  expect(large.start).toContain("hello")
  expect(large.end).toContain("end")
  expect(large.end).not.toContain("hidden-key-fixture")
})

test("a failed response records HTTP status, omits untrusted gateway content and cannot change control flow", async () => {
  const log: unknown[] = []
  const model = chatModel("https://example.org","test","fake",new Map(),async () => new Response("gateway-secret",{status:429}))
  await expect(model([], new AbortController().signal, e=>log.push(e))).rejects.toThrow("429")
  expect(log[1]).toMatchObject({ok:false,status:429})
  expect(JSON.stringify(log)).not.toContain("gateway-secret")
  const good = chatModel("https://example.org","test","fake",new Map(),
    async () => Response.json({choices:[{finish_reason:"stop",message:{role:"assistant",content:"ok"}}]}))
  expect((await good([],new AbortController().signal,()=>{throw Error("log unavailable")})).content).toBe("ok")
})
