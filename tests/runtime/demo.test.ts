import { expect, test } from "bun:test"

// 只替换模型 HTTP。一字不改地执行两个示例入口，检查脚本自己生成的文件和独立验收。
type Message = {role:string;content:string}
type Action = {name:string;args:Record<string,unknown>}
function call(name:string,args:Record<string,unknown>): Action { return {name,args} }
async function demo(name:string,choose:(step:number,messages:Message[])=>Action[]){
  let step=0
  const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
    const {messages}=await req.json() as {messages:Message[]}
    const tools=choose(++step,messages)
    const tool_calls=tools.map(({name,args},i)=>({type:"function",id:step+"-"+i,function:{name,arguments:JSON.stringify(args)}}))
    return Response.json({choices:[tool_calls.length?
      {finish_reason:"tool_calls",message:{role:"assistant",content:null,tool_calls}}:
      {finish_reason:"stop",message:{role:"assistant",content:"verified"}}]})
  }})
  try{
    const child=Bun.spawn([process.execPath,"src/examples/"+name+".ts"],{
      env:{PATH:process.env.PATH,POMELO_PROVIDER:"openai",OPENAI_BASE_URL:server.url.href,
        OPENAI_API_KEY:"local-only",OPENAI_MODEL:"fixture",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null"},
      stdin:"ignore",stdout:"pipe",stderr:"pipe"
    })
    const [stdout,stderr,status]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited])
    expect(status,stderr.slice(-950)).toBe(0)
    return {stdout,stderr,step}
  }finally{server.stop(true)}
}

test("代码示例先复现包邮临界值失败，再验证单行修复和 Git 差异",async()=>{
  const run=call("shell",{command:"node verify.mjs"})
  const results:{ok:boolean;output:string}[]=[]
  const result=await demo("demo",(step,messages)=>{
    if(messages.at(-1)?.role==="tool")results.push(JSON.parse(messages.at(-1)!.content))
    if(step===1)return [call("read_file",{path:"src/shipping.mjs"}),run]
    if(step===2)return [call("edit_file",{path:"src/shipping.mjs",old_string:"> 50",new_string:">= 50"})]
    if(step===3)return [run]
    if(step===4)return [call("git_diff",{})]
    return []
  })
  expect(result.step).toBe(5)
  expect(results.map(r=>r.ok)).toEqual([false,true,true,true])
  expect(results[0].output).toContain("AssertionError")
  expect(results[3].output).toContain("+  return total >= 50")
  expect(result.stdout).toContain("本地独立验收通过")
})

test("文件示例从工具结果取得随机 UUID，首次写入错误后根据验收信息重做",async()=>{
  let input=""
  const result=await demo("demo-files",(step,messages)=>{
    if(step===1)return [call("read_file",{path:"input.txt"})]
    if(step===2){
      input=JSON.parse(messages.at(-1)!.content).output
      return [call("write_file",{path:"answer.txt",content:"not-an-id"})]
    }
    if(messages.at(-1)?.content.startsWith("Acceptance check failed")){
      return [call("write_file",{path:"answer.txt",content:input.toUpperCase()})]
    }
    return []
  })
  expect(input).toMatch(/^[a-f0-9-]{36}$/)
  expect(result.stdout).toContain("本地验收通过")
  expect(result.stdout).toContain("内容不正确")
})
