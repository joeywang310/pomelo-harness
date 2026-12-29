import { extname } from "node:path"
import { estimate } from "../../runtime/output/estimate"
import { syntaxParser, type Language } from "../parser"

type Block={name:string;line:number;end:number}
export function rangesText(blocks:Block[],after:number,budget:number) {
  const items:string[]=[]
  for (const block of blocks) {
    if (block.end<after) continue
    const item=block.name+" "+block.line+"-"+block.end
    budget-=estimate(item+", ")
    if (budget<0) break
    items.push(item)
  }
  return items.join(", ")
}

const languages=new Map<string,Language>([
  [".go","go"],[".py","python"],[".js","javascript"],[".jsx","javascript"],
  [".mjs","javascript"],[".cjs","javascript"],[".ts","typescript"],[".tsx","tsx"]
])
type Outline=(file:string,text:string,after:number,budget:number)=>Promise<string>

// 只解析这次读取的文件，不扫描其他目录。Java 优先沿用项目索引的同版本结果。
export function outlineFor(file:string,java?:Outline):Outline|undefined {
  if (file.endsWith(".java")) return java
  const lang=languages.get(extname(file))
  if (!lang) return
  return async (_,text,after,budget)=>{
    if (budget<50 || Buffer.byteLength(text)>512*1024) return ""
    const parser=await syntaxParser(lang)
    const tree=parser.parse(text)
    if (!tree) return ""
    try {
      const types=lang==="go" ? ["function_declaration","method_declaration"] :
        lang==="python" ? ["function_definition"] : ["function_declaration","method_definition","variable_declarator"]
      const blocks:Block[]=[]
      for (const node of tree.rootNode.descendantsOfType(types)) {
        if (!node || node.endPosition.row+1<after) continue
        if (node.type==="variable_declarator" &&
            !["arrow_function","function_expression"].includes(node.childForFieldName("value")?.type??"")) continue
        const name=node.childForFieldName("name")?.text
        // 过滤计算属性、解构和异常长名称。输出仅作跳转线索。
        if (name && /^[\p{L}_$][\p{L}\p{N}_$]{0,119}$/u.test(name))
          blocks.push({name,line:node.startPosition.row+1,end:node.endPosition.row+1})
        if (blocks.length>=64) break
      }
      const label="\n[Function ranges below, partial. Read selected ranges: "
      const list=rangesText(blocks,after,budget-estimate(label+"]"))
      return list ? label+list+"]" : ""
    } finally {tree.delete()}
  }
}
