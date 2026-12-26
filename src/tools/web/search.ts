import { z } from "zod"
import { clip } from "../shared"
import { publicURL, transport, type Transport } from "./transport"

export const searchInput = z.strictObject({
  query: z.string().trim().min(1).max(400),
  max_results: z.int().min(1).max(10).optional(),
  domains: z.array(z.string().max(253).regex(/^[\w.-]+\.[a-z]+$/i)).max(8).optional(),
  recency_days: z.int().min(1).max(3650).optional()
})
type Query = z.infer<typeof searchInput>
interface Result { title: string; url: string; snippet: string; published_at?: string }

export interface SearchProvider {
  readonly name: string
  search(query: Query, signal: AbortSignal): Promise<Result[]>
}

const response = z.object({
  results: z.array(z.object({
    title: z.string(), url: z.string(), content: z.string(), published_date: z.string().nullish()
  }))
})

// 搜索密钥只允许发往固定官方接口。禁止跟随携带鉴权头的重定向，也不回显错误正文。
export function tavily(key: string, send: Transport = transport): SearchProvider {
  if (!key.trim() || /[\r\n]/.test(key)) throw Error("Invalid Tavily key")
  return {
    name: "Tavily",
    async search({ query, domains, max_results = 5, recency_days }, signal) {
      const body = JSON.stringify({
        query, max_results, include_domains: domains, search_depth: "basic", include_published_date: true,
        start_date: recency_days ? new Date(Date.now() - recency_days * 86_400_000).toISOString().slice(0, 10) : undefined
      })
      const page = await send(new URL("https://api.tavily.com/search"), signal, { key, body })
        .catch(() => { throw Error("Tavily connection failed") })
      if (page.status !== 200) throw Error("Tavily HTTP " + page.status)
      let data
      try { data = response.parse(JSON.parse(page.body.replaceAll(key, "[redacted]"))) }
      catch { throw Error("Invalid Tavily response") }
      return data.results.slice(0, max_results).flatMap(item => {
        try {
          const url = publicURL(item.url).href
          return [{ title: clip(item.title, 300), url, snippet: clip(item.content, 1200), published_at: item.published_date ?? undefined }]
        } catch { return [] }
      })
    }
  }
}
