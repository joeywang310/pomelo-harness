import { spawn, type ChildProcess } from "node:child_process"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { setTimeout as delay } from "node:timers/promises"
import { createMessageConnection, StreamMessageReader, StreamMessageWriter, CancellationTokenSource,
  type MessageConnection } from "vscode-jsonrpc/node.js"
import { authorize, clip } from "../shared"
import { environment, killGroup } from "../command/child"
import type { Paths } from "../files/paths"
import { local, digest, projectFile } from "../project/io"
import type { Finding, Location } from "./syntax"

interface Range {start:{line:number;character:number}}
interface Diagnostic { range:Range; message:string; code?:string|number; severity?:number }
interface Link { uri?:string; range?:Range; targetUri?:string; targetSelectionRange?:Range }
interface OpenFile { text:string; version:number; diagnostics?:Diagnostic[] }
export type Action="definition"|"implementation"|"references"

async function launcher(home:string,jdk:string) {
  const plugins=await readdir(join(home,"plugins"))
  const jar=plugins.find(p=>/^org\.eclipse\.equinox\.launcher_[\w.-]+\.jar$/.test(p))
  if (!jar) throw Error("Missing JDT LS launcher")
  const major=Number((await readFile(join(jdk,"release"),"utf8")).match(/^JAVA_VERSION="(\d+)/m)?.[1])
  if (!major || major<21) throw Error("JDT LS 1.57 needs a separate JDK 21 or newer")
  const config=join(home,process.platform==="darwin"?"config_mac":"config_linux")
  return {file:join(jdk,"bin/java"),jar:join(home,"plugins",jar),config}
}

class Server {
  private rpc?:MessageConnection
  private child?:ChildProcess
  private opened=new Map<string,OpenFile>()
  private versions=new Map<string,string>()
  private folder=""
  private initialized=false
  ready=false
  error=""
  closed=false
  constructor(private fs:Paths) {}

  async start(file:string,jar:string,config:string) {
    const rootUri=pathToFileURL(this.fs.cwd).href
    const folder=await mkdtemp(join(tmpdir(),"pomelo-jdt-"))
    if (this.closed) {await rm(folder,{recursive:true,force:true});return}
    this.folder=folder
    const child=spawn(file,[
      "-Declipse.application=org.eclipse.jdt.ls.core.id1","-Dosgi.bundles.defaultStartLevel=4",
      "-Declipse.product=org.eclipse.jdt.ls.core.product","-Dosgi.checkConfiguration=true",
      "-Dosgi.sharedConfiguration.area="+config,"-Dosgi.sharedConfiguration.area.readOnly=true",
      "-Dosgi.configuration.cascaded=true","-Xms64m","-Xmx1g","--add-modules=ALL-SYSTEM",
      "--add-opens","java.base/java.util=ALL-UNNAMED","--add-opens","java.base/java.lang=ALL-UNNAMED",
      "-jar",jar,"-configuration",join(folder,"config"),"-data",join(folder,"data")
    ],{cwd:this.fs.cwd,env:environment(),stdio:"pipe",detached:true,shell:false})
    this.child=child
    child.stderr.resume()
    child.on("error",e=>this.fail(e))
    child.once("close",code=>{
      this.child=undefined
      if (!this.closed) this.fail(Error("JDT LS exited "+code))
      void rm(folder,{recursive:true,force:true}).catch(()=>{})
    })
    const rpc=this.rpc=createMessageConnection(new StreamMessageReader(child.stdout),new StreamMessageWriter(child.stdin))
    rpc.onError(([error])=>this.fail(error))
    rpc.onClose(()=>{if(!this.closed) this.fail(Error("JDT LS disconnected"))})
    const java=this.fs.policy.java
    const release=java?.javaHome ? await readFile(join(java.javaHome,"release"),"utf8").catch(()=>"") : ""
    const version=release.match(/^JAVA_VERSION="((?:1\.)?\d+)/m)?.[1]
    const runtimes=version?[{name:"JavaSE-"+version,path:java?.javaHome,default:true}]:undefined
    const settings={java:{import:{maven:{enabled:true,offline:{enabled:!java?.online}},gradle:{enabled:false}},
      configuration:{updateBuildConfiguration:"disabled",runtimes},
      maven:{downloadSources:false},autobuild:{enabled:true},project:{referencedLibraries:[]}}}
    rpc.onRequest("workspace/configuration",params=>params.items.map((item:{section?:string})=>{
      if (!item.section) return settings
      let result:unknown=settings
      for (const part of item.section.split(".")) result=result && Object.hasOwn(result,part)?(result as Record<string,unknown>)[part]:null
      return result
    }))
    rpc.onRequest("workspace/workspaceFolders",()=>[{uri:rootUri,name:"project"}])
    for (const method of ["client/registerCapability","client/unregisterCapability","window/workDoneProgress/create","window/showMessageRequest"])
      rpc.onRequest(method,()=>null)
    rpc.onRequest("workspace/applyEdit",()=>({applied:false,failureReason:"Navigation cannot apply edits"}))
    rpc.onNotification("language/status",({type})=>{ if (type==="ServiceReady" || type==="Started") this.ready=true })
    rpc.onNotification("textDocument/publishDiagnostics",({uri,version,diagnostics})=>{
      const open=this.opened.get(uri)
      if (open && (version==null || version===open.version) && Array.isArray(diagnostics)) open.diagnostics=diagnostics.slice(0,150)
    })
    rpc.listen()
    await rpc.sendRequest("initialize",{processId:process.pid,rootUri,workspaceFolders:[{uri:rootUri,name:"project"}],
      capabilities:{workspace:{workspaceFolders:true,configuration:true},general:{positionEncodings:["utf-16"]},
        textDocument:{publishDiagnostics:{versionSupport:true},synchronization:{didSave:true}}},
      initializationOptions:{settings,extendedClientCapabilities:{progressReportProvider:false}}})
    if (this.closed) return
    await rpc.sendNotification("initialized",{})
    await rpc.sendNotification("workspace/didChangeConfiguration",{settings})
    this.initialized=true
  }

  fail(e:unknown) {
    if (!this.closed) this.error=clip(String(e),160)
    this.dispose()
  }
  dispose() {
    if (this.closed) return
    this.closed=true
    this.opened.clear()
    this.rpc?.dispose()
    if (this.child) {
      killGroup(this.child.pid,"SIGTERM")
      const timer=setTimeout(()=>killGroup(this.child?.pid,"SIGKILL"),750)
      timer.unref()
    } else if (this.folder) void rm(this.folder,{recursive:true,force:true}).catch(()=>{})
  }

  async sync(sources:Map<string,string>,signal:AbortSignal) {
    if (!this.initialized || !this.rpc || this.closed) throw Error("JDT LS initializing")
    const changes:{uri:string;type:number}[]=[]
    for (const [name,hash] of sources) {
      const uri=pathToFileURL(local(this.fs,name)).href
      if (this.opened.has(uri)) await this.open(name,signal)
      if (this.versions.size && this.versions.get(name)!==hash) changes.push({uri,type:this.versions.has(name)?2:1})
    }
    for (const name of this.versions.keys()) if (!sources.has(name)) {
      const uri=pathToFileURL(local(this.fs,name)).href
      if (this.opened.delete(uri)) await this.rpc.sendNotification("textDocument/didClose",{textDocument:{uri}})
      changes.push({uri,type:3})
    }
    this.versions=sources
    if (changes.length) {
      // 依赖文件变化也可能改变当前文件的类型诊断。收到下一次发布之前不能沿用旧结论。
      await this.rpc.sendNotification("workspace/didChangeWatchedFiles",{changes})
      // JDT 可能已在 Maven 编译时发布过新诊断。仅清缓存会一直等不到重复通知。
      // 对打开的文件重发内存中的完整当前版本，触发一次有新版本号的校验。
      for (const [uri,doc] of this.opened) {
        doc.diagnostics=undefined
        await this.rpc.sendNotification("textDocument/didChange",{
          textDocument:{uri,version:++doc.version},contentChanges:[{text:doc.text}]
        })
      }
    }
  }

  private async open(path:string,signal:AbortSignal) {
    const uri=pathToFileURL(local(this.fs,path)).href
    const text=await projectFile(this.fs,path,signal,512*1024)
    const old=this.opened.get(uri)
    if (old?.text===text) return {uri,doc:old}
    const doc={text,version:(old?.version??0)+1} as OpenFile
    this.opened.set(uri,doc)
    if (!old) await this.rpc!.sendNotification("textDocument/didOpen",{textDocument:{uri,text,languageId:"java",version:doc.version}})
    else await this.rpc!.sendNotification("textDocument/didChange",{textDocument:{uri,version:doc.version},contentChanges:[{text}]})
    return {uri,doc}
  }

  async query(action:Action,at:Location,sources:Map<string,string>,signal:AbortSignal) {
    const {uri,doc}=await this.open(at.path,signal)
    const cancel=new CancellationTokenSource()
    const stop=()=>cancel.cancel()
    signal.addEventListener("abort",stop,{once:true})
    try {
      const raw=await this.rpc!.sendRequest<Link|Link[]|null>("textDocument/"+action,{
        textDocument:{uri},position:{line:at.line-1,character:at.column-1},
        ...(action==="references"?{context:{includeDeclaration:false}}:{})
      },cancel.token)
      signal.throwIfAborted()
      if (doc.text!==await projectFile(this.fs,at.path,signal)) throw Error("stale: source changed")
      const locations:Location[]=[]
      for (const entry of (Array.isArray(raw)?raw:raw?[raw]:[]).slice(0,100)) {
        const uri=entry.uri??entry.targetUri
        const position=(entry.range??entry.targetSelectionRange)?.start
        if (!uri?.startsWith("file:") || !position) continue
        const path=relative(this.fs.cwd,fileURLToPath(uri))
        if (!sources.has(path) || digest(await projectFile(this.fs,path,signal))!==sources.get(path)) continue
        locations.push({path,line:position.line+1,column:position.character+1})
      }
      return locations
    } finally {signal.removeEventListener("abort",stop);cancel.dispose()}
  }

  async diagnostics(path:string,signal:AbortSignal):Promise<Finding[]> {
    const {doc}=await this.open(path,signal)
    while (!doc.diagnostics && !this.closed) await delay(60,undefined,{signal})
    signal.throwIfAborted()
    if (!doc.diagnostics || doc.text!==await projectFile(this.fs,path,signal)) throw Error("stale: diagnostics")
    const lines=doc.text.split("\n")
    return doc.diagnostics.map(issue=>{
      const at=issue.range.start
      return {path,line:at.line+1,column:at.character+1,severity:issue.severity===1?"error":"warning",
        message:clip(issue.message,300),code:String(issue.code??"java"),anchor:clip(lines[at.line]?.trim()??"",160)}
    })
  }
}

// 每个工作区独立连接。冷启动不阻塞语法导航，超时后丢弃本次语义结果。
export class JavaService {
  private server?:Server
  private idle?:ReturnType<typeof setTimeout>
  private denied=false
  private configuration?:string
  constructor(private fs:Paths) {}
  get enabled() {
    const {java,shell,approve}=this.fs.policy
    return !!(java?.jdtlsHome && java.jdtlsJavaHome && (shell || approve))
  }

  async use<T>(signal:AbortSignal,sources:Map<string,string>,configuration:string,fn:(s:Server,signal:AbortSignal)=>Promise<T>):Promise<{data?:T;warning?:string}> {
    if (!this.enabled || this.denied) return {warning:this.denied?"JDT LS denied":"JDT LS disabled"}
    clearTimeout(this.idle)
    // POM 改动后旧类路径已不可信。重新导入也必须遵守原有的执行授权。
    if (this.server && this.configuration!==configuration) this.close()
    this.configuration=configuration
    try {
      if (!this.server) {
        const {java,shell}=this.fs.policy
        const args=await launcher(java!.jdtlsHome!,java!.jdtlsJavaHome!)
        if (!shell) {
          try {
            await authorize(this.fs.policy,{action:"shell",target:this.fs.cwd,
              command:"启动 Java 语言服务并导入项目 · "+args.file+" -jar "+args.jar+" · "+(java?.online?"允许解析远程依赖":"Maven 离线"),timeout:300_000},signal)
          } catch(error) {this.denied=true;throw error}
        }
        signal.throwIfAborted()
        const server=this.server=new Server(this.fs)
        void server.start(args.file,args.jar,args.config).catch(e=>server.fail(e))
      }
      const server=this.server
      const timeout=AbortSignal.timeout(3000)
      const scope=AbortSignal.any([signal,timeout])
      const operation=async()=>{
        while (!server.ready && !server.closed) await delay(60,undefined,{signal:scope})
        if (server.closed) throw Error(server.error)
        await server.sync(sources,scope)
        return fn(server,scope)
      }
      return {data:await Promise.race([operation(),new Promise<never>((_,reject)=>{
        scope.addEventListener("abort",()=>reject(Error("JDT LS not ready within 3s")),{once:true})
      })])}
    } catch(e) {
      signal.throwIfAborted()
      return {warning:this.server?.error || clip(String(e),180)}
    } finally {
      this.idle=setTimeout(()=>this.close(),300_000)
      this.idle.unref()
    }
  }

  close() {
    clearTimeout(this.idle)
    this.server?.dispose()
    this.server=undefined
  }
}
