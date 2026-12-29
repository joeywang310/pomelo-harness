import { isAbsolute, normalize } from "node:path"
import { inspectShell } from "../tools/command/inspect"
import { parsePatch } from "../tools/patch/parse"

// 只防止明确指令下的常见误操作。不能从一段自然语言推断完整权限，也不解释脚本、变量或别名。
const testPath=/(?:^|\/)(?:tests?|testing|__tests__|src\/test)(?:\/|$)|(?:^|\/)test_[^/]+\.py$|(?:_test\.go|(?:Test|Tests|Spec)\.(?:java|kt)|\.(?:test|spec)\.[cm]?[jt]sx?)$/
const protectTests=[
  /(?:不要|禁止|不允许|不能|不得)(?:再)?(?:改动|修改|改|写入|新增|添加|创建|动)(?:任何|已有|现有|原有)?的?(?:单元测试|测试(?:文件|代码|用例)?|单测)(?=$|[，。、；！\s])/,
  /\b(?:do not|don't|never) (?:edit|change|modify|add|write|touch) (?:any |the |existing )?tests?\b(?! (?:commands?|runners?|environment|settings|configuration|except))|\bno test (?:edits|changes)\b/i,
  /\b(?:only (?:edit|change|modify)|(?:edit|change|modify) only) (?:the )?(?:production|non-test)\b/i
]
const allowTests=/(?:允许|可以|请|需要|同时|顺便)(?:再|也)?(?:改动|修改|改|新增|添加|补充|补写|写)(?:相关|对应|必要|新的|已有)?(?:的)?(?:测试(?:文件|代码|用例)?|单测)|\b(?:you (?:can|may)|please|also) (?:edit|update|modify|write|add) (?:the |new |regression )?tests?\b/i
const onlyMain=/(?:只|仅)(?:允许)?(?:修改|改动|改|写入)(?:必要的)?\s*src\/main\/java(?=$|[\s/，。；,])|\bonly (?:edit|modify|change)(?: files)? (?:in |under )?src\/main\/java\b/i

// 识别明确禁止读取的对象。“不要重写历史”“不允许在外部写文件”不限制读取。
const excluded=/\b(?:without|do not (?:inspect|access|read|use|check|look at)|don't (?:inspect|access|read|use)|never (?:inspect|access|read|use))\s+(?:the )?([^.;!?\n]+)/i
const excludedZh=/(?:不要|禁止|不得|不允许|不能)(?:再)?(?:查看|访问|读取|查阅|查|使用)([^，。；\n]+)/
const gitHistory=/^(?:git\s*(?:history|历史|提交记录)|提交历史)$/i
const outsideDirs=/^(?:(?:other|external|parent) director(?:y|ies)|(?:外部|其他|上级|父)目录|outside (?:this|the) (?:workspace|checkout|project))$/i
const historyNotice="Skipped before execution. The user excluded Git history. Use the working files, git status and git diff without historical revisions."
const outsideNotice="Skipped before execution. The user limited access to the workspace. Use project files and run provided commands directly without inspecting external scripts."

function outside(path:string,locate?: (path:string)=>boolean) {
  if (/[\x00-\x1f\x7f]/.test(path)) return true
  const file=normalize(path)
  return file===".." || file.startsWith("../") || file.startsWith("~/") || isAbsolute(file) && !!locate?.(file)
}

export class TaskScope {
  private noHistory=false
  private localOnly=false
  private tests=false
  private mainOnly=false
  private alsoTests=false
  get preservesTests() { return this.tests || this.mainOnly && !this.alsoTests }

  instruct(text:string) {
    const textOnly=text.replace(/^[ \t]*[\x60~]{3}[\s\S]*?^[ \t]*[\x60~]{3}[^\n]*|^[ \t]*>.*/gm,"").replaceAll("\x60","")
    for (const request of textOnly.split(/[，。；;\n]|[.!?]\s+/)) {
      const items=(excluded.exec(request)?.[1] ?? excludedZh.exec(request)?.[1])?.split(/\s*(?:,|、|\b(?:or|and)\b|以及|或|和)\s*/i)
        .map(s=>s.trim().replace(/^(?:inspect|access|read|use|check|look at)\s+(?:the )?/i,""))
      if (items?.some(s=>gitHistory.test(s)) || /\bno git history\b/i.test(request)) this.noHistory=true
      else if (/(?:现在)?(?:可以|允许|请)(?:查看|访问|查阅|读取)\s*Git\s*历史|\byou (?:can|may) (?:now )?(?:inspect|access|use|read) git history\b/i.test(request) &&
          !/(?:不允许|不可以)/.test(request)) this.noHistory=false
      if (items?.some(s=>outsideDirs.test(s))) this.localOnly=true
      else if (/(?:可以|允许)(?:访问|查看)(?:外部|其他|上级)目录|\byou (?:can|may) (?:now )?(?:access|inspect) (?:other|external) directories\b/i.test(request) &&
          !/(?:不允许|不可以)/.test(request)) this.localOnly=false
      if (/取消(?:之前的)?(?:修改范围|文件范围)限制|\blift the file restrictions\b/i.test(request))
        this.tests=this.mainOnly=this.alsoTests=false
      if (/不再限于\s*src\/main\/java/.test(request)) this.mainOnly=false
      if (onlyMain.test(request) && !/\b(?:or|and)\b|(?:和|以及|还有|或)\s*src\//.test(request)) {
        this.mainOnly=true
        this.alsoTests=false
      }
      if (protectTests.some(re=>re.test(request))) this.tests=true
      else if (allowTests.test(request) && !/(?:不允许|不可以|不需要)/.test(request)) {
        this.tests=false
        this.alsoTests=this.mainOnly
      }
    }
  }

  async check(name:string,args:unknown,locate?:(path:string)=>boolean) {
    if ((!this.tests && !this.mainOnly && !this.noHistory && !this.localOnly) || !args || typeof args!=="object") return
    const input=args as {path?:string;patch?:string;command?:string}
    let paths:string[]
    if (this.localOnly && ["list_dir","read_file","glob","grep"].includes(name) &&
        typeof input.path==="string" && outside(input.path,locate)) return outsideNotice
    if ((name==="edit_file" || name==="write_file") && typeof input.path==="string") paths=[input.path]
    else if (name==="apply_patch" && typeof input.patch==="string") {
      try {
        paths=parsePatch(input.patch).flatMap(c=>c.kind==="update" && c.move?[c.path,c.move]:[c.path])
      } catch {return} // 补丁工具负责返回原始语法错误。
    } else if (name==="shell" && typeof input.command==="string") {
      const commands=await inspectShell(input.command).catch(()=>undefined)
      if (!commands) return
      if (this.noHistory && commands.gitHistory) return historyNotice
      if (this.localOnly && (commands.readsExecutable || commands.accesses.some(p=>outside(p,locate)))) return outsideNotice
      paths=commands.writes
    } else return
    if (this.localOnly && paths.some(p=>outside(p,locate))) return outsideNotice
    if (this.mainOnly && paths.some(path=>!/(?:^|\/)src\/main\/java(?:\/|$)/.test(path) && !(this.alsoTests && testPath.test(path))))
      return "Skipped before execution. The user limited changes to src/main/java, including temporary writes. Use existing checks or in-memory probes."
    if (this.tests && paths.some(path=>testPath.test(path)))
      return "Skipped before execution. The user excluded test file changes, including temporary tests. Use existing checks or in-memory probes."
  }
}
