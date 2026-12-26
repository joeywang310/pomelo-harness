import { Parser } from "htmlparser2"

const hidden = new Set(["head", "script", "style", "noscript", "svg", "nav", "footer", "aside", "form", "template", "iframe"])
const blocks = new Set(["article", "main", "div", "section", "p", "li", "br", "tr", "pre", "blockquote"])

/**
 * 流式提取正文，不启动浏览器、不执行 JS、不加载链接资源。
 * 保留标题、列表、代码和链接地址，使模型可以继续读取指定章节和原始来源。
 */
export function pageText(html: string, url: URL, markdown: boolean) {
  const parts: string[] = []
  const links: string[] = []
  let linkBudget = 524288
  let skipping = 0, code = 0
  const parser = new Parser({
    onopentag(tag, attrs) {
      if (skipping || hidden.has(tag) || "hidden" in attrs || attrs["aria-hidden"] === "true") {
        skipping++
        return
      }
      if (/^h[1-6]$/.test(tag)) parts.push("\n\n", markdown ? "#".repeat(Number(tag[1])) + " " : "")
      if (blocks.has(tag)) parts.push("\n")
      if (tag === "li" && markdown) parts.push("- ")
      if (tag === "pre") {
        code++
        if (markdown) parts.push("```\n")
      }
      if (tag === "a" && markdown) {
        let href = ""
        try {
          const link = new URL(attrs.href ?? "", url)
          if (attrs.href && ["https:", "http:"].includes(link.protocol) && !link.username && !link.password) href = link.href
        } catch { /* 畸形链接只保留文字。 */ }
        if (href.length > linkBudget) href = ""
        linkBudget -= href.length
        links.push(href)
        if (href) parts.push("[")
      }
    },
    ontext(text) {
      if (!skipping) parts.push(code ? text : text.replace(/\s+/g, " "))
    },
    onclosetag(tag) {
      if (skipping) { skipping--; return }
      if (tag === "pre") {
        code--
        if (markdown) parts.push("\n```")
      }
      if (tag === "a" && markdown) {
        const href = links.pop()
        if (href) parts.push("](", href, ")")
      }
      if (tag === "td" || tag === "th") parts.push(" | ")
      if (blocks.has(tag) || /^h[1-6]$/.test(tag)) parts.push("\n")
    }
  })
  parser.end(html)
  return parts.join("").replace(/\n{3,}/g, "\n\n").trim()
}
