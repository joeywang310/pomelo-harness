import { mkdir, writeFile, appendFile } from "node:fs/promises"
import { isolated,serviceBlocked,session } from "./driver.mjs"
import { recallCases } from "./recall.mjs"

const [suite="recall",prefix=suite,filter,pass="1"]=process.argv.slice(2)
if(!/^[a-zA-Z0-9_-]+$/.test(prefix)) throw Error("指定简单的结果名称")
const options={providerId:process.env.POMELO_CONTEXT_PROVIDER,stream:process.env.POMELO_NONSTREAM==="1"?false:undefined}
const names=["recall","flow","long","tools","boundary","quality","lifecycle","budget","work","operations","dialog","legacy"]
if(!names.includes(suite)) throw Error("未知测试组，可选 "+names.join("、"))
if(!/^[1-9][0-9]{0,3}$/.test(pass)) throw Error("轮次应为正整数")
const group=suite==="recall"?{cases:recallCases}:await import("./"+suite+".mjs")
Object.assign(options,group.options)
if(process.env.POMELO_REVIEW==="1") options.review=true
const control=process.env.POMELO_WORK_CONTROL||undefined
if(control&&(suite!=="work"||!["direct","clarify"].includes(control)))throw Error("文件任务对照只能在 work 组使用 direct 或 clarify")
const autoWindow=process.env.POMELO_QUALITY_WINDOW
if(autoWindow&&(suite!=="quality"||!["9000","13000"].includes(autoWindow)))
  throw Error("自动压缩窗口对照只能在 quality 组使用 9000 或 13000")
const selected=group.cases(Number(pass),autoWindow?Number(autoWindow):control).filter(c=>!filter||new RegExp(filter).test(c.name))
if(!selected.length) throw Error("未选中测试")
if(autoWindow&&selected.some(c=>!c.name.endsWith("-auto")))throw Error("窗口对照只适用于自动压缩用例，请筛选以 -auto 结尾的名称")
if(process.env.POMELO_TEST_BUDGET){
  if(suite!=="budget"||selected.length!==1||selected[0].name!=="reject-after-summary"||
    !["4800","6600"].includes(process.env.POMELO_TEST_BUDGET))throw Error("测试额度仅支持单独验证 reject-after-summary 时选择 4800 或 6600")
  options.limits={...options.limits,maxTokens:Number(process.env.POMELO_TEST_BUDGET)}
}
const folder="out/context-lab"
await mkdir(folder,{recursive:true})
const dest=folder+"/"+prefix+".jsonl"
await writeFile(dest,"",{flag:"wx",mode:0o600})
let issues=0
await isolated(selected.flatMap(c=>[c,...c.peers??[]]),options,async d=>{
  console.log("START",suite,selected.length,d.env)
  for(const c of selected) {
    const report={suite,name:c.name,pass:Number(pass),environment:{...d.env,control:autoWindow?"window-"+autoWindow:control},started:new Date().toISOString(),actions:[],checks:[]}
    const s=session(d,c,report)
    console.log("RUN",c.name)
    try {
      await s.select()
      await c.run(s)
    } catch(e) {
      report.failure=String(e.message).split("\n")[0].slice(0,400)
      console.error("ERROR",c.name,report.failure)
    }
    const failed=report.checks.filter(k=>!k.ok)
    const requests=report.actions.flatMap(a=>a.requests)
    const total=requests.reduce((v,r)=>v+(r.tokens?.total??0),0)
    console.log("END",c.name,requests.length,total,report.checks.length,"failed",failed.length,failed.map(i=>i.name).join(","))
    await appendFile(dest,JSON.stringify(report)+"\n")
    if(failed.length||report.failure) issues++
    if(requests.some(serviceBlocked)) throw Error("服务鉴权、余额或速率受限，停止后续请求")
  }
})
console.log("DONE",selected.length,"cases with findings",issues,dest)
if(issues) process.exitCode=1
