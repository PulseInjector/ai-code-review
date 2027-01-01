import { z } from "zod"
import { hashText } from "./canonical-json"

const exclusionSchema = z.strictObject({
  path: z.string().min(1), reason: z.enum(["security-policy", "generated", "vendored", "noise"]),
  ruleId: z.string().min(1), source: z.enum(["security", "registry", "base-attributes"]), sourceSha: z.string().nullable(),
})
const incompletePathSchema = z.strictObject({
  path: z.string().min(1), reason: z.enum(["unsafe-path", "security-policy", "non-text", "non-regular", "unreadable-object", "changed-file-limit", "patch-limit", "snapshot-limit", "missing-required", "runtime-limit", "unfinished"]),
})
const skipSchema = z.strictObject({ reason: z.enum(["no-changes", "all-paths-excluded"]) })

const tokenCategories = ["uncachedInput", "cacheRead", "cacheWrite", "visibleOutput", "reasoningOutput"] as const
const count = z.int().nonnegative().nullable()
const missingCountsSchema = z.strictObject({ uncachedInput: z.int().nonnegative(), cacheRead: z.int().nonnegative(), cacheWrite: z.int().nonnegative(), visibleOutput: z.int().nonnegative(), reasoningOutput: z.int().nonnegative() })
const knownUsageSchema = z.strictObject({ kind: z.literal("known"), uncachedInput: count, cacheRead: count, cacheWrite: count, visibleOutput: count, reasoningOutput: count,
  evidence: z.enum(["provider-fields", "unavailable", "aggregate", "no-requests"]), missing: missingCountsSchema,
}).refine((usage) => tokenCategories.every((key) => (usage[key] !== null || usage.missing[key] > 0) && (usage.evidence !== "no-requests" || usage[key] === 0 && usage.missing[key] === 0)), "usage categories must retain missing evidence")
const resultUsageSchema = z.discriminatedUnion("kind", [
  knownUsageSchema,
  z.strictObject({ kind: z.literal("unknown"), reason: z.string().min(1).max(2_000), settled: knownUsageSchema.optional() }),
])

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

const historyExternalReferenceSchema = z.strictObject({
  sourceId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/u), sourceDigest: digestSchema,
  startLine: z.int().positive(), endLine: z.int().positive(), excerpt: z.string().min(1).max(500),
}).refine(({ startLine, endLine }) => startLine <= endLine, "invalid external line range")
const externalReferences = z.array(historyExternalReferenceSchema).max(32).optional()

export const historyCandidateSchema = z.strictObject({
  id: identifierSchema,
  changeLocation: codeReferenceSchema,
  trigger: textSchema,
  consequence: textSchema,
  rootCause: textSchema,
  citations: z.array(codeReferenceSchema).min(1).max(12),
  externalCitations: externalReferences,
})

const verificationFields = {
  candidateId: identifierSchema,
  reason: textSchema,
  externalEvidence: externalReferences,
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
  excludedPaths: z.array(exclusionSchema),
  incompletePaths: z.array(incompletePathSchema),
  unverifiedCandidateIds: z.array(identifierSchema),
  unpublishedCandidateIds: z.array(identifierSchema),
  notes: z.array(textSchema),
})

const stageErrorSchema = z.strictObject({
  stage: z.enum(["input", "preparation", "discovery", "verification", "report"]),
  code: identifierSchema,
  message: textSchema,
})

const reviewResultObjectSchema = z.strictObject({
  runId: identifierSchema,
  snapshot: snapshotSchema,
  scope: scopeSchema.nullable(),
  status: z.enum(["complete", "partial", "failed", "skipped"]),
  skip: skipSchema.nullable(),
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
  .refine((value) => !value.coverage.excludedPaths.some(({ path }) => value.coverage.incompletePaths.some((entry) => entry.path === path)), "excluded and incomplete paths must be disjoint")
  .refine((value) => (value.status === "skipped") === (value.skip !== null) && (value.skip === null || value.coverage.incompletePaths.length === 0), "invalid skip state")
  .refine((value) => value.status !== "complete" || value.coverage.incompletePaths.length === 0 && value.coverage.unverifiedCandidateIds.length === 0 && (value.coverage.unpublishedCandidateIds?.length ?? 0) === 0 && value.stageErrors.length === 0, "complete results cannot have uncovered work or stage errors")
  .refine((value) => !["failed", "skipped"].includes(value.status) || value.issues.length === 0, "failed and skipped results cannot publish issues")

export const historyUsageSchema = resultUsageSchema

const outputSubmissionTraceSchema = z.strictObject({ records: z.array(z.strictObject({ callID: z.string().max(256), tool: z.string().max(256), status: z.enum(["accepted", "rejected", "incomplete"]), rawText: z.string().max(8 * 1024), error: z.string().max(2_000).optional(), truncated: z.boolean() })).max(24), omitted: z.int().nonnegative() })
export const reviewSessionTraceSchema = z.strictObject({
  promptBytes: z.int().positive(), toolRounds: z.int().nonnegative(), checkpointTriggered: z.boolean(), submitOnlyTriggered: z.boolean(),
  firstSubmissionRound: z.int().positive().nullable(), submissionRejections: z.int().nonnegative(),
  narrowingReason: z.enum(["none", "step-budget", "time-pressure"]),
})
const sessionFields = {
  name: z.string(), modelId: z.string().optional(), sessionRole: z.string().optional(), sessionID: z.string().optional(), usage: historyUsageSchema,
  reviewTrace: reviewSessionTraceSchema.optional(), durationMs: z.int().nonnegative().optional(), outputSubmissions: outputSubmissionTraceSchema.optional(),
  steps: z.strictObject({ count: z.int().nonnegative().nullable(), source: z.enum(["assistant-messages", "unavailable"]) }).optional(),
  salvage: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("none") }), z.strictObject({ kind: z.literal("accepted"), sessionId: z.string(), promptDigest: digestSchema, snapshot: snapshotSchema, candidateIds: z.array(z.string()), callIds: z.array(z.string()), textDigest: digestSchema })]).optional(),
}
export const historySessionsSchema = z.array(z.discriminatedUnion("status", [
  z.strictObject({ ...sessionFields, status: z.literal("complete"), text: z.string().min(1).max(256 * 1024) }),
  z.strictObject({ ...sessionFields, status: z.enum(["failed", "interrupted", "timeout", "read-budget-exhausted"]), error: z.string().min(1), code: z.string().min(1), rawText: z.string().max(256 * 1024).optional() }),
]))
const historyReadRecordSchema = z.strictObject({
  sessionID: z.string(), callID: z.string(), tool: z.enum(["read", "grep", "glob"]), path: z.string(), pattern: z.string().optional(), offset: z.int().optional(), limit: z.int().positive(),
  repeated: z.literal(true).optional(), firstLine: z.int().positive().nullable(), lastLine: z.int().positive().nullable(), status: z.enum(["completed", "error", "budget-exhausted"]), returnedBytes: z.int().nonnegative(),
  truncated: z.boolean(), pending: z.boolean(), truncationKind: z.enum(["pagination", "line-limit", "search-limit", "read-budget"]).optional(), nextOffset: z.int().positive().optional(),
})
export const runtimeTraceSchema = z.strictObject({
  sessionId: z.string().min(1).max(256),
  requestSequence: z.int().positive(),
  logicalCall: z.int().positive(),
  attempt: z.int().min(1).max(3),
  firstDecodedEventMs: z.int().nonnegative().nullable(),
  doneMs: z.int().nonnegative().nullable(),
  streamEofMs: z.int().nonnegative().nullable(),
  termination: z.enum(["done", "eof", "canceled", "transport-error"]).nullable(),
})
export type RuntimeTrace = z.infer<typeof runtimeTraceSchema>
export const historyRuntimeEvidenceSchema = z.strictObject({
  readBudget: z.strictObject({ consumedBytes: z.int().nonnegative(), truncated: z.boolean(), exhausted: z.boolean(), records: z.array(historyReadRecordSchema) }),
  acceptedOutputs: z.array(z.strictObject({ sessionId: z.string(), promptDigest: digestSchema, snapshot: snapshotSchema, phase: z.enum(["discover", "verify", "recheck"]), candidateIds: z.array(z.string()), callId: z.string(), text: z.string().max(256 * 1024) })).max(24),
  acceptedOutputsCapped: z.boolean(),
  breakerEventsCapped: z.boolean(),
  breakerPolicy: z.strictObject({ failureThreshold: z.literal(3), failureWindowMs: z.literal(30_000), cooldownMs: z.literal(30_000) }).nullable(),
  breakerEvents: z.array(z.strictObject({ route: z.strictObject({ provider: z.string(), endpoint: z.string(), model: z.string() }), at: z.iso.datetime({ offset: true }), kind: z.enum(["failure", "opened", "denied", "probe", "closed", "probe-released"]), sessionId: z.string(), requestSequence: z.int().positive().nullable(), failureClass: z.enum(["rate-limit", "timeout", "transport", "server-error", "auth", "quota", "invalid-request", "content-filter", "other"]).nullable(), cooldownUntil: z.int().nonnegative().nullable() })).max(256),
  traces: z.array(runtimeTraceSchema).max(256).optional(),
})
export const historyCandidateOccurrenceSchema = z.strictObject({ occurrenceId: identifierSchema, canonicalId: identifierSchema, modelId: identifierSchema, candidate: historyCandidateSchema })

export function validHistorySalvage(input: {
  result: { snapshot: z.infer<typeof snapshotSchema> }; sessions: z.infer<typeof historySessionsSchema>;
  runtimeEvidence: z.infer<typeof historyRuntimeEvidenceSchema> | null;
}, verifyText: boolean): boolean {
  for (const session of input.sessions) {
    if (session.salvage?.kind !== "accepted") continue
    const expectedPhase = session.name === "discover" || session.name.startsWith("discover-") ? "discover"
      : session.name.startsWith("verify") ? "verify"
      : session.name.startsWith("recheck-") ? "recheck" : undefined
    const salvage = session.salvage, runtime = input.runtimeEvidence
    if (!expectedPhase || session.status !== "timeout" || session.sessionID !== salvage.sessionId || !runtime || runtime.acceptedOutputsCapped ||
      JSON.stringify(salvage.snapshot) !== JSON.stringify(input.result.snapshot) ||
      !salvage.callIds.length || new Set(salvage.callIds).size !== salvage.callIds.length) return false
    const records = runtime.acceptedOutputs.filter(({ sessionId }) => sessionId === salvage.sessionId)
    if (!records.length || records.length !== salvage.callIds.length || new Set(records.map(({ text }) => text)).size !== 1 ||
      new Set(records.map(({ callId }) => callId)).size !== records.length) return false
    for (const callId of salvage.callIds) {
      const record = records.find((record) => record.callId === callId)
      if (!record || record.phase !== expectedPhase || record.promptDigest !== salvage.promptDigest ||
        JSON.stringify(record.snapshot) !== JSON.stringify(salvage.snapshot) ||
        JSON.stringify(record.candidateIds) !== JSON.stringify(salvage.candidateIds) ||
        verifyText && hashText(record.text) !== salvage.textDigest) return false
    }
  }
  return true
}
