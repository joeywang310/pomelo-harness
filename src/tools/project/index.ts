import { readdir } from "node:fs/promises"
import { navigationTools } from "../navigation"
import { dirname } from "node:path"
import { files } from "./io"
import { mavenTools } from "./maven"
import { z } from "zod"
import type { Paths } from "../files/paths"
import type { ToolSet } from "../registry"
import { path, tool } from "../shared"
import { discover } from "./discovery"
import { reviewTool } from "./review"

export async function projectTools(tools:ToolSet,fs:Paths) {
  const entries=await readdir(fs.cwd)
  // 只在常规根标记不足时做有限深度的静态发现，避免在大仓库启动时完整建索引。
  const candidates=entries.includes("pom.xml") ? ["pom.xml"] :
    await files(fs,AbortSignal.timeout(2000),p=>/(^|\/)pom\.xml$|\.java$/.test(p),false,5).catch(()=>[])
  const roots=candidates.filter(p=>p.endsWith("pom.xml")).map(p=>dirname(p))
  tools.set("project_info",tool("Inspect project/build markers without executing scripts. For Maven returns reactor module paths, dependencies, candidate direct downstream modules, JDK and runner. Optional root is workspace-relative.",
    z.strictObject({root:path.optional()}),async ({root},signal,_,__,ctx)=>{
      const result=await discover(fs,signal,root)
      Object.assign(result.evidence,{mavenRoots:roots.slice(0,30)})
      const {modules,maven,markers}=result.evidence
      ctx?.observe({status:result.warnings.length?"partial":"observed",snapshotId:result.snapshotId,
        summary:[markers.join(", "),modules.length ? (modules.length-1)+" 个子模块 · Maven "+(maven?.source??"不可用") : ""].filter(Boolean).join(" · ")})
      return JSON.stringify(result)
    }))
  tools.set("review_context",reviewTool(fs))
  const maven=!!roots.length || !!fs.policy.java?.maven
  if (maven) mavenTools(tools,fs)
  if (!fs.policy.java?.disableIndex && (maven || candidates.length || fs.policy.java?.jdtlsHome ||
    entries.some(name=>name.endsWith(".java") || name.startsWith("build.gradle")))) navigationTools(tools,fs)
  tools.get("project_info")!.lane="read"
  tools.get("review_context")!.lane="read"
}
