import * as Dialog from "@radix-ui/react-dialog"
import { useEffect, useState } from "react"
import { Check, Copy, X, WrapText, CornerDownRight, CircleDot } from "lucide-react"
import type { LogDetail as Detail, LogItem } from "../../protocol"
import { toast } from "../store"

const labels = { task:"任务输入", http:"模型请求", tool:"工具调用", check:"验收命令", approval:"授权与提问",
  steer:"补充指令", retry:"验收反馈", result:"任务结果" }
const states = { success:"已完成", active:"执行中", error:"失败", cancelled:"已停止", interrupted:"已中断" }
const pretty = (value: unknown) => JSON.stringify(value, null, 2)
function unpack(value: unknown) {
  if (typeof value !== "string") return value
  try { return JSON.parse(value) } catch { return value }
}

// 对短 JSON 用 React 文本节点着色。超长响应直接显示纯文本，避免创建数万个 DOM 节点。
function JsonText({ text, wrap = true }: { text: string; wrap?: boolean }) {
  const parts = text.length > 64_000 ? [text] :
    text.split(/("(?:\\.|[^"\\])*"(?::)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?)/g)
  return <pre style={{whiteSpace:wrap ? "pre-wrap" : "pre"}}>{parts.map((part,i) =>
    i%2 ? <span key={i} className={part.endsWith(":") ? "json-key" : part.startsWith('"') ? "json-string" : "json-literal"}>{part}</span> : part
  )}</pre>
}

interface Message { role?: string; content?: unknown; parts?: unknown; tool_calls?: unknown; tool_call_id?: string }
interface Body {
  system?: unknown; systemInstruction?: unknown; messages?: Message[]; contents?: Message[]
  choices?: { message?: Message }[]; candidates?: { content?: Message }[]; content?: unknown
}

// 按真实协议展开这一轮看到了哪些消息。保留工具调用 ID，精确的原始字段可在相邻 JSON 标签中查看。
function Messages({ detail }: { detail: Detail }) {
  const request: Body = JSON.parse(detail.input || "{}")?.body ?? {}
  const response: Body = JSON.parse(detail.output || "{}")?.body ?? {}
  const system = request.system ?? request.systemInstruction
  const messages = request.messages ?? request.contents ?? []
  const reply = response.choices?.[0]?.message ?? response.candidates?.[0]?.content ??
    (response.content ? { role:"assistant", content:response.content } : undefined)
  function render(m: Message, i: number, opened: boolean) {
    if (!m || typeof m !== "object") return null
    const content = m.content ?? m.parts
    const role = typeof m.role === "string" ? m.role : "assistant"
    const body = role === "tool" ? unpack(content) : content
    const calls = m.tool_calls && JSON.stringify({ tool_calls:m.tool_calls },
      (key,value) => key === "arguments" ? unpack(value) : value, 2)
    return <details key={i} open={opened}>
      <summary><CornerDownRight/>{role}{typeof m.tool_call_id === "string" && <code>{m.tool_call_id}</code>}</summary>
      {body != null && (typeof body === "string" ? <pre>{body}</pre> : <JsonText text={pretty(body)}/>)}
      {typeof calls === "string" && <JsonText text={calls}/>}
    </details>
  }
  if (!Array.isArray(messages) || !messages.length) return <p>请查看请求参数，超长内容仅保留首尾。</p>
  return <div className="log-messages">
    <h4>发给模型</h4>
    {system != null && render({ role:"system", content:system },-1,false)}
    {messages.map((m,i) => render(m,i,i === messages.length-1))}
    <h4>模型返回</h4>
    {reply ? render(reply,messages.length,true) : <p>{detail.output ? "未取得完整消息，请查看响应结果。" : "等待响应…"}</p>}
  </div>
}

function Payload({ id, item }: { id: string; item: LogItem }) {
  const [detail, load] = useState<Detail>()
  const [error, fail] = useState(false)
  const [tab, select] = useState(item.kind === "http" ? "messages" :
    ["result","retry","steer"].includes(item.kind) ? "output" : "input")
  const [wrap, toggle] = useState(true)
  const [copied, mark] = useState("")
  useEffect(() => {
    let live = true
    window.pomelo.send({type:"logs",id,entry:item.id}).then(s => {
      if (live) load(JSON.parse(s))
    }).catch(() => { if (live) fail(true) })
    return () => { live = false }
  }, [id,item.id,item.state])
  const raw = tab === "input" ? detail?.input : detail?.output
  const json = raw ? pretty(JSON.parse(raw)) : ""
  return <section className="log-payload">
    <div className="log-caption"><b>{item.kind === "http" ? "HTTP" : labels[item.kind]}</b>
      <span className={"log-state " + item.state}>{states[item.state]}</span>
      {item.status && <span>HTTP {item.status}</span>}
      {item.tokens != null && <span>{item.tokens.toLocaleString()} tokens</span>}
      <span className="spacer"/><time>{new Date(item.started).toLocaleString()}</time>
      {item.duration != null && <span>{item.duration} ms</span>}
    </div>
    <div className="log-endpoint">{item.kind === "http" ? item.note : item.label}</div>
    <div className="log-actions">
      {item.kind === "http" && <button aria-pressed={tab==="messages"} onClick={() => select("messages")}>消息</button>}
      {detail?.input && <button aria-pressed={tab==="input"} onClick={() => select("input")}>
        {item.kind === "http" ? "请求参数" : "输入参数"}</button>}
      <button aria-pressed={tab==="output"} onClick={() => select("output")}>
        {item.kind === "http" ? "响应结果" : "执行结果"}</button>
      <span className="spacer"/>
      {tab !== "messages" && <>
        <button className="icon" title="自动换行" aria-pressed={wrap} onClick={() => toggle(!wrap)}><WrapText/></button>
        <button className="icon" title="复制 JSON" disabled={!json} onClick={async () => {
          try { await navigator.clipboard.writeText(json); mark(tab); setTimeout(() => mark(""),1500) }
          catch { toast("复制失败，请手动选择文本") }
        }}>{copied === tab ? <Check/> : <Copy/>}</button>
      </>}
    </div>
    <div className="log-content" key={tab}>
      {error ? "日志读取失败" : !detail ? "读取中…" : tab === "messages" ? <Messages detail={detail}/> :
        json ? <JsonText text={json} wrap={wrap}/> :
          item.state === "active" ? "等待执行结果…" : "没有返回内容"}
    </div>
  </section>
}

export function LogDetail({id, rows, item, open}: {
  id: string; rows: LogItem[]; item: LogItem; open: (id?: number) => void
}) {
  useEffect(() => {
    document.querySelector(".log-nav [aria-current=true]")?.scrollIntoView({block:"nearest"})
  }, [item.id])
  return <Dialog.Root open onOpenChange={() => open()}>
    <Dialog.Portal><Dialog.Overlay className="overlay"/>
      <Dialog.Content className="log-dialog" aria-describedby={undefined}>
        <header><Dialog.Title>执行日志</Dialog.Title><span className="truncate">{rows[0].label}</span>
          <span className="spacer"/><Dialog.Close title="关闭日志详情" className="icon"><X/></Dialog.Close>
        </header>
        <div className="log-inspector">
          <nav className="log-nav">{rows.map((r,i) => <div key={r.id}>
            {r.step !== rows[i-1]?.step && r.step > 0 && <h4>第 {r.step} 轮</h4>}
            <button aria-current={item.id===r.id} onClick={() => open(r.id)} title={r.note}>
              <CircleDot className={"log-state " + r.state}/><span className="truncate">{r.kind === "task" ? labels.task : r.label}</span>
              {r.status && <small>{r.status}</small>}
            </button>
          </div>)}</nav>
          <Payload key={item.id} id={id} item={item}/>
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
