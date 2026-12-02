import { createHash } from "node:crypto"
import { z } from "zod"
import { codeReferenceSchema, relativePathSchema, snapshotSchema, type PublishedIssue } from "./contracts"
import { canonicalJson, hashJson, compareExecutions, compareInstants, runUrl } from "./canonical-json"
import { commentIdSchema, digestSchema, gitShaSchema, instantSchema, type Sha256 } from "./identity"
import { actionsExecutionSchema, executionSchema, identitySchema, failureSchema, skipReasonSchema, type Execution, type PullRequestIdentity, type UsableReviewResult } from "./pr-contracts"
import { reviewFingerprintInputSchema, reviewScopeSchema, scopeFallbackReasonSchema, type ReviewFingerprintInput, type ReviewScope } from "./scope"
export { reviewFingerprintInputSchema, reviewScopeSchema, scopeFallbackReasonSchema, type ReviewFingerprintInput, type ReviewScope } from "./scope"

export const generationIdSchema = z.string().regex(/^G[0-9a-f]{64}$/).brand<"GenerationId">()
export const findingIdSchema = z.string().regex(/^G[0-9a-f]{64}-[1-9][0-9]*$/).brand<"FindingId">()
export const findingNumberSchema = z.number().int().positive().safe().max(Number.MAX_SAFE_INTEGER)
export const reviewFingerprintSchema = digestSchema

export function normalizeCredentialFreeEndpoint(value: string): string {
  const url = new URL(value)
  if (!new Set(["https:", "http:"]).has(url.protocol) || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new Error("model endpoint must be a credential-free HTTP URL without query or fragment")
  }
  const path = url.pathname.replace(/\/+$/u, "")
  return `${url.origin.toLowerCase()}${path === "" ? "/" : path}`
}

export function createReviewFingerprint(input: ReviewFingerprintInput): Sha256 {
  return reviewFingerprintSchema.parse(hashJson(reviewFingerprintInputSchema.parse({ ...input, endpoint: normalizeCredentialFreeEndpoint(input.endpoint) })))
}

export function selectReviewScope(input: {
  baseSha: string
  headSha: string
  mergeBaseSha: string
  checkpoint: CompleteCheckpoint | null
  rebuildReceiptPresent: boolean
  historyAvailable: boolean
  checkpointIsAncestor: boolean
  reviewFingerprint: Sha256
}): ReviewScope {
  const checkpoint = input.checkpoint
  const diagnostics: z.infer<typeof scopeFallbackReasonSchema>[] = []
  if (input.rebuildReceiptPresent && checkpoint === null) diagnostics.push("state-rebuilt")
  if (checkpoint === null) diagnostics.push("no-checkpoint")
  if (checkpoint !== null) {
    if (checkpoint.reviewFingerprint !== input.reviewFingerprint) diagnostics.push("config-changed")
    if (checkpoint.snapshot.baseSha !== input.baseSha) diagnostics.push("base-changed")
    if (checkpoint.snapshot.mergeBaseSha !== input.mergeBaseSha) diagnostics.push("merge-base-changed")
    if (!input.historyAvailable) diagnostics.push("history-missing")
    else if (!input.checkpointIsAncestor) diagnostics.push("non-ancestor")
  }
  const reason = diagnostics[0] ?? null
  if (reason === null && checkpoint !== null) return reviewScopeSchema.parse({ kind: "incremental",
    fromSha: checkpoint.snapshot.headSha, toSha: input.headSha, priorCheckpointHead: checkpoint.snapshot.headSha,
    reviewFingerprint: input.reviewFingerprint, fallbackReason: null, diagnostics })
  return reviewScopeSchema.parse({ kind: "full", fromSha: input.mergeBaseSha, toSha: input.headSha,
    priorCheckpointHead: checkpoint?.snapshot.headSha ?? null, reviewFingerprint: input.reviewFingerprint,
    fallbackReason: reason ?? "no-checkpoint", diagnostics })
}

export const commentReceiptSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("absent") }),
  z.strictObject({ kind: z.literal("captured"), commentId: commentIdSchema, updatedAt: instantSchema, bodyDigest: digestSchema }),
])
export type CommentReceipt = z.infer<typeof commentReceiptSchema>

export const rebuildReceiptSchema = z.strictObject({
  commentId: commentIdSchema,
  updatedAt: instantSchema,
  bodyDigest: digestSchema,
})

export const feedbackCursorSchema = z.strictObject({
  commentId: commentIdSchema,
  updatedAt: instantSchema,
  bodyDigest: digestSchema,
})

export const findingEvidenceSchema = z.strictObject({
  snapshot: snapshotSchema,
  reference: codeReferenceSchema,
  summary: z.string().trim().min(1).max(2_000),
})

export const codeAssessmentSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("persists"), evidence: findingEvidenceSchema }),
  z.strictObject({ kind: z.literal("addressed"), evidence: findingEvidenceSchema }),
  z.strictObject({
    kind: z.literal("unknown"),
    attemptedSnapshot: snapshotSchema,
    reason: z.string().trim().min(1).max(2_000),
    lastConclusive: findingEvidenceSchema.nullable(),
    notRun: z.boolean(),
  }),
])

export const closureReasonSchema = z.enum(["code-fixed", "false-positive", "expected", "accepted-risk", "duplicate"])
export const trackingStateSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("open"), deferredBy: feedbackCursorSchema.nullable() }),
  z.strictObject({ state: z.literal("closed"), closedAt: instantSchema, reason: closureReasonSchema,
    source: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("code-fixed"), evidence: findingEvidenceSchema }),
      z.strictObject({ kind: z.literal("manual"), commentId: commentIdSchema, updatedAt: instantSchema,
        bodyDigest: digestSchema, actorId: z.string().regex(/^[1-9][0-9]{0,19}$/), actorLogin: z.string().min(1).max(100),
        permission: z.enum(["write", "admin"]), appliedAt: instantSchema, command: z.string().min(1).max(32), reason: z.string().min(1).max(240) }),
      z.strictObject({ kind: z.literal("duplicate"), targetId: findingIdSchema, commentId: commentIdSchema,
        updatedAt: instantSchema, bodyDigest: digestSchema, actorId: z.string().regex(/^[1-9][0-9]{0,19}$/),
        actorLogin: z.string().min(1).max(100), permission: z.enum(["write", "admin"]), appliedAt: instantSchema,
        reason: z.string().min(1).max(240) }),
    ]),
  }),
])

export const findingSchema = z.strictObject({
  id: findingIdSchema,
  generation: generationIdSchema,
  rootCause: z.string().trim().min(1).max(2_000),
  path: relativePathSchema,
  symbol: z.string().trim().min(1).max(256).nullable(),
  firstFoundHead: gitShaSchema,
  trackingRevision: z.number().int().nonnegative().safe(),
  feedbackCursor: feedbackCursorSchema.nullable(),
  tracking: trackingStateSchema,
  code: codeAssessmentSchema,
  evidence: findingEvidenceSchema,
})

const boundedLocationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("inline"), side: z.enum(["merge-base", "head"]), path: relativePathSchema, startLine: z.int().positive(), endLine: z.int().positive() }),
  z.strictObject({ kind: z.literal("artifact"), referenceDigest: digestSchema }),
])
const issueSummarySchema = z.strictObject({
  ordinal: z.int().min(1).max(5), findingId: findingIdSchema.nullable(), trigger: z.string().max(240), consequence: z.string().max(240),
  rootCause: z.string().max(240), verification: z.string().max(240), location: boundedLocationSchema, summarized: z.boolean(),
})
export const reportSummarySchema = z.strictObject({
  status: z.enum(["complete", "partial"]), snapshot: snapshotSchema, execution: actionsExecutionSchema,
  scope: reviewScopeSchema,
  resultDigest: digestSchema, completedAt: instantSchema, issues: z.array(issueSummarySchema).max(5),
  coverage: z.strictObject({ included: z.int().nonnegative(), omitted: z.int().nonnegative(), unverified: z.int().min(0).max(8), unpublished: z.int().min(0).max(8) }),
  usage: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("known"), inputTokens: z.int().nonnegative(), outputTokens: z.int().nonnegative() }),
    z.strictObject({ kind: z.literal("unknown") }),
  ]),
  durationMs: z.int().nonnegative(), summarized: z.boolean(),
})
export const freshnessSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("current") }),
  z.strictObject({ kind: z.literal("stale"), observedBase: gitShaSchema, observedHead: gitShaSchema, reason: z.enum(["base-changed", "head-changed", "base-and-head-changed", "closed", "draft", "fork"]) }),
  z.strictObject({ kind: z.literal("unconfirmed"), reason: z.literal("postcheck-unavailable") }),
  z.strictObject({ kind: z.literal("not-reviewed") }),
])
const publishedRunFields = { execution: actionsExecutionSchema, freshness: freshnessSchema }
export const lastAttemptSchema = z.discriminatedUnion("status", [
  z.strictObject({ ...publishedRunFields, status: z.enum(["complete", "partial"]), snapshot: snapshotSchema, resultDigest: digestSchema, artifactDigest: digestSchema }),
  z.strictObject({ ...publishedRunFields, status: z.literal("failed"), snapshot: snapshotSchema.nullable(), resultDigest: digestSchema.nullable(), artifactDigest: digestSchema.nullable(), failure: failureSchema }),
  z.strictObject({ ...publishedRunFields, status: z.literal("skipped"), snapshot: snapshotSchema.nullable(), resultDigest: digestSchema, artifactDigest: digestSchema, skipReason: skipReasonSchema }),
])

export const completeCheckpointSchema = z.strictObject({
  snapshot: snapshotSchema,
  scope: reviewScopeSchema,
  reviewFingerprint: reviewFingerprintSchema,
  execution: executionSchema,
  resultDigest: digestSchema,
  reportBodyDigest: digestSchema,
  commentId: commentIdSchema,
  postcheck: z.strictObject({ baseSha: gitShaSchema, headSha: gitShaSchema, observedAt: instantSchema }),
}).refine((checkpoint) => checkpoint.postcheck.baseSha === checkpoint.snapshot.baseSha && checkpoint.postcheck.headSha === checkpoint.snapshot.headSha,
  "checkpoint postcheck must match the covered snapshot")
  .refine((checkpoint) => checkpoint.scope.reviewFingerprint === checkpoint.reviewFingerprint && checkpoint.scope.toSha === checkpoint.snapshot.headSha,
    "checkpoint scope must bind to its fingerprint and snapshot")

export const stateFields = {
  generation: generationIdSchema,
  rebuildReceipt: rebuildReceiptSchema.nullable(),
  nextFindingNumber: findingNumberSchema,
  lastCompleteSnapshot: completeCheckpointSchema.nullable(),
  findings: z.array(findingSchema).max(5_000),
}
const stateCoreObjectSchema = z.strictObject(stateFields)
export const stateCoreSchema = stateCoreObjectSchema.superRefine(validateStateCore)
export type StateCore = z.infer<typeof stateCoreSchema>

export const commentStateObjectSchema = z.strictObject({
  schemaVersion: z.literal(2), identity: identitySchema, ...stateFields,
  lastReport: reportSummarySchema.nullable(), lastAttempt: lastAttemptSchema,
  duplicateCommentIds: z.array(commentIdSchema).max(20), additionalDuplicateCount: z.int().nonnegative(),
})

export const commentStateSchema = commentStateObjectSchema.superRefine((state, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: "custom", message })
  validateStateCore(state, ctx)
  const publication = state.lastAttempt
  const reports = state.lastReport === null ? [] : [state.lastReport]
  for (const value of [publication, ...reports]) {
    if (compareInstants(value.execution.startedAt, value.execution.triggeredAt) < 0) invalid("execution cannot start before its trigger")
    if (value.execution.runUrl !== runUrl(state.identity, value.execution)) invalid("run URL must equal the fixed repository, run, and attempt route")
    if (value.snapshot !== null && !Object.values(value.snapshot).every((sha) => gitShaSchema.safeParse(sha).success)) invalid("comment snapshots require GitHub commit SHAs")
  }
  if ((publication.status === "complete" || publication.status === "partial") &&
    (state.lastReport === null || compareExecutions(state.lastReport.execution, publication.execution) !== 0)) invalid("usable publication requires its matching report")
  if (state.lastReport !== null) {
    if (compareInstants(state.lastReport.completedAt, state.lastReport.execution.startedAt) < 0) invalid("report completion cannot precede execution start")
    if (compareExecutions(state.lastReport.execution, publication.execution) > 0) invalid("lastReport cannot be newer than lastAttempt")
    for (const [index, issue] of state.lastReport.issues.entries()) {
      if (issue.ordinal !== index + 1) invalid("issue ordinals must be continuous")
      if (issue.location.kind === "inline" && issue.location.endLine < issue.location.startLine) invalid("citation line range is inverted")
    }
    if (compareExecutions(state.lastReport.execution, publication.execution) === 0 &&
      (state.lastReport.resultDigest !== publication.resultDigest || state.lastReport.status !== publication.status ||
        canonicalJson(state.lastReport.snapshot) !== canonicalJson(publication.snapshot) ||
        canonicalJson(state.lastReport.execution) !== canonicalJson(publication.execution))) invalid("same publication report must match status, snapshot, and digest")
  }
  const checkpoint = state.lastCompleteSnapshot
  if (checkpoint !== null) {
    if (checkpoint.execution.kind !== "actions" || checkpoint.execution.runUrl !== runUrl(state.identity, checkpoint.execution)) invalid("checkpoint execution must belong to this PR")
    if (checkpoint.execution.kind === "actions" && compareExecutions(checkpoint.execution, publication.execution) > 0) invalid("checkpoint cannot come from a newer execution")
    if (canonicalJson(checkpoint.snapshot) !== canonicalJson({ baseSha: checkpoint.postcheck.baseSha, headSha: checkpoint.postcheck.headSha, mergeBaseSha: checkpoint.snapshot.mergeBaseSha })) invalid("checkpoint requires matching postcheck")
  }
  if (new Set(state.duplicateCommentIds).size !== state.duplicateCommentIds.length) invalid("duplicate comment IDs must be unique")
})

export type CommentState = z.infer<typeof commentStateSchema>
export type ReportSummary = z.infer<typeof reportSummarySchema>
export type CommentFreshness = z.infer<typeof freshnessSchema>
export type Finding = z.infer<typeof findingSchema>
export type CompleteCheckpoint = z.infer<typeof completeCheckpointSchema>

function validateStateCore(state: z.infer<typeof stateCoreObjectSchema>, ctx: z.RefinementCtx): void {
  const invalid = (message: string) => ctx.addIssue({ code: "custom", message })
  const ids = new Set<string>()
  let largest = 0
  for (const finding of state.findings) {
    if (finding.generation !== state.generation || !finding.id.startsWith(`${state.generation}-`) || ids.has(finding.id)) invalid("finding IDs must be unique and belong to the current generation")
    ids.add(finding.id)
    const number = Number(finding.id.slice(state.generation.length + 1))
    if (!Number.isSafeInteger(number)) invalid("finding number exceeds the safe counter limit")
    largest = Math.max(largest, number)
    if (finding.tracking.state !== "closed") continue
    const { reason, source } = finding.tracking
    if (reason === "code-fixed" && (source.kind !== "code-fixed" || finding.code.kind !== "addressed" ||
      canonicalJson(source.evidence) !== canonicalJson(finding.code.evidence))) invalid("code-fixed closure requires the closing addressed evidence")
    if (reason === "duplicate" && source.kind !== "duplicate") invalid("duplicate closure requires a target")
    if (reason !== "duplicate" && reason !== "code-fixed" && source.kind !== "manual") invalid("manual closure requires its source")
    if (reason === "duplicate" && source.kind === "duplicate") {
      const visited = new Set<string>([finding.id])
      let target: string = source.targetId
      for (;;) {
        if (visited.has(target)) { invalid("duplicate links cannot cycle"); break }
        visited.add(target)
        const next = state.findings.find(({ id }) => id === target)
        if (next === undefined) { invalid("duplicate target must exist in this generation"); break }
        if (next.tracking.state !== "closed" || next.tracking.source.kind !== "duplicate") break
        target = next.tracking.source.targetId
      }
    }
  }
  if (state.nextFindingNumber <= largest) invalid("nextFindingNumber must be greater than all allocated numbers")
}

export function coreOf(state: StateCore): StateCore {
  return stateCoreSchema.parse(Object.fromEntries(Object.keys(stateFields).map((key) => [key, Reflect.get(state, key)])))
}

const proposalFields = {
  identity: identitySchema, inputReceipt: commentReceiptSchema,
  prior: stateCoreSchema.nullable(), draft: stateCoreSchema,
  feedbackDigest: digestSchema, execution: executionSchema, snapshot: snapshotSchema,
  scope: reviewScopeSchema, reviewFingerprint: reviewFingerprintSchema, resultDigest: digestSchema,
  dueFindingIds: z.array(findingIdSchema), pendingMatches: z.array(z.string().min(1).max(64)),
}
export const stateProposalSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...proposalFields, kind: z.literal("promotable"),
    candidateCheckpoint: z.strictObject({ snapshot: snapshotSchema, reviewFingerprint: reviewFingerprintSchema }) }),
  z.strictObject({ ...proposalFields, kind: z.literal("blocked") }),
])
  .superRefine((proposal, ctx) => {
    if (proposal.scope.reviewFingerprint !== proposal.reviewFingerprint) ctx.addIssue({ code: "custom", message: "proposal scope and fingerprint must match" })
    if (proposal.scope.toSha !== proposal.snapshot.headSha || proposal.scope.kind === "full" && proposal.scope.fromSha !== proposal.snapshot.mergeBaseSha) ctx.addIssue({ code: "custom", message: "scope must bind to the frozen snapshot" })
    if (proposal.scope.kind === "incremental") {
      const checkpoint = proposal.prior?.lastCompleteSnapshot
      if (checkpoint === null || checkpoint === undefined || checkpoint.snapshot.headSha !== proposal.scope.fromSha ||
        checkpoint.snapshot.baseSha !== proposal.snapshot.baseSha || checkpoint.snapshot.mergeBaseSha !== proposal.snapshot.mergeBaseSha ||
        checkpoint.reviewFingerprint !== proposal.reviewFingerprint) ctx.addIssue({ code: "custom", message: "incremental scope requires its complete matching checkpoint" })
    }
  })
export type StateProposal = z.infer<typeof stateProposalSchema>

const confirmedReportObjectSchema = z.strictObject({
  proposalDigest: digestSchema,
  inputReceipt: commentReceiptSchema,
  commentId: commentIdSchema,
  reportBodyDigest: digestSchema,
  resultDigest: digestSchema,
  execution: executionSchema,
  snapshot: snapshotSchema,
  feedbackDigest: digestSchema,
  postcheck: z.strictObject({ baseSha: gitShaSchema, headSha: gitShaSchema, observedAt: instantSchema }),
})
const confirmedReportSchema = confirmedReportObjectSchema.brand<"ConfirmedReport">()
export type ConfirmedReport = z.infer<typeof confirmedReportSchema>

const checkpointWriteObjectSchema = z.strictObject({
  confirmedReport: confirmedReportSchema,
  priorCheckpoint: completeCheckpointSchema.nullable(),
  candidate: completeCheckpointSchema,
  intendedBodyDigest: digestSchema,
})
const checkpointWriteSchema = checkpointWriteObjectSchema.brand<"CheckpointWrite">()
export type CheckpointWrite = z.infer<typeof checkpointWriteSchema>

const checkpointReceiptObjectSchema = z.strictObject({
  checkpointWrite: checkpointWriteSchema,
  commentId: commentIdSchema,
  bodyDigest: digestSchema,
  observedAt: instantSchema,
})
const checkpointReceiptSchema = checkpointReceiptObjectSchema.brand<"CheckpointReceipt">()
export type CheckpointReceipt = z.infer<typeof checkpointReceiptSchema>

export function createGenerationId(input: { identity: PullRequestIdentity; receipt: CommentReceipt; execution: Execution }) {
  return generationIdSchema.parse(`G${hashJson({ identity: input.identity, receipt: input.receipt, execution: input.execution })}`)
}

export function allocateFindingIds(input: {
  generation: z.infer<typeof generationIdSchema>
  nextFindingNumber: number
  findings: readonly PublishedIssue[]
}): { allocated: { id: z.infer<typeof findingIdSchema>; issue: PublishedIssue }[]; nextFindingNumber: number } {
  findingNumberSchema.parse(input.nextFindingNumber)
  findingNumberSchema.parse(input.nextFindingNumber + input.findings.length)
  const sorted = [...input.findings].sort((left, right) => {
    const byPath = Buffer.compare(Buffer.from(left.candidate.changeLocation.path), Buffer.from(right.candidate.changeLocation.path))
    return byPath || left.candidate.changeLocation.startLine - right.candidate.changeLocation.startLine ||
      hashJson(left.candidate).localeCompare(hashJson(right.candidate))
  })
  const allocated = sorted.map((issue, index) => ({
    id: findingIdSchema.parse(`${input.generation}-${input.nextFindingNumber + index}`), issue,
  }))
  return { allocated, nextFindingNumber: input.nextFindingNumber + allocated.length }
}

export function createFinding(input: {
  id: z.infer<typeof findingIdSchema>
  generation: z.infer<typeof generationIdSchema>
  issue: PublishedIssue
  snapshot: z.infer<typeof snapshotSchema>
}): Finding {
  const { issue, snapshot } = input
  const evidence = findingEvidenceSchema.parse({ snapshot, reference: issue.verification.evidence.find(({ side }) => side === "head") ?? issue.candidate.changeLocation, summary: issue.verification.reason })
  return findingSchema.parse({ id: input.id, generation: input.generation,
    rootCause: issue.candidate.rootCause, path: issue.candidate.changeLocation.path, symbol: null,
    firstFoundHead: snapshot.headSha, trackingRevision: 0, feedbackCursor: null,
    tracking: { state: "open", deferredBy: null }, code: { kind: "persists", evidence }, evidence })
}

const confirmedReports = new WeakSet<object>()
const checkpointWrites = new WeakSet<object>()
const checkpointReceipts = new WeakSet<object>()

export function confirmReport(input: {
  expected: z.input<typeof confirmedReportObjectSchema>
  expectedBody: string
  observedBody: string
  observedCommentId: unknown
}): ConfirmedReport {
  const expected = confirmedReportObjectSchema.parse(input.expected)
  if (input.expectedBody !== input.observedBody || hashJsonText(input.expectedBody) !== expected.reportBodyDigest ||
    commentIdSchema.parse(input.observedCommentId) !== expected.commentId || expected.snapshot.baseSha !== expected.postcheck.baseSha ||
    expected.snapshot.headSha !== expected.postcheck.headSha) throw new Error("report confirmation requires exact comment bytes and matching postcheck")
  const receipt = confirmedReportSchema.parse(expected)
  confirmedReports.add(receipt)
  return receipt
}

export function createCheckpointWrite(input: {
  confirmedReport: ConfirmedReport
  priorCheckpoint: CompleteCheckpoint | null
  candidate: CompleteCheckpoint
  intendedBodyDigest: Sha256
}): CheckpointWrite {
  if (!confirmedReports.has(input.confirmedReport)) throw new Error("report receipt was not constructed by the confirmation boundary")
  if (input.candidate.resultDigest !== input.confirmedReport.resultDigest || input.candidate.commentId !== input.confirmedReport.commentId ||
    input.candidate.reportBodyDigest !== input.confirmedReport.reportBodyDigest ||
    canonicalJson(input.candidate.snapshot) !== canonicalJson(input.confirmedReport.snapshot) ||
    canonicalJson(input.candidate.execution) !== canonicalJson(input.confirmedReport.execution)) throw new Error("checkpoint must bind to the confirmed report")
  const write = checkpointWriteSchema.parse(input)
  checkpointWrites.add(write)
  return write
}

export function confirmCheckpointWrite(input: {
  checkpointWrite: CheckpointWrite
  commentId: unknown
  body: string
  observedAt: unknown
}): CheckpointReceipt {
  if (!checkpointWrites.has(input.checkpointWrite)) throw new Error("checkpoint write lacks a confirmed report")
  const commentId = commentIdSchema.parse(input.commentId)
  const bodyDigest = hashJsonText(input.body)
  if (commentId !== input.checkpointWrite.candidate.commentId || bodyDigest !== input.checkpointWrite.intendedBodyDigest) throw new Error("checkpoint confirmation differs from exact intended bytes")
  const receipt = checkpointReceiptSchema.parse({ checkpointWrite: input.checkpointWrite, commentId, bodyDigest, observedAt: input.observedAt })
  checkpointReceipts.add(receipt)
  return receipt
}

export function assertCheckpointReceipt(receipt: CheckpointReceipt): void {
  if (!checkpointReceipts.has(receipt)) throw new Error("checkpoint receipt was not confirmed by the publication boundary")
}

const hashJsonText = (text: string) => digestSchema.parse(createHash("sha256").update(text).digest("hex"))

export function reduceFindingFeedback(input: {
  finding: Finding
  event: z.infer<typeof feedbackEventSchema>
}): Finding {
  const { finding, event } = input
  const cursorOrder = finding.feedbackCursor === null ? -1 : compareInstants(finding.feedbackCursor.updatedAt, event.updatedAt)
  if (finding.id !== event.findingId || finding.generation !== event.generation || cursorOrder > 0) return finding
  const currentCursor = finding.feedbackCursor
  if (currentCursor !== null && currentCursor.commentId === event.commentId && currentCursor.updatedAt === event.updatedAt && currentCursor.bodyDigest !== event.bodyDigest) return finding
  if (currentCursor !== null && cursorOrder === 0 && (BigInt(event.commentId) < BigInt(currentCursor.commentId) ||
    event.commentId === currentCursor.commentId && event.bodyDigest <= currentCursor.bodyDigest)) return finding
  const cursor = { commentId: event.commentId, updatedAt: event.updatedAt, bodyDigest: event.bodyDigest }
  let tracking = finding.tracking
  switch (event.command) {
    case "defer":
      if (tracking.state !== "open") return finding
      tracking = { state: "open", deferredBy: cursor }
      break
    case "reopen":
      if (tracking.state === "open" && tracking.deferredBy === null) return { ...finding, feedbackCursor: cursor }
      tracking = { state: "open", deferredBy: null }
      break
    case "false-positive":
    case "expected":
    case "accept-risk":
      if (tracking.state === "closed" && tracking.reason === (event.command === "accept-risk" ? "accepted-risk" : event.command)) return { ...finding, feedbackCursor: cursor }
      if (tracking.state === "closed") return finding
      tracking = { state: "closed", closedAt: event.appliedAt,
        reason: event.command === "accept-risk" ? "accepted-risk" : event.command,
        source: manualSource(event, event.command) }
      break
    case "duplicate-of":
      if (tracking.state === "closed" && tracking.source.kind === "duplicate" && tracking.source.targetId === event.targetId) return { ...finding, feedbackCursor: cursor }
      if (tracking.state === "closed" || finding.id === event.targetId) return finding
      tracking = { state: "closed", closedAt: event.appliedAt, reason: "duplicate", source: duplicateSource(event) }
      break
    default: {
      const exhaustive: never = event
      return exhaustive
    }
  }
  return findingSchema.parse({ ...finding, trackingRevision: finding.trackingRevision + 1, feedbackCursor: cursor, tracking })
}

export const feedbackEventSchema = z.discriminatedUnion("command", [
  z.strictObject({ command: z.enum(["false-positive", "expected", "accept-risk", "defer", "reopen"]), findingId: findingIdSchema,
    generation: generationIdSchema, commentId: commentIdSchema, updatedAt: instantSchema, bodyDigest: digestSchema,
    actorId: z.string().regex(/^[1-9][0-9]{0,19}$/), actorLogin: z.string().min(1).max(100),
    permission: z.enum(["write", "admin"]), permissionUserId: z.string().regex(/^[1-9][0-9]{0,19}$/),
    appliedAt: instantSchema, reason: z.string().trim().min(1).max(240) }),
  z.strictObject({ command: z.literal("duplicate-of"), findingId: findingIdSchema, generation: generationIdSchema,
    targetId: findingIdSchema, commentId: commentIdSchema, updatedAt: instantSchema, bodyDigest: digestSchema,
    actorId: z.string().regex(/^[1-9][0-9]{0,19}$/), actorLogin: z.string().min(1).max(100),
    permission: z.enum(["write", "admin"]), permissionUserId: z.string().regex(/^[1-9][0-9]{0,19}$/),
    appliedAt: instantSchema, reason: z.string().trim().min(1).max(240) }),
]).superRefine((event, ctx) => {
  if (event.actorId !== event.permissionUserId) ctx.addIssue({ code: "custom", message: "feedback permission must be bound to its actor ID" })
})

function manualSource(event: Extract<z.infer<typeof feedbackEventSchema>, { command: "false-positive" | "expected" | "accept-risk" | "defer" | "reopen" }>, command: string) {
  return { kind: "manual" as const, commentId: event.commentId, updatedAt: event.updatedAt, bodyDigest: event.bodyDigest,
    actorId: event.actorId, actorLogin: event.actorLogin, permission: event.permission, appliedAt: event.appliedAt, command, reason: event.reason }
}

function duplicateSource(event: Extract<z.infer<typeof feedbackEventSchema>, { command: "duplicate-of" }>) {
  return { kind: "duplicate" as const, targetId: event.targetId, commentId: event.commentId, updatedAt: event.updatedAt,
    bodyDigest: event.bodyDigest, actorId: event.actorId, actorLogin: event.actorLogin,
    permission: event.permission, appliedAt: event.appliedAt, reason: event.reason }
}

export function applyFeedback(input: { state: CommentState; events: readonly z.infer<typeof feedbackEventSchema>[] }): CommentState {
  const events = [...input.events].sort((left, right) => compareInstants(left.updatedAt, right.updatedAt) ||
    (BigInt(left.commentId) < BigInt(right.commentId) ? -1 : BigInt(left.commentId) > BigInt(right.commentId) ? 1 : 0) ||
    left.bodyDigest.localeCompare(right.bodyDigest))
  let findings = input.state.findings
  for (const event of events) {
    const index = findings.findIndex((finding) => finding.id === event.findingId)
    if (index < 0) continue
    if (event.command === "duplicate-of") {
      const target = findings.find(({ id }) => id === event.targetId)
      const current = findings[index]!
      const sameLink = current.tracking.state === "closed" && current.tracking.source.kind === "duplicate" && current.tracking.source.targetId === event.targetId
      if (target === undefined || target.tracking.state !== "open" && !sameLink) continue
    }
    const next = reduceFindingFeedback({ finding: findings[index]!, event: feedbackEventSchema.parse(event) })
    findings = findings.map((finding, current) => current === index ? next : finding)
  }
  return commentStateSchema.parse({ ...input.state, findings })
}

export function proposalDigest(proposal: StateProposal): Sha256 {
  return hashJson(proposal)
}

export function findingCandidateDigest(issue: PublishedIssue): Sha256 {
  return hashJson(issue)
}

export function primaryFinding(state: StateCore, id: z.infer<typeof findingIdSchema>): Finding {
  const validated = stateCoreSchema.parse(state)
  const found = validated.findings.find((finding) => finding.id === id)
  if (found === undefined) throw new Error("finding is not in this generation")
  let current: Finding = found
  while (current.tracking.state === "closed" && current.tracking.source.kind === "duplicate") {
    const target: z.infer<typeof findingIdSchema> = current.tracking.source.targetId
    const next: Finding | undefined = validated.findings.find((finding) => finding.id === target)
    if (next === undefined) throw new Error("duplicate target is missing")
    current = next
  }
  return current
}

export function reopenVerifiedRecurrence(input: { finding: Finding; issue: PublishedIssue; snapshot: z.infer<typeof snapshotSchema> }): Finding {
  const finding = input.finding
  if (finding.tracking.state !== "closed" || finding.tracking.reason !== "code-fixed") return finding
  const verified = createFinding({ id: finding.id, generation: finding.generation, issue: input.issue, snapshot: input.snapshot })
  return findingSchema.parse({ ...verified, firstFoundHead: finding.firstFoundHead, feedbackCursor: finding.feedbackCursor,
    trackingRevision: finding.trackingRevision + 1 })
}

export function initializeState(input: { identity: PullRequestIdentity; receipt: CommentReceipt; execution: Execution }): StateCore {
  return stateCoreSchema.parse({ generation: createGenerationId(input), rebuildReceipt: null,
    nextFindingNumber: 1, findings: [], lastCompleteSnapshot: null })
}

export function buildStateProposal(input: {
  identity: PullRequestIdentity
  execution: Execution
  inputReceipt: CommentReceipt
  prior: StateCore | null
  feedbackDigest: Sha256
  reviewFingerprint: Sha256
  result: UsableReviewResult
}): StateProposal {
  const initial = input.prior ?? initializeState({ identity: input.identity, receipt: input.inputReceipt, execution: input.execution })
  const dueFindingIds = initial.findings.filter(({ tracking }) => tracking.state === "open").map(({ id }) => id)
  // Matching and rechecks have later checkpoints. Retain all identities and expose every gap.
  const pendingMatches = initial.findings.length === 0 ? [] : input.result.issues.map(({ candidate }) => candidate.id)
  const allocation = allocateFindingIds({ generation: initial.generation, nextFindingNumber: initial.nextFindingNumber,
    findings: initial.findings.length === 0 ? input.result.issues : [] })
  const findings = initial.findings.map((finding): Finding => finding.tracking.state === "closed" ? finding : {
    ...finding, code: { kind: "unknown", attemptedSnapshot: input.result.snapshot, notRun: true,
      reason: "Old-finding rechecks are not implemented until checkpoint 3.",
      lastConclusive: finding.code.kind === "unknown" ? finding.code.lastConclusive : finding.code.evidence },
  })
  findings.push(...allocation.allocated.map(({ id, issue }) => createFinding({ id, generation: initial.generation, issue, snapshot: input.result.snapshot })))
  const draft = stateCoreSchema.parse({ ...initial, findings, nextFindingNumber: allocation.nextFindingNumber })
  const fields = { identity: input.identity, inputReceipt: input.inputReceipt, prior: input.prior,
    draft, feedbackDigest: input.feedbackDigest, execution: input.execution, snapshot: input.result.snapshot,
    scope: input.result.scope, reviewFingerprint: input.reviewFingerprint, resultDigest: hashJson(input.result), dueFindingIds, pendingMatches }
  const complete = input.result.status === "complete" && input.result.coverage.omittedPaths.length === 0 &&
    input.result.coverage.unverifiedCandidateIds.length === 0 && input.result.coverage.unpublishedCandidateIds.length === 0 &&
    input.result.coverage.notes.length === 0 && input.result.stageErrors.length === 0 && dueFindingIds.length === 0 && pendingMatches.length === 0
  return stateProposalSchema.parse(complete
    ? { ...fields, kind: "promotable", candidateCheckpoint: { snapshot: input.result.snapshot, reviewFingerprint: input.reviewFingerprint } }
    : { ...fields, kind: "blocked" })
}

export const validatedRecheckSchema = z.strictObject({
  findingId: findingIdSchema, trackingRevision: z.number().int().nonnegative().safe(), snapshot: snapshotSchema,
  code: codeAssessmentSchema,
})
export type ValidatedRecheck = z.infer<typeof validatedRecheckSchema>

export function applyRecheck(input: { finding: Finding; result: ValidatedRecheck; closedAt: string }): Finding {
  const result = validatedRecheckSchema.parse(input.result)
  const finding = input.finding
  if (finding.id !== result.findingId || finding.trackingRevision !== result.trackingRevision || finding.tracking.state !== "open") throw new Error("recheck must name an open requested finding and its exact tracking revision")
  const evidence = result.code.kind === "unknown" ? null : result.code.evidence
  if (evidence !== null && (canonicalJson(evidence.snapshot) !== canonicalJson(result.snapshot) || evidence.reference.side !== "head")) throw new Error("conclusive rechecks require current-head evidence")
  if (result.code.kind === "unknown" && canonicalJson(result.code.attemptedSnapshot) !== canonicalJson(result.snapshot)) throw new Error("unknown recheck snapshot differs from the request")
  return findingSchema.parse({ ...finding,
    code: result.code.kind === "unknown" ? { ...result.code, lastConclusive: finding.code.kind === "unknown" ? finding.code.lastConclusive : finding.code.evidence } : result.code,
    evidence: evidence ?? finding.evidence,
    path: evidence?.reference.path ?? finding.path,
    tracking: result.code.kind === "addressed" ? { state: "closed", closedAt: instantSchema.parse(input.closedAt), reason: "code-fixed", source: { kind: "code-fixed", evidence: result.code.evidence } } : finding.tracking,
    trackingRevision: result.code.kind === "addressed" ? finding.trackingRevision + 1 : finding.trackingRevision,
  })
}

