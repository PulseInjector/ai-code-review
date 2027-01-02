import { z } from "zod"

export const BUDGET_POLICY_VERSION = "segment-9-budget-v1"
export const sessionStepPolicy = Object.freeze({
  discovery: Object.freeze({ maxSteps: 16, checkpointRound: 3, submitOnlyAfterRound: 11, closingTurns: 1 }),
  verification: Object.freeze({ maxSteps: 12, checkpointRound: 3, submitOnlyAfterRound: 7, closingTurns: 1 }),
  trivialDiscovery: Object.freeze({ maxSteps: 8, checkpointRound: 2, submitOnlyAfterRound: 4, closingTurns: 1 }),
})
export type SessionStepPolicy = typeof sessionStepPolicy[keyof typeof sessionStepPolicy]

export const REVIEW_TIMEOUT_MS = 600_000
export const PUBLISH_TIMEOUT_MS = 120_000
export const budgetProfileSchema = z.enum(["new-only", "mixed", "old-only"])
export type BudgetProfile = z.infer<typeof budgetProfileSchema>
export const requestLimitsSchema = z.strictObject({
  requestMs: z.int().positive(), batchMs: z.int().positive(),
  batchAdmissionMs: z.int().positive(), sendAdmissionMs: z.int().positive(),
})
export const requestLimits = Object.freeze({ requestMs: 60_000, batchMs: 90_000, batchAdmissionMs: 30_000, sendAdmissionMs: 15_000 })

export function canStartBatch(now: number, deadline: number, minimumMs: number = requestLimits.batchAdmissionMs): boolean {
  return deadline - now >= minimumMs
}

export function scaledRequestLimits(timeoutMs: number) {
  const ratio = Math.min(1, timeoutMs / REVIEW_TIMEOUT_MS)
  return requestLimitsSchema.parse(Object.fromEntries(Object.entries(requestLimits).map(([key, value]) => [key, Math.max(1, Math.floor(value * ratio))])))
}

export function stageOffsets(timeoutMs: number, profile: BudgetProfile) {
  const ratio = Math.min(1, timeoutMs / REVIEW_TIMEOUT_MS)
  const analysis = timeoutMs - Math.max(3, Math.floor(30_000 * ratio))
  const verificationReserve = profile === "old-only" ? 0 : (profile === "mixed" ? 150_000 : 270_000) * ratio
  const discoveryReserve = profile === "mixed" ? 180_000 * ratio : 0
  return {
    prepare: Math.min(60_000, analysis),
    recheck: Math.floor(analysis - verificationReserve - discoveryReserve),
    discovery: Math.floor(analysis - verificationReserve),
    analysis,
    workerKill: timeoutMs - Math.max(1, Math.floor(10_000 * ratio)),
  }
}
