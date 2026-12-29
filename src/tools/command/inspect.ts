import { basename } from "node:path"
import { syntaxParser } from "../parser"

function literal(text?:string) {
  if (!text || /[$\x60\\*?\n]/.test(text)) return
  return /^(?:'[^']*'|"[^"]*")$/.test(text) ? text.slice(1,-1) : !/['"]/.test(text) ? text : undefined
}

function history(args:(string|undefined)[]) {
  for (let i=0;i<args.length;i++) {
    const arg=args[i]
    if (!arg) return false
    if (["-C","-c","--git-dir","--work-tree","--namespace","--config-env"].includes(arg)) {i++;continue}
    if (arg.startsWith("-")) continue
    if (arg==="diff") {
      for (const revision of args.slice(i+1)) {
        if (revision==="--") break
        if (revision && /^(?:HEAD[~^]|[a-f\d]{7,40}$|\w+\.{2,3}\w+)/i.test(revision)) return true
      }
    }
    return /^(?:log|shortlog|reflog|show|blame|annotate|whatchanged|rev-list|format-patch)$/.test(arg)
  }
  return false
}

const writers=new Set(["tee","touch","cp","mv","rm","mkdir","ln"])
const readers=new Set(["cd","ls","cat","head","tail","find","stat","wc","nl","less","more","du","tree","file","cp","mv","ln"])
const device=/^\/dev\/(?:null|stdout|stderr)$/

// 只看实际调用和重定向，避免把字符串、注释、here-doc 中的示例当成命令。
// 这些结果用于提示和拦截常见误操作，不能替代操作系统的访问控制。
export async function inspectShell(command:string) {
  const parser=await syntaxParser("bash")
  const tree=parser.parse(command)
  const writes:string[]=[]
  const accesses:string[]=[]
  let gitHistory=false, readsExecutable=false, changedDir=false
  function access(path:string|undefined) {
    if (!path || path.startsWith("-") || device.test(path)) return
    if (!changedDir || path.startsWith("/") || path.startsWith("~/")) accesses.push(path)
  }
  try {
    for (const node of tree?.rootNode.descendantsOfType(["file_redirect","command"]) ?? []) {
      if (!node) continue
      if (node.type==="file_redirect") {
        const target=literal(node.childForFieldName("destination")?.text)
        if (!target || device.test(target)) continue
        access(target)
        if (node.children.some(c=>c?.type===">" || c?.type===">>")) writes.push(target)
        continue
      }
      const raw=node.childrenForFieldName("argument").map(n=>n?.text)
      const args=raw.map(literal)
      let name=basename(literal(node.childForFieldName("name")?.text)??"")
      if (name==="env" || name==="command") {
        if (name==="command" && (args[0]==="-v" || args[0]==="-V")) continue
        const at=args.findIndex(a=>!a || !/^(?:\w+=|-)/.test(a))
        if (at<0) continue
        name=basename(args[at]??"")
        args.splice(0,at+1)
      }
      if (name==="git" && history(args)) gitHistory=true
      if (readers.has(name)) {
        for (const arg of args) access(arg)
        if (raw.some(a=>a && /^"?\$\((?:which|command\s+-v)\s+[\w.-]+\)"?$/.test(a))) readsExecutable=true
        if (name==="cd" && args[0]!==".") changedDir=true
      }
      if (writers.has(name)) {
        const targets=name==="cp" || name==="ln" ? args.slice(-1) : args
        for (const target of targets) {
          if (!target || target.startsWith("-") || device.test(target)) continue
          writes.push(target)
          access(target)
        }
      }
    }
    return {writes,accesses,gitHistory,readsExecutable}
  } finally {tree?.delete()}
}
