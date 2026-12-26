import { useState } from "react"
import type { View } from "../../protocol"
import { send, toast } from "../store"

export function SearchSettings({ search }: { search: View["search"] }) {
  const [key, edit] = useState("")
  const [remember, change] = useState(search.auth === "saved")
  async function save(off = false) {
    const auth = off ? "off" : remember ? "saved" : "session"
    const result = await send({ type: "settings", input: { action: "search", auth, key: off ? "" : key.trim() } })
    if (result !== undefined) {
      edit("")
      toast(off ? "已关闭网页搜索" : "已保存搜索配置")
    }
  }
  return <form className="agent-preset" onSubmit={e => { e.preventDefault(); save() }}>
    <h2>联网工具</h2>
    <p className="intro">只读模式不联网。逐次确认时会展示待发送的查询或网址，完全权限会直接访问。</p>
    <h3>读取网页 · WebFetch</h3>
    <p>读取公开 HTTP 和 HTTPS 页面的正文，无需密钥。结果在当前会话缓存 5 分钟。不会加载脚本或使用浏览器登录信息。</p>
    <h3>搜索网页 · Tavily</h3>
    <p>{search.ready ? "已配置" + (!search.auth ? " · 来自 TAVILY_API_KEY" : search.auth === "saved" ? " · 已加密保存" : " · 仅本次运行") :
      "未启用。填写搜索密钥后，模型才可以调用 web_search。"}</p>
    <p>查询会发送至 api.tavily.com，搜索服务可能单独收费。搜索与网页正文会返回当前模型。</p>
    <label className="search-key">Tavily API 密钥
      <input type="password" className="field" autoComplete="off" value={key} maxLength={4096}
        placeholder={search.ready ? "输入新密钥以替换" : "请输入密钥"} onChange={e => edit(e.target.value)}/>
    </label>
    <label className="choice"><input type="checkbox" checked={remember} onChange={e => change(e.target.checked)}/>在本机加密保存搜索密钥</label>
    <div className="actions">
      {(search.ready || search.auth === "saved") && <button type="button" className="secondary" onClick={() => save(true)}>关闭并清除密钥</button>}
      <button disabled={!key.trim()} className="primary">保存搜索配置</button>
    </div>
  </form>
}
