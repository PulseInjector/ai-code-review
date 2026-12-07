import { z } from "zod"

// The single current persisted storage schema, decoupled from live in-memory
// domain types. Do not add defaults, coercions, trims, or value transforms
// before hash verification.
const gitShaSchema = z.string().regex(/^[0-9a-f]{40}$/).brand<"GitSha">()
const digestSchema = z.string().regex(/^[0-9a-f]{64}$/).brand<"Sha256">()
const findingIdSchema = z.string().regex(/^G[0-9a-f]{64}-[1-9][0-9]*$/).brand<"FindingId">()
const scopeFallbackReasonSchema = z.enum([
  "state-rebuilt", "no-checkpoint", "config-changed", "base-changed", "merge-base-changed",
  "history-missing", "non-ancestor",
])

const scopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("incremental"), fromSha: gitShaSchema, toSha: gitShaSchema,
    priorCheckpointHead: gitShaSchema, reviewFingerprint: digestSchema, fallbackReason: z.null(), diagnostics: z.array(scopeFallbackReasonSchema) }),
  z.strictObject({ kind: z.literal("full"), fromSha: gitShaSchema, toSha: gitShaSchema,
    priorCheckpointHead: gitShaSchema.nullable(), reviewFingerprint: digestSchema, fallbackReason: scopeFallbackReasonSchema, diagnostics: z.array(scopeFallbackReasonSchema) }),
])

const shaSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
const identifierSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
const textSchema = z.string().min(1).max(2_000)

const relativePathSchema = z.string().min(1).max(1_024).refine((path) => {
  if (path.includes("\\") || path.includes("\0") || path.startsWith("/")) return false
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
}, "expected a normalized relative POSIX path")

const snapshotSchema = z.strictObject({
  baseSha: shaSchema,
  headSha: shaSchema,
  mergeBaseSha: shaSchema,
})

const codeReferenceSchema = z.strictObject({
  side: z.enum(["merge-base", "head"]),
  path: relativePathSchema,
  startLine: z.int().positive(),
  endLine: z.int().positive(),
  excerpt: z.string().min(1).max(500),
}).refine((reference) => reference.endLine >= reference.startLine, {
  message: "endLine must be at least startLine",
  path: ["endLine"],
})

export const historyCandidateSchema = z.strictObject({
  id: identifierSchema,
  changeLocation: codeReferenceSchema,
  trigger: textSchema,
  consequence: textSchema,
  rootCause: textSchema,
  citations: z.array(codeReferenceSchema).min(1).max(12),
}).refine((candidate) => candidate.changeLocation.side === "head", {
  message: "changeLocation must refer to head",
  path: ["changeLocation", "side"],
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

export const historyVerificationSchema = z.discriminatedUnion("decision", [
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

const verifiedIssueSchema = z.strictObject({
  candidate: historyCandidateSchema,
  verification: keptVerificationSchema,
}).refine((issue) => issue.verification.candidateId === issue.candidate.id, {
  message: "a published issue requires a matching keep verification",
})

const coverageSchema = z.strictObject({
  includedPaths: z.array(relativePathSchema),
  omittedPaths: z.array(z.string().min(1)),
  unverifiedCandidateIds: z.array(identifierSchema),
  unpublishedCandidateIds: z.array(identifierSchema).optional(),
  notes: z.array(textSchema),
})

const stageErrorSchema = z.strictObject({
  stage: z.enum(["input", "preparation", "discovery", "verification", "report"]),
  code: identifierSchema,
  message: textSchema,
})

const resultUsageSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("known"),
    inputTokens: z.int().nonnegative(),
    outputTokens: z.int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal("unknown"),
    reason: textSchema,
  }),
])

const reviewResultObjectSchema = z.strictObject({
  runId: identifierSchema,
  snapshot: snapshotSchema,
  scope: scopeSchema.nullable(),
  status: z.enum(["complete", "partial", "failed", "skipped"]),
  issues: z.array(verifiedIssueSchema).max(5),
  coverage: coverageSchema,
  stageErrors: z.array(stageErrorSchema),
  usage: resultUsageSchema,
  versions: z.strictObject({
    program: textSchema,
    sdk: textSchema,
    config: textSchema,
    discoverPrompt: textSchema,
    verifyPrompt: textSchema,
  }),
  durationMs: z.int().nonnegative(),
})

export const historyReviewResultSchema = reviewResultObjectSchema
  .refine((value) => value.status !== "complete" || value.coverage.omittedPaths.length === 0 && value.coverage.unverifiedCandidateIds.length === 0 && (value.coverage.unpublishedCandidateIds?.length ?? 0) === 0 && value.coverage.notes.length === 0 && value.stageErrors.length === 0, "complete results cannot have uncovered work or stage errors")
  .refine((value) => !["failed", "skipped"].includes(value.status) || value.issues.length === 0, "failed and skipped results cannot publish issues")

export const historyUsageSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("known"), inputTokens: z.number().nonnegative(), outputTokens: z.number().nonnegative() }),
  z.strictObject({ kind: z.literal("unknown"), reason: z.string().min(1) }),
])
