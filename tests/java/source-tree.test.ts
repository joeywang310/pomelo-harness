import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { workspace } from "../../src"
import { schedule } from "../../src/runtime/scheduler"
import { estimate } from "../../src/runtime/output/estimate"

test("没有构建文件的多模块 Java 包也能定位方法，目录提示不代替读取或触发 Maven",async()=>{
  const root=await mkdtemp(join(tmpdir(),"pomelo-java-tree-"))
  const path="core/src/main/java/org/example/store/Shop.java"
  const header="class Shop {\n"+("  // public int hidden(); "+"x".repeat(90)+"\n").repeat(100)
  const source=header+"  int calculate() {\n    return 123;\n  }\n}\n"
  await mkdir(dirname(join(root,path)),{recursive:true})
  await writeFile(join(root,path),source)
  const tools=await workspace(root)
  const read=async(args:object={})=>(await schedule([{type:"function",id:"r",function:{name:"read_file",
    arguments:JSON.stringify({path,...args})}}],tools,AbortSignal.timeout(5000)))[0]
  try {
    expect(tools.has("run_tests")).toBeFalse()
    expect(tools.has("repo_map")).toBeTrue()
    const map=await tools.get("repo_map")!.run({query:"calculate"},AbortSignal.timeout(5000))
    expect(map).toContain("calculate")
    const page=await read()
    expect(page.output).toContain("calculate 102-104")
    expect(page.output).not.toContain("return 123")
    expect(page.coverage?.lines.at(-1)?.end).toBeLessThan(102)
    expect(estimate(page.output)).toBeLessThanOrEqual(1800)
    const method=await read({ranges:[{start:102,end:104}]})
    expect(method.output).toContain("103 |     return 123")
    expect(method.output).not.toContain("Java method ranges")
    await writeFile(join(root,path),source.replace("calculate","compute"))
    const next=await read()
    expect(next.output).toContain("compute 102-104")
    expect(next.output).not.toContain("calculate")
    const disabled=await workspace(root,{java:{disableIndex:true}})
    try {
      expect(disabled.has("repo_map")).toBeFalse()
      expect(disabled.javaOutline).toBeUndefined()
    } finally {disabled.dispose()}
  } finally {tools.dispose();await rm(root,{recursive:true,force:true})}
})

test("不沿软链接识别工作区外部的 Java 源码树",async()=>{
  const root=await mkdtemp(join(tmpdir(),"pomelo-java-link-"))
  try {
    await mkdir(join(root,"out/src/main/java"),{recursive:true})
    await mkdir(join(root,"work"))
    await symlink(join(root,"out"),join(root,"work/module"))
    const tools=await workspace(join(root,"work"))
    try {expect(tools.has("repo_map")).toBeFalse()} finally {tools.dispose()}
  } finally {await rm(root,{recursive:true,force:true})}
})


test("小型源码树先显示有配套测试的类，字段查询带出可能的访问器调用点",async()=>{
  const root=await mkdtemp(join(tmpdir(),"pomelo-java-hints-"))
  for (const [path,body] of [
    ["src/main/java/x/Amount.java","class Amount { private Long periodCount; }"],
    ["src/main/java/x/Service.java","class Service {\n  long price(Amount amount) { return amount.getPeriodCount(); }\n}"],
    ["src/main/java/x/Other.java","class Other { long unrelated(Item x) { return x.getPeriodCount(); } }"],
    ["src/test/java/x/ServiceTest.java","class ServiceTest { void checks() {} }"]
  ]) {
    await mkdir(dirname(join(root,path)),{recursive:true})
    await writeFile(join(root,path),body)
  }
  const tools=await workspace(root)
  try {
    const run=async(query:string)=>JSON.parse(await tools.get("repo_map")!.run({query,tokens:480},AbortSignal.timeout(5000))).evidence
    expect((await run(""))[0]).toMatchObject({path:"src/main/java/x/Service.java",methods:"price 2-2"})
    const fields=await run("periodCount")
    expect(fields[0].signature).toBe("periodCount")
    expect(JSON.stringify(fields)).toContain("price(Amount")
    expect(JSON.stringify(fields)).not.toContain("unrelated")
  } finally {tools.dispose();await rm(root,{recursive:true,force:true})}
})
