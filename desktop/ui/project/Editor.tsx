import { useEffect, useRef, useState } from "react"
import { X, Save, AtSign } from "lucide-react"
import * as monaco from "monaco-editor/editor/editor.api.js"
import Worker from "monaco-editor/editor/editor.worker.js?worker"
import "monaco-editor/languages/definitions/typescript/register.js"
import "monaco-editor/languages/definitions/javascript/register.js"
import "monaco-editor/languages/definitions/java/register.js"
import "monaco-editor/languages/definitions/python/register.js"
import "monaco-editor/languages/definitions/markdown/register.js"
import "monaco-editor/languages/definitions/css/register.js"
import "monaco-editor/languages/definitions/html/register.js"
import { set, useUI, send, attach, toast } from "../store"
import { Patch } from "../chat/Markdown"

Object.assign(self, { MonacoEnvironment: { getWorker: () => new Worker() } })
type File = { id:string; path:string; kind:"file" | "diff" | "staged" }

export default function Editor({ file }: { file: File }) {
  const node = useRef<HTMLDivElement>(null)
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const [base, load] = useState<string>()
  const [dirty, change] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failed, fail] = useState(false)
  const [discard, warn] = useState(false)
  const mode = useUI(s => s.view?.chat?.mode)
  const readonly = mode === "read"
  function close() {
    if (dirty && !discard) { warn(true); return }
    set({editor:undefined})
  }
  async function save() {
    if (base === undefined || !editor.current || !dirty || readonly || saving) return
    const model = editor.current.getModel()!
    const content = model.getValue(undefined, true)
    setSaving(true)
    const result = await send({ type: "save", id: file.id, path: file.path, base, content })
    setSaving(false)
    if (model.isDisposed()) return
    editor.current.focus()
    if (result !== undefined) {
      load(content)
      // 确认框返回到真正写盘之间，编辑器可能已经有更新的输入。
      change(model.getValue(undefined, true) !== content)
      warn(false)
      toast("已保存 " + file.path)
    }
  }
  useEffect(() => {
    let active = true
    send({ type:"inspect", ...file }).then(text => {
      if (!active) return
      if (text === undefined) { fail(true); return }
      load(text)
      if (file.kind !== "file") return
      const model = monaco.editor.createModel(text, undefined, monaco.Uri.file("/project/" + file.path))
      const instance = monaco.editor.create(node.current!, {
        model, readOnly:readonly, theme: document.documentElement.dataset.theme === "dark" ? "vs-dark" : "vs",
        automaticLayout:true, fontSize:13, fontFamily:"Menlo, monospace", lineHeight:21,
        minimap:{enabled:false}, scrollBeyondLastLine:false, padding:{top:14}, contextmenu:false
      })
      editor.current = instance
      instance.onDidChangeModelContent(() => change(true))
      instance.focus()
    })
    return () => {
      active = false
      const model = editor.current?.getModel()
      editor.current?.dispose()
      model?.dispose()
    }
  }, [file,readonly])
  useEffect(() => {
    if (!dirty) return
    const preventLoss = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener("beforeunload", preventLoss)
    return () => window.removeEventListener("beforeunload", preventLoss)
  }, [dirty])
  useEffect(() => {
    function keys(e: KeyboardEvent) {
      if (e.key === "Escape") close()
      if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); save() }
    }
    addEventListener("keydown", keys)
    return () => removeEventListener("keydown", keys)
  })
  return <div className="overlay editor-backdrop">
    <div className="editor" role="dialog" aria-label="文件预览">
      <header><strong className="truncate">{dirty && "• "}{file.path}</strong><span className="spacer"/>
        {discard && <span className="danger">再次关闭将放弃编辑</span>}
        {!dirty && <button className="secondary" onClick={() => {close(); attach(file.path)}}><AtSign/>引用</button>}
        {file.kind === "file" && !readonly && <button className="primary" disabled={!dirty || saving} onClick={save}><Save/>保存</button>}
        <button title="关闭文件" className="icon" onClick={close}><X/></button>
      </header>
      {failed && <p>无法预览文件</p>}
      {file.kind === "file" ? <div ref={node} className="monaco-box"/> : <Patch value={base ?? "读取中…"}/>}
    </div>
  </div>
}
