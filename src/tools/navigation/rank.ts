import type { SymbolInfo } from "./syntax"

interface Entry {
  path: string
  symbols: SymbolInfo[]
  references: Map<string, number[]>
}

// 文件引用图上的个性化 PageRank。只用类型名建边，避免同名 getter 等制造大量伪关联。
// 类型重名只能作为启发式线索，不据此判定 Java 类型或排除其他候选。
export function referenceRank(entries: Entry[], tokens: Set<string>, paths: string[]) {
  const n = entries.length
  const scores = new Map<string, number>()
  if (!n) return scores
  const definitions = new Map<string, Set<number>>()
  const seed = entries.map(({path, symbols}, i) => {
    for (const s of symbols) {
      if (!["class","interface","record","enum","annotation_type"].includes(s.kind)) continue
      const files = definitions.get(s.name) ?? new Set<number>()
      files.add(i)
      definitions.set(s.name, files)
    }
    return Number(paths.includes(path) || symbols.some(s => tokens.has(s.name)))
  })
  const total = seed.reduce<number>((sum, x) => sum + x, 0)
  const start = seed.map(x => total ? x / total : 1 / n)
  const graph = entries.map(({references}, from) => {
    const targets = new Map<number, number>()
    let weight = 0
    for (const [name, positions] of references) {
      const matches = definitions.get(name)
      if (!matches || matches.size > 8) continue
      const value = Math.sqrt(positions.length / 2) / matches.size
      for (const to of matches) {
        if (from === to) continue
        targets.set(to, (targets.get(to) ?? 0) + value)
        weight += value
      }
    }
    for (const [to, value] of targets) targets.set(to, value / weight)
    return targets
  })
  let rank = start
  for (let round = 0; round < 20; round++) {
    const next = new Float64Array(n)
    let restart = 0.15
    for (let i = 0; i < n; i++) {
      const mass = 0.85 * rank[i]
      if (!graph[i].size) restart += mass
      for (const [to, fraction] of graph[i]) next[to] += mass * fraction
    }
    let delta = 0
    rank = start.map((p, i) => {
      const value = next[i] + restart * p
      delta += Math.abs(value - rank[i])
      return value
    })
    if (delta < 1e-6) break
  }
  entries.forEach((entry, i) => scores.set(entry.path, rank[i]))
  return scores
}
