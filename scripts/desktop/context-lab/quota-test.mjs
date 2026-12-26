// 仅使用本机服务。用相同输入和固定推理开销，对照拒绝追加后能否复用摘要。
import { createServer } from "node:http"
import { strict as assert } from "node:assert"
import { isolated,session } from "./driver.mjs"
import { fixture,query,facts } from "./recall.mjs"

const model="deepseek-ai/DeepSeek-V4.1-Flash-1214"
const required=2000
async function run(maxTokens) {
  const {entries,f}=fixture(82,52)
  const record={name:"budget-"+maxTokens,entries}
  const observed=[]
  let asks=0
  record.onPending=async({pending,cmd})=>{
    assert.equal(pending.request.action,"budget")
    asks++
    await cmd("reply",{token:pending.token,answer:false})
  }
  const server=createServer(async(req,res)=>{
    let raw=""
    for await(const chunk of req.setEncoding("utf8"))raw+=chunk
    const body=JSON.parse(raw)
    const summary=body.messages[0].content.startsWith("Write a Pomelo context checkpoint")
    const cap=body.max_tokens
    observed.push({summary,cap,text:JSON.stringify(body.messages),auth:!!req.headers.authorization})
    const short=summary&&cap<required
    const content=short?"":summary?"<escape>"+JSON.stringify({goal:"继续项目",constraints:["禁止联网及生产发布"],
      decisions:facts(f).slice(0,3),files:[],verification:[facts(f)[3]],next:[facts(f)[4]],risks:[],progress:[]})+"</escape>":"READY"
    const input=summary?2522:2950,output=summary?Math.min(cap,required):20
    res.writeHead(200,{"content-type":"application/json"})
    res.end(JSON.stringify({choices:[{message:{role:"assistant",content},finish_reason:short?"length":"stop"}],
      usage:{prompt_tokens:input,completion_tokens:output,total_tokens:input+output,
        completion_tokens_details:{reasoning_tokens:short?output:summary?output-200:0}}}))
  })
  try {
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
    const opts={replay:{port:server.address().port,model,beforeTask(){}},stream:false,limits:{maxTokens}}
    await isolated([record],opts,async d=>{
      const report={actions:[],checks:[]}
      const s=session(d,record,report)
      await s.select()
      await s.configure({window:9300,reserve:1860,threshold:50})
      const result=await s.ask(query)
      assert.equal(result.meta.status,"error")
      assert.match(result.meta.error,/预算不足/)
      assert.equal(asks,1)
      assert.ok(!result.main)
      assert.equal(observed.length,1)
      assert.ok(observed[0].summary&&observed[0].text.includes("bench-90001"))
      assert.ok(Number.isInteger(observed[0].cap))
      const success=maxTokens===6600
      assert.equal(observed[0].cap>=required,success)
      assert.equal(result.added.length,Number(success))
      if(!success)assert.match(result.meta.warnings.join(" "),/输出上限/)
      await s.restart()
      await s.configure({autoCompact:false})
      const points=await s.checkpoints()
      assert.equal(points.length,Number(success))
      assert.ok(JSON.stringify((await s.state()).entries).includes("bench-90001"))
      const q=await s.ask(query)
      if(success){
        assert.equal(result.summary[0].info.envelope,"escape")
        assert.equal(result.summary[0].info.format,undefined)
        assert.equal(q.meta.status,"success")
        assert.equal(q.answer,"READY")
        assert.ok(q.main.info.reference&&!q.main.text.includes("bench-90001"))
        assert.ok(q.main.text.includes("继续项目")&&!q.main.text.includes("<escape>"))
        assert.equal(observed.length,2)
        assert.equal(asks,1)
      }else{
        assert.equal(q.meta.status,"error")
        assert.match(q.meta.error,/预算不足/)
        assert.equal(observed.length,1)
        assert.equal(asks,2)
      }
      assert.ok(observed.every(v=>!v.auth))
      assert.ok(report.checks.every(c=>c.ok))
      console.log("PASS",JSON.stringify({maxTokens,cap:observed[0].cap,required,checkpoints:points.length,asks,requests:observed.length,followup:q.meta.status}))
    })
  }finally{
    server.closeAllConnections()
    server.close()
  }
}
for(const limit of [4800,6600])await run(limit)

// 在包含多次输入的同一用例内，第一次出现服务限制就停止，禁止等待用例结束才检查。
async function stopOnLimit(){
  let status,calls=0
  const server=createServer((req,res)=>{
    calls++
    req.resume()
    res.writeHead(status,{"content-type":"application/json","retry-after":"6211"})
    res.end(JSON.stringify({error:{code:"free_token_daily_limit_reached",message:"PRIVATE_GATEWAY_MESSAGE"}}))
  })
  try{
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
    const codes=[401,402,403,429]
    const cases=codes.map(code=>({name:"stop-"+code,entries:fixture(code,60).entries}))
    const opts={replay:{port:server.address().port,model,beforeTask(){}},stream:true}
    await isolated(cases,opts,async d=>{
      for(const [i,c] of cases.entries()){
        status=codes[i]
        const report={actions:[],checks:[]}
        const s=session(d,c,report)
        await s.select()
        await s.configure({autoCompact:false})
        await assert.rejects(async()=>{
          await s.compact()
          await s.ask(query)
        },new RegExp("HTTP "+status+"，中止当前用例"))
        assert.equal(calls,i+1)
        assert.equal(report.actions.length,1)
        assert.equal(report.actions[0].requests[0].status,status)
        assert.equal(report.actions[0].checkpoints.length,0)
        assert.doesNotMatch(JSON.stringify(report),/PRIVATE_GATEWAY_MESSAGE/)
        if(status===429)assert.match(report.actions[0].error,/每日限额.*1 小时 44 分钟/)
      }
    })
    console.log("PASS · 单个多轮用例在 401、402、403、429 处停止，每次仅发 1 个请求，保留错误和原文")
  }finally{
    server.closeAllConnections()
    server.close()
  }
}
await stopOnLimit()
