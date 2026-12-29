import { expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { workspace, type Policy } from "../../src/tools"
import { parsePatch, updateText } from "../../src/tools/patch/parse"

async function fixture(policy: Policy = { write: true }) {
  const root = await mkdtemp(join(tmpdir(), "pomelo-patch-"))
  const tools = await workspace(root, policy)
  const call = (name: string, args: object) => tools.get(name)!.run(args, AbortSignal.timeout(3000))
  const apply = (body: string) => call("apply_patch", { patch: "*** Begin Patch\n" + body + "\n*** End Patch" })
  return {
    root, call, apply,
    read: (name: string) => readFile(join(root, name), "utf8"),
    write: (name: string, value: string) => writeFile(join(root, name), value),
    close: () => rm(root, { recursive: true, force: true })
  }
}

test("validate context-only locator hunks, reject dangling or ambiguous locators before editing",async()=>{
  const f=await fixture()
  const text="first\nx\nsecond\nx\n"
  try {
    await f.write("a",text)
    const header="*** Update File: a\n@@\n"
    for(const bad of [" second"," second\n@@"," missing\n@@\n-x\n+y"," x\n@@\n-x\n+y","@@\n-x\n+y"]) {
      await expect(f.apply(header+bad)).rejects.toThrow()
      expect(await f.read("a")).toBe(text)
    }
    await f.apply(header+" second\n@@\n-x\n+y")
    expect(await f.read("a")).toBe("first\nx\nsecond\ny\n")
  } finally {await f.close()}
})

test("one preview covers update, add, delete and move, preserving file mode and line endings", async () => {
  const diffs: string[] = []
  const f = await fixture({ approve: async r => {
    if (r.action === "write") diffs.push(r.diff)
    return true
  } })
  try {
    await f.write("a", "\uFEFFfirst\r\nsecond\r\nthird\r\n")
    await f.write("b", "original")
    await f.write("delete", "doomed")
    await chmod(join(f.root, "b"), 0o755)
    await f.apply("*** Update File: a\n@@\n-first\n+1\n@@\n-third\n+3\n*** Add File: c\n+new\n" +
      "*** Delete File: delete\n*** Update File: b\n*** Move to: sub/b\n@@\n-original\n+moved")
    expect(diffs).toHaveLength(1)
    for (const text of ["+1", "+3", "-doomed", "+new", "sub/b"]) expect(diffs[0]).toContain(text)
    expect(await f.read("a")).toBe("\uFEFF1\r\nsecond\r\n3\r\n")
    expect(await f.read("c")).toBe("new\n")
    expect(await f.read("sub/b")).toBe("moved")
    expect((await stat(join(f.root, "sub/b"))).mode & 0o777).toBe(0o755)
    for (const name of ["delete", "b"]) await expect(f.read(name)).rejects.toThrow()
    await f.call("edit_file", { path: "a", old_string: "second", new_string: "2" })
  } finally { await f.close() }
})

test("bad context, duplicate paths, traversal, and symlinks fail before writing any file", async () => {
  const f = await fixture()
  try {
    await f.write("a", "x\nx\n")
    await symlink(tmpdir(), join(f.root, "link"))
    for (const bad of ["*** Update File: a\n@@\n-x\n+y", "*** Delete File: absent", "*** Add File: ./first\n+b",
      "*** Add File: ../out\n+x", "*** Add File: link/out\n+x", "*** Update File: a\n@@\n-missing\n+y"]) {
      await expect(f.apply("*** Add File: first\n+hello\n" + bad)).rejects.toThrow()
      await expect(f.read("first")).rejects.toThrow()
    }
    await f.apply("*** Update File: a\n@@\n-x\n+last\n*** End of File")
    expect(await f.read("a")).toBe("x\nlast\n")
  } finally { await f.close() }
})

test("分开的同名 Update 只预览和写入一次，依赖中间版本或越过末尾的修改整批拒绝",async()=>{
  const previews:string[]=[]
  const f=await fixture({approve:async request=>{previews.push(request.target);return true}})
  const update="*** Update File: a\n@@\n"
  const first=update+"-first\n+one\n"
  try {
    await f.write("a","first\r\nmiddle\r\nlast\r\n")
    for (const bad of [
      update+"-first\n+two",update+"-one\n+two",update.replace(": a",": ./a")+"-last\n+two",
      update.replace(": a",": A")+"-last\n+two","*** Delete File: a","*** Add File: a\n+two",
      "*** Update File: a\n*** Move to: moved",update+"-last\n+three\n*** End of File\n"+update+"-middle\n+two"
    ]) {
      await expect(f.apply(first+"*** Add File: b\n+new\n"+bad)).rejects.toThrow()
      expect(await f.read("a")).toBe("first\r\nmiddle\r\nlast\r\n")
      await expect(f.read("b")).rejects.toThrow()
    }
    expect(previews).toHaveLength(0)
    const summary=await f.apply(first+"*** Add File: b\n+new\n"+update+"-last\n+three")
    expect(previews).toEqual(["a · b"])
    expect(summary).toBe("Updated a\nCreated b")
    expect(await f.read("a")).toBe("one\r\nmiddle\r\nthree\r\n")
    expect(await f.read("b")).toBe("new\n")
    expect(()=>parsePatch("*** Begin Patch\n"+first.repeat(33)+"*** End Patch")).toThrow("32")
  } finally {await f.close()}
})

test("多文件匹配失败精确指出块和原文行号，提示不回显源码",async()=>{
  const f=await fixture()
  try {
    await f.write("one","before\n")
    await f.write("two","head\r\nmiddle\r\nunique context marker\r\nbody\r\n")
    const patch="*** Update File: one\n@@\n-before\n+after\n*** Update File: two\n@@\n-head\n+title\n@@\n unique context marker\n-wrong\n+new"
    await expect(f.apply(patch)).rejects.toThrow(/hunk 2 of two.+source line 3\./)
    expect(await f.read("one")).toBe("before\n")
    expect(await f.read("two")).toContain("head\r\nmiddle")
    const msg=await f.apply(patch).catch(error=>error.message)
    expect(msg).not.toContain("unique context marker")
  } finally {await f.close()}
})

test("stale edits before and during patch approval never overwrite human changes", async () => {
  let approvals = 0
  const f = await fixture({ approve: async () => { approvals++; await f.write("a", "manual"); return true } })
  try {
    await f.write("a", "initial")
    await f.call("read_file", { path: "a" })
    await f.write("a", "changed")
    const body = "*** Add File: next\n+ok\n*** Delete File: a"
    await expect(f.apply(body)).rejects.toThrow("changed")
    expect(approvals).toBe(0)
    await f.call("read_file", { path: "a" })
    await expect(f.apply(body)).rejects.toThrow("changed")
    expect(approvals).toBe(1)
    expect(await f.read("a")).toBe("manual")
    await expect(f.read("next")).rejects.toThrow()
  } finally { await f.close() }
})

test("a late commit failure restores earlier files", async () => {
  const f = await fixture()
  try {
    await f.write("a", "prior")
    // 预检发现缺失的父目录就返回，落盘时才会触发文件名过长。确保进入真实补偿分支。
    await expect(f.apply("*** Delete File: a\n*** Add File: newdir/" + "z".repeat(300) + "\n+no")).rejects.toThrow("rolled back")
    await expect(stat(join(f.root, "newdir"))).rejects.toThrow()
    expect(await f.read("a")).toBe("prior")
  } finally { await f.close() }
})

test("patch parser rejects malformed updates, supports adding to an empty file", () => {
  expect(() => parsePatch("*** Begin Patch\n*** Update File: a\n@@\nwrong\n*** End Patch")).toThrow()
  expect(updateText("", [{ before: [], after: ["A"], atEnd: false }])).toBe("A\n")
})
