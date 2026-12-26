// 作为工具输出和请求预估的统一近似值。代码、英文每 3 个 ASCII 字符计 1，
// 其他字符按 UTF-16 单元计 1。实际计费优先取供应商响应，不以此代替分词器。
export function estimate(text: string) {
  let units = 0
  for (let i = 0; i < text.length; i++) units += text.charCodeAt(i) < 128 ? 1 : 3
  return Math.ceil(units / 3)
}

