export function retrySeconds(header:string) {
  return /^\d+$/.test(header) ? Number(header)
    : /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d GMT$/.test(header)
      ? Math.ceil((Date.parse(header) - Date.now()) / 1000) : NaN
}

// 仅标记收到明确 HTTP 拒绝的请求。传输异常或流式响应中断不进入此路径。
export class TransientResponse extends Error {
  constructor(message:string, readonly status:number, private retryAfter:string | null) {
    super(message)
  }

  delay(attempt:number) {
    const value = this.retryAfter?.trim()
    if (value === undefined) return 500 * 2 ** attempt
    const delay = Math.max(0,retrySeconds(value)*1000)
    // 不能提前重发。服务商要求长时间等待时交还用户决定。
    if (Number.isFinite(delay) && delay <= 30_000) return delay
  }
}
