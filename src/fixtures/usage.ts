import type { Usage } from "../usage"
export const knownUsage = (input: number, output: number): Extract<Usage, { kind: "known" }> => ({
  kind: "known", uncachedInput: input, cacheRead: 0, cacheWrite: 0, visibleOutput: output, reasoningOutput: 0,
  evidence: "aggregate", missing: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, visibleOutput: 0, reasoningOutput: 0 },
})
