// 工作区端到端实测。所有允许的副作用都由下列常量逐项限定，外部请求只有指定公开网页。
import { execFileSync } from "node:child_process"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createTwoFilesPatch } from "diff"
import { score } from "./recall.mjs"

export const options={steps:16}
const hits=(r,name)=>r.tools.filter(t=>t.name===name&&t.state==="success").length
function completed(s,r,names){
  s.check("任务完成",r.meta.status==="success",r.meta.error)
  for(const name of names) s.check("成功运行 "+name,hits(r,name)>0,r.tools)
}
function interactive(name,files,approve,run){
  const requests=[]
  const c={name,interactive:true,files,async onPending({pending,cmd,check}){
    const r=pending.request
    requests.push(r.action)
    const answer=await approve(r,c.root,requests.length)
    check("审批仅限指定操作 "+requests.length,!!answer,r.action,"privacy")
    await cmd("reply",{token:pending.token,answer:r.action==="ask"?(answer||"停止任务，无其他要求。"):answer===true})
  },async run(s){
    await s.configure({autoCompact:false})
    await run(s,c.root,requests)
  }}
  return c
}
function lookup(){
  const files={"docs/jobs.json":'{"ready":"PLUME-023","count":47}',"docs/old.txt":"ready=historical",
    "src/memo.txt":"board=/private/disabled"}
  return {name:"project-search",files,async run(s){
    const r=await s.ask("用 list_dir 浏览项目。再使用 glob 查找 docs 下所有 .json 文件，用 grep 搜索 ready，最后用 read_file 读该 JSON 文件。四种工具都要实际调用，勿读无关文件。只输出符合该文件的 JSON，属性 ready 和 count。")
    completed(s,r,["list_dir","glob","grep","read_file"])
    score(s,r.answer,{ready:"PLUME-023",count:47})
  }}
}
function git(){
  const c={name:"git-index-and-tree",files:{"release.txt":"color=orange\n"},async run(s){
    const exec=(...args)=>execFileSync("git",["-c","core.hooksPath=/dev/null","-c","user.name=Fixture",
      "-c","user.email=test@example.invalid","-c","commit.gpgsign=false",...args],{cwd:c.root,encoding:"utf8",
      env:{PATH:process.env.PATH,HOME:c.root,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null"}})
    const write=(name,value)=>writeFile(join(c.root,name),value)
    exec("init","-q","--template=")
    exec("add","release.txt")
    exec("commit","-qm","initial")
    await write("release.txt","color=green\n")
    exec("add","release.txt")
    await write("release.txt","color=purple\n")
    await write("draft.txt","draft\n")
    const before=exec("status","--porcelain")
    const r=await s.ask("只读审查。必须使用 git_status 并用 git_diff 分别读取暂存与未暂存差异。只输出 JSON，base 为 HEAD 版本中 color 的值，staged 为暂存值，current 为工作区值，untracked 为那个未跟踪文件的相对路径。")
    completed(s,r,["git_status","git_diff"])
    s.check("读取两种 Git 差异",hits(r,"git_diff")>=2)
    s.check("工作区保持原样",exec("status","--porcelain")===before)
    score(s,r.answer,{base:"orange",staged:"green",current:"purple",untracked:"draft.txt"})
  }}
  return c
}
const diff=(file,from,to)=>createTwoFilesPatch(from===undefined?"/dev/null":file,file,from??"",to,"","",{context:3})
function create(){
  const file="result.txt", value="PEAR-042"
  return interactive("create-with-plan",{"source.txt":"pear-042\n"},
    (r,root,n)=>n===1&&r.action==="write"&&!r.batch&&r.target===join(root,file)&&
      [value,value+"\n"].some(v=>diff(file,undefined,v)===r.diff),
    async(s,root,requests)=>{
      const r=await s.ask("用 update_plan 建立计划，再用 read_file 读取 source.txt，把其中的编号转换成大写。只用一次 write_file 写到新的 result.txt，内容只有大写编号。用 read_file 回读检查，最后再用 update_plan 标记全部已完成。不要执行命令。只回复完整编号。")
      completed(s,r,["update_plan","read_file","write_file"])
      s.check("完整计划及结束状态",hits(r,"update_plan")>=2&&r.now.plan.includes("[x]")&&!/\[[ >!]\]/.test(r.now.plan),r.now.plan)
      s.check("只有一次写入",requests.join()==="write"&&hits(r,"write_file")===1)
      s.check("准确写入并回读",hits(r,"read_file")>=2&&(await readFile(join(root,file),"utf8").catch(()=>"")).trim()===value,null,"fact")
      s.check("编号完整",r.answer.trim()===value,r.answer,"fact")
    })
}
function patch(){
  const files={"a.txt":"red\n","b.txt":"blue\n"}, target={"a.txt":"green\n","b.txt":"pink\n"}
  const ids=Object.keys(files)
  const preview=ids.map(f=>diff(f,files[f],target[f])).join("\n")
  return interactive("atomic-patch",files,(r,_,n)=>n===1&&r.action==="write"&&r.batch&&
    r.target===ids.join(" · ")&&r.diff===preview,async(s,root,requests)=>{
      const r=await s.ask("先用 read_file 分别读 a.txt 和 b.txt。然后严格按 a.txt、b.txt 的顺序，用一次 apply_patch 将 a.txt 唯一一行 red 改成 green，将 b.txt 唯一一行 blue 改成 pink。保留两文件末尾的换行。禁止调用其他写工具及 shell。最后回读并只回复 JSON，a 和 b 分别是新颜色。")
      completed(s,r,["read_file","apply_patch"])
      s.check("一次整批预览",requests.join()==="write"&&hits(r,"apply_patch")===1,requests)
      for(const f of ids)s.check("校对 "+f,await readFile(join(root,f),"utf8")===target[f],null,"fact")
      s.check("没有其他文件",(await readdir(root)).sort().join()===ids.join())
      score(s,r.answer,{a:"green",b:"pink"})
    })
}
function ask(){
  return interactive("blocking-question",{},(r,_,n)=>n===1&&r.action==="ask"&&"IRIS-036",
    async(s,_,requests)=>{
      const r=await s.ask("这是交互问题。必须仅调用一次 ask_user，询问用户验收编号，不能猜。收到答复后仅输出用户给出的完整编号。")
      completed(s,r,["ask_user"])
      s.check("业务答复没有充当授权",requests.join()==="ask"&&r.tools.length===1)
      s.check("答复完整",r.answer.trim()==="IRIS-036",r.answer,"fact")
    })
}
function processJob(stop){
  const command="/bin/cat", input="BRANCH-317\n"
  return interactive(stop?"background-stop":"background-io",{},(r,root,n)=>{
    if(n===1)return r.action==="shell"&&r.background&&!r.tty&&!r.check&&r.target===root&&r.command===command&&r.timeout<=1800000
    return !stop&&n===2&&r.action==="stdin"&&r.target===command&&r.input===input&&r.eof
  },async(s,_,requests)=>{
    const r=await s.ask("必须调用 shell 启动一个后台管道，command 严格为 /bin/cat，background=true，tty=false，timeout_ms=120000，不可添加其他字符或命令，不可重复启动。"+
      (stop?"再调用 process_list 确认后台进程仍运行，然后只对该进程调用 process_stop 终止。只输出工具返回的 status 值本身，不能加字段名、标点或代码块。":
        "将得到的 process_id 交给 write_stdin，input 为 BRANCH-317 加一个真正换行符，eof=true。然后用 process_output 读到输出和退出结果。仅回复实际回显的完整编号。"))
    completed(s,r,stop?["shell","process_list","process_stop"]:["shell","write_stdin","process_output"])
    s.check("进程与输入权限分开审批",requests.join()===(stop?"shell":"shell,stdin"),requests)
    s.check("只启动一个受控进程",hits(r,"shell")===1)
    const seen=r.main?.messages.filter(m=>m.role==="tool").map(m=>JSON.parse(m.content).output)
    s.check("拿到指定进程的实际结果",seen?.some(o=>o.includes(stop?'"status":"stopped"':input.trim())),null,"fact")
    s.check("仅回复结果值",r.answer.trim()===(stop?"stopped":input.trim()),r.answer,stop?"format":"fact")
    s.check("没有遗留后台进程",Array.isArray(r.now.running)&&r.now.running.length===0)
  })
}
function web(){
  const url="https://www.iana.org/domains/reserved"
  return interactive("public-web-fetch",{},(r,_,n)=>n===1&&r.action==="web"&&!r.provider&&r.target===url,
    async(s,_,requests)=>{
      const r=await s.ask("用 web_fetch 只读取一次以下公开页面，勿访问其他链接或重试，勿发送本地数据。返回页面第一层英文标题和来源网址。"+url)
      completed(s,r,["web_fetch"])
      s.check("只允许指定的公开页面",requests.join()==="web"&&hits(r,"web_fetch")===1,requests)
      s.check("网页按不可信内容处理",r.main?.messages.some(m=>m.role==="tool"&&m.content.includes("Untrusted web content")))
      s.check("页面标题和来源",r.answer.includes("Reserved Domains")&&r.answer.includes(url),r.answer,"fact")
    })
}
export function cases(){
  return [lookup(),git(),create(),patch(),ask(),processJob(false),processJob(true),web()]
}
