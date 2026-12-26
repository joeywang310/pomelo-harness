import { memo, useEffect, useState } from "react"
import ReactMarkdown from "react-markdown"
import gfm from "remark-gfm"
import { Copy } from "lucide-react"
import { toast } from "../store"

// 只加载常用语言，使用本地 JS 正则引擎，不从 CDN 加载代码或字体。
async function highlighter() {
  const { createHighlighterCore } = await import("shiki/core")
  const { createJavaScriptRegexEngine } = await import("shiki/engine/javascript")
  return createHighlighterCore({
    engine: createJavaScriptRegexEngine(), themes: [import("shiki/themes/github-dark.mjs")],
    langs: [import("shiki/langs/typescript.mjs"), import("shiki/langs/javascript.mjs"), import("shiki/langs/java.mjs"),
      import("shiki/langs/json.mjs"), import("shiki/langs/python.mjs"), import("shiki/langs/bash.mjs"), import("shiki/langs/sql.mjs")]
  })
}
let ready: ReturnType<typeof highlighter> | undefined
function Code({ code, lang }: { code: string; lang: string }) {
  const [html, update] = useState("")
  useEffect(() => {
    let active = true
    ready ??= highlighter()
    ready.then(h => {
      if (active && h.getLoadedLanguages().includes(lang)) update(h.codeToHtml(code,{lang,theme:"github-dark"}))
    }).catch(() => {}) // 不支持的语言保留纯文本。
    return () => { active = false }
  }, [code, lang])
  return <div className="highlight"><div>{lang}<button title="复制代码" onClick={() => navigator.clipboard.writeText(code).then(() => toast("已复制"))}><Copy/></button></div>
    {html ? <div dangerouslySetInnerHTML={{__html:html}}/> : <pre>{code}</pre>}</div>
}

export const Markdown = memo(function Markdown({ text }: { text:string }) {
  // 单独回复运算符时，Markdown 会把开头的 > 吃成引用标记，导致 >= 被显示为 =。
  const plain = text.trim()
  if (/^(?:[<>]=?|>{2,3}=?|<{2}=?|[!=]={1,2}|=>|\+\+|--|\*\*)$/.test(plain)) {
    return <div className="prose"><code>{plain}</code></div>
  }
  return <div className="prose"><ReactMarkdown remarkPlugins={[gfm]} components={{
    img: ({alt}) => <span>{alt}</span>,
    a: ({children, href}) => href && /^https?:\/\//i.test(href) ?
      <button className="ref" title={"复制网址 · " + href} onClick={() =>
        navigator.clipboard.writeText(href).then(() => toast("已复制网址"))}>{children}<Copy size={12}/></button> :
      <span className="ref" title={href}>{children}</span>,
    pre: ({children}) => <>{children}</>,
    code: ({children,className}) => {
      const raw = String(children)
      const lang = className?.replace("language-","")
      return lang || raw.includes("\n") ? <Code code={raw.trimEnd()} lang={lang || "text"}/> : <code>{children}</code>
    }
  }}>{text}</ReactMarkdown></div>
})

export function Patch({ value, batch }: { value: string; batch?: boolean }) {
  // 批量补丁需逐个展示文件名，尤其不能丢掉第一项删除或移动的来源路径。
  const start = !batch && /^(Index: |===|diff --git )/.test(value) ? value.indexOf("\n@@ ") : -1
  const body = batch ? value.replace(/^(?:Index: .*\n)?={10,}\n/gm, "") : start < 0 ? value : value.slice(start + 1)
  return <pre className="patch">{body.split("\n").map((line,i) =>
    <span key={i} className={/^(?:@@|--- |\+\+\+ )/.test(line) ? "hunk" : line[0] === "+" ? "add" : line[0] === "-" ? "remove" : ""}>{line || " "}</span>)}</pre>
}
