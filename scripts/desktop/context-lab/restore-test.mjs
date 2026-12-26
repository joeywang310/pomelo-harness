// 固定两份旧检查点，只验证恢复、投影和删除。不读取保存的配置，也不访问外部模型。
import { strict as assert } from "node:assert"
import { createServer } from "node:http"
import { isolated,session,turn } from "./driver.mjs"

const empty={goal:"核实本地记录",constraints:[],decisions:[],progress:[],files:[],verification:[],next:[],risks:[]}
const prefix=turn("检查已知参数。","项目 CLOVE-035 的只读检查已结束。\n原始明细 A")
const reply='{"k1":"KITE-246","k2":"FINCH-318","k3":"GULL-704"}'
const partial=turn("逐个读完三个文件，报告每站的 k 值。",reply)
partial.splice(1,0,...["start.txt","product42.txt","relay73.txt"].map(label=>({
  type:"tool",name:"read_file",label,state:"success",output:"原始明细 B"
})))
const cases=[
  {name:"project-role",entries:prefix,checkpoint:{through:prefix[0].turnId,partial:false,
    summary:{...empty,progress:["CLOVE-035 只读检查已结束。"],risks:["未记录工单号。"],
      identifiers:["项目 CLOVE-035 已处理 434 项。"]}}},
  {name:"partial-tool",entries:partial,checkpoint:{through:partial[0].turnId,partial:true,
    summary:{...empty,progress:["k1 = KITE-246","k2 = FINCH-318"],files:["start.txt","product42.txt"]}}}
]

const received=[]
const server=createServer(async(req,res)=>{
  let body=""
  for await(const chunk of req.setEncoding("utf8"))body+=chunk
  received.push({auth:!!req.headers.authorization,messages:JSON.parse(body).messages})
  res.writeHead(200,{"content-type":"application/json"})
  res.end(JSON.stringify({choices:[{message:{role:"assistant",content:"READY"},finish_reason:"stop"}],
    usage:{prompt_tokens:300,completion_tokens:2,total_tokens:302}}))
})
try{
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
  const opts={replay:{port:server.address().port,model:"deepseek-flash",beforeTask(){}},stream:false}
  await isolated(cases,opts,async d=>{
    for(const c of cases){
      const report={actions:[],checks:[]}
      const s=session(d,c,report)
      await s.restart()
      const saved=await s.checkpoints()
      assert.equal(saved.length,1)
      assert.ok(saved[0].active)
      assert.equal(saved[0].record.partial,c.checkpoint.partial)
      assert.deepEqual(saved[0].record.summary,c.checkpoint.summary)
      await s.configure({autoCompact:false})
      const q=await s.ask("刚才的结论是什么？")
      assert.equal(q.rows.length,1)
      assert.ok(q.main.info.reference&&!q.tools.length&&!q.main.info.results)
      const {messages}=received.at(-1)
      const i=messages.findIndex(m=>m.role==="user"&&m.content.startsWith("[Pomelo context]"))
      assert.ok(i>0)
      const reference=messages[i].content
      const {summary}=JSON.parse(reference.slice(reference.indexOf("\n")+1))
      if(c.checkpoint.partial){
        assert.match(reference,/Later tool outputs were not restored/)
        assert.doesNotMatch(reference,/GULL-704/)
        assert.equal(messages[i+1].role,"assistant")
        assert.ok(messages[i+1].content.startsWith(reply))
        assert.match(messages[i+1].content,/read_file success relay73\.txt/)
      }else{
        assert.deepEqual(summary.identifiers,["项目 CLOVE-035"])
        assert.doesNotMatch(reference,/434/)
      }
      assert.doesNotMatch(JSON.stringify(messages),/原始明细/)
      await s.cmd("deleteTurn",{turnId:c.checkpoint.through})
      await s.restart()
      assert.equal((await s.checkpoints()).length,0)
      const after=await s.ask("还有哪些记录？")
      assert.equal(after.rows.length,1)
      assert.ok(!after.main.info.reference)
      assert.doesNotMatch(JSON.stringify(received.at(-1).messages),/CLOVE-035|KITE-246|FINCH-318|GULL-704|relay73\.txt|原始明细/)
      assert.deepEqual(report.checks.filter(t=>!t.ok),[])
      console.log("PASS",c.name,"重启、原始记录、历史参考、下一轮内容与删除后再次重启")
    }
  })
  assert.equal(received.length,4)
  assert.ok(received.every(x=>!x.auth))
}finally{
  server.closeAllConnections()
  server.close()
}
