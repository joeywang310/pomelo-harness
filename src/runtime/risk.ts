import { parsePatch } from "../tools/patch/parse"
import type { Outcome } from "./scheduler"
import { wroteFiles } from "./evidence"

// 规则只给出待验证的反例，不把匹配结果当作测试通过或漏洞证据。
const checks = [
  { label:"层级与异常节点", match:/树形|分类树|层级|孙节点|子节点|[a-z]Tree\b|\btree\b|grandchild|children|hierarch/i,
    focus:"Exercise mixed depths and empty branches. Place an invalid node with valid descendants among valid siblings. Check filtering, depth inference, unknown parents and sibling order against the contract." },
  { label:"金额与数量", match:/金额|退款|计费|结算|单价|扣款|payment|refund|salary|price|amount|BigDecimal/i,
    focus:"Check zero, negative, missing and repeated items, rounding and units. Assert exact totals and unchanged callers." },
  { label:"权限与身份", match:/鉴权|授权(?:规则|逻辑|策略|检查|校验|范围)|权限|租户|permission|authoriz|authenticat|accesscontrol|tenant|[\\/_.-]auth[\\/_.-]/i,
    focus:"Check missing and denied identities, a valid authorized case and isolation across users or tenants." },
  { label:"持久化与迁移", match:/\.sql\b|(?:数据(?:库)?|表结构|字段|库表|schema)迁移|删除数据|(?:^|[\\/_.-])migrations?(?:[\\/_.-]|$)|deleteBy|drop\s+table|alter\s+table/i,
    focus:"Check empty and duplicate inputs, partial failure and retry safety using local fixtures. Never mutate real data to verify." },
  { label:"缓存与去重", match:/缓存|去重|幂等|失效|cache(?!provider\b)|dedup|idempoten|computeIfAbsent/i,
    focus:"Compare hit and miss, duplicate versus conflicting values, failed lookups and a second call with changed input. Assert isolation and ordering." },
  { label:"多输入与兼容性", match:/多个(?:字段|类型|参数|输入)|多种类型|混合输入|子类型|\b(?:multiple (?:\w+ )?(?:fields|types|parameters|inputs)|mixed inputs?|subtypes?|subclasses)\b/i,
    focus:"Compare uniform and mixed inputs, including reversed order. Check preserved branches with a non-default option against their original behavior. Keep fixes specific to the affected type." },
  { label:"异常与回退", match:/异常处理|容错|兜底|回退|fallback|catch\s*\(|throw\s+new\s+|onError\b/i,
    focus:"Verify malformed and missing input, the success path and an upstream failure. Distinguish expected fallback from errors that must propagate." }
]

function changes(result:Outcome) {
  if (!wroteFiles(result)) return []
  const args=result.args as Record<string,unknown>|null
  if (result.name==="apply_patch" && typeof args?.patch==="string") {
    // 只查看实际提交的变更块，不把同一补丁中的测试内容计为生产风险。
    try {
      const paths=result.appliedPatch && new Set(result.appliedPatch.map(t=>t.path))
      return parsePatch(args.patch).filter(c=>!paths || paths.has(c.path)).map(c=>({
        path:c.path, to:c.kind==="update" ? c.move : undefined,
        text:c.kind==="add" ? c.text : c.kind==="delete" ? "" :
          c.hunks.flatMap(h=>[...h.before,...h.after]).join("\n")
      }))
    } catch { return [] }
  }
  if ((result.name==="write_file" || result.name==="edit_file") && typeof args?.path==="string")
    return [{path:args.path,to:undefined,text:[args.old_string,args.new_string,args.content].join("\n")}]
  return []
}

function production(path:string) {
  return !/(^|\/)(__tests__|tests?|fixtures|docs?|examples?)(\/|$)|[._-](?:test|spec|tests)\.\w+$|\.(?:md|mdx|rst|txt)$/i.test(path) && !/(?:Tests?|Spec)\.\w+$/.test(path)
}

export class ChangeRisk {
  private files=new Set<string>()
  private signals=new Map<string,string>()

  // 只在成功写入业务文件后结合用户要求提示可能遗漏的边界。
  observe(results:Outcome[],prompts:string[]) {
    const previous=this.signals.size
    const edits=results.flatMap(changes)
    if (!edits.length) return
    const request=prompts.join("\n")
    for (const {path,to,text} of edits) {
      const name=[path,to].find(p=>p && production(p))
      if (!name) continue
      this.files.add(name.replace(/^\.\//,""))
      const input=[name,text,request].join("\n")
      for (const check of checks) if (check.match.test(input)) this.signals.set(check.label,check.focus)
    }
    if (this.files.size>=3) this.signals.set("多文件改动","Verify adjacent callers, contract compatibility and a failure across changed files.")
    const added=[...this.signals.values()].slice(previous)
    if (added.length) return "Before delivery, exercise relevant counterexamples with focused assertions where feasible. Disclose untested cases. "+added.join(" ")
  }

  get active() {return this.signals.size>0}
  get reasons() {return [...this.signals.keys()].join("、")}
}
