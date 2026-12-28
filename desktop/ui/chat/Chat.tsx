import { useLayoutEffect, useEffect, useRef, useState } from "react"
import * as Menu from "@radix-ui/react-dropdown-menu"
import { ArrowUp, Square, AtSign, ShieldCheck, ShieldAlert, ChevronDown, FolderSearch, Bug, GitCompare, Check,
  X, LoaderCircle, Terminal, FilePenLine, Eye, ArrowDown, Copy, CircleHelp, ChevronsUpDown, ArrowRight, ListChecks } from "lucide-react"
import type { Thread, Entry, Pending } from "../../protocol"
import { set, useUI, send, draft, nameOf, toast, modes, modeKeys } from "../store"
import { ContextNotice } from "./Checkpoints"
import { Turn } from "./Turn"
import { Context } from "./Context"
import { Activity } from "./Activity"
import { Markdown, Patch } from "./Markdown"
import mark from "../../../assets/mark.svg"

function Tool({ item }: { item: Extract<Entry, { type: "tool" }> }) {
  const names: Record<string, string> = { list_dir:"浏览目录", glob:"查找文件", grep:"搜索代码", read_file:"读取文件", write_file:"写入文件",
    project_info:"识别工程", review_context:"审查变更", run_tests:"构建与测试", test_results:"查看验证结果",
    repo_map:"代码地图", code_nav:"定位符号", diagnostics:"代码诊断",
    web_fetch:"读取网页", web_search:"搜索网页", apply_patch:"应用补丁", read_tool_output:"读取工具结果",
    process_list:"列出后台进程", process_stop:"停止进程", process_output:"读取进程输出", write_stdin:"发送进程输入",
    edit_file:"编辑文件", shell:"执行命令", git_diff:"查看差异", git_status:"检查工作区",
    mcp_connect:"连接 MCP", mcp_list_tools:"发现 MCP 工具", mcp_call:"调用 MCP", load_skill:"加载技能",
    update_plan:"更新计划", ask_user:"询问", acceptance:"任务验收" }
  // 读取报告成功和验证通过是不同状态。以运行时的结构化观察展示，不解析工具正文里的成功字样。
  const fact=item.observation
  const tag=fact && {passed:"通过",failed:"失败",unverified:"未验证",stale:"已过期",partial:"部分结果",denied:"未授权",observed:""}[fact.status]
  const partial=fact && ["partial","unverified","stale"].includes(fact.status)
  const state=fact?.status==="failed"?"error":item.state
  const caption=[item.label,fact?.summary].filter(Boolean).join(" · ")
  return <details className={"tool " + state + (partial?" inconclusive":"")}>
    <summary>{state === "active" ? <LoaderCircle className="spin"/> : partial ? <CircleHelp/> : state === "success" ? <Check/> : <X/>}
      <span>{names[item.name] || item.name}{item.skipped ? " · 已跳过" : tag ? " · "+tag : ""}</span>
      <code className="truncate" title={caption}>{caption}</code><ChevronDown className="chevron"/>
    </summary>
    {fact && <div className="tool-fact">{fact.summary}{fact.runId && <small>运行编号 {fact.runId}</small>}</div>}
    {item.diff && <Patch value={item.diff} batch={item.name === "apply_patch"}/>}
    <pre>{item.output || (item.state === "active" ? "等待执行结果" : "无输出")}</pre>
  </details>
}

type ToolEntry = Extract<Entry,{type:"tool"}>
function ToolHistory({tools,elapsed}:{tools:ToolEntry[];elapsed?:number}) {
  const [expanded,setExpanded]=useState(false)
  const seconds=Math.floor((elapsed??0)/1000)
  const duration=seconds===0 ? "不到 1 秒" : seconds<60 ? seconds+" 秒" : Math.floor(seconds/60)+" 分 "+seconds%60+" 秒"
  const problems=tools.filter(t=>t.state==="error" || ["failed","stale","unverified","denied"].includes(t.observation?.status??"")).length
  return <details className="tool-history" onToggle={e=>setExpanded(e.currentTarget.open)}>
    <summary>{elapsed!=null && "用时 "+duration+" · "}{tools.length} 次工具调用{problems>0 && " · "+problems+" 次异常"}<ChevronDown/></summary>
    {expanded && tools.map((item,i)=><Tool key={i} item={item}/>)}
  </details>
}

// 只有有 turnId 的用户消息开启新任务。插话、提示、错误和交付正文始终可见。
function historyRows({entries,activeTurn,status}:Thread) {
  type Group={id:string;tools:ToolEntry[];elapsed?:number}
  const rows=new Map<number,Group>()
  let group:Group|undefined
  entries.forEach((item,index)=>{
    if (item.type==="user" && item.turnId) {
      group=status!=="idle" && item.turnId===activeTurn ? undefined :
        {id:item.turnId,tools:[],elapsed:item.checkpoint?.elapsedMs??item.elapsedMs}
    }
    if (group && item.type==="tool") {
      group.tools.push(item)
      rows.set(index,group)
    }
  })
  return rows
}

function Approval({ id, root, pending, turnId }: { id: string; root: string; pending: Pending; turnId:string }) {
  const [change, setChange] = useState<string>()
  if (change !== undefined) return <form className="approval" onSubmit={async e=>{
    e.preventDefault()
    if (change.trim()) await send({type:"steer",id,turnId,text:change,replan:true})
  }}>
    <h3>撤回当前请求并重新判断</h3>
    <input autoFocus className="field" placeholder="说明新的要求…" value={change} onChange={e=>setChange(e.target.value)}/>
    <div className="actions">
      <button type="button" className="secondary" onClick={()=>setChange(undefined)}>返回</button>
      <button className="primary" disabled={!change.trim()}>暂停重判</button>
    </div>
  </form>
  return <RequestForm id={id} root={root} pending={pending} turnId={turnId} change={()=>setChange("")}/>
}

function RequestForm({ id, root, pending, turnId, change }: { id:string; root:string; pending:Pending; turnId:string; change:()=>void }) {
  const { request, token } = pending
  const [answer, edit] = useState("")
  const [submitted, lock] = useState(false)
  async function reply(value: string | boolean) {
    if (submitted) return
    lock(true)
    if (await send({type:"reply",id,token,answer:value}) === undefined) lock(false)
  }
  const actions = { mcp_connect:"连接 MCP 服务", mcp_call:"调用 MCP 工具", stdin:"向进程发送输入", web:"联网请求", budget:"增加本次预算", write:"写入文件", shell:"执行命令", list:"浏览外部目录", search:"搜索外部目录", read:"读取外部文件" }
  if (request.action === "ask") return <form className="approval" onSubmit={e => {e.preventDefault(); reply(answer)}}>
    <h3><CircleHelp/>需要你的答复</h3><p>{request.question}</p>
    <input className="field" autoFocus placeholder="输入答复…" value={answer} onChange={e => edit(e.target.value)}/>
    <div className="actions"><button className="secondary" type="button" onClick={() => send({ type:"cancel", id, turnId })}>停止任务</button>
      <button type="button" className="secondary" onClick={change}>暂停重判</button>
      <button className="primary" disabled={submitted || !answer.trim()}>答复<ArrowRight/></button></div>
  </form>
  const local = request.target.startsWith(root + "/")
  return <div className="approval">
    <h3>{request.action === "shell" ? <Terminal/> : <FilePenLine/>}
      允许{request.action === "shell" && request.check ? "运行验收命令" : request.action === "write" && request.batch ? "应用整批补丁" : actions[request.action]}？
    </h3>
    <code className="target" title={request.target}>{local ? request.target.slice(root.length + 1) : request.target}</code>
    {request.action === "write" && <Patch value={request.diff} batch={request.batch}/>}
    {request.action === "web" && <small>{request.provider ? "将查询发送给 " + request.provider : "读取此公开网页"}，结果会发给当前模型。</small>}
    {request.action === "stdin" && <><pre>{JSON.stringify(request.input)}</pre><small>进程 {request.processId}{request.eof && " · 结束输入"}</small></>}
    {request.action === "mcp_connect" && <>
      <pre>{request.source==="cc" ? "CC Switch" : "Pomelo"} · {request.endpoint}{request.cwd && "\n"+request.cwd}</pre>
      <small>{request.transport==="stdio" ? "将启动未隔离的本机进程，参数部分隐藏，请先核对来源配置。" : "将向此服务发起网络连接。"}
      仅授权本次连接。完全权限下后续调用自动允许。</small>
    </>}
    {request.action === "mcp_call" && <><pre>{request.arguments}</pre><small>参数将发送到此服务，结果会发给模型。外部修改可能无法撤销。</small></>}
    {request.action === "budget" && <small>仅修改本次任务的额度，拒绝后结束任务。</small>}
    {request.action === "shell" && <><pre>{request.command}</pre><small>{request.background && (request.tty ? "后台伪终端 · " : "后台管道 · ")}命令未隔离，可访问工作区外的文件。超时 {request.timeout/1000} 秒。</small></>}
    {["read","list","search"].includes(request.action) && <p>结果将发送给当前模型。</p>}
    <div className="actions"><button className="text-link" onClick={() => send({type:"cancel",id,turnId})}>停止任务</button>
      {request.action !== "budget" && <button type="button" className="secondary" onClick={change}>暂停重判</button>}
      <button disabled={submitted} className="secondary" onClick={() => reply(false)}>拒绝</button>
      <button disabled={submitted} className="primary" onClick={() => reply(true)}><Check/>允许一次</button>
    </div>
  </div>
}

function Composer({ chat }: { chat: Thread }) {
  const { id, mode, status, model } = chat
  const { draft: texts, view } = useUI()
  const text = texts[id] || ""
  const input = useRef<HTMLTextAreaElement>(null)
  const [sending, lock] = useState(false)
  const [check, setCheck] = useState<string>()
  const busy = status !== "idle"
  const source = view?.providers.find(p => p.id === view.activeId && p.ready)
  const selected = source?.models.includes(model) ? model : source?.models[0]
  const shared = selected && view?.providers.some(p => p.id !== source?.id && p.ready && p.models.includes(selected))
  useEffect(() => { input.current?.focus() }, [id, chat.pending])
  const turnId = chat.activeTurn
  async function submit(intent: "default" | "replan" | "queue" = "default") {
    if (sending || !text.trim()) return
    lock(true)
    // 排队的验收命令只能随独立任务发送，不能意外替换当前任务的验收。
    if (busy && check !== undefined) intent = "queue"
    const command = text.trim()
    if (command === "/context") {
      draft(id,"")
      input.current?.closest(".composer")?.querySelector<HTMLButtonElement>(".ctx-trigger")?.click()
      lock(false)
      return
    }
    const compact = /^\/compact(?:\s|$)/.test(command)
    const accepted = busy && turnId && !compact && command !== "/prune" ?
      intent === "queue" ? await send({type:"enqueue",id,turnId,text,check:check?.trim() || undefined}) :
        await send({type:"steer",id,turnId,text,replan:intent==="replan"}) :
      compact ? await send({ type:"compact", id, focus:command.slice(8).trim() }) :
      command === "/prune" ? await send({ type: "prune", id }) :
      await send({ type: "send", id, text, check: check?.trim() || undefined })
    if (command === "/prune" && accepted) toast(accepted)
    if (accepted !== undefined) {
      setCheck(undefined)
      if (useUI.getState().draft[id] === text) draft(id,"")
    }
    lock(false)
  }
  if (chat.pending && turnId) return <Approval turnId={turnId} id={id} root={chat.root} key={chat.pending.token} pending={chat.pending}/>
  return <div className="composer">
    {busy && text.trim() && chat.compressing!=="manual" && <div className="turn-actions">
      <span>{check !== undefined ? "回车加入队列" : "回车补充当前任务"}</span>
      <button disabled={sending || check !== undefined} title="中断当前批次，按新要求继续。已完成的改动会保留" onClick={()=>submit("replan")}>暂停重判</button>
      <button disabled={sending} title="当前任务完成后独立执行" onClick={()=>submit("queue")}>加入队列</button>
    </div>}
    {check !== undefined && <label className="check-command">
      <ListChecks/>{busy ? "排队验收" : "本次验收"}
      <input autoFocus placeholder={mode === "full" ? "例如 npm test，自动执行" : "例如 npm test，执行前需确认"} maxLength={4096}
        value={check} onChange={e => setCheck(e.target.value)}/>
      <button className="icon" title="移除验收命令" onClick={() => setCheck(undefined)}><X/></button>
    </label>}
    <textarea id="prompt" ref={input} value={text} disabled={chat.compressing==="manual"} placeholder={chat.compressing==="manual" ? "正在压缩上下文…" : busy ? "补充指令，下一轮推理时生效…" : "描述任务，或粘贴文件路径…"}
      rows={2} onChange={e => draft(id,e.target.value)} onKeyDown={e => {
        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit() }
      }}/>
    <div className="controls">
      <button className="icon" title="展开文件面板，点文件旁的 @ 引用" onClick={() => { set({tab:"files"}); toast("点击文件旁的 @ 将路径添加到输入框") }}><AtSign/></button>
      {mode !== "read" && (!busy || (text.trim() && chat.compressing!=="manual")) && <button className="icon" title={busy ? "设置排队任务的验收命令" : "设置本次验收命令"} aria-pressed={check !== undefined}
        onClick={() => setCheck(check === undefined ? "" : undefined)}><ListChecks/></button>}
      <span className="divider"/>
      <Menu.Root><Menu.Trigger className="chip" title="选择模型" disabled={busy}>
        <span className="truncate" title={source?.name}>{shared && source?.name + " · "}{selected || "未配置模型"}</span>
        <ChevronDown/></Menu.Trigger>
        <Menu.Portal><Menu.Content side="top" className="menu" sideOffset={8}>
          {view?.providers.filter(p => p.ready).map(p => <Menu.Group key={p.id}>
            <Menu.Label>{p.name}</Menu.Label>
            {p.models.map(m => <Menu.Item key={m} onSelect={() => send({type:"model",id,providerId:p.id,model:m})}>
              {m}{source?.id === p.id && m === selected && <Check/>}
            </Menu.Item>)}
          </Menu.Group>)}
          <Menu.Item onSelect={() => set({modal:"settings"})}>模型设置</Menu.Item>
        </Menu.Content></Menu.Portal>
      </Menu.Root>
      <Menu.Root><Menu.Trigger className={mode === "full" ? "chip full-mode" : "chip"} title="工具权限" disabled={busy}>
        {mode === "read" ? <Eye/> : mode === "full" ? <ShieldAlert/> : <ShieldCheck/>}{modes[mode].label}<ChevronsUpDown/></Menu.Trigger>
        <Menu.Portal><Menu.Content className="menu" side="top" sideOffset={8}>
          {modeKeys.map(value => <Menu.Item key={value} onSelect={() => {
            if (value === "read") { setCheck(undefined); set({ term:false }) }
            send({type:"mode",id,mode:value})
          }}>{modes[value].label} · {modes[value].hint}{mode === value && <Check/>}</Menu.Item>)}
        </Menu.Content></Menu.Portal>
      </Menu.Root>
      <span className="spacer"/>
      <Context key={JSON.stringify([source?.id, selected])} chat={chat} model={selected ?? ""} draft={text}/>
      {busy && turnId && <button title="停止任务" className="stop" onClick={() => send({ type:"cancel",id,turnId })}><Square fill="currentColor"/></button>}
      {chat.compressing!=="manual" && (!busy || text.trim()) && <button title={busy ? check !== undefined ? "发送到队列" : "补充指令" : "发送"} className="submit" disabled={sending || !text.trim() || !selected} onClick={()=>submit()}><ArrowUp/></button>}
    </div>
  </div>
}

const shortcuts = [
  { icon:FolderSearch, name:"了解项目", prompt:"请浏览项目结构，解释主要模块和程序入口，推荐一个阅读顺序。" },
  { icon:Bug, name:"排查问题", prompt:"请查看项目说明，找到测试入口，复现一个失败用例并定位原因。修改前先给我看方案。" },
  { icon:GitCompare, name:"审查改动", prompt:"请检查当前 Git 工作区的差异，按影响程度列出潜在问题、文件位置和测试建议。" }
]
export function Chat({ chat }: { chat: Thread }) {
  const { entries, id, status, step } = chat
  const scroller = useRef<HTMLDivElement>(null)
  const [bottom, stick] = useState(true)
  const groups=historyRows(chat)
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && bottom) el.scrollTop = el.scrollHeight
  }, [entries, bottom, chat.pending, chat.streaming, chat.activeTurn])
  const lastTurn = entries.findLast(e=>e.type==="user" && e.turnId)
  const interrupted = status==="idle" && ["error","note"].includes(entries.at(-1)?.type ?? "")
  const fresh = !entries.length
  useEffect(() => {
    // 展开用量明细、切换审批和调整窗口都会改变消息区高度。只在用户仍贴着底部时跟随。
    const el = scroller.current
    if (!el || !bottom) return
    const follow = new ResizeObserver(() => { el.scrollTop = el.scrollHeight })
    follow.observe(el)
    return () => follow.disconnect()
  }, [bottom, fresh])
  return <div className={"chat" + (fresh ? " fresh" : "")}>
    {fresh ? <div className="greeting"><img src={mark}/><h1>今天想做点什么？</h1><span>{nameOf(chat.root)}</span></div> :
      <div className="messages" ref={scroller} onScroll={e => {
        const el = e.currentTarget
        stick(el.scrollHeight - el.scrollTop - el.clientHeight < 60)
      }}>
        <div className="measure">
          {entries.map((item,i) => {
            if (item.type === "tool") {
              const group=groups.get(i)
              if (!group) return <Tool key={i} item={item}/>
              return group.tools[0]===item ? <ToolHistory key={id+group.id} {...group}/> : null
            }
            if (item.type==="warning" && item.draft) {
              const draft=item.draft
              return <section key={i} className="stage-draft">
                <div className="bubble note">{item.text}</div>
                <div className="author">阶段答复 · 未验收
                  <button title="复制阶段答复" className="icon" onClick={()=>navigator.clipboard.writeText(draft).then(()=>toast("已复制"))}><Copy/></button>
                </div>
                <Markdown text={draft}/>
              </section>
            }
            if (item.type === "user" && item.turnId) return <Turn key={item.turnId} id={id}
              turnId={item.turnId} text={item.text} excluded={item.excluded} decision={item.decision}
              interrupted={interrupted && item===lastTurn} busy={status !== "idle"}/>
            if (item.type !== "assistant") return <div key={i} className={"bubble " + (item.type === "warning" ? "note" : item.type)}>{item.text}</div>
            return <article key={i}><div className="author"><img src={mark}/>Pomelo
              <button title="复制回答" className="icon" onClick={() => navigator.clipboard.writeText(item.text).then(() => toast("已复制"))}><Copy/></button></div>
              <Markdown text={item.text}/></article>
          })}
          {chat.streaming && <article><div className="author"><img src={mark}/>Pomelo</div>
            <Markdown text={chat.streaming}/></article>}
          <ContextNotice/>
          {status === "busy" && <div className="thinking"><i className="dot busy"/>{chat.compressing ? "正在压缩上下文" : chat.verifying ? "等待后台验证退出" : chat.progress ?? "正在处理"} · 第 {step || 1} 步</div>}
        </div>
      </div>}
    <div className="measure input-area">
      {!bottom && <button className="down" title="回到底部" onClick={() => stick(true)}><ArrowDown/></button>}
      <Activity chat={chat}/>
      {!!chat.queue?.length && <div className="task-queue">
        <div className="turn-actions">
          <strong>{chat.queuePaused ? "队列已暂停" : "等待执行"} · {chat.queue.length}</strong>
          {chat.queuePaused && status==="idle" && <button onClick={()=>send({type:"resumeQueue",id,first:chat.queue![0].id})}>恢复队列</button>}
        </div>
        {chat.queue.map(item=><div className="turn-actions" key={item.id}>
          <span className="truncate" title={item.text}>{item.text}</span>
          {item.check && <code className="truncate" title={item.check}>验收 · {item.check}</code>}
          <button title="移出队列" onClick={()=>send({type:"dequeue",id,item:item.id})}><X/></button>
        </div>)}
      </div>}
      <Composer chat={chat}/>
      {fresh && <div className="shortcuts">{shortcuts.map(s => <button key={s.name} onClick={() => draft(id, s.prompt)}><s.icon/>{s.name}</button>)}</div>}
    </div>
  </div>
}
