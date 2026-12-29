import { createRequire } from "node:module"
import { readFile } from "node:fs/promises"
import type { Parser } from "@vscode/tree-sitter-wasm"

const requireLocal=createRequire(import.meta.url)
const grammar=(name:string)=>requireLocal.resolve("@vscode/tree-sitter-wasm/wasm/"+name)
export type Language="java"|"go"|"python"|"javascript"|"typescript"|"tsx"|"bash"
const parsers=new Map<Language,Promise<Parser>>()
let ready:Promise<void>|undefined

// 共用 WASM 运行时，各语言独立解析器。初始化按需进行，缓存中不保留项目源码或语法树。
async function load(language:Language) {
  const wasm:typeof import("@vscode/tree-sitter-wasm")=requireLocal("@vscode/tree-sitter-wasm")
  await (ready??=wasm.Parser.init({locateFile:grammar}))
  const syntax=await wasm.Language.load(await readFile(grammar("tree-sitter-"+language+".wasm")))
  const parser=new wasm.Parser()
  parser.setLanguage(syntax)
  return parser
}

export function syntaxParser(language:Language) {
  let parser=parsers.get(language)
  if (!parser) parsers.set(language,parser=load(language))
  return parser
}
