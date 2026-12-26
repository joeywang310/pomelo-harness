import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { provider, connect } from "../../src/providers/config"
import type { Http } from "../../src/providers/model"

const keys=["POMELO_PROVIDER","DEEPSEEK_API_KEY","DEEPSEEK_MODEL","OPENAI_API_KEY","OPENAI_MODEL","OPENAI_BASE_URL"]
async function isolated(run:(home:string)=>Promise<void>){
  const previous=Object.fromEntries(keys.map(k=>[k,process.env[k]]))
  const home=await mkdtemp(join(tmpdir(),"pomelo-config-"))
  try{
    for(const k of keys)delete process.env[k]
    await run(home)
  }finally{
    for(const k of keys){
      if(previous[k]===undefined)delete process.env[k]
      else process.env[k]=previous[k]
    }
    await rm(home,{recursive:true,force:true})
  }
}
const chat=()=>Response.json({choices:[{message:{role:"assistant",content:"done"},finish_reason:"stop"}]})
test("本地供应商的优先级、网关地址、明确选项和模型选择相互隔离",()=>isolated(async()=>{
  const requests:string[][]=[]
  const http:Http=async(url,init)=>{
    requests.push([url,new Headers(init.headers).get("authorization")!,JSON.parse(String(init.body)).model])
    return chat()
  }
  Object.assign(process.env,{OPENAI_API_KEY:"gateway-test",OPENAI_MODEL:"demo",OPENAI_BASE_URL:"https://example.org/v1/",
    DEEPSEEK_API_KEY:"official-test",DEEPSEEK_MODEL:"deepseek-v4-pro"})
  const official=await provider(undefined,http)
  expect(official.choices[0]).toBe("deepseek-v4-pro")
  await official.create(official.choices[0],new Map())([],AbortSignal.timeout(1000))
  process.env.POMELO_PROVIDER="openai"
  const custom=await provider(undefined,http)
  const {model,label}=await connect(new Map(),undefined,custom)
  expect(label).toBe("OpenAI · demo")
  await model([],AbortSignal.timeout(1000))
  await expect(connect(new Map(),"wrong",custom)).rejects.toThrow("找不到")
  delete process.env.OPENAI_BASE_URL
  const defaults=await provider(undefined,http)
  await defaults.create("demo",new Map())([],AbortSignal.timeout(1000))
  expect(requests).toEqual([
    ["https://api.deepseek.com/chat/completions","Bearer official-test","deepseek-v4-pro"],
    ["https://example.org/v1/chat/completions","Bearer gateway-test","demo"],
    ["https://api.openai.com/v1/chat/completions","Bearer gateway-test","demo"]
  ])
  delete process.env.OPENAI_MODEL
  await expect(provider(undefined,http)).rejects.toThrow("OPENAI_MODEL")
  process.env.POMELO_PROVIDER="not-supported"
  await expect(provider(undefined,http)).rejects.toThrow("POMELO_PROVIDER")
  process.env.POMELO_PROVIDER="deepseek"
  process.env.DEEPSEEK_MODEL="typo"
  await expect(provider(undefined,http)).rejects.toThrow("DEEPSEEK_MODEL")
  delete process.env.DEEPSEEK_API_KEY
  await expect(provider(undefined,http)).rejects.toThrow("DEEPSEEK_API_KEY")
  await expect(provider("fixture",async()=>Response.json({data:[{id:"unknown"}]}))).rejects.toThrow("没有可用")
  expect(requests).toHaveLength(3)
}))

test("从隔离的 Claude 目录读取别名并去重，坏配置应当可诊断",()=>isolated(async home=>{
  const dir=join(home,".claude")
  const file=join(dir,"settings.json")
  await mkdir(dir)
  await writeFile(file,"{")
  // Bun 会在启动时缓存用户目录，使用具有独立 HOME 的进程读取配置。
  const probe=async()=>{
    const source=`import {provider} from "./src/providers/config"
      const requests=[]
      try{
        const source=await provider(undefined, async(url,init)=>{
          requests.push([url,new Headers(init.headers).get("authorization")==="Bearer fixture-only",JSON.parse(init.body).model])
          return Response.json({stop_reason:"end_turn",content:[{type:"text",text:"ok"}]})
        })
        const answer=await source.create("opus-1",new Map())([{role:"user",content:"test"}],AbortSignal.timeout(1000))
        console.log(JSON.stringify({choices:source.choices,answer:answer.content,requests,leak:JSON.stringify(source).includes("fixture-only")}))
      }catch(e){console.log(JSON.stringify({error:e.message}))}`
    const child=Bun.spawn([process.execPath,"-e",source],{env:{PATH:process.env.PATH,HOME:home,POMELO_PROVIDER:"claude"},stdout:"pipe",stderr:"pipe"})
    const raw=await new Response(child.stdout).text()
    expect(await child.exited).toBe(0)
    return JSON.parse(raw)
  }
  expect((await probe()).error).toContain("格式错误")
  await writeFile(file,JSON.stringify({model:"sonnet",env:{
    ANTHROPIC_BASE_URL:"https://example.org/v1",ANTHROPIC_AUTH_TOKEN:"fixture-only",
    ANTHROPIC_DEFAULT_SONNET_MODEL:"sonnet-1[1m]",ANTHROPIC_DEFAULT_OPUS_MODEL:"opus-1",
    ANTHROPIC_DEFAULT_HAIKU_MODEL:"sonnet-1",ANTHROPIC_OTHER:"ignored"
  }}))
  expect(await probe()).toEqual({choices:["sonnet-1","opus-1"],answer:"ok",leak:false,
    requests:[["https://example.org/v1/messages",true,"opus-1"]]})
}))
