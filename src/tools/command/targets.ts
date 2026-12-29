import { relative,resolve } from "node:path"
import { randomUUID } from "node:crypto"
import type { Observation } from "../../runtime/evidence"
import { buildConflict } from "./verification"

// 只识别有限的静态命令。解析仅用于结果归类，不展开变量、不执行或重写命令。
function parts(command:string) {
  if (/[\r\n`]|\$(?!\?)/.test(command)) return
  const token=/\s+|"(?:[^"\\]|\\.)*"|'[^']*'|&&|2>&1|[;|>]|[^\s"'<>;&|\\]+/gy
  const words:string[]=[]
  let prefix=""
  while (token.lastIndex<command.length) {
    const hit=token.exec(command)?.[0]
    if (!hit) return
    if (!hit.trim()) continue
    if (token.lastIndex<command.length && /["']/.test(command[token.lastIndex]) && !/[;&|>]$/.test(hit)) {
      if (hit!=="JAVA_HOME=") return
      prefix=hit
      continue
    }
    if (hit[0]==='"' || hit[0]==="'") {
      if (token.lastIndex<command.length && !/[\s;|&>]/.test(command[token.lastIndex])) return
      const word=hit.slice(1,-1)
      if (/[;&<>]/.test(word) || word==="|") return
      words.push(prefix+word)
      prefix=""
    } else words.push(hit)
  }
  return words
}

export function searchMiss(command:string,exit:string) {
  if (exit!=="exit 1" || /(?:--pre|--hostname-bin|--exec|--files-without-match|--quiet|--silent|\s-[a-zA-Z]*q)/.test(command)) return false
  const tokens=parts(command)
  if (!tokens) return false
  let first=true, last=""
  for (const word of tokens) {
    if (word===">" || word==="2>&1") return false
    if (word==="&&" || word===";" || word==="|") {
      if (first) return false
      first=true
    } else if (first) {
      if (!["cd","echo","ls","cat","head","tail","grep","rg"].includes(word)) return false
      last=word
      first=false
    }
  }
  return !first && (last==="grep" || last==="rg")
}

// 只识别静态的读文件、查路径。不能凭 exit 1 就把断言失败、权限错误或脚本当成未找到。
export function lookupMiss(command:string,exit:string,output:string):boolean {
  if (exit!=="exit 1" && exit!=="exit 2") return false
  const text=command.trim()
  if (exit==="exit 1" && /^(?:command -v|which) [\w.+/-]+$/.test(text) && !output.trim()) return true
  if (/[\n\r`$;|<>\\]/.test(text)) return false
  // 允许定位前确认当前目录和干净工作树，仅接受 pwd 的绝对路径和缺文件诊断。
  const probe=/^pwd\s*&&\s*(?:git status --short\s*&&\s*)?(ls(?: -[a-zA-Z]+)? [\w./@+-]+)$/.exec(text)
  if (probe) {
    const rows=output.trim().split(/\r?\n/)
    return rows.length===2 && rows[0].startsWith("/") && lookupMiss(probe[1],exit,rows[1])
  }
  const reads=text.split(/\s*&&\s*/)
  if (!reads.every(part=>/^(?:(?:ls|cat|head|tail)(?:\s+-[a-zA-Z0-9]+)*|sed\s+-n\s+(?:'\d+(?:,\d+)?p'|\d+(?:,\d+)?p))(?:\s+[\w./@+-]+)+$/.test(part))) return false
  // 不忽略混合输出，尤其是同一条命令里另外报告的错误。
  return output.trim().split(/\r?\n/).every(line=>
    /^(?:ls|cat|head|tail|sed): .+[: ] (?:No such file or directory|没有那个文件或目录)$/.test(line))
}

export interface MavenScope {
  target:string
  goal:"compile"|"test"
  tests:string[]
  exit:"direct"|"reported"|"pipe"
}

// 只忽略与验证范围无关的日志、批处理和离线仓库跟踪选项。
// 未知参数、不同 profile、任意脚本、非工作区根目录一律不自动合并。
export function mavenScope(command:string,cwd:string):MavenScope|undefined {
  const words=parts(command)
  if (!words) return
  let i=0, root="."
  if (words[i]==="cd") {
    const dir=words[++i]
    if (!dir || !/^[\w./@+ -]+$/.test(dir) || words[++i]!=="&&") return
    root=relative(cwd,resolve(cwd,dir))||"."
    if (root.startsWith("..")) return
    i++
  }
  const java=/^JAVA_HOME=[\w./@+ -]+$/
  if (words[i]==="export" && java.test(words[i+1]) && words[i+2]==="&&") i+=3
  else if (java.test(words[i])) i++
  if (!/^(?:[\w./@+ -]*\/)?mvnw?$/.test(words[i++]??"")) return
  let modules="",selector="",upstream=false,skipTests=false
  let goal:MavenScope["goal"]|undefined
  while (i<words.length && ![">","|","2>&1"].includes(words[i])) {
    const arg=words[i++]
    if (arg==="compile" || arg==="test") {
      if (goal) return
      goal=arg
    } else if (arg==="-pl" || arg==="--projects") {
      if (modules || !words[i] || !/^[\w./-]+(?:,[\w./-]+)*$/.test(words[i])) return
      modules=words[i++].split(",").sort().join(",")
    } else if (arg==="-am" || arg==="--also-make") upstream=true
    else if (/^-Dtest=[\w.]+(?:#[\w]+)?(?:,[\w.]+(?:#[\w]+)?)*$/.test(arg) && !selector)
      selector=arg.slice(7).split(",").sort().join(",")
    else if (arg==="-DskipTests" || arg==="-DskipTests=true") skipTests=true
    else if (arg==="-DskipTests=false" || arg==="-Dmaven.test.skip=false") continue
    else if (!["-B","-o","-ntp","-q","--offline","--batch-mode","-DfailIfNoTests=false","-Dsurefire.failIfNoSpecifiedTests=false"].includes(arg)
      && !/^-Daether\.enhancedLocalRepository\.trackingFilename=[\w.-]+$/.test(arg)) return
  }
  if (!goal || goal==="test" && skipTests || goal==="compile" && selector) return
  let exit:MavenScope["exit"]="direct"
  if (words[i]===">") {
    const file=words[i+1]
    if (!file || !/^[\w./+-]+$/.test(file) || words.slice(i+2,i+7).join(" ")!=="2>&1 ; echo EXIT=$? ;") return
    const read=words.slice(i+7)
    const tail=(args:string[])=>args[0]==="tail" && /^-\d+$/.test(args[1])
    if (!(tail(read) && read.length===3 && read[2]===file) &&
      !(read[0]==="grep" && read[1]==="-E" && read[2]?.includes("Tests run") && read[2].includes("BUILD") &&
        read[3]===file && read[4]==="|" && tail(read.slice(5)) && read.length===7)) return
    exit="reported"
  } else {
    if (words[i]==="2>&1") i++
    if (i<words.length) {
      if (!/^\| tail -\d+$/.test(words.slice(i).join(" "))) return
      exit="pipe"
    }
  }
  const target=[root,goal,modules||".",selector,modules && !upstream?"no-upstream":""].filter(Boolean).join(" · ")
  return {target,goal,tests:selector?selector.split(","):[],exit}
}

export type BuildResult=(status:string,output:string)=>Observation
export function buildResult(scope:MavenScope,snapshotId?:string):BuildResult {
  const {target,goal,tests,exit}=scope
  const runId=randomUUID()
  return (status,output)=>{
    const clean=output.replace(/\x1b\[[\d;]*m/g,"")
    const info={target,snapshotId,runId,shellBuild:true}
    const conflict=buildConflict("mvn",clean)
    if (status!=="exit 0" || conflict) return {...info,status:"failed",summary:"Maven 构建失败 · "+target+" · "+(conflict?.detail.slice(0,300)??status)}
    const unknown:Observation={...info,status:"unverified",summary:"Maven 未确认通过 · "+target+"，请使用 run_tests 核对"}
    if (!snapshotId || exit==="pipe" || exit==="reported" && !/^EXIT=0\r?$/m.test(clean) ||
        !/^\[INFO\]\s+BUILD SUCCESS\s*$/m.test(clean) || /Skipping compilation|Not compiling|Tests are skipped/i.test(clean)) return unknown
    if (goal==="test") {
      const rows=[...clean.matchAll(/^\[INFO\] Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)(.*)$/gm)]
      if (rows.some(m=>+m[2] || +m[3])) return {...info,status:"failed",summary:"Maven 测试失败 · "+target}
      if (!rows.some(m=>+m[1]>0 && !m[5].trim()) || rows.some(m=>+m[4]) || tests.some(test=>
        !rows.some(m=>{
          const name=/\s+-{1,2} in ([\w.$]+)\s*$/.exec(m[5])?.[1]
          return +m[1]>0 && (name?.split(".").at(-1)===test || name===test)
        }))) return unknown
    }
    return {...info,status:"passed",summary:"Maven 命令及日志通过 · "+target}
  }
}
