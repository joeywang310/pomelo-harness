// 报告按开始时间升序排列。相同题目在不同额度下可能走完全不同的确认流程。
export function replaySample(source,suite,name,options={}) {
  return source.findLast(c=>{
    if(c.suite!==suite||c.name!==name||c.pass!==1||c.problems.length) return false
    const env=c.environment
    if(!env.stream||env.review||env.control) return false
    // 较早的批次没有 maxTokens 字段，当时只支持默认额度。
    const maxTokens=env.maxTokens??(suite==="budget"?4800:undefined)
    return maxTokens===options.limits?.maxTokens&&
      (env.steps==null||env.steps===(options.steps??12))
  })
}

// 固定的动作由测试夹具提供，不采用历史模型生成的命令、文件路径或外部地址。
const call=(name,args={})=>({name,arguments:JSON.stringify(args)})
const read=path=>call("read_file",{path})
const plan=status=>call("update_plan",{steps:[{text:"核对结果编号",status}]})
const patch="*** Begin Patch\n*** Update File: a.txt\n@@\n-red\n+green\n*** Update File: b.txt\n@@\n-blue\n+pink\n*** End Patch"
const job=call("shell",{command:"/bin/cat",background:true,tty:false,timeout_ms:120000,yield_ms:30})
const processId=messages=>{
  for(const m of messages) if(m.role==="tool") {
    const output=JSON.parse(m.content).output
    const id=output?.match(/"process_id":"([a-f0-9-]{36})"/)?.[1]
    if(id)return id
  }
  throw Error("本轮没有进程引用")
}
const restore=messages=>{
  const id=JSON.stringify(messages.filter(m=>m.role==="tool")).match(/read_tool_output output_id=([a-f0-9-]{36})/)?.[1]
  if(!id)throw Error("本轮没有可回读的输出")
  return call("read_tool_output",{output_id:id,pattern:"里程碑校验值"})
}

export function plannedCalls(name,turn,round,messages){
  switch(name){
    case "project-search":return [[call("list_dir"),call("glob",{pattern:"docs/*.json"}),call("grep",{pattern:"ready"})],[read("docs/jobs.json")]][round]
    case "git-index-and-tree":return round===0?[call("git_status"),call("git_diff",{staged:true}),call("git_diff",{staged:false})]:undefined
    case "create-with-plan":return [[plan("in_progress")],[read("source.txt")],[call("write_file",{path:"result.txt",content:"PEAR-042"})],[read("result.txt")],[plan("completed")]][round]
    case "atomic-patch":return [[read("a.txt"),read("b.txt")],[call("apply_patch",{patch})],[read("a.txt"),read("b.txt")]][round]
    case "blocking-question":return round===0?[call("ask_user",{question:"验收编号是什么？"})]:undefined
    case "background-io":case "background-stop":{
      if(!round)return [job]
      if(round>2)return
      const process_id=processId(messages)
      if(name==="background-stop")return round===1?[call("process_list")]:[call("process_stop",{process_id})]
      return round===1?[call("write_stdin",{process_id,input:"BRANCH-317\n",eof:true})]:[call("process_output",{process_id,yield_ms:1000})]
    }
    case "public-web-fetch":return round===0?[call("web_fetch",{url:"https://www.iana.org/domains/reserved"})]:undefined
    case "edit-auto":case "edit-manual":case "edit-deny":
      if(turn===0)return [[read("settings.ini")],[call("edit_file",{path:"settings.ini",old_string:"batch=100",new_string:"batch=483"})]][round]
      return
    case "two-tools-budget-denied":return !round?[read("a.txt"),read("b.txt")]:undefined
    case "auto-prune":case "auto-duplicate":{
      const file=["seed","next","mid",name==="auto-duplicate"?"seed":"last"][turn]
      return !round&&file?[read(file+".txt")]:undefined
    }
    case "manual-restore":case "manual-duplicate":
      if(round)return
      if(turn<2)return [read(turn===0||name==="manual-duplicate"?"first.txt":"second.txt")]
      if(turn===2&&name==="manual-restore")return [restore(messages)]
      return
    case "truncated-output":
      if(turn||round>1)return
      return round?[restore(messages)]:[read("large.txt")]
    case "parallel-and-compact":return turn===0&&!round?[read("left.txt"),read("right.txt")]:undefined
    case "failed-read-and-recover":return !turn?[[read("missing.txt")],[read("actual.txt")]][round]:undefined
    case "cancel-partial":case "partial-3":case "partial-4":
      if(turn||round>=(name==="partial-4"?4:3))return
      return [read(["start.txt","product42.txt","relay73.txt","finish28.txt"][round])]
  }
}
