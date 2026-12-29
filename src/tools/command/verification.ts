import { existsSync, lstatSync } from "node:fs"
import { delimiter, resolve } from "node:path"
import { environment } from "./child"

// 在工具输出裁剪之前检查 JUnit / Surefire 的失败汇总。仅用于保留非零退出，
// 不把任意命令打印的成功文本当作验证通过。
export function failedTests(output:string) {
  return /^[ \t]*(?:\[ERROR\][ \t]*)?Tests run:\s*\d+,\s*Failures:\s*(?:[1-9]\d*\b|0,\s*Errors:\s*[1-9]\d*\b)/im.test(output)
}

const localRunner=/^(?:\.\/)?(?:node_modules\/\.bin\/(?:mocha|jest|vitest|ava|tap)|\.?venv\/bin\/(?:pytest|py\.test))$/

// 上游已确认这个简单命令的程序确实缺失。保留所有参数，包括带引号的过滤器。
export function runnerOnPath(command:string) {
  const text=command.trim()
  const program=text.split(/[ \t]/,1)[0]
  if (localRunner.test(program)) return text.slice(program.lastIndexOf("/")+1)
}

// 只认可项目中约定的测试程序路径。权限错误、损坏的链接、已有文件和任意脚本都不能降级。
function absentLocalRunner(program:string,cwd:string) {
  if (!localRunner.test(program)) return false
  try {
    let path=cwd
    for (const part of program.split("/")) {
      path=resolve(path,part)
      const stat=lstatSync(path,{throwIfNoEntry:false})
      if (!stat) return true
      if (!stat.isDirectory()) return false
    }
  } catch {return false}
  return false
}

// 必须有真实的 exit 127 和路径缺失证据。仅允许一个直接执行的命令。
// 单引号里的测试匹配表达式是字面量。复合命令、重定向和替换一律不能自动降级。
export function missingTestRunner(command:string, cwd:string) {
  const simple=/^([a-zA-Z0-9_./-]+)(?:[ \t]+(?:[a-zA-Z0-9_./=,:@+-]+|'[^'\r\n]*'))*$/.exec(command.trim())
  if (!simple) return false
  if (simple[1].includes("/")) return absentLocalRunner(simple[1],cwd)
  if (!/^[a-zA-Z]/.test(simple[1]) || !/(?:^|\s)(?:test|check|verify|pytest|vitest|jest|mocha|rspec)(?:\s|$)/.test(command.trim())) return false
  const path=environment().PATH
  return !!path && !path.split(delimiter).some(dir=>existsSync(resolve(cwd,dir,simple[1])))
}

// Exit 0 from the last pipeline component is not a build verdict. Use strong
// Maven markers only to veto ambiguous success, never as evidence of a pass.
export function mavenFailure(command:string,output:string) {
  if (!/(?:^|[\s/;&|"'(])mvnw?(?:["']|\s|$)/m.test(command)) return
  const clean=output.replace(/\x1b\[[\d;]*m/g,"").replace(/^[ \t]*\d+[:-](?=[ \t]*\[(?:ERROR|INFO)\])/gm,"")
  if (!/^\s*(?:\[INFO\]\s+BUILD FAILURE|\[ERROR\]\s+(?:COMPILATION ERROR|Failed to execute goal|There are test failures|.*\.java:\[\d+,\d+\]))/m.test(clean)) return
  return clean.match(/^\s*\[ERROR\][^\n]*\.java:\[\d+,\d+\][^\n]*/m)?.[0].trim() ?? clean.match(/^\s*\[(?:ERROR|INFO)\].*(?:BUILD FAILURE|COMPILATION ERROR|Failed to execute goal).*/m)?.[0].trim() ?? "Maven BUILD FAILURE"
}
// 工具链可能通过 echo 回传编译器退出码，最后的 grep 或 tail 返回 0。
function reportedExit(text:string) {
  return text.match(/^[ \t]*(?:[a-z][\w]*_)?exit(?:_code)?[ \t]*[:=][ \t]*[1-9]\d*[ \t]*\r?$/im)?.[0].trim()
}

export function buildConflict(command:string,output:string) {
  // 跳过仅打印指令、查找可执行文件或检索旧日志的片段。
  const segments=command.split(/[;&|\n]/).filter(s=>!/^\s*(?:echo|printf|grep|rg|cat|tail|head|which|ls|command\s+-v)\s/.test(s))
  const invoked=segments.join("\n")
  const maven=mavenFailure(invoked,output) ??
    (/(?:^|[\s/;&|"'(])mvnw?(?:["']|\s|$)/m.test(invoked) ? reportedExit(output) : undefined)
  if (maven) return {name:"Maven",detail:maven}
  if (!/(?:^|[\s/;&|"'(])javac(?:["']|\s|$)/m.test(invoked)) return
  const detail=output.match(/^.*\.java:\d+:\s*(?:error|错误)[:：].*$/m)?.[0] ?? reportedExit(output)
  if (detail) return {name:"javac",detail}
}

export class UnconfirmedBuild extends Error {
  constructor(readonly conflict:{name:string;detail:string},output:string) {
    super("Shell exit 0 but "+conflict.name+" reported errors. Verification NOT passed. Run the check directly.\n"+conflict.detail+"\n"+output)
  }
}
