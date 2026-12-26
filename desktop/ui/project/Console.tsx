import { useEffect, useRef, useState } from "react"
import { Terminal } from "@xterm/xterm"
import { FitAddon } from "@xterm/addon-fit"
import { SquareTerminal, X } from "lucide-react"
import "@xterm/xterm/css/xterm.css"
import { set, send } from "../store"

export default function Console({ id }: { id: string }) {
  const box = useRef<HTMLDivElement>(null)
  const [ended, mark] = useState(false)
  useEffect(() => {
    const area = box.current!
    const term = new Terminal({ fontFamily: "Menlo, monospace", fontSize: 12, cursorBlink:true, theme:{ background:"#202423" } })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(area)
    fit.fit()
    let live = true
    const off = window.pomelo.watch(msg => {
      if (msg.type !== "terminal" || msg.id !== id) return
      term.write(msg.data)
      if (msg.exit) mark(true)
    })
    const observer = new ResizeObserver(() => { if (area.clientWidth) fit.fit() })
    send({type:"terminal", id, action:"start", cols:term.cols, rows:term.rows}).then(result => {
      if (!live) { send({type:"terminal",id,action:"close"}); return }
      if (result === undefined) { set({term:false}); return }
      term.onData(data => send({type:"terminal",id,action:"input",data}))
      term.onResize(({cols,rows}) => send({type:"terminal",id,action:"resize",cols,rows}))
      observer.observe(area)
      term.focus()
    })
    return () => {
      live = false
      observer.disconnect()
      off()
      term.dispose()
      send({type:"terminal", id, action:"close"})
    }
  }, [id])
  return <section className="console">
    <div><SquareTerminal size={15}/>终端 {ended && " · 已退出"}<span className="spacer"/><button title="结束终端" onClick={() => set({term:false})}><X size={15}/></button></div>
    <div className="console-area" ref={box}/>
  </section>
}
