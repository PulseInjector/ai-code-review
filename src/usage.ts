import { z } from "zod"

export const tokenCategories = ["uncachedInput", "cacheRead", "cacheWrite", "visibleOutput", "reasoningOutput"] as const
const count = z.int().nonnegative().nullable()
const missingCountsSchema = z.strictObject({ uncachedInput: z.int().nonnegative(), cacheRead: z.int().nonnegative(), cacheWrite: z.int().nonnegative(), visibleOutput: z.int().nonnegative(), reasoningOutput: z.int().nonnegative() })
const knownUsageSchema = z.strictObject({ kind: z.literal("known"), uncachedInput: count, cacheRead: count, cacheWrite: count, visibleOutput: count, reasoningOutput: count,
  evidence: z.enum(["provider-fields", "unavailable", "aggregate", "no-requests"]), missing: missingCountsSchema,
}).refine((usage) => tokenCategories.every((key) => (usage[key] !== null || usage.missing[key] > 0) && (usage.evidence !== "no-requests" || usage[key] === 0 && usage.missing[key] === 0)), "usage categories must retain missing evidence")
export const usageSchema = z.discriminatedUnion("kind", [
  knownUsageSchema,
  z.strictObject({ kind: z.literal("unknown"), reason: z.string().min(1).max(2_000), settled: knownUsageSchema.optional() }),
])
export type Usage = z.infer<typeof usageSchema>
export const emptyUsage = (): Extract<Usage, { kind: "known" }> => ({ kind: "known", uncachedInput: 0, cacheRead: 0, cacheWrite: 0, visibleOutput: 0, reasoningOutput: 0, evidence: "no-requests", missing: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, visibleOutput: 0, reasoningOutput: 0 } })
export const unavailableUsage = (): Extract<Usage, { kind: "known" }> => ({ kind: "known", uncachedInput: null, cacheRead: null, cacheWrite: null, visibleOutput: null, reasoningOutput: null, evidence: "unavailable", missing: { uncachedInput: 1, cacheRead: 1, cacheWrite: 1, visibleOutput: 1, reasoningOutput: 1 } })
export function aggregateUsage(values: readonly Usage[]): Usage {
  const result = emptyUsage()
  result.evidence = values.length ? "aggregate" : "no-requests"
  let unknown: Extract<Usage, { kind: "unknown" }> | undefined
  let knownSessions = 0
  for (const value of values) {
    const settled = value.kind === "unknown" ? value.settled : value
    if (value.kind === "unknown") unknown ??= value
    if (settled) knownSessions++
    for (const key of tokenCategories) {
      result.missing[key] += settled?.missing[key] ?? 1
      if (settled?.[key] != null) result[key] = (result[key] ?? 0) + settled[key]
    }
  }
  for (const key of tokenCategories) if (values.length && values.every((value) => (value.kind === "known" ? value[key] : value.settled?.[key]) == null)) result[key] = null
  return unknown ? knownSessions ? { kind: "unknown", reason: unknown.reason, settled: result } : unknown : result
}
export function usageTotals(usage: Usage): { inputTokens: number; outputTokens: number } | null {
  if (usage.kind === "unknown" || tokenCategories.some((key) => usage[key] === null || usage.missing[key] > 0)) return null
  if (usage.uncachedInput === null || usage.cacheRead === null || usage.cacheWrite === null || usage.visibleOutput === null || usage.reasoningOutput === null) return null
  return { inputTokens: usage.uncachedInput + usage.cacheRead + usage.cacheWrite, outputTokens: usage.visibleOutput + usage.reasoningOutput }
}
export function describeUsage(usage: Usage): string {
  if (usage.kind === "unknown") return `unknown (${usage.reason})`
  return tokenCategories.map((key) => `${key}: ${usage[key] === null ? "unavailable" : usage[key]}${usage.missing[key] ? ` (${usage.missing[key]} unavailable)` : ""}`).join(", ")
}
