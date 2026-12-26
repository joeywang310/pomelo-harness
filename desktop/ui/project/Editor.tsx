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
  // Monaco 的变更通知和快捷键可能在同一次 React 提交之前连续到达。
  // 操作读取同步快照，界面渲染相同的快照，避免刚粘贴就保存或关闭时读到旧状态。
  const current = useRef({ base: undefined as string | undefined, dirty: false, saving: false, discard: false })
  const [{ base, dirty, saving, discard }, render] = useState(current.current)
  function update(changes: Partial<typeof current.current>) {
    current.current = { ...current.current, ...changes }
    render(current.current)
  }
  const [failed, fail] = useState(false)
  const mode = useUI(s => s.view?.chat?.mode)
  const readonly = mode === "read"
  function close() {
    if (current.current.saving) return
    if (current.current.dirty && !current.current.discard) { update({discard:true}); return }
    set({editor:undefined})
  }
  async function save() {
    const {base, dirty, saving} = current.current
    if (base === undefined || !editor.current || !dirty || readonly || saving) return
    const model = editor.current.getModel()!
    const content = model.getValue(undefined, true)
    update({saving:true, discard:false})
    const result = await send({ type: "save", id: file.id, path: file.path, base, content })
    if (model.isDisposed()) return
    editor.current.focus()
    if (result !== undefined) {
      // 确认框返回到真正写盘之间，编辑器可能已经有更新的输入。
      update({base:content, dirty:model.getValue(undefined, true) !== content, saving:false})
      toast("已保存 " + file.path)
    } else update({saving:false})
  }
  useEffect(() => {
    let active = true
    send({ type:"inspect", ...file }).then(text => {
      if (!active) return
      if (text === undefined) { fail(true); return }
      update({base:text, dirty:false, saving:false, discard:false})
      if (file.kind !== "file") return
      const model = monaco.editor.createModel(text, undefined, monaco.Uri.file("/project/" + file.path))
      const instance = monaco.editor.create(node.current!, {
        model, readOnly:readonly, theme: document.documentElement.dataset.theme === "dark" ? "vs-dark" : "vs",
        automaticLayout:true, fontSize:13, fontFamily:"Menlo, monospace", lineHeight:21,
        minimap:{enabled:false}, scrollBeyondLastLine:false, padding:{top:14}, contextmenu:false
      })
      editor.current = instance
      instance.onDidChangeModelContent(() => {
        if (!current.current.dirty || current.current.discard) update({dirty:true,discard:false})
      })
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
    const preventLoss = (event: BeforeUnloadEvent) => { if (current.current.dirty) event.preventDefault() }
    window.addEventListener("beforeunload", preventLoss)
    return () => window.removeEventListener("beforeunload", preventLoss)
  }, [])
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
        <button title="关闭文件" className="icon" disabled={saving} onClick={close}><X/></button>
      </header>
      {failed && <p>无法预览文件</p>}
      {file.kind === "file" ? <div ref={node} className="monaco-box"/> : <Patch value={base ?? "读取中…"}/>}
    </div>
  </div>
}
