// 所有翻页游标都是 UTF-16 下标，切点必须在一个完整的码点之后。
export function splitsPair(text: string, at: number) {
  const start = text.charCodeAt(at - 1)
  const end = text.charCodeAt(at)
  return start >= 0xd800 && start <= 0xdbff && end >= 0xdc00 && end <= 0xdfff
}

// 预览和日志以 UTF-16 单元限长，避免出现孤立的高、低代理项。
export function prefix(text: string, max: number) {
  const end = Math.max(0, max)
  return text.slice(0, splitsPair(text,end) ? end - 1 : end)
}

export function suffix(text: string, max: number) {
  const start = Math.max(0, text.length - max)
  return text.slice(splitsPair(text,start) ? start + 1 : start)
}
