import { redactFloor } from "./redact"
import { nextUnconvergedAutoRuns } from "./churn-guard"
import { buildStateProposal, coreOf, initializeState, stateProposalSchema, confirmReport, createCheckpointWrite, confirmCheckpointWrite,
  type StateProposal, type ConfirmedReport, type CheckpointReceipt, type CompleteCheckpoint } from "./state"
import { hashJson, hashText } from "./canonical-json"
import { createHash } from "node:crypto"
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Command } from "./cli"
import { BudgetExhaustedError, type ExecutionBudget } from "./budget"
import { assertCommentCapacity, canRebuildOwnedComment, CommentCapacityError, canonicalJson, commentStateSchema, compareExecutions, PRODUCT_BOT_POLICY, renderComment, runUrl, sanitizeCommentText, truncateSummary, type CommentFreshness, type CommentState, type ReportSummary } from "./comment"
import { GitHubError, type CommentObservation, type GitHubPublisher, type ProductComment, type PullRequestCapture } from "./github"
import { admitHandoff, type AdmittedRun, type Admission, type ExpectedPublication } from "./handoff"
import { commentIdSchema, digestSchema, gitShaSchema, type GitSha, type Sha256 } from "./identity"
import { actionsExecutionSchema, identitySchema, isRedPartialFailureCode, type ActionsExecution, type Failure } from "./pr-contracts"
import type { ProgressSink } from "./progress"
import { parseFeedback } from "./feedback"

export type Freshness = Extract<CommentFreshness, { kind: "current" | "stale" }>
export type PublishDecision =
  | { kind: "reject"; failure: Failure }
  | { kind: "retain"; reason: "stale-before-write" | "older-publication" | "already-published"; run: AdmittedRun | null }
  | { kind: "write"; state: CommentState; body: string; proposal: StateProposal | null; expectedHead: GitSha; expectedBase: GitSha }
  | { kind: "write-failure-note"; state: CommentState; body: string; proposal: StateProposal | null; expectedHead: GitSha; expectedBase: GitSha; failure: Failure }
export type PublicationResult =
  | { kind: "published"; commentId: string; freshness: Freshness }
  | { kind: "retained"; reason: "stale-before-write" | "older-publication" | "already-published" }
  | { kind: "rejected"; failure: Failure }
  | { kind: "failed"; failure: Failure; commentId: string | null }
export type PublishDependencies = {
  github: GitHubPublisher
  execution: ActionsExecution
  progress: ProgressSink
  productCommit: GitSha
  programHash: Sha256
  budget: ExecutionBudget
}
export type PublishCommandOutcome = {
  publication: PublicationResult
  runUrl: string
  commentId: string | null
  evidenceDirectory: string
  exitCode: 0 | 1
}

type PublishCommand = Extract<Command, { kind: "publish" }>
const failure = (code: Failure["code"], message: string): Failure => ({ code, stage: "publish", message: message.slice(0, 2_000) || "the publication operation failed" })
const sameIdentity = (left: ExpectedPublication["identity"], right: ExpectedPublication["identity"]) => canonicalJson(left) === canonicalJson(right)
const sha256 = (text: string) => digestSchema.parse(createHash("sha256").update(text).digest("hex"))

function summarize(run: AdmittedRun, identity: ExpectedPublication["identity"]): ReportSummary {
  if (run.outcome.kind !== "reviewed") throw new Error("a usable report is required")
  const result = run.outcome.result
  const issues = result.issues.map((issue, index): ReportSummary["issues"][number] => {
    const trigger = truncateSummary(redactFloor(issue.candidate.trigger), 240)
    const consequence = truncateSummary(redactFloor(issue.candidate.consequence), 240)
    const rootCause = truncateSummary(redactFloor(issue.candidate.rootCause), 240)
    const verification = truncateSummary(redactFloor(issue.verification.reason), 240)
    const sourceIds = [...new Set([...(issue.candidate.externalCitations ?? []), ...(issue.verification.externalEvidence ?? [])].map(({ sourceId }) => sourceId))].sort()
    const external = sourceIds.length === 0 ? "" : "External sources: " + sourceIds.slice(0, 2).join(", ") + (sourceIds.length > 2 ? ", …" : "") + ". "
    const verificationWithSources = truncateSummary(external + verification.text, 240)
    const { excerpt: _, ...location } = issue.candidate.changeLocation
    return { ordinal: index + 1, trigger: trigger.text, consequence: consequence.text, rootCause: rootCause.text, verification: verificationWithSources.text,
      findingId: run.proposal?.draft.findings.find((finding) => finding.path === issue.candidate.changeLocation.path && finding.rootCause === issue.candidate.rootCause)?.id ?? null,
      location: { kind: "inline", ...location }, summarized: trigger.summarized || consequence.summarized || rootCause.summarized || verification.summarized || verificationWithSources.summarized }
  })
  return {
    status: result.status, snapshot: result.snapshot, execution: { ...run.execution, runUrl: runUrl(identity, run.execution) }, resultDigest: run.proposal?.resultDigest ?? hashJson(result),
    scope: result.scope,
    completedAt: run.completedAt, issues, coverage: { included: result.coverage.includedPaths.length, excluded: result.coverage.excludedPaths.length, incomplete: result.coverage.incompletePaths.length,
      unverified: result.coverage.unverifiedCandidateIds.length, unpublished: result.coverage.unpublishedCandidateIds.length },
    usage: result.usage, durationMs: result.durationMs, summarized: issues.some((issue) => issue.summarized),
    followUp: { due: result.followUp.due, conclusive: result.followUp.rechecks.filter(({ code }) => code.kind !== "unknown").map(({ findingId }) => findingId),
      unknown: result.followUp.rechecks.filter(({ code }) => code.kind === "unknown").map(({ findingId }) => findingId), rejections: result.followUp.feedback.rejections },
  }
}

function captureMatchesRun(run: AdmittedRun, current: PullRequestCapture): boolean {
  if (run.captured !== null && (run.captured.baseSha !== current.baseSha || run.captured.headSha !== current.headSha)) return false
  if (run.outcome.kind === "skipped") {
    if (run.captured === null) return false
    return (run.outcome.reason === "no-changes" || run.outcome.reason === "all-paths-excluded") ? current.eligibility.kind === "review" : current.eligibility.kind === "skip" && current.eligibility.reason === run.outcome.reason
  }
  return run.captured === null || current.eligibility.kind === "review"
}

export function decidePublish(input: { expected: ExpectedPublication; admitted: Admission; current: PullRequestCapture; previous: CommentObservation }): PublishDecision {
  const { expected, admitted, current, previous } = input
  if (!identitySchema.safeParse(expected.identity).success || !actionsExecutionSchema.safeParse(expected.execution).success ||
    !gitShaSchema.safeParse(expected.productCommit).success || !digestSchema.safeParse(expected.programHash).success || !sameIdentity(expected.identity, current.identity)) {
    return { kind: "reject", failure: failure("identity-mismatch", "the publication context and current PR identity differ") }
  }
  const fixedRunRoute = `https://github.com/${expected.identity.repository}/actions/runs/${expected.execution.workflowRunId}`
  if (expected.execution.runUrl !== fixedRunRoute && expected.execution.runUrl !== runUrl(expected.identity, expected.execution)) return { kind: "reject", failure: failure("writer-context-required", "the Actions run URL differs from the fixed publication context") }
  if (admitted.kind === "rejected") return { kind: "reject", failure: admitted.failure }
  if (admitted.kind === "valid" && (!sameIdentity(admitted.run.identity, expected.identity) ||
    admitted.run.execution.workflowRunId !== expected.execution.workflowRunId || admitted.run.execution.attempt !== expected.execution.attempt ||
    canonicalJson({ ...admitted.run.execution, startedAt: null }) !== canonicalJson({ ...expected.execution, startedAt: null }))) return { kind: "reject", failure: failure("identity-mismatch", "the admitted run differs from the expected publication identity") }
  if (previous.kind === "invalid" && !(admitted.kind === "valid" && admitted.run.proposal !== null &&
    matchesProposalInput(previous, admitted.run.proposal))) return { kind: "reject", failure: failure("comment-state-invalid", "the canonical bot comment cannot authorize a rebuild") }
  if (previous.kind === "valid" && (!commentStateSchema.safeParse(previous.state).success || !sameIdentity(previous.state.identity, expected.identity))) return { kind: "reject", failure: failure("comment-state-invalid", "the canonical bot state differs from the expected identity") }
  const run = admitted.kind === "valid" ? admitted.run : null
  if (run?.outcome.kind === "failed" && run.outcome.failure.code === "feedback-unavailable") {
    return { kind: "reject", failure: run.outcome.failure }
  }
  const digest = run?.artifactDigest ?? null
  if (previous.kind === "valid") {
    const order = compareExecutions(expected.execution, previous.state.lastAttempt.execution)
    if (order < 0) return { kind: "retain", reason: "older-publication", run }
    if (order === 0 && digest !== previous.state.lastAttempt.artifactDigest) return { kind: "reject", failure: failure("artifact-invalid", "the same workflow run and attempt has a conflicting artifact digest") }
    if (order === 0 && run?.outcome.kind !== "reviewed") return { kind: "retain", reason: "already-published", run }
  }
  if (run !== null && !captureMatchesRun(run, current) && !(previous.kind === "valid" &&
    compareExecutions(expected.execution, previous.state.lastAttempt.execution) === 0)) return { kind: "retain", reason: "stale-before-write", run }
  const sourceExecution = run?.execution ?? expected.execution
  const execution = { ...sourceExecution, runUrl: runUrl(expected.identity, sourceExecution) }
  let lastReport = previous.kind === "valid" ? previous.state.lastReport : null
  let published: CommentState["lastAttempt"]
  if (run === null) {
    published = { execution, freshness: { kind: "not-reviewed" }, status: "failed", snapshot: null, resultDigest: null, artifactDigest: null,
      failure: failure("artifact-missing", `No validated review artifact exists. Review job outcome: ${expected.reviewJobResult}.`) }
  } else {
    switch (run.outcome.kind) {
      case "reviewed":
        lastReport = summarize(run, expected.identity)
        published = { execution, freshness: { kind: "current" }, status: lastReport.status, snapshot: lastReport.snapshot,
          resultDigest: lastReport.resultDigest, artifactDigest: run.artifactDigest }
        break
      case "failed":
        published = { execution, freshness: { kind: "not-reviewed" }, status: "failed", snapshot: run.outcome.snapshot,
          resultDigest: run.resultDigest, artifactDigest: run.artifactDigest, failure: run.outcome.failure }
        break
      case "skipped":
        published = { execution, freshness: { kind: "not-reviewed" }, status: "skipped", snapshot: run.outcome.snapshot,
          resultDigest: run.resultDigest, artifactDigest: run.artifactDigest, skipReason: run.outcome.reason }
        break
    }
  }
  try {
    const proposal = run?.proposal ?? null
    if (run?.outcome.kind === "reviewed") {
      if (proposal === null) throw new Error("reviewed runs require a proposal")
      stateProposalSchema.parse(proposal)
      const reduced = buildStateProposal({ identity: run.identity, execution: run.execution,
        inputReceipt: proposal.inputReceipt, prior: proposal.prior, feedbackDigest: proposal.feedbackDigest,
        reviewFingerprint: proposal.reviewFingerprint, result: run.outcome.result, serviceContextDigest: run.serviceContextDigest })
      if (canonicalJson(reduced) !== canonicalJson(proposal)) throw new Error("proposal reduction differs")
    }
    const core = proposal?.draft ?? (previous.kind === "valid" ? coreOf(previous.state) : initializeState({
      identity: expected.identity, receipt: { kind: "absent" }, execution: run?.execution ?? expected.execution }))
    const consecutiveUnconvergedAutoRuns = nextUnconvergedAutoRuns({
      priorCount: previous.kind === "valid" ? previous.state.consecutiveUnconvergedAutoRuns : 0,
      trigger: execution.trigger, resultStatus: published.status,
      openFindingCount: core.findings.filter(({ tracking }) => tracking.state === "open").length,
      sameRun: previous.kind === "valid" && previous.state.lastAttempt.execution.workflowRunId === execution.workflowRunId,
    })
    const state: CommentState = { schemaVersion: 5, identity: expected.identity, ...core, consecutiveUnconvergedAutoRuns, lastReport, lastAttempt: published,
      duplicateCommentIds: previous.duplicateIds.slice(0, 20).map((id) => commentIdSchema.parse(id)), additionalDuplicateCount: Math.max(0, previous.duplicateIds.length - 20) }
    const references = new Map(run?.outcome.kind === "reviewed" ? run.outcome.result.issues.map((issue, index) => [index + 1, issue.candidate.changeLocation]) : [])
    const rendered = renderComment(state, references)
    if (previous.kind === "valid" && compareExecutions(execution, previous.state.lastAttempt.execution) === 0) {
      const known = knownPublication(previous, rendered.state, rendered.body, run)
      if (known === "conflict") return { kind: "reject", failure: failure("comment-state-invalid", "the same execution no longer has the exact report or checkpoint body") }
      if (known === "checkpoint" || proposal?.kind !== "promotable" || previous.canonical.body !== rendered.body) return { kind: "retain", reason: "already-published", run }
    } else if (proposal !== null && !matchesProposalInput(previous, proposal)) return { kind: "reject", failure: failure("comment-state-invalid", "comment or feedback changed since review capture") }
    return run === null
      ? { kind: "write-failure-note", ...rendered, proposal, expectedHead: current.headSha, expectedBase: current.baseSha, failure: published.status === "failed" ? published.failure : failure("artifact-missing", "no validated artifact exists") }
      : { kind: "write", ...rendered, proposal, expectedHead: current.headSha, expectedBase: current.baseSha }
  } catch (error) {
    return { kind: "reject", failure: failure(error instanceof CommentCapacityError ? "comment-capacity" : "comment-write",
      error instanceof CommentCapacityError ? error.message : "the bounded comment or proposal could not be validated without losing saved state") }
  }
}

function matchesProposalInput(previous: CommentObservation, proposal: StateProposal): boolean {
  if (previous.feedbackDigest !== proposal.feedbackDigest) return false
  if (proposal.inputReceipt.kind === "absent") return previous.kind === "absent" && proposal.prior === null
  if (previous.kind === "invalid") return proposal.prior === null && canRebuildOwnedComment(previous.canonical.body, proposal.identity, previous.duplicateIds) &&
    previous.canonical.id === proposal.inputReceipt.commentId && previous.canonical.updatedAt === proposal.inputReceipt.updatedAt &&
    hashText(previous.canonical.body) === proposal.inputReceipt.bodyDigest
  return previous.kind === "valid" && previous.canonical.id === proposal.inputReceipt.commentId &&
    previous.canonical.updatedAt === proposal.inputReceipt.updatedAt && hashText(previous.canonical.body) === proposal.inputReceipt.bodyDigest &&
    canonicalJson(coreOf(previous.state)) === canonicalJson(proposal.prior)
}

function knownPublication(previous: Extract<CommentObservation, { kind: "valid" }>, reportState: CommentState, reportBody: string, run: AdmittedRun | null): "report" | "checkpoint" | "conflict" {
  if (previous.canonical.body === reportBody) return "report"
  const checkpoint = previous.state.lastCompleteSnapshot
  if (run?.proposal?.kind === "promotable" && checkpoint !== null &&
    checkpoint.commentId === previous.canonical.id && checkpoint.reportBodyDigest === hashText(reportBody) &&
    checkpoint.resultDigest === (run.proposal?.resultDigest ?? run.resultDigest) && canonicalJson(checkpoint.execution) === canonicalJson({ ...run.execution, runUrl: runUrl(run.identity, run.execution) }) &&
    canonicalJson(checkpoint.snapshot) === canonicalJson(run.proposal.snapshot) && checkpoint.reviewFingerprint === run.proposal.reviewFingerprint &&
    checkpoint.postcheck.baseSha === checkpoint.snapshot.baseSha && checkpoint.postcheck.headSha === checkpoint.snapshot.headSha) {
    const body = renderComment({ ...reportState, lastCompleteSnapshot: checkpoint,
      lastAttempt: { ...reportState.lastAttempt, freshness: previous.state.lastAttempt.freshness } }, new Map(), { preserveReport: true }).body
    if (body === previous.canonical.body) return "checkpoint"
  }
  const annotated = renderComment({ ...reportState, lastAttempt: { ...reportState.lastAttempt, freshness: previous.state.lastAttempt.freshness } }, new Map(), { preserveReport: true }).body
  return annotated === previous.canonical.body ? "report" : "conflict"
}

function freshnessAfter(capture: PullRequestCapture, base: GitSha, head: GitSha, eligibility: PullRequestCapture["eligibility"]): Freshness {
  if (canonicalJson(capture.eligibility) !== canonicalJson(eligibility)) {
    const reason = capture.eligibility.kind === "skip" ? capture.eligibility.reason : eligibility.kind === "skip" ? eligibility.reason : "head-changed"
    return { kind: "stale", reason, observedBase: capture.baseSha, observedHead: capture.headSha }
  }
  const baseChanged = capture.baseSha !== base
  const headChanged = capture.headSha !== head
  if (!baseChanged && !headChanged) return { kind: "current" }
  return { kind: "stale", reason: baseChanged && headChanged ? "base-and-head-changed" : baseChanged ? "base-changed" : "head-changed", observedBase: capture.baseSha, observedHead: capture.headSha }
}

function errorFailure(error: unknown, code: Failure["code"] = "comment-write"): Failure {
  return failure(error instanceof CommentCapacityError ? "comment-capacity" : error instanceof GitHubError ? error.code : error instanceof BudgetExhaustedError ? "github-unavailable" : code,
    error instanceof GitHubError || error instanceof CommentCapacityError ? error.message : "the publication operation could not complete")
}

type Evidence = {
  precheck: PullRequestCapture | null
  intendedBodyDigest: Sha256 | null
  intendedBody: string | null
  observedCommentId: string | null
  postcheck: PullRequestCapture | null
  relistAttempts: number
  uncertainCreateFound: boolean
  writeAttempts: number
  humanMarkerIds: string[]
  duplicateIds: string[]
  additionalDuplicateCount: number
  additionalHumanMarkerCount: number
  previousComment: { id: string; body: string; bodyDigest: Sha256; truncated: boolean } | null
  uncertainCreateBodyDigest: Sha256 | null
  reportReceipt: ConfirmedReport | null
  checkpointReceipt: CheckpointReceipt | null
  checkpointConfirmed: boolean
  reportConfirmed: boolean
  warnings: string[]
  writeIntents: { kind: WriteIntent["kind"]; existingId: string | null; bodyDigest: Sha256 }[]
  capacityFailures: { stage: WriteIntent["kind"]; message: string }[]
  recovery: "absent" | "retained" | "rebuild" | "rejected" | null
}
function recordCommentIds(evidence: Evidence, observed: CommentObservation): void {
  evidence.humanMarkerIds = observed.humanMarkerIds.slice(0, 20)
  evidence.duplicateIds = observed.duplicateIds.slice(0, 20)
  evidence.additionalDuplicateCount = Math.max(0, observed.duplicateIds.length - 20)
  evidence.additionalHumanMarkerCount = Math.max(0, observed.humanMarkerIds.length - 20)
}

type WriteIntent = { kind: "report" | "checkpoint" | "annotation"; state: CommentState; body: string; expectedBase: GitSha; expectedHead: GitSha }

async function reconcileComment(input: { decision: PublishDecision; previous: CommentObservation; expected: ExpectedPublication; admitted: Admission; current: PullRequestCapture; deps: PublishDependencies; evidence: Evidence }): Promise<PublicationResult> {
  const { expected, admitted, deps, evidence, decision } = input
  const { github, budget } = deps
  const run = admitted.kind === "valid" ? admitted.run : null
  const proposal = run?.proposal ?? null
  const fail = (problem: Failure): PublicationResult => ({ kind: "failed", failure: problem, commentId: evidence.observedCommentId })
  const read = async () => {
    budget.assertRemaining("publish")
    const value = await github.readProductComment({ identity: expected.identity, budget, stage: "publish" })
    recordCommentIds(evidence, value)
    return value
  }
  const active = async () => {
    const workflow = await github.readWorkflow({ repository: expected.identity.repository, runId: expected.execution.workflowRunId, budget, stage: "publish" })
    const event = expected.execution.trigger.kind === "comment" ? "issue_comment" : expected.execution.trigger.kind === "manual" ? "workflow_dispatch" : "pull_request"
    if (workflow.repositoryId !== expected.identity.repositoryId || workflow.runId !== expected.execution.workflowRunId || workflow.event !== event) throw new GitHubError("the active workflow identity differs", "identity-mismatch")
    if (workflow.currentAttempt !== expected.execution.attempt || workflow.status !== "in_progress") throw new GitHubError("the publication attempt is no longer active", "writer-attempt-inactive")
  }
  const capture = async () => {
    const value = await github.capturePullRequest({ repository: expected.identity.repository, pr: expected.identity.pr, budget, stage: "publish" })
    if (!sameIdentity(value.identity, expected.identity)) throw new GitHubError("postcheck identity differs", "identity-mismatch")
    return value
  }
  const confirmedWrite = async (intent: WriteIntent, existingId: string | null): Promise<ProductComment | null> => {
    assertCommentCapacity(intent.body)
    if (evidence.writeAttempts >= 3) throw new GitHubError("publication exhausted its three mutations", "comment-write-unknown")
    await active()
    if (intent.kind !== "annotation" && run?.outcome.kind === "reviewed" && run.outcome.result.followUp.feedback.events.length) {
      const comments = await read()
      for (const event of run.outcome.result.followUp.feedback.events) {
        const source = comments.comments?.find(({ id }) => id === event.commentId)
        if (!source || source.updatedAt !== event.updatedAt || hashText(source.body) !== event.bodyDigest || source.authorId !== event.actorId || source.authorLogin !== event.actorLogin || !github.readEffectivePermission) {
          throw new GitHubError("accepted feedback changed before publication", "comment-state-invalid")
        }
        const command = parseFeedback(source.body)
        const permission = await github.readEffectivePermission({ identity: expected.identity, login: source.authorLogin, budget, stage: "publish" })
        if (!command || command.findingId !== event.findingId || command.command !== event.command || command.reason !== event.reason ||
          command.command === "duplicate-of" && (event.command !== "duplicate-of" || command.targetId !== event.targetId) ||
          permission.userId !== event.actorId || permission.permission !== event.permission) throw new GitHubError("feedback permission or command changed before publication", "comment-state-invalid")
      }
    }
    budget.assertRemaining("publish")
    evidence.intendedBody = intent.body
    evidence.intendedBodyDigest = sha256(intent.body)
    evidence.writeIntents.push({ kind: intent.kind, existingId, bodyDigest: evidence.intendedBodyDigest })
    evidence.writeAttempts += 1
    const response = await github.writeComment({ identity: expected.identity, existingId, body: intent.body, budget })
    if (response.kind === "confirmed") {
      const comment = response.comment
      if (comment.authorId !== PRODUCT_BOT_POLICY.id || comment.authorLogin !== PRODUCT_BOT_POLICY.login ||
        comment.body !== intent.body || !commentIdSchema.safeParse(comment.id).success || existingId !== null && comment.id !== existingId) {
        throw new GitHubError("confirmed comment differs from the exact intended bot write", "identity-mismatch")
      }
      evidence.observedCommentId = comment.id
      return { ...comment }
    }
    if (existingId === null) evidence.uncertainCreateBodyDigest = sha256(intent.body)
    while (evidence.relistAttempts < 3) {
      evidence.relistAttempts += 1
      const observed = await read()
      if (observed.kind === "valid" && observed.canonical.body === intent.body && (existingId === null || observed.canonical.id === existingId)) {
        evidence.observedCommentId = observed.canonical.id
        if (existingId === null) evidence.uncertainCreateFound = true
        return { ...observed.canonical }
      }
      if (observed.kind === "valid" && compareExecutions(observed.state.lastAttempt.execution, expected.execution) > 0) throw new GitHubError("a newer publication superseded this uncertain write", "comment-write-unknown")
    }
    return null
  }
  const annotate = async (saved: ProductComment, state: CommentState, freshness: CommentFreshness): Promise<boolean> => {
    const observed = await read()
    if (observed.kind !== "valid" || observed.canonical.id !== saved.id || observed.canonical.body !== saved.body) {
      evidence.warnings.push("Annotation was not written because the exact last confirmed body changed.")
      return false
    }
    let rendered: ReturnType<typeof renderComment>
    try { rendered = renderComment({ ...state, lastAttempt: { ...state.lastAttempt, freshness } }, new Map(), { preserveReport: true }) }
    catch (error) {
      if (error instanceof CommentCapacityError) evidence.capacityFailures.push({ stage: "annotation", message: error.message })
      throw error
    }
    if (canonicalJson(rendered.state.findings) !== canonicalJson(state.findings) || canonicalJson(rendered.state.lastReport) !== canonicalJson(state.lastReport)) throw new GitHubError("annotation cannot change saved report or findings", "comment-write")
    try {
      return await confirmedWrite({ kind: "annotation", ...rendered, expectedBase: input.current.baseSha, expectedHead: input.current.headSha }, saved.id) !== null
    } catch (error) {
      evidence.warnings.push(`Annotation failed: ${errorFailure(error).code}.`)
      return false
    }
  }
  if (decision.kind === "reject") return { kind: "rejected", failure: decision.failure }
  if (decision.kind === "retain" && decision.reason !== "already-published") return { kind: "retained", reason: decision.reason }
  if (decision.kind === "retain") {
    if (input.previous.kind !== "valid") return fail(failure("comment-state-invalid", "published comment is unavailable"))
    evidence.observedCommentId = input.previous.canonical.id
    evidence.reportConfirmed = true
    evidence.checkpointConfirmed = input.previous.state.lastCompleteSnapshot?.resultDigest === run?.proposal?.resultDigest
    // A replay still checks freshness, while keeping its accepted historical checkpoint.
    try {
      evidence.postcheck = await capture()
      const snapshot = input.previous.state.lastAttempt.snapshot
      const freshness = freshnessAfter(evidence.postcheck, snapshot === null ? input.current.baseSha : gitShaSchema.parse(snapshot.baseSha),
        snapshot === null ? input.current.headSha : gitShaSchema.parse(snapshot.headSha), input.current.eligibility)
      if (freshness.kind === "stale" && !await annotate(input.previous.canonical, input.previous.state, freshness)) return fail(failure("comment-write-unknown", "stale annotation was not confirmed"))
      else if (input.previous.state.lastAttempt.freshness.kind === "unconfirmed") {
        await annotate(input.previous.canonical, input.previous.state, snapshot === null ? { kind: "not-reviewed" } : { kind: "current" })
      }
    } catch {
      await annotate(input.previous.canonical, input.previous.state, { kind: "unconfirmed", reason: "postcheck-unavailable" })
      return fail(failure("postcheck-unavailable", "the replay postcheck could not complete"))
    }
    return { kind: "retained", reason: "already-published" }
  }
  let report = { state: decision.state, body: decision.body }
  let saved: ProductComment
  const initial = input.previous
  const alreadyReport = initial.kind === "valid" && compareExecutions(initial.state.lastAttempt.execution, expected.execution) === 0 &&
    knownPublication(initial, report.state, report.body, run) === "report"
  const observed = await read()
  if (observed.kind === "valid" && compareExecutions(observed.state.lastAttempt.execution, expected.execution) > 0) return { kind: "retained", reason: "older-publication" }
  if (alreadyReport) {
    if (observed.kind !== "valid" || initial.kind !== "valid" || observed.canonical.id !== initial.canonical.id || observed.canonical.body !== initial.canonical.body ||
      proposal !== null && observed.feedbackDigest !== proposal.feedbackDigest) return fail(failure("comment-state-invalid", "replayed report or feedback changed"))
    saved = observed.canonical
    report = { state: observed.state, body: saved.body }
  } else {
    if (proposal !== null ? !matchesProposalInput(observed, proposal) : canonicalJson(observed) !== canonicalJson(initial)) return fail(failure("comment-state-invalid", "publication input changed before report write"))
    const current = await capture()
    evidence.precheck = current
    if (run !== null && !captureMatchesRun(run, current) || current.baseSha !== decision.expectedBase || current.headSha !== decision.expectedHead) return { kind: "retained", reason: "stale-before-write" }
    const written = await confirmedWrite({ kind: "report", ...report, expectedBase: current.baseSha, expectedHead: current.headSha }, observed.kind === "absent" ? null : observed.canonical.id)
    if (written === null) return fail(failure("comment-write-unknown", "report write was not confirmed by exact bytes"))
    saved = written
  }
  evidence.reportConfirmed = true
  let current: PullRequestCapture
  try { current = await capture(); evidence.postcheck = current }
  catch {
    await annotate(saved, report.state, { kind: "unconfirmed", reason: "postcheck-unavailable" })
    return fail(failure("postcheck-unavailable", "the report postcheck could not complete"))
  }
  let freshness = freshnessAfter(current, decision.expectedBase, decision.expectedHead, input.current.eligibility)
  if (freshness.kind === "stale") {
    if (!await annotate(saved, report.state, freshness)) return fail(failure("comment-write-unknown", "stale annotation was not confirmed; see publication evidence"))
    return { kind: "published", commentId: saved.id, freshness }
  }
  if (proposal?.kind !== "promotable" || run === null) return { kind: "published", commentId: saved.id, freshness }
  const confirmed = confirmReport({ expected: { proposalDigest: hashJson(proposal), inputReceipt: proposal.inputReceipt,
    commentId: saved.id, reportBodyDigest: hashText(report.body), resultDigest: proposal.resultDigest,
    execution: report.state.lastAttempt.execution, snapshot: proposal.snapshot, feedbackDigest: proposal.feedbackDigest,
    postcheck: { baseSha: current.baseSha, headSha: current.headSha, observedAt: current.observedAt } },
    expectedBody: report.body, observedBody: saved.body, observedCommentId: saved.id })
  evidence.reportReceipt = confirmed
  const guard = await read()
  if (guard.kind !== "valid" || guard.canonical.id !== saved.id || guard.canonical.body !== saved.body || guard.feedbackDigest !== proposal.feedbackDigest) {
    evidence.warnings.push("Checkpoint promotion stopped because report or feedback changed.")
    return fail(failure("comment-state-invalid", "checkpoint input changed after the report write"))
  }
  try { current = await capture() }
  catch { await annotate(saved, report.state, { kind: "unconfirmed", reason: "postcheck-unavailable" }); return fail(failure("postcheck-unavailable", "checkpoint precheck unavailable")) }
  freshness = freshnessAfter(current, decision.expectedBase, decision.expectedHead, input.current.eligibility)
  if (freshness.kind === "stale") { await annotate(saved, report.state, freshness); return { kind: "published", commentId: saved.id, freshness } }
  const candidate: CompleteCheckpoint = { snapshot: proposal.snapshot, scope: proposal.scope, reviewFingerprint: proposal.reviewFingerprint,
    execution: confirmed.execution, resultDigest: proposal.resultDigest, reportBodyDigest: confirmed.reportBodyDigest,
    commentId: saved.id, postcheck: confirmed.postcheck }
  let checkpoint: ReturnType<typeof renderComment>
  try { checkpoint = renderComment({ ...report.state, lastCompleteSnapshot: candidate }, new Map(), { preserveReport: true }) }
  catch (error) {
    if (error instanceof CommentCapacityError) evidence.capacityFailures.push({ stage: "checkpoint", message: error.message })
    throw error
  }
  if (canonicalJson(checkpoint.state.lastReport) !== canonicalJson(report.state.lastReport) || canonicalJson(checkpoint.state.findings) !== canonicalJson(report.state.findings)) return fail(failure("comment-write", "checkpoint capacity cannot change the confirmed report"))
  const write = createCheckpointWrite({ confirmedReport: confirmed, priorCheckpoint: proposal.prior?.lastCompleteSnapshot ?? null,
    candidate, intendedBodyDigest: hashText(checkpoint.body) })
  const savedCheckpoint = await confirmedWrite({ kind: "checkpoint", ...checkpoint, expectedBase: current.baseSha, expectedHead: current.headSha }, saved.id)
  if (savedCheckpoint === null) return fail(failure("comment-write-unknown", "checkpoint write was not confirmed by exact bytes; remote state remains uncertain"))
  evidence.checkpointReceipt = confirmCheckpointWrite({ checkpointWrite: write, commentId: savedCheckpoint.id, body: savedCheckpoint.body, observedAt: savedCheckpoint.updatedAt })
  evidence.checkpointConfirmed = true
  try {
    current = await capture(); evidence.postcheck = current
    freshness = freshnessAfter(current, decision.expectedBase, decision.expectedHead, input.current.eligibility)
    if (freshness.kind === "stale" && !await annotate(savedCheckpoint, checkpoint.state, freshness)) return fail(failure("comment-write-unknown", "stale checkpoint annotation was not confirmed"))
  } catch {
    await annotate(savedCheckpoint, checkpoint.state, { kind: "unconfirmed", reason: "postcheck-unavailable" })
    return fail(failure("postcheck-unavailable", "the checkpoint postcheck could not complete"))
  }
  return { kind: "published", commentId: savedCheckpoint.id, freshness }
}

function sanitizePublicationText(value: string): string {
  let text = redactFloor(value)
  for (const secret of [process.env.GITHUB_TOKEN, process.env.REVIEW_MODEL_API_KEY]) {
    if (secret !== undefined && secret !== "") text = text.replaceAll(secret, "[redacted]")
  }
  return text.replaceAll("::", ": :")
}

function sanitizeEvidence<T>(value: T): string {
  const scrub = (item: unknown): unknown => {
    if (typeof item === "string") {
      return sanitizePublicationText(item)
    }
    if (Array.isArray(item)) return item.map(scrub)
    if (item !== null && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, scrub(child)]))
    return item
  }
  return `${JSON.stringify(scrub(value), null, 2)}\n`
}

async function writePublicationSummary(result: PublishCommandOutcome, evidence: Evidence): Promise<void> {
  const path = process.env.GITHUB_STEP_SUMMARY
  if (path === undefined || path === "") return
  const lines = ["## AI code review publication", "", `Publication: ${result.publication.kind}.`, `Comment ID: ${result.commentId ?? "none"}.`, `Run: ${sanitizeCommentText(result.runUrl)}.`]
  if (result.publication.kind === "failed" || result.publication.kind === "rejected") lines.push(`Failure: ${sanitizeCommentText(result.publication.failure.message)}`)
  if (result.publication.kind === "retained") lines.push(`Retained: ${result.publication.reason}.`)
  lines.push(`State recovery: ${evidence.recovery ?? "not observed"}.`, `Report confirmed: ${evidence.reportConfirmed}. Checkpoint confirmed: ${evidence.checkpointConfirmed}.`)
  for (const entry of evidence.capacityFailures) lines.push(`Capacity failure at ${entry.stage}: ${sanitizeCommentText(entry.message)}`)
  for (const warning of evidence.warnings) lines.push(`Warning: ${sanitizeCommentText(warning)}`)
  for (const [label, ids, additional] of [["Duplicate bot comments", evidence.duplicateIds, evidence.additionalDuplicateCount], ["Human marker copies", evidence.humanMarkerIds, evidence.additionalHumanMarkerCount]] as const) {
    if (ids.length > 0) lines.push(`${label}: ${ids.map(sanitizeCommentText).join(", ")}${additional > 0 ? ` and ${additional} more` : ""}.`)
  }
  await appendFile(path, `${lines.join("\n")}\n`)
}

export async function publishReview(command: PublishCommand, deps: PublishDependencies): Promise<PublishCommandOutcome> {
  const { budget, execution, github } = deps
  const runnerTemp = process.env.RUNNER_TEMP
  const evidenceDirectory = runnerTemp === undefined || runnerTemp === ""
    ? await mkdtemp(join(tmpdir(), "ai-code-review-publish-"))
    : join(runnerTemp, `ai-code-review-${execution.workflowRunId}-${execution.attempt}`, "publish-evidence")
  await mkdir(evidenceDirectory, { recursive: true })
  const evidence: Evidence = { precheck: null, intendedBodyDigest: null, intendedBody: null, observedCommentId: null, postcheck: null, relistAttempts: 0, uncertainCreateFound: false, writeAttempts: 0, humanMarkerIds: [], duplicateIds: [], additionalDuplicateCount: 0, additionalHumanMarkerCount: 0, previousComment: null, uncertainCreateBodyDigest: null, writeIntents: [], reportReceipt: null, checkpointReceipt: null, reportConfirmed: false, checkpointConfirmed: false, warnings: [], capacityFailures: [], recovery: null }
  let publication: PublicationResult
  let admission: Admission | null = null
  let sequence = 0
  const progress = (event: "start" | "end" | "failure") => deps.progress({ runId: execution.reviewRunId, sequence: ++sequence, at: new Date().toISOString(), phase: "publish", event,
    changedFilesIncluded: null, changedFilesTotal: null, candidatesDiscovered: null, candidatesVerified: null, remainingMs: budget.remainingMs(), runUrl: execution.runUrl })
  try {
    progress("start")
    if (!actionsExecutionSchema.safeParse(execution).success) throw new GitHubError("an Actions execution is required to publish", "writer-context-required")
    const current = await github.capturePullRequest({ repository: command.repository, pr: command.pr, budget, stage: "publish" })
    evidence.precheck = current
    if (current.identity.repository !== command.repository || current.identity.pr !== command.pr) throw new GitHubError("the captured PR differs from the publish command", "identity-mismatch")
    const expected: ExpectedPublication = { identity: current.identity, execution, reviewJobResult: command.reviewJobResult, productCommit: deps.productCommit, programHash: deps.programHash }
    admission = await admitHandoff(command.packageDirectory, expected, github, budget)
    if (admission.kind === "rejected") publication = { kind: "rejected", failure: admission.failure }
    else {
      const previous = await github.readProductComment({ identity: current.identity, budget, stage: "publish" })
      recordCommentIds(evidence, previous)
      if (previous.kind !== "absent") {
        evidence.observedCommentId = previous.canonical.id
        const original = Buffer.from(previous.canonical.body, "utf8")
        let end = Math.min(original.byteLength, 60_000)
        while (end < original.byteLength && end > 0 && (original[end]! & 0xc0) === 0x80) end -= 1
        const body = original.subarray(0, end).toString("utf8")
        evidence.previousComment = { id: previous.canonical.id, body, bodyDigest: sha256(body), truncated: original.byteLength > end }
      }
      const decision = decidePublish({ expected, admitted: admission, current, previous })
      evidence.recovery = previous.kind === "absent" ? "absent" : previous.kind === "valid" ? "retained" : decision.kind === "reject" ? "rejected" : "rebuild"
      if (decision.kind === "reject" && decision.failure.code === "comment-capacity") evidence.capacityFailures.push({ stage: "report", message: decision.failure.message })
      publication = await reconcileComment({ decision, previous, expected, admitted: admission, current, deps, evidence })
    }
  } catch (error) {
    const problem = errorFailure(error)
    publication = ["writer-context-required", "writer-attempt-inactive", "identity-mismatch"].includes(problem.code)
      ? { kind: "rejected", failure: problem }
      : { kind: "failed", failure: problem, commentId: evidence.observedCommentId }
  }
  if (publication.kind === "failed" || publication.kind === "rejected") publication = { ...publication, failure: { ...publication.failure, message: sanitizePublicationText(publication.failure.message).slice(0, 2_000) } }
  let exitCode: 0 | 1 = publication.kind === "rejected" || publication.kind === "failed" || admission?.kind === "missing" ? 1 : 0
  if (admission?.kind === "valid" && (admission.run.outcome.kind === "failed" || admission.run.outcome.kind === "reviewed" && admission.run.outcome.result.stageErrors.some((error) => isRedPartialFailureCode(error.code)))) exitCode = 1
  if (publication.kind === "retained") exitCode = 0
  const result: PublishCommandOutcome = { publication, runUrl: execution.runUrl, commentId: publication.kind === "published" ? publication.commentId : evidence.observedCommentId, evidenceDirectory, exitCode }
  const json = sanitizeEvidence({ ...evidence, publication, runUrl: execution.runUrl })
  if (Buffer.byteLength(json) > 1_048_576) throw new Error("publish evidence exceeds its byte cap")
  await writeFile(join(evidenceDirectory, "publish-result.json"), json, { mode: 0o600 })
  await writePublicationSummary(result, evidence)
  progress(exitCode === 0 ? "end" : "failure")
  return result
}
