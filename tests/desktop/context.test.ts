import { expect, test } from "bun:test"
import { analyzeContext, estimatedSize, inputSize } from "../../src/runtime/context"
import { estimate } from "../../src/runtime/output/estimate"
import { usageOf } from "../../src/runtime/budget/usage"
import { logEncoder } from "../../src/providers/trace"
import { previousTurns, restoredSize } from "../../desktop/agent/history"
import type { Message } from "../../src/providers/model"
import type { Entry } from "../../desktop/protocol"

test("context counts the actual tool messages, groups repeated reads and excludes private content",()=>{
  const messages: Message[] = [
    {role:"system",content:"system"},
    {role:"user",content:"older question"},
    {role:"assistant",content:"older answer"},
    {role:"user",content:"current question"}
  ]
  const args = JSON.stringify({path:"api-secret/test.ts"})
  for (let i=0;i<7;i++) {
    messages.push({role:"assistant",reasoning_content:"private",content:null,tool_calls:[
      {id:"again",type:"function",function:{name:"read_file",arguments:args}}
    ]},{role:"tool",tool_call_id:"again",content:JSON.stringify({ok:true,output:"hidden".repeat(i+1)})})
  }
  const c = analyzeContext(messages,3,250,logEncoder(["api-secret"]))
  expect(c.user).toBe(estimate(JSON.stringify(messages[3])))
  expect(c.system).toBe(estimate(JSON.stringify(messages[0])))
  expect(c.history).toBeGreaterThan(estimate(JSON.stringify(messages[1])))
  expect(c.replayedReasoning).toBe(7*estimate("private"))
  expect(estimatedSize(c)-estimatedSize({...c,replayedReasoning:undefined})).toBe(7*estimate("private"))
  expect(c.resultGroups).toEqual({reads:c.results,commands:0,other:0})
  expect(c.tools).toBe(250)
  expect(c.files).toEqual([{path:"[已隐藏]/test.ts",tokens:c.results}])
  expect(c.largest.map(r=>r.index)).toEqual([7,6,5,4,3])
  expect(JSON.stringify(c)).not.toMatch(/private|hidden|api-secret|question/)
  expect(inputSize(c)).toBe(estimatedSize(c))
  expect(inputSize({...c,reported:0})).toBe(0)
})

test("prompt size handles distinct cache conventions, missing output, and totals without inputs",()=>{
  expect(usageOf({usage:{prompt_tokens:120,prompt_tokens_details:{cached_tokens:40}}}).reportedInput).toBe(120)
  expect(usageOf({usage:{input_tokens:30,cache_read_input_tokens:40,cache_creation_input_tokens:50}}).reportedInput).toBe(120)
  expect(usageOf({usageMetadata:{promptTokenCount:120,cachedContentTokenCount:90}}).reportedInput).toBe(120)
  expect(usageOf({usage:{total_tokens:120}}).reportedInput).toBeUndefined()
  expect(usageOf({usage:{prompt_tokens:0}}).reportedInput).toBe(0)
})

test("restored context keeps all completed turns until a checkpoint covers them",()=>{
  const entries: Entry[] = []
  for (let n=0;n<30;n++) entries.push({type:"user",text:String(n)},{type:"assistant",text:"done"})
  const size = restoredSize(entries)
  entries.push({type:"user",text:"failed"},{type:"error",text:"cancelled"})
  expect(previousTurns(entries)).toHaveLength(30)
  expect(previousTurns(entries)[0].prompt).toBe("0\n")
  expect(restoredSize(entries)).toBe(size)
  expect(restoredSize([])).toBe(0)
})

import { identifyTurns, withoutTurn } from "../../desktop/agent/history"
import type { Thread } from "../../desktop/protocol"

test("旧记录可稳定标记，删除任意一轮包括插话、工具及回复，保留后续历史和自定义标题",()=>{
  const entries: Entry[] = [
    { type:"user",text:"第一轮" },{ type:"assistant",text:"one" },
    { type:"user",text:"题外话" },{ type:"tool",name:"read_file",state:"success",label:"private",output:"private" },
    { type:"user",text:"插话" },{ type:"warning",text:"warn" },{ type:"assistant",text:"two" },
    { type:"user",text:"第三轮" },{ type:"error",text:"error" }
  ]
  const chat = {entries,title:"第一轮",status:"idle",step:3,plan:"plan"} as Thread
  expect(identifyTurns(entries)).toBe(true)
  expect(identifyTurns(entries)).toBe(false)
  const [first,second,third] = entries.flatMap(item=>item.type==="user" && item.turnId ? [item.turnId] : [])
  expect(third).toBeTruthy()
  const kept = withoutTurn(chat,second)
  expect(kept.entries).toEqual(entries.slice(0,2).concat(entries.slice(7)))
  expect(withoutTurn(kept,first).title).toBe("第三轮")
  expect(withoutTurn({...kept,renamed:true},first).title).toBe("第一轮")
  expect(withoutTurn(kept,third).plan).toBe("")
  expect(()=>withoutTurn(kept,second)).toThrow()
  expect(()=>withoutTurn({...chat,status:"busy"},first)).toThrow()
})

test("重启重建动作、长路径排行与超长日志都不会在代理对中间切断",()=>{
  const label = "a".repeat(359 - "read_file success ".length) + "🍐tail"
  const turns=previousTurns([{type:"user",text:"Q"},
    {type:"tool",name:"read_file",state:"success",label,output:"omit"},
    {type:"assistant",text:"ok"}])
  expect(turns[0].answer).not.toContain("\\ud83c")
  expect(turns[0].answer).toContain("read_file success ")
  const path = "p".repeat(319) + "🍊test.txt"
  const c=analyzeContext([{role:"assistant",content:null,tool_calls:[{
    type:"function",id:"a",function:{name:"read_file",arguments:JSON.stringify({path})}
  }]},{ role:"tool",tool_call_id:"a",content:"file" }],0,0,logEncoder())
  expect(c.files[0].path).toBe("p".repeat(319))
  const logged=JSON.parse(logEncoder()("s".repeat(255998)+"🍊guard🍊"+"e".repeat(255998)))
  expect(logged.truncated).toBe(true)
  expect(logged.start).toBe('"'+ "s".repeat(255998))
  expect(logged.end).toBe("e".repeat(255998)+'"')
})
