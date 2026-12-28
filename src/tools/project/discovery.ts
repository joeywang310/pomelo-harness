import { access, constants, readdir, readFile, realpath, stat } from "node:fs/promises"
import { delimiter, isAbsolute, join, relative } from "node:path"
import { homedir } from "node:os"
import type { Paths } from "../files/paths"
import { digest, local, projectFile, xml } from "./io"

export interface Module {
  path:string
  artifact:string
  packaging:string
  java?:string
  dependencies:string[]
  downstream?:string[]
}
interface Runner { file:string; source:string }

async function executable(file:string) {
  return access(file,constants.X_OK).then(async()=>(await stat(file)).isFile()).catch(()=>false)
}

function parsePom(text:string,path:string) {
  const result:Module={path,artifact:"",packaging:"jar",dependencies:[]}
  const children:string[]=[]
  const props=new Map<string,string>()
  let dynamic=false
  xml(text,"project",(key,_,value)=>{
    if (key==="project/artifactId") result.artifact=value
    if (key==="project/packaging") result.packaging=value
    if (key==="project/modules/module") children.push(value)
    if (key==="project/dependencies/dependency/artifactId") result.dependencies.push(value)
    if (key.startsWith("project/properties/")) props.set(key.slice("project/properties/".length),value)
    if (/^project\/build\/(?:pluginManagement\/)?plugins\/plugin\/configuration\/(?:source|release)$/.test(key)) result.java=value
    if (key==="project/profiles" || key==="project/parent") dynamic=true
  })
  result.java=props.get("maven.compiler.release") ?? result.java ?? props.get("maven.compiler.source") ?? props.get("java.version")
  if (result.java?.startsWith("${")) result.java=props.get(result.java.slice(2,-1)) ?? result.java
  return {result,children,dynamic}
}

// 只探测固定位置，不执行候选程序，不扫描工作区或整个主目录。
async function localMaven(root:string):Promise<Runner|undefined> {
  const home=homedir()
  const candidates:Runner[]=[]
  for (const source of ["MAVEN_HOME","M2_HOME"]) {
    const dir=process.env[source]
    if (dir && isAbsolute(dir)) candidates.push({file:join(dir,"bin/mvn"),source})
  }
  for (const file of [join(home,".sdkman/candidates/maven/current/bin/mvn"),
    "/opt/homebrew/bin/mvn","/usr/local/bin/mvn","/usr/bin/mvn"]) candidates.push({file,source:"local install"})
  const kit=join(home,"kit")
  const versions=(await readdir(kit).catch(()=>[])).filter(v=>/^apache-maven-\d+(?:\.\d+){1,3}$/.test(v))
    .sort((a,b)=>b.localeCompare(a,"en",{numeric:true})).slice(0,12)
  for (const dir of versions) candidates.push({file:join(kit,dir,"bin/mvn"),source:"local kit"})
  if (process.platform==="darwin") candidates.push({
    file:"/Applications/IntelliJ IDEA.app/Contents/plugins/maven/lib/maven3/bin/mvn",source:"IntelliJ IDEA"})
  for (const candidate of candidates) {
    const target=await realpath(candidate.file).catch(()=>undefined)
    if (target && relative(root,target).startsWith("../") && await executable(target)) return {...candidate,file:target}
  }
}

export async function settingsStamp(file?:string) {
  if (!file) return
  try {
    const metadata=await stat(file,{bigint:true})
    if (!metadata.isFile()) return null
    await access(file,constants.R_OK)
    return [file,metadata.dev,metadata.ino,metadata.size,metadata.mtimeNs,metadata.ctimeNs].join(":")
  } catch {return null}
}

async function runner(fs:Paths,root:string,warnings:string[]):Promise<Runner|undefined> {
  const configured=fs.policy.java?.maven
  if (configured) {
    if (await executable(configured)) return {file:configured,source:"project settings"}
    warnings.push("Configured Maven unavailable. Check project settings.")
    return
  }
  const wrapper=join(root,"mvnw")
  if (await fs.inspect(wrapper,"preview")) {
    if (await executable(wrapper)) return {file:wrapper,source:"wrapper"}
    warnings.push("mvnw is not executable")
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue
    const file=join(dir,"mvn")
    if (await executable(file)) return {file,source:"PATH"}
  }
  const installed=await localMaven(fs.cwd)
  if (installed) return installed
  warnings.push("Maven unavailable. Configure an absolute mvn executable in project settings.")
}

// 只列常规 JDK 目录并读取 release 元数据。绝不运行仓库里的脚本来探测环境。
async function jdk(fs:Paths,version:string|undefined,warnings:string[]) {
  const configured=fs.policy.java?.javaHome
  const dirs=new Set<string>()
  if (configured) dirs.add(configured)
  else {
    if (process.env.JAVA_HOME && isAbsolute(process.env.JAVA_HOME)) dirs.add(process.env.JAVA_HOME)
    const mac=process.platform==="darwin"
    for (const base of mac ? [join(homedir(),"Library/Java/JavaVirtualMachines"),"/Library/Java/JavaVirtualMachines"] : ["/usr/lib/jvm"]) {
      for (const name of (await readdir(base).catch(()=>[])).sort()) dirs.add(join(base,name,mac ? "Contents/Home" : ""))
    }
  }
  const candidates=[]
  for (const home of [...dirs].slice(0,32)) {
    if (!await executable(join(home,"bin/javac"))) continue
    const release=await readFile(join(home,"release"),"utf8").catch(()=>"")
    const major=release.match(/^JAVA_VERSION="(?:1\.)?(\d+)/m)?.[1]
    candidates.push({home,major})
  }
  const target=version?.replace(/^1\./,"")
  const chosen=configured ? candidates[0] : candidates.find(c=>!!target && c.major===target) ?? candidates.find(c=>c.home===process.env.JAVA_HOME)
  if (configured && !chosen) warnings.push("Configured JDK unavailable")
  if (target && chosen?.major!==target) warnings.push("No exact JDK match selected. Confirm compiler compatibility.")
  return {selected:chosen,available:candidates.map(c=>c.major),source:configured?"project settings":chosen?"local JDK":"system default"}
}

export async function discover(fs:Paths,signal:AbortSignal,path=".") {
  const root=local(fs,path)
  await fs.inspect(root,"list")
  const warnings:string[]=[], modules:Module[]=[], manifest:string[]=[]
  const seen=new Set<string>()
  let dynamic=false
  async function visit(dir:string,parent?:Module) {
    signal.throwIfAborted()
    if (seen.has(dir)) return
    if (seen.size>=256) throw Error("Too many modules. Select a subproject.")
    seen.add(dir)
    const name=relative(root,dir)||"."
    const content=await projectFile(fs,join(dir,"pom.xml"),signal)
    manifest.push(name,digest(content))
    const pom=parsePom(content,name)
    dynamic ||= pom.dynamic
    pom.result.java ??= parent?.java
    modules.push(pom.result)
    for (const child of pom.children) {
      if (!child || isAbsolute(child) || /[\x00-\x1f$,]/.test(child) || child.split("/").includes("..")) {
        warnings.push("Unresolved module in "+name)
        continue
      }
      try {await visit(local(fs,join(dir,child)),pom.result)}
      catch(e) { signal.throwIfAborted(); warnings.push("Cannot inspect "+child+": "+String(e).slice(0,160)) }
    }
  }
  const entries=await readdir(root)
  const markers=entries.filter(f=>["pom.xml","mvnw","build.gradle","settings.gradle","build.gradle.kts","settings.gradle.kts","gradlew","package.json","go.mod","Cargo.toml","pyproject.toml","AGENTS.md","CLAUDE.md"].includes(f)).sort()
  if (markers.includes("pom.xml")) await visit(root)
  // 只根据唯一的本地 artifactId 建立直接下游关系。不能把同名外部依赖当作精确解析。
  for (const module of modules) {
    if (!module.artifact || modules.some(other=>other!==module && other.artifact===module.artifact)) continue
    const paths=modules.filter(other=>other!==module && other.dependencies.includes(module.artifact)).map(m=>m.path)
    if (paths.length) module.downstream=paths
  }
  const maven=modules.length ? await runner(fs,root,warnings) : undefined
  const settings=await settingsStamp(fs.policy.java?.mavenSettings)
  if (settings===null) warnings.push("Configured Maven settings.xml unavailable")
  if (maven?.source==="wrapper") manifest.push(digest(await projectFile(fs,maven.file,signal)))
  const java=modules.length || markers.some(f=>f.includes("gradle")) ? await jdk(fs,modules[0]?.java,warnings) : undefined
  if (dynamic) warnings.push("Static POM inference only. Profiles and external parents are not evaluated.")
  return {status:warnings.length?"partial":"observed",snapshotId:digest(JSON.stringify([markers,manifest,java,maven,settings])),
    evidence:{root:relative(fs.cwd,root)||".",markers,modules,maven,java,settings:settings===null?"unavailable":settings?"configured":"default",offline:!fs.policy.java?.online,
      jdtls:fs.policy.java?.jdtlsHome && (fs.policy.shell || fs.policy.approve)?"configured":"disabled"},warnings,next:null}
}
