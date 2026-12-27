export const verdicts = ["未评价","直接可用","需要返工","未解决"] as const
export type Verdict = typeof verdicts[number]
