import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"

export const caller="service/src/main/java/demo/Invoice.java"
export const contract="api/src/main/java/demo/Rules.java"
export const implementation="engine/src/main/java/demo/CalendarRules.java"
export const suite="service/src/test/java/demo/InvoiceTest.java"
export const fixedContract="package demo;\npublic interface Rules {\n  int current(String id);\n  int at(String id, long instant);\n}\n"
export const fixedImpl="package demo;\npublic class CalendarRules implements Rules {\n  public int current(String id) { return 20; }\n  public int at(String id, long instant) { return instant < 100 ? 10 : 20; }\n}\n"
export const brokenCaller="package demo;\npublic class Invoice {\n  public int amount(Rules rules, String id, long instant) {\n    return rules.at(id, instant);\n  }\n}\n"
export async function fixture(base=tmpdir()) {
  const root=await realpath(await mkdtemp(join(base,"pomelo-java-")))
  const save=async (file:string,text:string)=>{
    await mkdir(dirname(join(root,file)),{recursive:true})
    await writeFile(join(root,file),text)
  }
  const git=(...args:string[])=>execFileSync("git",["-c","core.hooksPath=/dev/null","-c","commit.gpgsign=false",...args],{cwd:root})
  const deps={api:[],engine:["api"],adapter:[],service:["api","engine"],audit:["api"],cli:["service"],starter:["cli"]}
  const modules=Object.keys(deps)
  const pom='<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion>'
  await save("pom.xml",pom+`<groupId>demo</groupId><artifactId>billing</artifactId><version>1</version><packaging>pom</packaging>
<modules>${modules.map(m=>"<module>"+m+"</module>").join("")}</modules>
<properties><maven.compiler.source>11</maven.compiler.source><maven.compiler.target>11</maven.compiler.target>
<project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties>
<build><plugins>${["resources:3.2.0","compiler:3.8.1","surefire:2.22.2"].map(v=>{
    const [id,version]=v.split(":")
    return "<plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-"+id+"-plugin</artifactId><version>"+version+"</version></plugin>"
  }).join("")}</plugins></build></project>`)
  for (const [name,dependencies] of Object.entries(deps)) {
    await save(name+"/pom.xml",pom+"<parent><groupId>demo</groupId><artifactId>billing</artifactId><version>1</version></parent><artifactId>"+name+"</artifactId><dependencies>"+
      dependencies.map(d=>"<dependency><groupId>demo</groupId><artifactId>"+d+"</artifactId><version>1</version></dependency>").join("")+
      (name==="service"?"<dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>4.13.2</version><scope>test</scope></dependency>":"")+"</dependencies></project>")
  }
  await save(".gitignore","target/\n.classpath\n.project\n.settings/\n")
  await save(contract,fixedContract.replace("  int at(String id, long instant);\n",""))
  await save(implementation,fixedImpl.replace(/  public int at.*\n/,""))
  await save(caller,brokenCaller.replace("rules.at(id, instant)","rules.current(id)"))
  await save("adapter/src/main/java/demo/Other.java","package demo;\npublic class Other {\n  public int at(String id) { return 77; }\n  public int at(String id, long instant) { return 88; }\n}\n")
  await save(suite,`package demo;
import org.junit.Test;
import org.junit.Ignore;
import static org.junit.Assert.*;
public class InvoiceTest {
  @Test public void history() {
    Invoice invoice = new Invoice();
    assertEquals(10, invoice.amount(new CalendarRules(), "shop", 99));
    assertEquals(20, invoice.amount(new CalendarRules(), "shop", 100));
    assertEquals(20, new CalendarRules().current("shop"));
  }
  @Ignore @Test public void pending() { fail(); }
}
`)
  git("init","-q")
  git("add",".")
  git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","initial")
  await save("design.md","# 账单时间规则\n## 背景\n"+"旧版说明，仅供参考。\n".repeat(750)+
    "## 验收条件\n按账单时间选择费率。时间戳小于 100 时返回 10，达到 100 时返回 20。保留 current 的行为。\n## 不在范围\n不要修改 adapter 内的同名重载方法。\n")
  git("add","design.md")
  await save(caller,brokenCaller)
  await save("notes.txt","Review draft\n")
  return {root,git,save}
}
