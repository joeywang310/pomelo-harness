import { failedTests } from "./verification"

type Problem = {name:string;detail:string}

// 只从相应测试程序的失败汇总中取反证。不能把搜索日志、打印命令或正文中的 PASS 当成验收。
function runners(command:string) {
  const result=new Set<string>()
  // 多行脚本中的文档、引号和子 shell 可能包含示例命令。未知语法只看真实退出码。
  if (/<<|\$\(|`/.test(command)) return result
  const segments=command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/gs,"_")
  for (const part of segments.split(/[\n;&|]/)) {
    const invocation=part.trimStart().replace(/^(?:(?:env|\w+=[\w./:+-]+)[ \t]+)*(?:[\w./+-]+\/)?/,"")
    if (/^go[ \t]+test(?:[ \t]|$)/.test(invocation)) result.add("go test")
    if (/^(?:python(?:3(?:\.\d+)?)?[ \t]+-m[ \t]+)?pytest(?:[ \t]|$)/.test(invocation)) result.add("pytest")
    if (/^python(?:3(?:\.\d+)?)?[ \t]+-m[ \t]+unittest(?:[ \t]|$)/.test(invocation)) result.add("unittest")
    if (/^mvnw?(?:[ \t]|$)/.test(invocation)) result.add("Maven")
    if (/^java[ \t]+(?:\S+[ \t]+)*org\.junit\.runner\.JUnitCore(?:[ \t]|$)/.test(invocation)) result.add("JUnit")
    if (/^(?:(?:node|npx)[ \t]+(?:[\w./+-]+\/)?)?_?mocha(?:[ \t]|$)/.test(invocation)) result.add("Mocha")
    if (/^(?:[\w.-]+[-_]tests?(?:\.sh)?|(?:npm|pnpm|yarn|bun)[ \t]+(?:run[ \t]+)?test)(?:[ \t]|$)/.test(invocation))
      result.add("test runner")
  }
  return result
}

// 只提醒退出码可能属于过滤器。不重写用户命令，也不把管道本身判为测试失败。
export function filteredTest(command:string) {
  if (!command.includes("|") || /<<|\$\(|\x60/.test(command)) return false
  const simple=command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/gs,"_")
  return simple.split(/;|\n|&&|\|\|/).some(part=>{
    const pipe=/\|\s*(?:head|tail|tee|grep|rg|sed|awk)(?:[ \t]|$)/.exec(part)
    return !!pipe && runners(part.slice(0,pipe.index)).size>0
  })
}

// 在裁剪首尾、保存输出和分页之前逐行观察。stdout 与 stderr 不拼接，最多保留一条短行和一项反证。
export class TestSignals {
  private readonly active:Set<string>
  private pending={stdout:"",stderr:""}
  problem?:Problem
  private empty?:Problem
  private mavenSummary?:Problem
  private mavenRan=false
  junit=false

  constructor(command:string) { this.active=runners(command) }

  private inspect(line:string) {
    if (!this.active.size && !/tests run:/i.test(line)) return
    const text=line.replace(/\x1b\[[\d;]*m/g,"").trim()
    const summary=this.active.has("Maven") && /^(?:\[INFO\]\s+)?Tests run:\s*(\d+),\s*Failures:\s*0,\s*Errors:\s*0,\s*Skipped:\s*(\d+)\b/.exec(text)
    if (summary) {
      if (+summary[1]>+summary[2]) this.mavenRan=true
      else this.mavenSummary={name:"Maven",detail:text}
    } else if (failedTests(text)) {
      this.junit=true
      if (this.active.has("Maven")) this.problem={name:"Maven",detail:text}
      else if (this.active.has("JUnit")) this.problem={name:"JUnit",detail:text}
      else if (this.active.has("test runner")) this.problem={name:"test runner",detail:text}
    } else if (this.active.has("go test") && /^(?:--- FAIL: \S|FAIL\s+\S+\s+(?:\d+(?:\.\d+)?s|\[build failed\])$)/.test(text))
      this.problem={name:"go test",detail:text}
    else if (this.active.has("pytest") && /^(?:=+\s*)?(?:\d+ [a-z]+, )*[1-9]\d* (?:failed|errors?)\b.*\bin \d+(?:\.\d+)?s(?:\s*=+)?$/.test(text))
      this.problem={name:"pytest",detail:text}
    else if (this.active.has("unittest") && /^FAILED \((?:\w+=\d+, )*(?:failures|errors|unexpected successes)=[1-9]\d*[,)]/.test(text))
      this.problem={name:"unittest",detail:text}
    else if (this.active.has("Mocha") && /^[1-9]\d* failing$/.test(text))
      this.problem={name:"Mocha",detail:text}
    else if (this.active.has("Mocha") && /^0 passing \([^)]+\)$/.test(text))
      this.empty={name:"Mocha",detail:text}
    else if (this.active.has("unittest") && /^Ran 0 tests? in \d+(?:\.\d+)?s$/.test(text))
      this.empty={name:"unittest",detail:text}
    else if (this.active.has("pytest") && /^(?:=+\s*)?no tests ran in \d+(?:\.\d+)?s(?:\s*=+)?$/.test(text))
      this.empty={name:"pytest",detail:text}
    else if ((this.active.has("JUnit") || this.active.has("test runner")) && /^OK \(0 tests\)$/.test(text))
      this.empty={name:"JUnit",detail:text}
  }

  append(stream:"stdout"|"stderr",chunk:string) {
    if (this.problem || (this.junit && !this.active.size)) return
    const lines=(this.pending[stream]+chunk).split("\n")
    this.pending[stream]=lines.pop()!.slice(0,4096)
    for (const line of lines) {
      this.inspect(line.slice(0,4096))
      if (this.problem) break
    }
  }

  finish(exitZero=true) {
    for (const tail of Object.values(this.pending)) if (tail && !this.problem) this.inspect(tail)
    // 退出 0 的空跑不能视为通过。非零时保留原始分类，例如路径不存在的 pytest 探测。
    // Maven 多模块可能先输出空模块，后续才出现实际执行的测试。
    if (exitZero && !this.problem) this.problem=this.empty ?? (this.mavenRan ? undefined : this.mavenSummary)
    return this.problem
  }
}

export interface TestRun {
  target:string
  runner?:"unittest"
  result:"failed"|"imports"|"passed"|"missing"
  pythonPath?:boolean
  additional?:string[]
}

const pytest=/^(?:python(?:3(?:\.\d+)?)? -m )?pytest(?: [\w./:=+-]+)*$/
const pytestPass=/^(?:=+ )?[1-9]\d* passed(?:, \d+ warnings?)? in \d+(?:\.\d+)?s(?: =+)?$/
const unittest=/^python(?:3(?:\.\d+)?)? -m unittest(?: [\w./:=+-]+)*$/

// 失败的 unittest 可去掉单独的目录探测和输出过滤器。复测必须直接运行，
// 每一个选择器都要有非空汇总和 OK。带跳过、换目录、换环境或混入脚本时不推断等价。
function unittestRun(simple:string,code:number,output:string):TestRun|undefined {
  const target=simple.replace(/^(?:pwd|ls) *(?:;|&&) */,"")
    .replace(/(?: +2>&1)? *\| *(?:head|tail) +-(?:n +)?\d+$/,"")
  if (unittest.test(target) && /^Ran [1-9]\d* tests? in \d+(?:\.\d+)?s\s+FAILED \((?:failures|errors)=[1-9]\d*[,)]/m.test(output))
    return {runner:"unittest",target,result:"failed"}
  if (code!==0 || /^(?:FAILED\b|OK \(|Ran 0 tests?\b)/m.test(output)) return
  const targets=simple.split("&&").map(t=>t.trim())
  if (targets.length>8 || !targets.every(t=>unittest.test(t))) return
  const summaries=output.match(/^Ran [1-9]\d* tests? in \d+(?:\.\d+)?s\s+OK\r?$/gm)
  if (summaries?.length===targets.length && output.trimEnd().endsWith("\nOK"))
    return {runner:"unittest",target:targets[0],additional:targets.slice(1),result:"passed"}
}

// 只对静态的直接复测建立关联。参数、解释器和选择器须一致，不能把别的包、管道或任意脚本当成同一个测试。
export function testRun(command:string,code:number|undefined,output:string):TestRun|undefined {
  if (code===undefined || output.includes("… [output truncated] …")) return
  const simple=command.trim()
  if (simple.includes(" -m unittest")) return unittestRun(simple,code,output)
  // A && B 整体成功才说明两条都已执行。只接受静态 pytest 串联，每个命令都须有非空成功汇总。
  if (code===0 && simple.includes("&&")) {
    const targets=simple.split("&&").map(s=>s.trim())
    if (targets.length>8 || !targets.every(t=>pytest.test(t))) return
    const summaries=output.trim().split(/\r?\n/).filter(line=>pytestPass.test(line))
    if (summaries.length===targets.length) return {result:"passed",target:targets[0],additional:targets.slice(1)}
    return
  }
  const prefix=/^(?:(?:(?:cat|head|tail|sed -n '\d+,\d+p') [\w./+-]+|pwd|ls(?: -[a-zA-Z]+)?) *&& *){1,3}/.exec(simple)
  const path=/^(?:PYTHONPATH=[\w./-]+[ \t]+|export PYTHONPATH=[\w./-]+[ \t]*[;\n][ \t]*)/.exec(simple)
  if (path && (path[0].includes("..") || path[0].includes("=/"))) return
  const target=simple.slice(prefix?.[0].length ?? path?.[0].length ?? 0)
  if (!pytest.test(target)) return
  if (code===4 && /^ERROR: file or directory not found: \S+\s*$/m.test(output) && /^no tests ran in /m.test(output))
    return {target,result:"missing"}
  if (code===2 && !/\b[1-9]\d* failed\b/.test(output)) {
    const summary=/Interrupted: ([1-9]\d*) errors? during collection/.exec(output)
    const errors=output.split(/^(?:_+\s+)?ERROR collecting /m).slice(1)
    if (summary && errors.length===Number(summary[1]) && errors.every(e=>/^ImportError while importing test module/m.test(e)))
      return {target,result:"imports"}
  }
  if (code===1 && !path && /\b[1-9]\d* failed\b/.test(output))
    return {target,result:"failed"}
  if (code===0 && !prefix && pytestPass.test(output.trimEnd().split("\n").at(-1)??""))
    return {target,result:"passed",pythonPath:!!path}
}
