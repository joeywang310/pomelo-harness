// Offline integration lab. No model key or user project is used.
import { strict as assert } from "node:assert"
import { rm } from "node:fs/promises"
import { Completion } from "../src/runtime/completion"
import { schedule } from "../src/runtime/scheduler"
import { workspace } from "../src"
import { javaSettings } from "../src/tools/project/config"
import { fixture,caller,contract,implementation,fixedContract,fixedImpl } from "../tests/java/fixture"

const java=javaSettings.parse({maven:process.env.MAVEN_BIN,javaHome:process.env.JAVA_HOME,
  jdtlsHome:process.env.JDTLS_HOME,jdtlsJavaHome:process.env.JDTLS_JAVA_HOME})
if (!!java.jdtlsHome!==!!java.jdtlsJavaHome) throw Error("Set both JDTLS_HOME and JDTLS_JAVA_HOME")
const {root,save}=await fixture()
const tools=await workspace(root,{java,shell:true})
async function call(name:string,args:object) {
  return JSON.parse(await tools.get(name)!.run(args,AbortSignal.timeout(90_000)))
}
async function eventually(test:()=>Promise<boolean>) {
  const end=Date.now()+60_000
  do {
    if (await test()) return
    await Bun.sleep(750)
  } while(Date.now()<end)
  throw Error("JDT LS did not produce the expected semantic result in 60 s")
}
try {
  const info=await call("project_info",{})
  assert.ok(info.evidence.maven,"Set MAVEN_BIN to an absolute path to mvn")
  console.log("Maven · "+info.evidence.maven.source+" · JDK "+info.evidence.java?.selected?.major)
  const compile=()=>call("run_tests",{goal:"compile",module:"service"})
  const test=(method:string)=>call("run_tests",{goal:"test",module:"service",test:"InvoiceTest#"+method})
  const broken=await compile()
  assert.equal(broken.status,"failed",broken.summary)
  assert.match(broken.summary,/Invoice\.java:\[4,\d+\]/)
  console.log("PASS · 缺失接口导致编译失败并定位到调用行")
  const delivery=new Completion()
  const javaHome=info.evidence.java?.selected?.home
  const mvn=info.evidence.maven.file
  const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'"
  async function verifyBuild(args:string) {
    const cmd=(javaHome?"export JAVA_HOME="+quote(javaHome)+" && ":"")+quote(mvn)+" -o -B -pl service -am "+args
    const signal=AbortSignal.timeout(90000)
    const [result]=await schedule([{id:"build",type:"function",function:{name:"shell",
      arguments:JSON.stringify({command:cmd,background:true,verification:true,yield_ms:0})}}],tools,signal)
    delivery.observe(result)
    await delivery.waitForVerification(signal)
    await delivery.refresh(tools,signal)
    return delivery.inspect()
  }
  assert.match(await verifyBuild("-DskipTests compile 2>&1 | tail -60")??"",/verification failed/)
  const paths=[caller]
  let baseline:string|undefined
  if (java.jdtlsHome) {
    await eventually(async()=>{
      const report=await call("diagnostics",{paths})
      if (report.source!=="jdtls" || !report.evidence.some((e:any)=>e.line===4 && e.severity==="error")) return false
      baseline=report.snapshotId
      return true
    })
  }
  await save(contract,fixedContract)
  await save(implementation,fixedImpl)
  assert.equal(await verifyBuild('compile > compile.log 2>&1; echo "EXIT=$?"; tail -40 compile.log'),undefined)
  console.log("PASS · 后台 Maven 管道失败后，同目标改参数重跑成功并解除旧失败")
  assert.equal((await compile()).status,"passed")
  if (java.jdtlsHome) {
    await eventually(async()=>{
      const result=await call("code_nav",{queries:[
        {action:"definition",path:caller,line:4,column:18},
        {action:"implementation",path:caller,line:3,column:22},
        {action:"references",path:contract,line:4,column:7}
      ]})
      const [def,impl,refs]=result.evidence
      return result.status==="observed" && def.matches[0]?.path===contract &&
        impl.matches.some((r:any)=>r.path===implementation) && refs.matches.some((r:any)=>r.path===caller)
    })
    await eventually(async()=>{
      const report=await call("diagnostics",{paths,baseline})
      return report.compared && report.evidence.some((e:any)=>e.line===4 && e.change==="resolved")
    })
    console.log("PASS · JDT LS 跨模块定义、实现、引用和修复后诊断")
  }
  const success=await test("history")
  assert.equal(success.status,"passed",success.summary)
  assert.equal(success.evidence.counts.passed,1)
  for (const name of ["pending","missing"]) assert.equal((await test(name)).status,"unverified")
  await save(implementation,fixedImpl.replace("instant < 100","instant <= 100"))
  assert.equal((await call("test_results",{runId:success.runId})).status,"stale")
  const regression=await test("history")
  assert.equal(regression.status,"failed")
  assert.equal(regression.evidence.counts.failed,1)
  console.log("PASS · 模块编译、定向测试、跳过、无匹配、结果过期及边界回归")
} finally {
  tools.dispose()
  await rm(root,{recursive:true,force:true})
}
