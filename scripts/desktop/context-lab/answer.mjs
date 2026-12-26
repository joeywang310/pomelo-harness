// 有些网关在最终回答上加一对 escape 标签。只解析完整包裹的单个 JSON，
// 保留原文与包装类型用于核查，不从任意自然语言中截取一个“看起来正确”的答案。
export function envelope(text) {
  const raw=text.trim()
  if(raw.startsWith("<escape>")&&raw.endsWith("</escape>")) return "escape"
  if(/^\x60{3}(?:json)?\s*[\s\S]*\x60{3}$/i.test(raw)) return "markdown"
  return "plain"
}
export function parse(text) {
  try {
    const raw=text.trim(),wrap=envelope(raw)
    if(wrap==="escape") return JSON.parse(raw.slice("<escape>".length,-"</escape>".length))
    if(wrap==="markdown") return JSON.parse(raw.slice(3,-3).replace(/^json\s*/i,""))
    return JSON.parse(raw)
  } catch {return null}
}
export function score(s,answer,expected,label="续聊") {
  const a=parse(answer)
  s.check(label+"结构（"+envelope(answer)+"）",!!a&&typeof a==="object"&&!Array.isArray(a),answer.slice(0,200),"format")
  const miss=[]
  for(const [k,v] of Object.entries(expected)) {
    const actual=a?.[k]
    if (actual!==v) miss.push(k)
    s.check(label+"."+k,actual===v,{expected:v,actual:actual??null},"fact")
  }
  return miss
}
