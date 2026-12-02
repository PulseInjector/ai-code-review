import { expect, test } from "bun:test"
import { canonicalJson, hashJson, hashText } from "./canonical-json"
import { commentIdSchema, digestSchema } from "./identity"
import { actionsExecutionSchema, identitySchema, prOutcomeSchema } from "./pr-contracts"
import {
  allocateFindingIds, applyFeedback, applyRecheck, assertCheckpointReceipt, buildStateProposal, commentStateSchema,
  completeCheckpointSchema, confirmCheckpointWrite, confirmReport, coreOf, createCheckpointWrite, createFinding,
  createGenerationId, feedbackEventSchema, findingIdSchema, findingSchema, initializeState, stateCoreSchema, stateProposalSchema,
  primaryFinding, reopenVerifiedRecurrence, type CommentState, type StateCore,
} from "./state"

const instant = "2026-12-02T00:00:00Z"
const identity = identitySchema.parse({ repositoryId: "123", repository: "owner/repo", pr: 17 })
const execution = actionsExecutionSchema.parse({ kind: "actions", workflowRunId: "1234", attempt: 1, reviewRunId: "gh-1234-1",
  trigger: { kind: "manual" }, triggeredAt: instant, startedAt: instant, runUrl: "https://github.com/owner/repo/actions/runs/1234/attempts/1" })
const snapshot = { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "c".repeat(40) }
const digest = digestSchema.parse("d".repeat(64))
const reference = { side: "head" as const, path: "src/Example.java", startLine: 1, endLine: 1, excerpt: "return null;" }
const issue = (path = reference.path, id = "C-1") => ({
  candidate: { id, changeLocation: { ...reference, path }, trigger: "Empty collection", consequence: "Null dereference", rootCause: "Returns null", citations: [{ ...reference, path }] },
  verification: { candidateId: id, decision: "keep" as const, reason: "Current caller iterates the result", evidence: [{ ...reference, path }] },
})
const baseCore = () => initializeState({ identity, execution, receipt: { kind: "absent" } })
function finding(number = 1) {
  const core = baseCore()
  return createFinding({ id: findingIdSchema.parse(`${core.generation}-${number}`), generation: core.generation, issue: issue(), snapshot })
}
function state(core: StateCore = baseCore()): CommentState {
  return commentStateSchema.parse({ schemaVersion: 2, identity, ...core, lastReport: null,
    lastAttempt: { status: "failed", execution, snapshot: null, resultDigest: null, artifactDigest: null, freshness: { kind: "not-reviewed" },
      failure: { code: "model-auth", stage: "initialization", message: "No usable result" } },
    duplicateCommentIds: [], additionalDuplicateCount: 0 })
}
function result(status: "complete" | "partial" = "complete", issues = [issue()]) {
  const parsed = prOutcomeSchema.parse({ kind: "reviewed", result: { runId: execution.reviewRunId, snapshot, status, issues,
    coverage: { includedPaths: [reference.path], omittedPaths: status === "partial" ? ["Other.java"] : [], unverifiedCandidateIds: [], unpublishedCandidateIds: [], notes: [] },
    stageErrors: [], usage: { kind: "known", inputTokens: 1, outputTokens: 1 },
    versions: { program: digest, sdk: "2.2.7", config: digest, discoverPrompt: digest, verifyPrompt: digest }, durationMs: 10 } })
  if (parsed.kind !== "reviewed") throw new Error("fixture requires usable result")
  return parsed.result
}
const proposal = (prior: StateCore | null = null, status: "complete" | "partial" = "complete") => buildStateProposal({
  identity, execution, inputReceipt: { kind: "absent" }, prior, feedbackDigest: hashJson([]), reviewFingerprint: digest, result: result(status),
})
function feedback(command: "false-positive" | "expected" | "accept-risk" | "defer" | "reopen" | "duplicate-of", id = finding().id, targetId = finding(2).id, seconds = 1) {
  return feedbackEventSchema.parse({ command, findingId: id, generation: baseCore().generation,
    ...(command === "duplicate-of" ? { targetId } : {}), commentId: "500", updatedAt: `2026-12-02T00:00:0${seconds}Z`, bodyDigest: hashJson([command, seconds]),
    actorId: "7", actorLogin: "maintainer", permission: "write", permissionUserId: "7", appliedAt: instant, reason: "Reviewed and accepted" })
}

test("generation and number allocation are deterministic across replay and input ordering", () => {
  const first = proposal()
  expect(proposal()).toEqual(first)
  expect(first.draft.generation).toMatch(/^G[0-9a-f]{64}$/u)
  expect(first.draft.findings[0]!.id).toBe(findingIdSchema.parse(`${first.draft.generation}-1`))
  expect(first.draft.nextFindingNumber).toBe(2)
  const allocate = (issues: ReturnType<typeof issue>[]) => allocateFindingIds({ generation: first.draft.generation, nextFindingNumber: 5, findings: issues })
  expect(allocate([issue("z.java", "C-z"), issue("a.java", "C-a")])).toEqual(allocate([issue("a.java", "C-a"), issue("z.java", "C-z")]))
  expect(allocate([issue("z.java"), issue("a.java")]).allocated[0]!.issue.candidate.changeLocation.path).toBe("a.java")
  expect(createGenerationId({ identity, execution: { ...execution, startedAt: "2026-12-02T00:00:01Z" }, receipt: { kind: "absent" } })).not.toBe(first.draft.generation)
})

test("strict state rejects old schemas, foreign generations, repeated IDs and unsafe counters", () => {
  const valid = state({ ...baseCore(), findings: [finding()], nextFindingNumber: 2 })
  expect(commentStateSchema.parse(valid)).toEqual(valid)
  for (const invalid of [
    { ...valid, schemaVersion: 1 }, { ...valid, unexpected: true }, { ...valid, nextFindingNumber: 1 },
    { ...valid, nextFindingNumber: Number.MAX_SAFE_INTEGER + 1 }, { ...valid, findings: [finding(), finding()] },
    { ...valid, generation: `G${"e".repeat(64)}` },
  ]) expect(() => commentStateSchema.parse(invalid)).toThrow()
  expect(() => allocateFindingIds({ generation: valid.generation, nextFindingNumber: Number.MAX_SAFE_INTEGER, findings: [issue()] })).toThrow()
  expect(() => stateCoreSchema.parse({ ...baseCore(), findings: [{ ...finding(), id: `${baseCore().generation}-9007199254740993` }], nextFindingNumber: 2 })).toThrow()
})

test.each(["false-positive", "expected", "accept-risk"] as const)("manual %s changes tracking while retaining conclusive code evidence", (command) => {
  const before = state({ ...baseCore(), findings: [finding()], nextFindingNumber: 2 })
  const after = applyFeedback({ state: before, events: [feedback(command)] })
  expect(after.findings[0]!.tracking.state).toBe("closed")
  expect(after.findings[0]!.code).toEqual(before.findings[0]!.code)
  expect(after.findings[0]!.trackingRevision).toBe(1)
  expect(applyFeedback({ state: after, events: [feedback(command)] })).toEqual(after)
  const noOp = applyFeedback({ state: after, events: [feedback(command, finding().id, finding(2).id, 2)] })
  expect(noOp.findings[0]!.trackingRevision).toBe(1)
  expect(noOp.findings[0]!.feedbackCursor?.updatedAt).toBe("2026-12-02T00:00:02Z")
})

test("defer stays open and reopening clears it with one tracking revision", () => {
  const before = state({ ...baseCore(), findings: [finding()], nextFindingNumber: 2 })
  const deferred = applyFeedback({ state: before, events: [feedback("defer")] })
  expect(deferred.findings[0]!.tracking).toMatchObject({ state: "open", deferredBy: { commentId: "500" } })
  const reopened = applyFeedback({ state: deferred, events: [feedback("reopen", finding().id, finding(2).id, 2)] })
  expect(reopened.findings[0]!.tracking).toEqual({ state: "open", deferredBy: null })
  expect(reopened.findings[0]!.trackingRevision).toBe(2)
  expect(reopened.findings[0]!.code).toEqual(before.findings[0]!.code)
})

test("feedback rejects wrong permission identities, conflicting versions and closed reason changes", () => {
  const event = feedback("expected")
  expect(() => feedbackEventSchema.parse({ ...event, permissionUserId: "8" })).toThrow()
  expect(() => feedbackEventSchema.parse({ ...event, permission: "read" })).toThrow()
  const closed = applyFeedback({ state: state({ ...baseCore(), findings: [finding()], nextFindingNumber: 2 }), events: [event] })
  expect(applyFeedback({ state: closed, events: [{ ...event, bodyDigest: digest }] })).toEqual(closed)
  expect(applyFeedback({ state: closed, events: [feedback("false-positive", finding().id, finding(2).id, 2)] })).toEqual(closed)
})

test("duplicate links require an existing open target; incoming links survive target closure and reopen clears outgoing links", () => {
  const before = state({ ...baseCore(), findings: [finding(), finding(2)], nextFindingNumber: 3 })
  const duplicate = applyFeedback({ state: before, events: [feedback("duplicate-of")] })
  expect(duplicate.findings[0]!.tracking).toMatchObject({ state: "closed", reason: "duplicate", source: { targetId: finding(2).id } })
  const targetClosed = applyFeedback({ state: duplicate, events: [feedback("expected", finding(2).id, finding().id, 2)] })
  expect(targetClosed.findings[0]!.tracking).toEqual(duplicate.findings[0]!.tracking)
  expect(applyFeedback({ state: duplicate, events: [feedback("duplicate-of", finding(2).id, finding().id, 2)] })).toEqual(duplicate)
  const reopened = applyFeedback({ state: duplicate, events: [feedback("reopen", finding().id, finding(2).id, 2)] })
  expect(reopened.findings[0]!.tracking).toEqual({ state: "open", deferredBy: null })
  expect(applyFeedback({ state: before, events: [feedback("duplicate-of", finding().id, findingIdSchema.parse(`${baseCore().generation}-3`))] })).toEqual(before)
})

test("conclusive rechecks bind current evidence and revision; unknown retains old conclusive evidence", () => {
  const before = finding()
  const evidence = before.evidence
  const unknown = applyRecheck({ finding: before, result: { findingId: before.id, trackingRevision: 0, snapshot,
    code: { kind: "unknown", attemptedSnapshot: snapshot, reason: "Interrupted", lastConclusive: null, notRun: true } }, closedAt: instant })
  expect(unknown.code).toMatchObject({ kind: "unknown", notRun: true, lastConclusive: evidence })
  const addressed = applyRecheck({ finding: before, result: { findingId: before.id, trackingRevision: 0, snapshot,
    code: { kind: "addressed", evidence } }, closedAt: instant })
  expect(addressed.tracking).toMatchObject({ state: "closed", reason: "code-fixed" })
  expect(addressed.trackingRevision).toBe(1)
  expect(() => applyRecheck({ finding: before, result: { findingId: before.id, trackingRevision: 1, snapshot,
    code: { kind: "persists", evidence } }, closedAt: instant })).toThrow("revision")
  expect(() => applyRecheck({ finding: before, result: { findingId: before.id, trackingRevision: 0, snapshot,
    code: { kind: "addressed", evidence: { ...evidence, reference: { ...reference, side: "merge-base" } } } }, closedAt: instant })).toThrow("current-head")
  expect(() => commentStateSchema.parse({ ...state(), nextFindingNumber: 2,
    generation: addressed.generation, lastCompleteSnapshot: null, ...{ findings: [{ ...addressed, code: before.code }] } })).toThrow()
})

test("complete first discovery may promote while partial discovery and due work retain the previous checkpoint", () => {
  const first = proposal()
  expect(first.kind).toBe("promotable")
  expect(proposal(null, "partial").kind).toBe("blocked")
  const next = proposal(first.draft)
  expect(next.kind).toBe("blocked")
  expect(next.draft.generation).toBe(first.draft.generation)
  expect(next.draft.nextFindingNumber).toBe(first.draft.nextFindingNumber)
  expect(next.dueFindingIds).toEqual([first.draft.findings[0]!.id])
  expect(next.pendingMatches).toEqual(["C-1"])
  expect(next.draft.findings[0]!.code).toMatchObject({ kind: "unknown", notRun: true })
  expect(() => stateProposalSchema.parse({ ...next, candidateCheckpoint: { snapshot, reviewFingerprint: digest } })).toThrow()
  expect(() => stateProposalSchema.parse({ ...first, publicationReceipt: {} })).toThrow()
})

test("checkpoint receipts require exact bytes and runtime report proof; JSON cannot forge either proof", () => {
  const first = proposal()
  const body = "exact immutable report bytes"
  const expected = { proposalDigest: hashJson(first), inputReceipt: { kind: "absent" as const }, commentId: commentIdSchema.parse("501"),
    reportBodyDigest: hashText(body), resultDigest: digest, execution, snapshot, feedbackDigest: hashJson([]),
    postcheck: { baseSha: snapshot.baseSha, headSha: snapshot.headSha, observedAt: instant } }
  expect(() => confirmReport({ expected, expectedBody: body, observedBody: `${body} changed`, observedCommentId: "501" })).toThrow()
  const confirmed = confirmReport({ expected, expectedBody: body, observedBody: body, observedCommentId: "501" })
  const candidate = completeCheckpointSchema.parse({ snapshot, reviewFingerprint: digest, execution, resultDigest: digest,
    reportBodyDigest: hashText(body), commentId: "501", postcheck: expected.postcheck })
  const checkpointBody = "exact checkpoint body"
  expect(() => createCheckpointWrite({ confirmedReport: { ...confirmed }, priorCheckpoint: null, candidate, intendedBodyDigest: hashText(checkpointBody) })).toThrow("confirmation boundary")
  const write = createCheckpointWrite({ confirmedReport: confirmed, priorCheckpoint: null, candidate, intendedBodyDigest: hashText(checkpointBody) })
  expect(() => confirmCheckpointWrite({ checkpointWrite: write, commentId: "502", body: checkpointBody, observedAt: instant })).toThrow()
  const receipt = confirmCheckpointWrite({ checkpointWrite: write, commentId: "501", body: checkpointBody, observedAt: instant })
  expect(() => assertCheckpointReceipt(receipt)).not.toThrow()
  expect(() => assertCheckpointReceipt({ ...receipt })).toThrow("publication boundary")
  expect(canonicalJson(coreOf(state()))).toBe(canonicalJson(baseCore()))
})

test("duplicate matches follow the primary closure and only verified code-fixed recurrence reopens", () => {
  const before = state({ ...baseCore(), findings: [finding(), finding(2)], nextFindingNumber: 3 })
  const duplicate = applyFeedback({ state: before, events: [feedback("duplicate-of")] })
  expect(primaryFinding(coreOf(duplicate), finding().id).id).toBe(finding(2).id)
  const fixed = applyRecheck({ finding: finding(2), result: { findingId: finding(2).id, trackingRevision: 0, snapshot,
    code: { kind: "addressed", evidence: finding(2).evidence } }, closedAt: instant })
  const reopened = reopenVerifiedRecurrence({ finding: fixed, issue: issue(), snapshot })
  expect(reopened.id).toBe(fixed.id)
  expect(reopened.tracking.state).toBe("open")
  expect(reopened.code.kind).toBe("persists")
  const human = applyFeedback({ state: before, events: [feedback("expected", finding(2).id)] }).findings[1]!
  expect(reopenVerifiedRecurrence({ finding: human, issue: issue(), snapshot })).toEqual(human)
})
