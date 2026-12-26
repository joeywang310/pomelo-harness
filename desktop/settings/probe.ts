import { randomUUID } from "node:crypto"
import { z } from "zod"
import type { Message, Model, Tool } from "../../src/providers/model"

// 不注册项目工具。随机回执仅出现在第二次请求的工具结果里，不能靠复述提示通过。
export async function probeTools(create: (tools: Map<string, Tool>) => Model, signal: AbortSignal, stream: boolean) {
  const token = randomUUID()
  const input = z.strictObject({ value:z.string() })
  const probe:Tool = {
    description:"Return a receipt for the value pomelo.", input,
    run:async args=>{
      if (input.parse(args).value !== "pomelo") throw Error("invalid value")
      return token
    }
  }
  const model = create(new Map([["probe",probe]]))
  const conversation: Message[] = [{ role:"user", content:'Call probe exactly once with {"value":"pomelo"}. Then reply only with the exact receipt returned by the tool.' }]
  const invoke = () => model(conversation, signal, undefined, undefined, stream ? () => {} : undefined)
  const reply = await invoke()
  const calls = reply.tool_calls
  if (!calls?.length) throw Error("模型只返回文本，未调用测试工具。")
  if (calls.length !== 1 || calls[0].function.name !== "probe") throw Error("模型调用的工具名称或次数不正确。")
  let receipt:string
  try { receipt = await probe.run(JSON.parse(calls[0].function.arguments),signal) }
  catch { throw Error("模型工具参数解析失败。") }
  conversation.push(reply, {role:"tool",tool_call_id:calls[0].id,content:receipt})
  const result = await invoke().catch(e => {
    const detail = e instanceof Error && /^(模型|无法|连接|Responses )/.test(e.message) ? e.message : ""
    throw Error("模型工具结果回传失败。" + detail)
  })
  if (result.tool_calls?.length || result.content?.trim() !== token) throw Error("模型没有正确返回工具回执，未正常结束。")
}
