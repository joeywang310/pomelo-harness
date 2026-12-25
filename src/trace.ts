/**
 * 仅在桌面打开记录通道。交给观察者的是序列化副本，原始 history 仍用于后续模型请求。
 * 请求头采用白名单。签名、隐藏推理块和已知凭据在进入日志前移除。
 */
export type Encode = (value: unknown) => string
export type ObserveHttp = (event:
  | { type: "request"; url: string; input: string; encode: Encode }
  | { type: "response"; status?: number; ok: boolean; cancelled?: boolean; output: string; tokens?: number }
) => void

export function logEncoder(credentials: string[] = []): Encode {
  function mask(text: string) {
    for (const secret of credentials) if (secret) text = text.replaceAll(secret, "[已隐藏]")
    return text
      .replace(/\b(Bearer|Basic)\s+[^\s"',;\\]+/gi, "$1 [已隐藏]")
      .replace(/\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{8,}/gi, "[已隐藏]")
      .replace(/((?:api[-_]?key|authorization|password|access[-_]?token|secret|cookie|x-goog-api-key)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"'\\,;&}]+)/gi, "$1[已隐藏]")
  }

  function serialize(value: unknown, depth: number): string {
    return JSON.stringify(value, (key, item) => {
      if (/^(reasoning(_content|_details)?|thinking|thoughtSignature|thought_signature|signature|redacted_thinking)$/i.test(key)) return
      if (item && typeof item === "object" && (item.thought === true || ["thinking","redacted_thinking","reasoning"].includes(item.type))) return
      if (/^(authorization|proxy-authorization|cookie|set-cookie|password|token|key|.*api[-_]?key|.*secret|.*[-_]token)$/i.test(key)) return "[已隐藏]"
      if (typeof item !== "string") return item
      // OpenAI 把函数参数和工具结果编码成 JSON 字符串。逐层处理，避免带空格的凭据只遮掉前半段。
      if (depth < 3 && /^\s*[\[{]/.test(item) && /password|secret|key|token|cookie|authorization|thinking|thought|reasoning|signature/i.test(item)) {
        try { return serialize(JSON.parse(item), depth+1) } catch { /* 非 JSON 的工具输出按文本处理。 */ }
      }
      return mask(item)
    })
  }

  return value => {
    try {
      const data = serialize(value, 0)
      // 保留首尾，长请求的末尾通常是最新的工具结果。这里只限制日志，不改变实际的 HTTP 内容。
      if (!data) return ""
      if (data.length > 512_000) return JSON.stringify({ truncated: true, characters: data.length,
        start: data.slice(0, 256_000), end: data.slice(-256_000) })
      return data
    } catch { return JSON.stringify({ error: "记录内容无法序列化" }) }
  }
}

/** 只在本次请求闭包里使用密钥做精确遮盖，授权值和查询串不写入日志。 */
export function traceRequest(observe: ObserveHttp, url: string, headers: Record<string, string>, body: object) {
  const encode = logEncoder(Object.entries(headers).filter(([k]) => /authorization|api-key/i.test(k))
    .map(([, v]) => v.replace(/^Bearer /i, "")))
  let target = ""
  try {
    const parsed = new URL(url)
    target = JSON.parse(encode(parsed.origin + parsed.pathname))
    observe({ type: "request", url: target, encode, input: encode({ method: "POST", url: target,
      headers: { "content-type": "application/json", "anthropic-version": headers["anthropic-version"] }, body }) })
  } catch { /* 诊断失败不能打断请求。 */ }

  return (response?: Response, data?: unknown, cancelled?: boolean) => {
    try {
      const status = response?.status
      const ok = !!response?.ok && data !== undefined
      const allowed: Record<string, string> = {}
      for (const name of ["content-type","request-id","x-request-id","retry-after"]) {
        const value = response?.headers.get(name)
        if (value) allowed[name] = value
      }
      const payload = data as { usage?: Record<string, number>; usageMetadata?: Record<string, number> } | null
      const usage = payload?.usage
      const count = usage?.total_tokens ?? payload?.usageMetadata?.totalTokenCount ??
        (usage?.input_tokens != null && usage?.output_tokens != null
          ? usage.input_tokens + usage.output_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0)
          : undefined)
      const tokens = typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined
      // 错误页可能原样回显网关凭据，只展示状态和主流程归类后的错误。
      const error = cancelled ? "请求已取消" : !response ? "没有收到模型响应，请查看任务错误" :
        !response.ok ? "模型服务返回 HTTP " + status + "，已省略错误正文" : !ok ? "未能解析响应内容" : undefined
      const output = encode({ status, headers: allowed, body: ok ? data : undefined, error })
      observe({ type: "response", status, ok, output, tokens, cancelled })
    } catch { /* 观察者与实际请求独立。 */ }
  }
}
