import type { Dashboard } from "../../agent/metrics"
import type { LogItem } from "../../protocol"
export function time(ms: number) {
  ms = Math.round(ms)
  if (ms < 1000) return Math.max(0, ms) + " ms"
  if (ms < 60_000) return (ms/1000).toFixed(1) + " s"
  return Math.floor(ms/60_000) + "分" + Math.floor(ms/1000%60) + "秒"
}

export const number = (n?: number) => n == null ? "—" : n.toLocaleString("zh-CN")
export const pct = (n: number, d: number) => d ? (100*n/d).toFixed(1) + "%" : "—"
export const ms = (n?: number) => n == null ? "—" : time(n)
export const usd = (n?: number) => n == null ? "—" : n > 0 && n < .000001 ? "<$0.000001" :
  "$" + n.toFixed(n > 0 && n < .01 ? 6 : 4)
export const tokens = (u: Dashboard["totals"]) => !u.measured ? "—" :
  (u.estimatedTotals ? "≈" : "") + number(u.total) + (u.measured < u.requests ? "+" : "")
export const cost = (u: Dashboard["totals"]) => !u.priced ? "—" :
  usd(u.cost) + (u.priced < u.requests ? "+" : "")
export const stamp = (t: number) => new Date(t).toLocaleString("zh-CN", {
  month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false
})

export function eventInfo(i: LogItem) {
  if (i.kind === "http") {
    const u = i.usage
    return [i.review ? "复核" : undefined, i.requestMs != null && "请求 " + ms(i.requestMs),
      i.headersMs != null && "响应头 " + ms(i.headersMs),
      u ? (u.source === "estimated" ? "≈" : "") + number(u.total) + " Token" : i.tokens != null && number(i.tokens) + " Token",
      u?.costUSD != null && usd(u.costUSD)].filter(Boolean).join(" · ")
  }
  if (i.kind === "tool") return [i.position && "批内第 " + i.position + " 项", i.lane, i.executed === false && "未启动", i.queueMs != null && "排队 " + ms(i.queueMs),
    i.parallel != null && "启动时并发 " + i.parallel,
    i.rawChars != null && (i.truncated ? "已裁剪 " + number(i.rawChars) + " → " : "") + number(i.sentChars) + " 字符",
    i.captureClipped && "采集截短", i.outputClipped && "回填截短",
    i.refused && "拒绝或禁用"].filter(Boolean).join(" · ")
  return ""
}
