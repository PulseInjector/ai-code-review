import { sessionStepPolicy } from "./budget-policy"
import { z } from "zod"
import { hashJson } from "./canonical-json"
import { compareCandidates, canonicalCandidateContent, canonicalizeCandidates, candidateSchema, snapshotSchema, type Candidate, type Snapshot } from "./contracts"
import type { ContextManifest } from "./context"

export const SPECIALISTS = [
  { id: "boundary", prefix: "B", prompt: "specialists/boundary.md", concern: "null and boundary safety" },
  { id: "logic", prefix: "L", prompt: "specialists/logic.md", concern: "branch, filter, and control flow" },
  { id: "contract", prefix: "C", prompt: "specialists/contract.md", concern: "return compatibility and computed results" },
] as const
export const specialistSchema = z.enum(SPECIALISTS.map(({ id }) => id))
export type Specialist = z.infer<typeof specialistSchema>
export const discoveryPolicySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("monolithic") }),
  z.strictObject({ kind: z.literal("tiered-specialists"), classifierVersion: z.literal("scope-v1") }),
  z.strictObject({ kind: z.literal("forced-specialists") }),
])
export type DiscoveryPolicy = z.infer<typeof discoveryPolicySchema>
const tierSchema = z.enum(["trivial", "lite", "full"])
export const plannedDiscoverySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none"), reason: z.enum(["no-changes", "all-omitted"]) }),
  z.strictObject({ kind: z.literal("monolithic"), tier: tierSchema, maxSteps: z.union([z.literal(sessionStepPolicy.trivialDiscovery.maxSteps), z.literal(sessionStepPolicy.discovery.maxSteps)]), reasons: z.array(z.string()) }),
  z.strictObject({ kind: z.literal("specialists"), tier: tierSchema, roles: z.array(specialistSchema).length(SPECIALISTS.length), maxStepsPerRole: z.literal(sessionStepPolicy.discovery.maxSteps), reasons: z.array(z.string()) })
    .refine(({ roles }) => roles.every((role, index) => role === SPECIALISTS[index]?.id), "specialists must match the canonical registry"),
])
export type PlannedDiscovery = z.infer<typeof plannedDiscoverySchema>
export const specialistObservationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("complete"), role: specialistSchema, candidates: z.array(candidateSchema).max(8) }),
  z.strictObject({ kind: z.literal("incomplete"), role: specialistSchema, cause: z.enum(["budget-truncated", "timeout", "request-limit", "invalid-output", "not-started"]), message: z.string().min(1) }),
])
export type SpecialistObservation = z.infer<typeof specialistObservationSchema>
export type CandidateOrigin = { role: "monolithic" | Specialist; localId: string; contentDigest: string }
export type CandidateDisposition =
  | { kind: "admitted"; candidateId: string; origins: CandidateOrigin[] }
  | { kind: "exact-duplicate"; origin: CandidateOrigin; retainedId: string }
  | { kind: "candidate-cap"; candidate: Candidate; origins: CandidateOrigin[] }
export type DiscoveryMerge = { rawCandidates: Candidate[]; identities: ReturnType<typeof canonicalizeCandidates>["occurrences"]; candidates: Candidate[]; dispositions: CandidateDisposition[]; incompleteRoles: Extract<SpecialistObservation, { kind: "incomplete" }>[] }
export const specialistSessionName = (role: Specialist) => `discover-${role}`
export const specialistSessionNameSchema = z.string().regex(new RegExp(`^discover-(${specialistSchema.options.join("|")})$`, "u"))

export function planDiscovery({ context, policy }: { context: ContextManifest; policy: DiscoveryPolicy }): PlannedDiscovery {
  if (!context.changes.length) return { kind: "none", reason: "no-changes" }
  if (!context.changes.some(({ included }) => included)) return { kind: "none", reason: "all-omitted" }
  const document = (path: string) => /(?:\.(?:md|txt|rst)|(?:^|\/)(?:LICENSE|NOTICE|\.gitignore))$/iu.test(path)
  const code = context.changes.filter((change) => !document(change.newPath ?? change.oldPath ?? ""))
  const moved = context.changes.some(({ status }) => /^[RD]/u.test(status))
  const statsComplete = context.changes.every(({ patchStats }) => patchStats !== undefined)
  const changedLines = context.changes.reduce((sum, { patchStats }) => sum + (patchStats?.changedLines ?? 0), 0)
  const tier = context.status === "partial" ? "full" : code.length === 0 && !moved ? "trivial"
    : code.length <= 2 && changedLines <= 60 && statsComplete && !moved ? "lite" : "full"
  const reasons = [context.status === "partial" ? "partial-context" : moved ? "rename-or-delete" : `${code.length} code files, ${statsComplete ? changedLines : "unknown"} changed lines`]
  if (policy.kind === "forced-specialists" || policy.kind === "tiered-specialists" && tier === "full") {
    return { kind: "specialists", tier, roles: SPECIALISTS.map(({ id }) => id), maxStepsPerRole: sessionStepPolicy.discovery.maxSteps, reasons }
  }
  return { kind: "monolithic", tier, maxSteps: policy.kind === "tiered-specialists" && tier === "trivial" ? sessionStepPolicy.trivialDiscovery.maxSteps : sessionStepPolicy.discovery.maxSteps, reasons }
}

export function mergeDiscovery({ snapshot, planned, observations }: { snapshot: Snapshot; planned: PlannedDiscovery; observations: readonly SpecialistObservation[] }): DiscoveryMerge {
  snapshotSchema.parse(snapshot)
  if (planned.kind !== "specialists") throw new Error("specialist merge requires a specialist plan")
  plannedDiscoverySchema.parse(planned)
  const checked = observations.map((observation) => specialistObservationSchema.parse(observation))
  if (checked.length !== planned.roles.length || planned.roles.some((role) => checked.filter((entry) => entry.role === role).length !== 1)) throw new Error("expected exactly one observation per planned specialist")
  const queues = SPECIALISTS.map((spec) => {
    const observation = checked.find(({ role }) => role === spec.id)!
    return observation.kind === "complete" ? [...observation.candidates].sort(compareCandidates).map((candidate, index) => ({
      candidate: { ...candidate, id: `${spec.prefix}-${index + 1}` },
      origin: { role: spec.id, localId: candidate.id, contentDigest: hashJson([snapshot, canonicalCandidateContent(candidate)]) },
    })) : []
  })
  const candidates: Candidate[] = [], dispositions: CandidateDisposition[] = []
  const seen = new Map<string, { id: string; origins: CandidateOrigin[] }>()
  for (let index = 0; index < Math.max(0, ...queues.map((queue) => queue.length)); index++) {
    for (const queue of queues) {
      const item = queue[index]
      if (!item) continue
      const { candidate, origin } = item, location = candidate.changeLocation
      const key = JSON.stringify([location.side, location.path, location.startLine, location.endLine, candidate.rootCause.trim().replace(/\s+/gu, " ").toLowerCase()])
      const previous = seen.get(key)
      if (previous) { previous.origins.push(origin); dispositions.push({ kind: "exact-duplicate", origin, retainedId: previous.id }); continue }
      const origins: CandidateOrigin[] = [origin]
      seen.set(key, { id: candidate.id, origins })
      if (candidates.length === 8) dispositions.push({ kind: "candidate-cap", candidate, origins })
      else { candidates.push(candidate); dispositions.push({ kind: "admitted", candidateId: candidate.id, origins }) }
    }
  }
  const rawCandidates = queues.flat().map(({ candidate }) => candidate)
  return { rawCandidates, identities: canonicalizeCandidates(rawCandidates, snapshot).occurrences, candidates, dispositions, incompleteRoles: checked.filter((entry): entry is Extract<SpecialistObservation, { kind: "incomplete" }> => entry.kind === "incomplete") }
}
