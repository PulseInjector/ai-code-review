import { usageSchema } from "./usage"
import { exclusionSchema, incompletePathSchema, skipSchema } from "./coverage"
import { canonicalJson } from "./canonical-json"
import { createHash } from "node:crypto"
import { z } from "zod"
import { reviewScopeSchema } from "./scope"
import { findingIdSchema } from "./identity"

const shaSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
export const identifierSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
export const textSchema = z.string().trim().min(1).max(2_000)

export const relativePathSchema = z.string().min(1).max(1_024).refine((path) => {
  if (path.includes("\\") || path.includes("\0") || path.startsWith("/")) return false
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
}, "expected a normalized relative POSIX path")

export const snapshotSchema = z.strictObject({
  baseSha: shaSchema,
  headSha: shaSchema,
  mergeBaseSha: shaSchema,
})

export const codeReferenceSchema = z.strictObject({
  side: z.enum(["merge-base", "head"]),
  path: relativePathSchema,
  startLine: z.int().positive(),
  endLine: z.int().positive(),
  excerpt: z.string().min(1).max(500),
}).refine((reference) => reference.endLine >= reference.startLine, {
  message: "endLine must be at least startLine",
  path: ["endLine"],
})

export const candidateSchema = z.strictObject({
  id: identifierSchema,
  changeLocation: codeReferenceSchema,
  trigger: textSchema,
  consequence: textSchema,
  rootCause: textSchema,
  citations: z.array(codeReferenceSchema).min(1).max(12),
})

const verificationFields = {
  candidateId: identifierSchema,
  reason: textSchema,
}

const keptVerificationSchema = z.strictObject({
  ...verificationFields,
  decision: z.literal("keep"),
  evidence: z.array(codeReferenceSchema).min(1).max(12),
  match: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("new"), reason: textSchema }),
    z.strictObject({ kind: z.literal("existing"), findingId: findingIdSchema, reason: textSchema }),
    z.strictObject({ kind: z.literal("unknown"), reason: textSchema }),
  ]).optional(),
})

export const verificationSchema = z.discriminatedUnion("decision", [
  keptVerificationSchema,
  z.strictObject({
    ...verificationFields,
    decision: z.literal("reject"),
    evidence: z.array(codeReferenceSchema).min(1).max(12),
  }),
  z.strictObject({
    ...verificationFields,
    decision: z.literal("unknown"),
    evidence: z.array(codeReferenceSchema).max(12),
  }),
])

export const discoveryOutputSchema = z.strictObject({
  candidates: z.array(candidateSchema).max(8),
}).refine((output) => new Set(output.candidates.map((candidate) => candidate.id)).size === output.candidates.length, {
  message: "candidate IDs must be unique",
  path: ["candidates"],
})

export const verificationOutputSchema = z.strictObject({
  verifications: z.array(verificationSchema).max(8),
}).refine((output) => new Set(output.verifications.map((verification) => verification.candidateId)).size ===
  output.verifications.length, {
  message: "verification candidate IDs must be unique",
  path: ["verifications"],
})

export const verifiedIssueSchema = z.strictObject({
  candidate: candidateSchema,
  verification: keptVerificationSchema,
}).refine((issue) => issue.verification.candidateId === issue.candidate.id, {
  message: "a published issue requires a matching keep verification",
})

export const coverageSchema = z.strictObject({
  includedPaths: z.array(relativePathSchema),
  excludedPaths: z.array(exclusionSchema),
  incompletePaths: z.array(incompletePathSchema),
  unverifiedCandidateIds: z.array(identifierSchema),
  unpublishedCandidateIds: z.array(identifierSchema).default([]),
  notes: z.array(textSchema),
}).refine((coverage) => !coverage.excludedPaths.some(({ path }) => coverage.incompletePaths.some((entry) => entry.path === path)), "excluded and incomplete paths must be disjoint")

const stageErrorSchema = z.strictObject({
  stage: z.enum(["input", "preparation", "discovery", "verification", "report"]),
  code: identifierSchema,
  message: textSchema,
})

export const MAX_PUBLISHED_ISSUES = 5

// These refinements are shared by the legacy local result and the widened PR result, so both
// boundaries reject the same terminal-state contradictions. The predicates take structural
// supertypes of both inferred outputs.
export function deriveReviewStatus(result: {
  coverage: { incompletePaths: readonly unknown[]; unverifiedCandidateIds: readonly unknown[]; unpublishedCandidateIds: readonly unknown[] }
  stageErrors: readonly unknown[]
}, pendingToolPages = 0): "complete" | "partial" {
  return pendingToolPages === 0 && result.coverage.incompletePaths.length === 0 &&
    result.coverage.unverifiedCandidateIds.length === 0 && result.coverage.unpublishedCandidateIds.length === 0 &&
    result.stageErrors.length === 0 ? "complete" : "partial"
}

export const completeResultCoversAllWork = (result: Parameters<typeof deriveReviewStatus>[0] & { status: string }): boolean =>
  result.status !== "complete" || deriveReviewStatus(result) === "complete"

export const terminalResultPublishesNoIssues = (result: { status: string; issues: readonly unknown[] }): boolean =>
  (result.status !== "failed" && result.status !== "skipped") || result.issues.length === 0

export const reviewResultObjectSchema = z.strictObject({
  runId: identifierSchema,
  snapshot: snapshotSchema,
  scope: reviewScopeSchema.nullable(),
  status: z.enum(["complete", "partial", "failed", "skipped"]),
  skip: skipSchema.nullable().default(null),
  issues: z.array(verifiedIssueSchema).max(MAX_PUBLISHED_ISSUES),
  coverage: coverageSchema,
  stageErrors: z.array(stageErrorSchema),
  usage: usageSchema,
  versions: z.strictObject({
    program: textSchema,
    sdk: textSchema,
    config: textSchema,
    discoverPrompt: textSchema,
    verifyPrompt: textSchema,
  }),
  durationMs: z.int().nonnegative(),
})

export function validSkipState(result: { status: string; skip: z.infer<typeof skipSchema> | null; coverage: { incompletePaths: readonly unknown[]; unverifiedCandidateIds: readonly unknown[]; unpublishedCandidateIds: readonly unknown[] }; stageErrors: readonly unknown[] }): boolean {
  return (result.status === "skipped") === (result.skip !== null) && (result.skip === null || deriveReviewStatus(result) === "complete")
}

export const reviewResultSchema = reviewResultObjectSchema
  .refine(completeResultCoversAllWork, {
    message: "complete results cannot have uncovered work or stage errors",
  }).refine(validSkipState, { message: "skip must match skipped terminal state with no incomplete work" }).refine(terminalResultPublishesNoIssues, {
    message: "failed and skipped results cannot publish issues",
  })

export type Snapshot = z.infer<typeof snapshotSchema>
export type CodeReference = z.infer<typeof codeReferenceSchema>
export type Candidate = z.infer<typeof candidateSchema>
export type DiscoveryOutput = z.infer<typeof discoveryOutputSchema>
export type Verification = z.infer<typeof verificationSchema>
export type KeptVerification = z.infer<typeof keptVerificationSchema>
export type VerificationOutput = z.infer<typeof verificationOutputSchema>
export type ReviewResult = z.infer<typeof reviewResultSchema>

export type PublishedIssue = { candidate: Candidate; verification: KeptVerification }

export function canonicalCandidateContent(candidate: Candidate): string {
  const { id: _id, ...content } = candidate
  return canonicalJson({ ...content, rootCause: candidate.rootCause.trim().replace(/\s+/gu, " ").toLowerCase(), citations: [...candidate.citations].sort((a, b) => Buffer.compare(Buffer.from(canonicalJson(a)), Buffer.from(canonicalJson(b)))) })
}
export function candidateDigest(candidate: Candidate): string { return createHash("sha256").update(canonicalCandidateContent(candidate)).digest("hex") }
export function compareCandidates(left: Candidate, right: Candidate): number {
  const a = left.changeLocation, b = right.changeLocation
  return Buffer.compare(Buffer.from(a.side), Buffer.from(b.side)) || Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)) || a.startLine - b.startLine || a.endLine - b.endLine || Buffer.compare(Buffer.from(left.rootCause.trim().replace(/\s+/gu, " ").toLowerCase()), Buffer.from(right.rootCause.trim().replace(/\s+/gu, " ").toLowerCase())) || Buffer.compare(Buffer.from(candidateDigest(left)), Buffer.from(candidateDigest(right)))
}
export function canonicalizeCandidates(candidates: readonly Candidate[], snapshot: Snapshot): { candidates: Candidate[]; occurrences: { occurrenceId: string; canonicalId: string; modelId: string }[] } {
  const occurrences: { occurrenceId: string; canonicalId: string; modelId: string }[] = [], counts = new Map<string, number>()
  const canonical = [...candidates].sort(compareCandidates).map((candidate) => {
    const digest = createHash("sha256").update(canonicalJson(snapshot)).update(canonicalCandidateContent(candidate)).digest("hex").slice(0, 40)
    const number = (counts.get(digest) ?? 0) + 1; counts.set(digest, number)
    const canonicalId = `c-${digest}`, occurrenceId = `${canonicalId}-${number}`
    occurrences.push({ occurrenceId, canonicalId, modelId: candidate.id })
    return candidate
  })
  return { candidates: canonical, occurrences }
}

export type DisplaySelection = { displayed: Candidate[]; duplicateIds: string[]; cappedIds: string[] }
export function selectDisplayCandidates(candidates: readonly Candidate[]): DisplaySelection {
  const seen = new Set<string>(), unique: Candidate[] = [], duplicateIds: string[] = []
  for (const candidate of [...candidates].sort(compareCandidates)) {
    const key = JSON.stringify([candidate.changeLocation.side, candidate.changeLocation.path, candidate.changeLocation.startLine, candidate.changeLocation.endLine, candidate.rootCause.trim().replace(/\s+/gu, " ").toLowerCase()])
    if (seen.has(key)) duplicateIds.push(candidate.id)
    else { seen.add(key); unique.push(candidate) }
  }
  return { displayed: unique.slice(0, MAX_PUBLISHED_ISSUES), duplicateIds, cappedIds: unique.slice(MAX_PUBLISHED_ISSUES).map(({ id }) => id) }
}

// The assembler and the PR checkpoint reducer must publish accepted keeps identically: canonical
// content order, deduplicated by change location and normalized root cause, capped for publication, with
// keeps past the cap reported as unpublished instead of silently dropped.
export function deriveKeepPublication(candidates: readonly Candidate[], verifications: readonly Verification[]): {
  published: PublishedIssue[]
  unpublishedCandidateIds: string[]
  duplicateCandidateIds: string[]
} {
  const byId = new Map(verifications.map((verification) => [verification.candidateId, verification]))
  const kept: PublishedIssue[] = []
  for (const candidate of candidates) {
    const verification = byId.get(candidate.id)
    if (verification?.decision !== "keep") continue
    kept.push({ candidate, verification })
  }
  const selection = selectDisplayCandidates(kept.map(({ candidate }) => candidate))
  const displayed = new Set(selection.displayed.map(({ id }) => id))
  return {
    published: kept.filter(({ candidate }) => displayed.has(candidate.id)).sort((left, right) => compareCandidates(left.candidate, right.candidate)),
    unpublishedCandidateIds: selection.cappedIds,
    duplicateCandidateIds: selection.duplicateIds,
  }
}

// An empty file has zero lines, and a trailing newline does not add one.
export const splitLines = (source: string): string[] =>
  source === "" ? [] : source.replace(/\r?\n$/u, "").split(/\r?\n/u)

export const parseSnapshot = (value: unknown): Snapshot => snapshotSchema.parse(value)
export const parseCandidate = (value: unknown): Candidate => candidateSchema.parse(value)
export const parseDiscoveryOutput = (value: unknown): DiscoveryOutput => discoveryOutputSchema.parse(value)
export const parseVerification = (value: unknown): Verification => verificationSchema.parse(value)
export const parseVerificationOutput = (value: unknown): VerificationOutput => verificationOutputSchema.parse(value)
export const parseReviewResult = (value: unknown): ReviewResult => reviewResultSchema.parse(value)
