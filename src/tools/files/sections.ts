import { z } from "zod"
import { splitsPair } from "../../text"
import { estimate, take } from "../../runtime/output/render"

export const ranges = z.array(z.strictObject({
  start:z.int().positive(), end:z.int().positive()
})).min(1).max(12)

type Span = {start:number;end:number}
export type Coverage = {key:string; lines:Span[]; initial?:boolean}
export type SearchLine = {identity:string; row:number; text:string}
export class VisibleReads extends Map<string,Span[]> {
  readonly initial=new Set<string>()
  readonly numbered:import("../../runtime/output/numbered").NumberedPage[]=[]
  readonly matches=new Map<string,SearchLine[]>()
}

// 只有完整送达模型的行可复用。消息被替换或移出历史时，对应的覆盖范围也随之失效。
export function mergeRanges(input:Span[]) {
  const spans:Span[]=[]
  for (const {start,end} of [...input].sort((a,b)=>a.start-b.start)) {
    if (end<start) throw Error("Range end must be at least start")
    const last=spans.at(-1)
    if (last && start<=last.end+1) last.end=Math.max(end,last.end)
    else spans.push({start,end})
  }
  return spans
}

interface SectionRequest {
  offset?:number; limit?:number; column?:number; line_numbers?:boolean; ranges?:Span[]; refresh?:boolean
}

export function sections(text:string, args:SectionRequest, snapshot:string, tokens=Infinity, prior:Span[]=[], matches:SearchLine[]=[]) {
  const {offset=1,limit=500,column=1,ranges}=args
  if (ranges && (args.offset!=null || args.limit!=null || args.column!=null))
    throw Error("Use ranges alone, or offset/limit/column for a single page")
  const source=text.split("\n")
  if (source.at(-1)==="") source.pop()
  const total=source.length
  const spans=mergeRanges(ranges??[{start:offset,end:offset+Math.min(500,limit)-1}])
  const lines:Span[]=[]
  if (!total && !ranges) return {output:"",lines,spans}
  if (spans.some(s=>s.start>total) || ranges?.some(s=>s.start>total))
    throw Error("File has "+total+" lines")
  const first=source[offset-1]
  if (column>first.length+1) throw Error("Column exceeds first line length")
  if (splitsPair(first,column-1)) throw Error("Column splits a Unicode character. Use the returned column.")
  // 搜索可能与写入并发，除了文件版本还要核对每行原文。截断、去空白的行不能复用。
  const exact=matches.filter(m=>source[m.row-1]===m.text).map(m=>({start:m.row,end:m.row}))
  const covered=column===1 && !args.refresh ? mergeRanges([...prior,...exact]) : []
  const numbered=!!ranges || args.line_numbers
  let output=limit>500 ? "[limit capped at 500 lines]\n" : ""
  let room=Math.max(14,tokens-48-estimate(output))
  let count=0, index=0
  const more=(row:number)=>{
    const page="[more lines: offset="+row+" total="+total+" snapshot="+snapshot
    // offset 是第一条未返回的行。续读多区间时给出当前剩余区间，避免同时传 offset 和 ranges。
    const current=ranges && spans.find(s=>s.start<=row && row<=s.end)
    const next=current ? " next ranges only: [{\"start\":"+row+",\"end\":"+Math.min(current.end,total)+"}]"+
      (current===spans.at(-1) ? "" : " then later ranges") : ""
    const hint=estimate(page+next+"]")<=48 ? next : " resume ranges only from "+row
    return {lines,spans,output:output+page+hint+"]"}
  }
  for (const span of spans) {
    for (let row=span.start;row<=Math.min(total,span.end);row++) {
      if (count===500) return more(row)
      while (index<covered.length && covered[index].end<row) index++
      const hit=covered[index]
      if (hit && hit.start<=row) {
        const end=Math.min(hit.end,span.end,row+499-count)
        const note="[Already in this task: lines "+row+"-"+end+". Use refresh=true to repeat.]\n"
        // 短片段直接返回。引用提示不能比原文更贵。
        let cost=0
        for (let n=row;n<=end && cost<100;n++) cost+=estimate(source[n-1]+"\n")
        if (cost>=100) {
          if (estimate(note)>room) return more(row)
          output+=note
          room-=estimate(note)
          count+=end-row+1
          row=end
          continue
        }
      }
      const col=row===offset ? column : 1
      const raw=source[row-1].slice(col-1)
      const prefix=numbered ? row+" | " : ""
      const line=prefix+raw+(row<total || text.endsWith("\n") ? "\n":"")
      if (raw.length>12000 || estimate(line)>room || output.length+line.length>14500) {
        if (count) return more(row)
        const cap=splitsPair(raw,12000) ? 11999 : 12000
        const part=take(raw.slice(0,cap),room-estimate(prefix))
        return {lines,spans,output:output+prefix+part+"\n[truncated line: offset="+row+" column="+(col+part.length)+" snapshot="+snapshot+"]"}
      }
      room-=estimate(line)
      output+=line
      count++
      if (col===1) {
        const last=lines.at(-1)
        if (last && last.end+1===row) last.end=row
        else lines.push({start:row,end:row})
      }
    }
  }
  if (!ranges && offset+count<=total) return more(offset+count)
  return {output,lines,spans}
}
