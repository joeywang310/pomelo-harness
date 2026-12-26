import { lookup } from "node:dns/promises"
import { request as http } from "node:http"
import { request as https } from "node:https"
import { isIP } from "node:net"
import ipaddr from "ipaddr.js"
import pkg from "../../../package.json" with { type: "json" }

export interface Page {
  status: number
  body: string
  type: string
  location?: string
}
export type Transport = (url: URL, signal: AbortSignal, post?: { key: string; body: string }) => Promise<Page>

function host(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "")
}

function publicIP(address: string) {
  const ip = ipaddr.parse(address)
  if (ip.range() !== "unicast") return false
  // IPv6 限制到全球单播范围，排除本地、自定义 NAT、IPv4 映射和隧道地址。
  return ip.kind() === "ipv4" || (ip.toByteArray()[0] & 0xe0) === 0x20
}

export function publicURL(value: string, base?: URL) {
  const url = new URL(value, base)
  const name = host(url)
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port ||
    !name || /(^|\.)(localhost|local|internal|home|lan|onion)$/i.test(name) ||
    (isIP(name) ? !publicIP(name) : !name.includes("."))) {
    throw Error("Only public HTTP(S) URLs on standard ports without credentials are allowed.")
  }
  url.hash = ""
  return url
}

export async function addressFor(url: URL, signal: AbortSignal, resolve = lookup) {
  signal.throwIfAborted()
  const name = host(url)
  if (isIP(name)) {
    if (!publicIP(name)) throw Error("Non-public IP")
    return name
  }
  const records = await new Promise<{ address: string }[]>((done, fail) => {
    const cancel = () => fail(signal.reason)
    signal.addEventListener("abort", cancel, { once: true })
    resolve(name, { all: true }).then(done, fail).finally(() => signal.removeEventListener("abort", cancel))
  })
  if (!records.length || records.some(r => !publicIP(r.address))) throw Error("Non-public DNS address")
  return records.find(r => isIP(r.address) === 4)?.address ?? records[0].address
}

/**
 * 连接固定到刚刚校验的 IP，Host 和 TLS 证书仍对应原站点。
 * 不能简单地先做 DNS 检查再 fetch 原网址，第二次解析可能指向不同地址。
 * 不带 Cookie，不复用代理连接，不自动跳转。每个跳转都回到上层重新审批和解析。
 */
export const transport: Transport = async (url, signal, post) => {
  const address = await addressFor(url, signal)
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? https : http
    const req = send({
      hostname: address, servername: isIP(host(url)) ? undefined : host(url),
      path: url.pathname + url.search, method: post ? "POST" : "GET", agent: false, signal,
      headers: {
        Host: url.host, "User-Agent": "Pomelo/" + pkg.version, "Accept-Encoding": "identity",
        Accept: post ? "application/json" : "text/html,text/plain,text/markdown,application/json",
        ...(post ? { Authorization: "Bearer " + post.key, "Content-Type": "application/json" } : {})
      }
    }, response => {
      const status = response.statusCode ?? 0
      const type = response.headers["content-type"] ?? ""
      if (status < 200 || status >= 300) {
        resolve({ status, type, body: "", location: response.headers.location })
        response.destroy()
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      response.on("data", (chunk: Buffer) => {
        size += chunk.length
        if (size > 2_097_152) {
          reject(Error("Web response exceeds 2 MiB"))
          response.destroy()
        } else chunks.push(chunk)
      })
      response.on("error", reject)
      response.on("aborted", () => reject(Error("Incomplete web response")))
      response.on("end", () => {
        try {
          const encoding = /charset=["']?([\w-]+)/i.exec(type)?.[1] ?? "utf-8"
          resolve({ status, type, body: new TextDecoder(encoding).decode(Buffer.concat(chunks)) })
        } catch { reject(Error("Unsupported page encoding")) }
      })
    })
    req.on("error", reject)
    req.end(post?.body)
  })
}
