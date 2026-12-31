import { usageSchema } from "./usage"
import { feedbackEventSchema, generationIdSchema, findingIdSchema, findingNumberSchema, findingSchema, findingEvidenceSchema, feedbackCursorSchema, validatedRecheckSchema, externalBindingSchema, isCurrentExternalBinding, type Finding, type ValidatedRecheck } from "./finding"
export { generationIdSchema, findingIdSchema, findingNumberSchema, findingSchema, findingEvidenceSchema, feedbackCursorSchema, codeAssessmentSchema, closureReasonSchema, trackingStateSchema, validatedRecheckSchema, type Finding, type ValidatedRecheck } from "./finding"
import { createHash } from "node:crypto"
import { z } from "zod"
import { compareCandidates, codeReferenceSchema, relativePathSchema, snapshotSchema, type PublishedIssue, type PublicationIssue } from "./contracts"
import { canonicalJson, hashJson, compareExecutions, compareInstants, runUrl } from "./canonical-json"
import { commentIdSchema, digestSchema, gitShaSchema, instantSchema, type Sha256 } from "./identity"
import { actionsExecutionSchema, executionSchema, identitySchema, failureSchema, skipReasonSchema, toPublicationReviewResult, type PublicationReviewResult, type Execution, type PullRequestIdentity, type UsableReviewResult } from "./pr-contracts"
import { reviewFingerprintInputSchema, reviewScopeSchema, scopeFallbackReasonSchema, type ReviewFingerprintInput, type ReviewScope } from "./scope"
import { completeRechecks, provesIndependentLocalRemoval } from "./rechecks"
export { reviewFingerprintInputSchema, reviewScopeSchema, scopeFallbackReasonSchema, type ReviewFingerprintInput, type ReviewScope } from "./scope"

export const reviewFingerprintSchema = digestSchema

export function createReviewFingerprint(input: ReviewFingerprintInput): Sha256 {
  return reviewFingerprintSchema.parse(hashJson(reviewFingerprintInputSchema.parse(input)))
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
  coverage: z.strictObject({ included: z.int().nonnegative(), excluded: z.int().nonnegative(), incomplete: z.int().nonnegative(), unverified: z.int().min(0).max(8), unpublished: z.int().min(0).max(8) }),
  usage: usageSchema,
  durationMs: z.int().nonnegative(), summarized: z.boolean(),
  followUp: z.strictObject({ due: z.array(findingIdSchema), conclusive: z.array(findingIdSchema), unknown: z.array(findingIdSchema),
    rejections: z.array(z.strictObject({ commentId: commentIdSchema, reason: z.string().max(500) })) }).optional(),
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
  schemaVersion: z.literal(5), identity: identitySchema, ...stateFields,
  consecutiveUnconvergedAutoRuns: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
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
export type CompleteCheckpoint = z.infer<typeof completeCheckpointSchema>

function validateStateCore(state: z.infer<typeof stateCoreObjectSchema>, ctx: z.RefinementCtx): void {
  const invalid = (message: string) => ctx.addIssue({ code: "custom", message })
  const ids = new Set<string>()
  let largest = 0
  for (const finding of state.findings) {
    if (finding.generation !== state.generation || !finding.id.startsWith(`${state.generation}-`) || ids.has(finding.id)) invalid("finding IDs must be unique and belong to the current generation")
    for (const evidence of [finding.evidence, ...(finding.code.kind === "unknown" ? finding.code.lastConclusive ? [finding.code.lastConclusive] : [] : [finding.code.evidence])]) if ("detailsDigest" in evidence && evidence.findingId !== finding.id) invalid("compaction receipts must bind to their finding ID")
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

export function allocateFindingIds<Issue extends PublishedIssue | PublicationIssue>(input: {
  generation: z.infer<typeof generationIdSchema>
  nextFindingNumber: number
  findings: readonly Issue[]
}): { allocated: { id: z.infer<typeof findingIdSchema>; issue: Issue }[]; nextFindingNumber: number } {
  findingNumberSchema.parse(input.nextFindingNumber)
  findingNumberSchema.parse(input.nextFindingNumber + input.findings.length)
  const sorted = [...input.findings].sort((left, right) => compareCandidates(left.candidate, right.candidate))
  const allocated = sorted.map((issue, index) => ({ id: findingIdSchema.parse(`${input.generation}-${input.nextFindingNumber + index}`), issue }))
  return { allocated, nextFindingNumber: input.nextFindingNumber + allocated.length }
}

function externalBinding(issue: PublishedIssue | PublicationIssue, bundleDigest: Sha256 | null) {
  const sourceIds = [...new Set([...(issue.candidate.externalCitations ?? []), ...(issue.verification.externalEvidence ?? [])].map(({ sourceId }) => sourceId))].sort()
  return sourceIds.length ? externalBindingSchema.parse({ sourceIds, bundleDigest, integrationPath: issue.candidate.changeLocation.path }) : undefined
}

export function createFinding(input: {
  id: z.infer<typeof findingIdSchema>
  generation: z.infer<typeof generationIdSchema>
  issue: PublishedIssue | PublicationIssue
  serviceContextDigest?: Sha256 | null
  snapshot: z.infer<typeof snapshotSchema>
}): Finding {
  const { issue, snapshot } = input
  const evidence = findingEvidenceSchema.parse({ snapshot, reference: issue.verification.evidence.find(({ side }) => side === "head") ?? issue.candidate.changeLocation, summary: issue.verification.reason })
  const binding = externalBinding(issue, input.serviceContextDigest ?? null)
  return findingSchema.parse({ id: input.id, generation: input.generation,
    ...(binding ? { externalBinding: binding } : {}),
    rootCause: issue.candidate.rootCause, path: issue.candidate.changeLocation.path, symbol: null,
    firstFoundHead: snapshot.headSha, trackingRevision: 0, lastRecheckedAt: null, feedbackCursor: null,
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
      tracking = { state: "open", deferredBy: cursor, deferredSource: { ...manualSource(event, "defer"), command: "defer" } }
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

export { feedbackEventSchema } from "./finding"
function manualSource(event: Extract<z.infer<typeof feedbackEventSchema>, { command: "false-positive" | "expected" | "accept-risk" | "defer" | "reopen" }>, command: string) {
  return { kind: "manual" as const, commentId: event.commentId, updatedAt: event.updatedAt, bodyDigest: event.bodyDigest,
    actorId: event.actorId, actorLogin: event.actorLogin, permission: event.permission, appliedAt: event.appliedAt, command, reason: event.reason }
}

function duplicateSource(event: Extract<z.infer<typeof feedbackEventSchema>, { command: "duplicate-of" }>) {
  return { kind: "duplicate" as const, targetId: event.targetId, commentId: event.commentId, updatedAt: event.updatedAt,
    bodyDigest: event.bodyDigest, actorId: event.actorId, actorLogin: event.actorLogin,
    permission: event.permission, appliedAt: event.appliedAt, reason: event.reason }
}

export function applyFeedback<T extends StateCore>(input: { state: T; events: readonly z.infer<typeof feedbackEventSchema>[] }): T {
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
  stateCoreSchema.parse(coreOf({ ...input.state, findings }))
  return { ...input.state, findings }
}

export function proposalDigest(proposal: StateProposal): Sha256 {
  return hashJson(proposal)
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

export function reopenVerifiedRecurrence(input: { finding: Finding; issue: PublishedIssue | PublicationIssue; snapshot: z.infer<typeof snapshotSchema>; serviceContextDigest?: Sha256 | null }): Finding {
  const finding = input.finding
  if (finding.tracking.state !== "closed" || finding.tracking.reason !== "code-fixed") return finding
  const verified = createFinding({ id: finding.id, generation: finding.generation, issue: input.issue, snapshot: input.snapshot, serviceContextDigest: input.serviceContextDigest })
  return findingSchema.parse({ ...verified, firstFoundHead: finding.firstFoundHead, feedbackCursor: finding.feedbackCursor,
    trackingRevision: finding.trackingRevision + 1 })
}

export function initializeState(input: { identity: PullRequestIdentity; receipt: CommentReceipt; execution: Execution }): StateCore {
  return stateCoreSchema.parse({ generation: createGenerationId(input), rebuildReceipt: input.receipt.kind === "captured" ? {
    commentId: input.receipt.commentId, updatedAt: input.receipt.updatedAt, bodyDigest: input.receipt.bodyDigest,
  } : null,
    nextFindingNumber: 1, findings: [], lastCompleteSnapshot: null })
}

export function compactClosedFindings(findings: readonly Finding[], attemptStartedAt: string): Finding[] {
  const start = instantSchema.parse(attemptStartedAt)
  const fraction = /\.(\d+)/u.exec(start)?.[1]
  const cutoff = new Date(Date.parse(start.replace(/\.\d+(?=Z|[+-])/u, "")) - 30 * 24 * 60 * 60 * 1_000)
    .toISOString().replace(".000Z", fraction === undefined ? "Z" : `.${fraction}Z`)
  const compact = (evidence: z.infer<typeof findingEvidenceSchema>, findingId: Finding["id"]): z.infer<typeof findingEvidenceSchema> => {
    if ("detailsDigest" in evidence) return evidence
    const { excerpt: _, ...reference } = evidence.reference
    return { snapshot: evidence.snapshot, reference, summary: Array.from(evidence.summary).slice(0, 120).join(""), detailsDigest: hashJson(evidence), findingId, reason: "closed-retention" }
  }
  return findings.map((finding) => {
    if (finding.tracking.state !== "closed" || compareInstants(finding.tracking.closedAt, cutoff) > 0) return finding
    const code = finding.code.kind === "unknown"
      ? { ...finding.code, lastConclusive: finding.code.lastConclusive === null ? null : compact(finding.code.lastConclusive, finding.id) }
      : { ...finding.code, evidence: compact(finding.code.evidence, finding.id) }
    const source = finding.tracking.source
    return findingSchema.parse({ ...finding, evidence: compact(finding.evidence, finding.id), code,
      tracking: { ...finding.tracking, source: source.kind === "code-fixed" ? { ...source, evidence: compact(source.evidence, finding.id) } : source } })
  })
}

export function matchVerifiedFindings<Issue extends PublishedIssue | PublicationIssue>(input: { state: StateCore; issues: readonly Issue[]; snapshot: z.infer<typeof snapshotSchema>; serviceContextDigest?: Sha256 | null }) {
  let findings = [...input.state.findings]
  const newIssues: Issue[] = []
  const pendingMatches: string[] = []
  const seen = new Set<string>()
  for (const issue of input.issues) {
    const match = issue.verification.match
    if (input.state.findings.length > 0 && (!match || match.kind === "unknown")) {
      pendingMatches.push(issue.candidate.id)
      continue
    }
    if (match?.kind === "existing") {
      const primary = primaryFinding({ ...input.state, findings }, match.findingId)
      if (primary.tracking.state === "closed") {
        if (primary.tracking.reason === "code-fixed") {
          if (primary.lastRecheckedAt !== null && primary.code.kind === "addressed" && canonicalJson(primary.code.evidence.snapshot) === canonicalJson(input.snapshot)) {
            pendingMatches.push(issue.candidate.id)
          } else findings = findings.map((finding) => finding.id === primary.id ? reopenVerifiedRecurrence({ finding, issue, snapshot: input.snapshot, serviceContextDigest: input.serviceContextDigest }) : finding)
        }
      } else {
        const binding = externalBinding(issue, input.serviceContextDigest ?? null)
        findings = findings.map((finding) => {
          if (finding.id !== primary.id) return finding
          if (binding !== undefined) return { ...primary, path: issue.candidate.changeLocation.path, externalBinding: binding }
          const { externalBinding: _oldBinding, ...withoutBinding } = primary
          return { ...withoutBinding, path: issue.candidate.changeLocation.path }
        })
      }
      continue
    }
    const key = JSON.stringify([issue.candidate.changeLocation.side, issue.candidate.changeLocation.path, issue.candidate.changeLocation.startLine, issue.candidate.changeLocation.endLine, issue.candidate.rootCause.trim().replace(/\s+/gu, " ").toLowerCase()])
    if (!seen.has(key)) { newIssues.push(issue); seen.add(key) }
  }
  newIssues.sort((left, right) => compareCandidates(left.candidate, right.candidate))
  return { findings, newIssues: newIssues.slice(0, 5), unpublished: newIssues.slice(5).map(({ candidate }) => candidate.id), pendingMatches }
}

export function buildStateProposal(input: {
  identity: PullRequestIdentity
  execution: Execution
  inputReceipt: CommentReceipt
  prior: StateCore | null
  feedbackDigest: Sha256
  reviewFingerprint: Sha256
  result: UsableReviewResult | PublicationReviewResult
  serviceContextDigest?: Sha256 | null
}): StateProposal {
  const report = toPublicationReviewResult(input.result)
  const serviceContextDigest = input.serviceContextDigest ?? null
  const prior = input.prior ?? initializeState({ identity: input.identity, receipt: input.inputReceipt, execution: input.execution })
  const initial = applyFeedback({ state: prior, events: report.followUp.feedback.events })
  const dueFindingIds = initial.findings.filter(({ tracking }) => tracking.state === "open").map(({ id }) => id)
  const rechecks = completeRechecks(initial.findings.filter(({ tracking }) => tracking.state === "open"), report.followUp.rechecks, report.snapshot)
  let findings = initial.findings.map((finding): Finding => {
    const result = rechecks.find(({ findingId }) => findingId === finding.id)
    return result ? applyRecheck({ finding, result, closedAt: input.execution.startedAt, serviceContextDigest }) : finding
  })
  const matched = matchVerifiedFindings({ state: { ...initial, findings }, issues: report.followUp.verifiedCandidates.length ? report.followUp.verifiedCandidates : report.issues, snapshot: report.snapshot, serviceContextDigest })
  if (report.followUp.verifiedCandidates.length > 0) {
    if (canonicalJson(report.issues) !== canonicalJson(matched.newIssues)) throw new Error("publication selection differs from independently verified matches")
    if (canonicalJson(report.coverage.unpublishedCandidateIds) !== canonicalJson(matched.unpublished)) throw new Error("unpublished candidates differ from the deterministic selection")
  }
  const { pendingMatches } = matched
  findings = matched.findings
  const allocation = allocateFindingIds({ generation: initial.generation, nextFindingNumber: initial.nextFindingNumber, findings: matched.newIssues })
  findings.push(...allocation.allocated.map(({ id, issue }) => createFinding({ id, generation: initial.generation, issue, snapshot: report.snapshot, serviceContextDigest })))
  const draft = stateCoreSchema.parse({ ...initial, findings: compactClosedFindings(findings, input.execution.startedAt), nextFindingNumber: allocation.nextFindingNumber })
  if (report.followUp.findings.length && canonicalJson(report.followUp.findings) !== canonicalJson(draft.findings)) throw new Error("reported finding state differs from the reducer")
  const fields = { identity: input.identity, inputReceipt: input.inputReceipt, prior: input.prior,
    draft, feedbackDigest: input.feedbackDigest, execution: input.execution, snapshot: report.snapshot,
    scope: report.scope, reviewFingerprint: input.reviewFingerprint, resultDigest: hashJson(report), dueFindingIds, pendingMatches }
  const complete = report.status === "complete" && report.coverage.incompletePaths.length === 0 &&
    report.coverage.unverifiedCandidateIds.length === 0 && report.coverage.unpublishedCandidateIds.length === 0 &&
    report.stageErrors.length === 0 && rechecks.every(({ code }) => code.kind !== "unknown") && pendingMatches.length === 0 && matched.unpublished.length === 0
  return stateProposalSchema.parse(complete
    ? { ...fields, kind: "promotable", candidateCheckpoint: { snapshot: report.snapshot, reviewFingerprint: input.reviewFingerprint } }
    : { ...fields, kind: "blocked" })
}

export function applyRecheck(input: { finding: Finding; result: ValidatedRecheck; closedAt: string; serviceContextDigest?: Sha256 | null }): Finding {
  const result = validatedRecheckSchema.parse(input.result)
  const finding = input.finding
  if (finding.id !== result.findingId || finding.trackingRevision !== result.trackingRevision || finding.tracking.state !== "open") throw new Error("recheck must name an open requested finding and its exact tracking revision")
  const changedBinding = !isCurrentExternalBinding(finding, input.serviceContextDigest ?? null)
  if (changedBinding && result.code.kind !== "unknown") {
    const { reference } = result.code.evidence
    if (result.code.kind !== "addressed" || result.independentLocalProof === undefined || !("excerpt" in reference) ||
      !provesIndependentLocalRemoval(finding, reference, reference.excerpt + "\n")) {
      throw new Error("a stale external binding cannot support a conclusive recheck")
    }
  }
  if (!changedBinding && result.independentLocalProof !== undefined) throw new Error("unexpected independent local proof receipt")
  const evidence = result.code.kind === "unknown" ? null : result.code.evidence
  if (evidence !== null && (canonicalJson(evidence.snapshot) !== canonicalJson(result.snapshot) || evidence.reference.side !== "head")) throw new Error("conclusive rechecks require current-head evidence")
  if (result.code.kind === "unknown" && canonicalJson(result.code.attemptedSnapshot) !== canonicalJson(result.snapshot)) throw new Error("unknown recheck snapshot differs from the request")
  return findingSchema.parse({ ...finding,
    lastRecheckedAt: input.closedAt,
    code: result.code.kind === "unknown" ? { ...result.code, lastConclusive: finding.code.kind === "unknown" ? finding.code.lastConclusive : finding.code.evidence } : result.code,
    evidence: evidence ?? finding.evidence,
    path: evidence?.reference.path ?? finding.path,
    tracking: result.code.kind === "addressed" ? { state: "closed", closedAt: instantSchema.parse(input.closedAt), reason: "code-fixed", source: { kind: "code-fixed", evidence: result.code.evidence } } : finding.tracking,
    trackingRevision: result.code.kind === "addressed" ? finding.trackingRevision + 1 : finding.trackingRevision,
  })
}

