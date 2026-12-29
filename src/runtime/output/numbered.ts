import { estimate } from "./estimate"
import type { OutputStore } from "./store"

// 只识别静态的单文件读取。仍按原文授权并执行，用本次实际返回的每一行核对内容。
type Source = {path:string;first?:number;format?:"shell"|"file"}
export function sourceRead(command:string):Source|undefined {
  const cmd=command.trim()
  const numbered=/^(?:nl -ba ([\w./][\w./-]*)\s*\|\s*sed -n '(?:\d+,\d+p;)*\d+,\d+p'|cat -n ([\w./][\w./-]*))$/.exec(cmd)
  if (numbered) return {path:numbered[1]??numbered[2],format:"shell"}
  const simple=/^(?:cat|head(?: -(?:n )?\d+)?) ([\w./][\w./-]*)$/.exec(cmd)
  if (simple) return {path:simple[1],first:1}
  const slice=/^sed -n ('?)([1-9]\d*),[1-9]\d*p\1 ([\w./][\w./-]*)$/.exec(cmd)
  if (slice && Number.isSafeInteger(Number(slice[2]))) return {path:slice[3],first:Number(slice[2])}
}

export type NumberedPage = { path:string; rows:Map<number,string> }
function row(source:Source,line:string,index:number) {
  if (source.first) return {number:source.first+index,text:line}
  const hit=(source.format==="shell" ? /^ *(\d+)\t(.*)$/ : /^(\d+) \| (.*)$/).exec(line)
  if (hit) return {number:Number(hit[1]),text:hit[2]}
}

export function numberedPage(source:Source,text:string,until=Infinity):NumberedPage {
  const rows=new Map<number,string>()
  const lines=text.split("\n")
  // 不复用没有换行符的末行，避免隐藏文件末尾换行的变化。
  for (let i=0;i<lines.length-1;i++) {
    const r=row(source,lines[i],i)
    if (r && r.number<=until) rows.set(r.number,r.text)
  }
  return {path:source.path,rows}
}

// 标记只引用仍在本轮中的完整行。变化的行和不符合格式的行原样保留。
export function reuseNumbered(text:string,source:Source,pages:NumberedPage[],store:OutputStore,owner?:string) {
  if (text.length<500 || text.length>64000 || text.includes("… [output truncated] …")) return
  const prior=new Map<number,string>()
  for (const page of pages) if (page.path===source.path)
    for (const [row,value] of page.rows) prior.set(row,value)
  if (!prior.size) return
  const result:string[]=[]
  let start=0,end=0,block:string[]=[]
  function flush() {
    if (block.length) result.push(block.join("\n").length>180 ? "[Already visible: lines "+start+"-"+end+"]" : block.join("\n"))
    block=[]
  }
  const lines=text.split("\n")
  for (const [i,line] of lines.entries()) {
    const current=i<lines.length-1 ? row(source,line,i) : undefined
    if (!current || prior.get(current.number)!==current.text) {
      flush()
      result.push(line)
      continue
    }
    if (current.number!==end+1) flush()
    if (!block.length) start=current.number
    block.push(line)
    end=current.number
  }
  flush()
  const body=result.join("\n")
  if (estimate(text)-estimate(body)<100) return
  const id=store.put(text,owner)
  return {id,body:body+"\n[Full output: read_tool_output output_id="+id+"]"}
}
