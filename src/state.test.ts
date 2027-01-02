import { knownUsage } from "./fixtures/usage"
import { reviewFingerprintInputSchema } from "./scope"
import { normalizeCredentialFreeEndpoint } from "./model-routing"
import { createReviewFingerprint, selectReviewScope } from "./state"
import { scopeFixture, fingerprintFixture } from "./fixtures/review-scope"
import { expect, test } from "bun:test"
import { canonicalJson, hashJson, hashText } from "./canonical-json"
import { commentIdSchema, digestSchema } from "./identity"
import { actionsExecutionSchema, identitySchema, prOutcomeSchema } from "./pr-contracts"
import {
  allocateFindingIds, applyFeedback, applyRecheck, assertCheckpointReceipt, buildStateProposal, commentStateSchema,
  completeCheckpointSchema, confirmCheckpointWrite, confirmReport, coreOf, createCheckpointWrite, createFinding,
  createGenerationId, feedbackEventSchema, findingIdSchema, findingSchema, initializeState, stateCoreSchema, stateProposalSchema,
  primaryFinding, reopenVerifiedRecurrence, compactClosedFindings, type CommentState, type StateCore,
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
  return commentStateSchema.parse({ schemaVersion: 5, consecutiveUnconvergedAutoRuns: 0, identity, ...core, lastReport: null,
    lastAttempt: { status: "failed", execution, snapshot: null, resultDigest: null, artifactDigest: null, freshness: { kind: "not-reviewed" },
      failure: { code: "model-auth", stage: "initialization", message: "No usable result" } },
    duplicateCommentIds: [], additionalDuplicateCount: 0 })
}
function result(status: "complete" | "partial" = "complete", issues = [issue()]) {
  const parsed = prOutcomeSchema.parse({ kind: "reviewed", result: { runId: execution.reviewRunId, snapshot, scope: scopeFixture(snapshot, digest), status, issues,
    coverage: { includedPaths: [reference.path], excludedPaths: [], incompletePaths: status === "partial" ? [{ path: "Other.java", reason: "snapshot-limit" }] : [], unverifiedCandidateIds: [], unpublishedCandidateIds: [], notes: [] },
    stageErrors: [], usage: knownUsage(1, 1),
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

test("closed details compact at exactly 30 UTC days, retaining identity, sources, links and reopening", () => {
  const closed = applyFeedback({ state: { ...baseCore(), findings: [finding(), finding(2)], nextFindingNumber: 3 },
    events: [feedback("duplicate-of"), feedback("accept-risk", finding(2).id, finding().id, 2)] })
  expect(compactClosedFindings(closed.findings, "2026-12-31T23:59:59.999Z")).toEqual(closed.findings)
  const compacted = compactClosedFindings(closed.findings, "2027-01-01T01:00:00+01:00")
  expect(compacted[0]!.evidence).toHaveProperty("detailsDigest")
  expect(compacted[0]!.evidence.reference).not.toHaveProperty("excerpt")
  for (const [index, record] of compacted.entries()) {
    expect(record.tracking).toEqual(closed.findings[index]!.tracking)
    expect(record.id).toBe(closed.findings[index]!.id)
    expect(record.feedbackCursor).toEqual(closed.findings[index]!.feedbackCursor)
    expect(record.rootCause).toBe(closed.findings[index]!.rootCause)
  }
  expect(compactClosedFindings(compacted, "2027-02-01T00:00:00Z")).toEqual(compacted)
  const reopened = applyFeedback({ state: { ...closed, findings: compacted }, events: [{ ...feedback("reopen", finding(2).id),
    updatedAt: "2027-01-01T00:00:01Z", appliedAt: "2027-01-01T00:00:01Z" }] })
  expect(reopened.findings[1]!.tracking.state).toBe("open")
  expect(primaryFinding(reopened, finding().id).id).toBe(finding(2).id)
  expect(compactClosedFindings(reopened.findings, "2027-03-01T00:00:00Z")[1]).toEqual(reopened.findings[1])
})

test("code-fixed compaction preserves closing evidence equality and recurrence uses the same ID", () => {
  const before = finding()
  const addressed = applyRecheck({ finding: before, result: { findingId: before.id, trackingRevision: 0, snapshot,
    code: { kind: "addressed", evidence: before.evidence } }, closedAt: instant })
  const compacted = compactClosedFindings([addressed], "2027-01-01T00:00:00Z")[0]!
  expect(() => stateCoreSchema.parse({ ...baseCore(), nextFindingNumber: 2, findings: [compacted] })).not.toThrow()
  const recurrence = reopenVerifiedRecurrence({ finding: compacted, issue: issue(), snapshot })
  expect(recurrence).toMatchObject({ id: before.id, tracking: { state: "open" }, code: { kind: "persists" } })
  expect(recurrence.evidence).not.toHaveProperty("detailsDigest")
})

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

test("full-range fallback preserves the finding generation, IDs, decisions and allocation counter", () => {
  const initial = proposal()
  if (initial.kind !== "promotable") throw new Error("fixture requires a first complete checkpoint proposal")
  const reportBodyDigest = hashText("report")
  const checkpoint = completeCheckpointSchema.parse({ snapshot, scope: initial.scope, reviewFingerprint: initial.reviewFingerprint,
    execution, resultDigest: initial.resultDigest, reportBodyDigest, commentId: "501",
    postcheck: { baseSha: snapshot.baseSha, headSha: snapshot.headSha, observedAt: instant } })
  const prior = stateCoreSchema.parse({ ...initial.draft, lastCompleteSnapshot: checkpoint })
  const full = selectReviewScope({ baseSha: snapshot.baseSha, headSha: "e".repeat(40), mergeBaseSha: snapshot.mergeBaseSha,
    checkpoint, rebuildReceiptPresent: false, historyAvailable: true, checkpointIsAncestor: true, reviewFingerprint: digestSchema.parse("e".repeat(64)) })
  const nextResult = result("complete", [])
  nextResult.snapshot = { ...snapshot, headSha: "e".repeat(40) }
  nextResult.scope = full
  const next = buildStateProposal({ identity, execution, inputReceipt: { kind: "absent" }, prior,
    feedbackDigest: hashJson([]), reviewFingerprint: full.reviewFingerprint, result: nextResult })
  expect(next.draft.generation).toBe(prior.generation)
  expect(next.draft.findings.map(({ id }) => id)).toEqual(prior.findings.map(({ id }) => id))
  expect(next.draft.findings[0]!.tracking).toEqual(prior.findings[0]!.tracking)
  expect(next.draft.nextFindingNumber).toBe(prior.nextFindingNumber)
  expect(next.draft.lastCompleteSnapshot).toEqual(checkpoint)
  expect(next.scope).toMatchObject({ kind: "full", fallbackReason: "config-changed" })
})

test("checkpoint receipts require exact bytes and runtime report proof; JSON cannot forge either proof", () => {
  const first = proposal()
  const body = "exact immutable report bytes"
  const expected = { proposalDigest: hashJson(first), inputReceipt: { kind: "absent" as const }, commentId: commentIdSchema.parse("501"),
    reportBodyDigest: hashText(body), resultDigest: digest, execution, snapshot, feedbackDigest: hashJson([]),
    postcheck: { baseSha: snapshot.baseSha, headSha: snapshot.headSha, observedAt: instant } }
  expect(() => confirmReport({ expected, expectedBody: body, observedBody: `${body} changed`, observedCommentId: "501" })).toThrow()
  const confirmed = confirmReport({ expected, expectedBody: body, observedBody: body, observedCommentId: "501" })
  const candidate = completeCheckpointSchema.parse({ snapshot, scope: scopeFixture(snapshot, digest), reviewFingerprint: digest, execution, resultDigest: digest,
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

test("review fingerprint uses stable inputs, normalizes endpoints and rejects credentials", () => {
  const recipe = fingerprintFixture()
  const first = createReviewFingerprint(recipe)
  expect(createReviewFingerprint({ ...recipe, routing: { ...recipe.routing, discovery: { ...recipe.routing.discovery, endpoint: "https://EXAMPLE.invalid:443/v1/" } } })).toBe(first)
  for (const endpoint of ["https://user:credential@example.invalid/v1", "https://example.invalid/v1?api_key=secret", "file:///tmp/model", "https://example.invalid/v1#secret"]) {
    expect(() => normalizeCredentialFreeEndpoint(endpoint)).toThrow()
  }
  expect(createReviewFingerprint({ ...recipe, routing: { ...recipe.routing, discovery: { ...recipe.routing.discovery, id: "another-model" } } })).not.toBe(first)
  expect(createReviewFingerprint({ ...recipe, baseRulesDigest: digest })).not.toBe(first)
  expect(() => reviewFingerprintInputSchema.parse({ ...recipe, effectiveReviewMs: 300_000, budgetPolicyVersion: "segment-2-budget-v1" })).toThrow()
  expect(createReviewFingerprint({ ...recipe, limits: { ...recipe.limits, maxChangedFiles: 49 } })).not.toBe(first)
})

test("scope selects only complete matching checkpoints and reports fallback causes in fixed order", () => {
  const checkpoint = completeCheckpointSchema.parse({ snapshot, scope: scopeFixture(snapshot, digest), reviewFingerprint: digest, execution,
    resultDigest: digest, reportBodyDigest: digest, commentId: "501",
    postcheck: { baseSha: snapshot.baseSha, headSha: snapshot.headSha, observedAt: instant } })
  const input = { ...snapshot, headSha: "e".repeat(40), checkpoint, rebuildReceiptPresent: false,
    historyAvailable: true, checkpointIsAncestor: true, reviewFingerprint: digest }
  expect(selectReviewScope(input)).toMatchObject({ kind: "incremental", fromSha: snapshot.headSha, toSha: "e".repeat(40) })
  const cases = [
    { patch: { checkpoint: null, rebuildReceiptPresent: true }, reason: "state-rebuilt" },
    { patch: { checkpoint: null }, reason: "no-checkpoint" },
    { patch: { reviewFingerprint: digestSchema.parse("e".repeat(64)), baseSha: "f".repeat(40), mergeBaseSha: "f".repeat(40), historyAvailable: false }, reason: "config-changed" },
    { patch: { baseSha: "f".repeat(40), mergeBaseSha: "f".repeat(40) }, reason: "base-changed" },
    { patch: { mergeBaseSha: "f".repeat(40) }, reason: "merge-base-changed" },
    { patch: { historyAvailable: false, checkpointIsAncestor: false }, reason: "history-missing" },
    { patch: { checkpointIsAncestor: false }, reason: "non-ancestor" },
  ]
  for (const { patch, reason } of cases) expect(selectReviewScope({ ...input, ...patch })).toMatchObject({ kind: "full", fallbackReason: reason })
  expect(selectReviewScope({ ...input, baseSha: "f".repeat(40), mergeBaseSha: "f".repeat(40), historyAvailable: false }).diagnostics)
    .toEqual(["base-changed", "merge-base-changed", "history-missing"])
  expect(selectReviewScope({ ...input, headSha: snapshot.headSha })).toMatchObject({ kind: "incremental", fromSha: snapshot.headSha, toSha: snapshot.headSha })
})

test("matching preserves moved roots, suppresses human closures, and reopens only verified recurrence", async () => {
  const { matchVerifiedFindings } = await import("./state")
  const original = finding()
  const core = { ...baseCore(), findings: [original], nextFindingNumber: 2 }
  const moved = issue("src/Moved.java")
  const matched = { ...moved, verification: { ...moved.verification, match: { kind: "existing" as const, findingId: original.id, reason: "same root cause after rename" } } }
  const followed = matchVerifiedFindings({ state: core, issues: [matched], snapshot })
  expect(followed.findings[0]).toMatchObject({ id: original.id, path: "src/Moved.java" })
  expect(followed.newIssues).toEqual([])
  const humanClosed = applyFeedback({ state: core, events: [feedback("accept-risk")] })
  const suppressed = matchVerifiedFindings({ state: humanClosed, issues: [matched], snapshot })
  expect(suppressed.findings).toEqual(humanClosed.findings)
  const fixed = applyRecheck({ finding: original, result: { findingId: original.id, trackingRevision: 0, snapshot,
    code: { kind: "addressed", evidence: original.evidence } }, closedAt: instant })
  const recurrence = matchVerifiedFindings({ state: { ...core, findings: [fixed] }, issues: [matched], snapshot: { ...snapshot, headSha: "e".repeat(40) } })
  expect(recurrence.findings[0]).toMatchObject({ id: original.id, tracking: { state: "open" }, code: { kind: "persists" } })
  const uncertain = matchVerifiedFindings({ state: core, issues: [{ ...moved, verification: { ...moved.verification, match: { kind: "unknown", reason: "missing caller" } } }], snapshot })
  expect(uncertain.pendingMatches).toEqual([moved.candidate.id])
  expect(uncertain.findings).toEqual(core.findings)
  const distinct = { ...issue(), verification: { ...issue().verification, match: { kind: "new" as const, reason: "different root cause in same file" } } }
  expect(matchVerifiedFindings({ state: core, issues: [distinct], snapshot }).newIssues).toEqual([distinct])
})

test("an independently verified service recurrence reopens its original finding under the new bundle", async () => {
  const { matchVerifiedFindings } = await import("./state")
  const original = { ...finding(), externalBinding: { bundleDigest: hashText("old bundle"), integrationPath: "Service.java", sourceIds: ["orders"] } }
  const prior = applyRecheck({ finding: original, result: { findingId: original.id, trackingRevision: 0, snapshot,
    code: { kind: "addressed", evidence: original.evidence } }, closedAt: instant, serviceContextDigest: original.externalBinding.bundleDigest })
  const updatedBundle = hashText("new bundle")
  const reference = { sourceId: "stock", startLine: 1, endLine: 1, excerpt: "Current contract", sourceDigest: hashText("Current contract\n") }
  const next = issue()
  const verified = { candidate: { ...next.candidate, externalCitations: [reference] }, verification: {
    ...next.verification, externalEvidence: [reference], match: { kind: "existing" as const, findingId: prior.id, reason: "The original root cause is present again" },
  } }
  const result = matchVerifiedFindings({ state: { ...baseCore(), findings: [prior], nextFindingNumber: 2 }, issues: [verified],
    snapshot: { ...snapshot, headSha: "e".repeat(40) }, serviceContextDigest: updatedBundle })
  expect(result.findings[0]).toMatchObject({ id: prior.id, tracking: { state: "open" }, externalBinding: { bundleDigest: updatedBundle, integrationPath: "src/Example.java", sourceIds: ["stock"] } })
  expect(result.newIssues).toEqual([])
})

test("matching an open finding refreshes or removes its external binding", async () => {
  const { matchVerifiedFindings } = await import("./state")
  const source = { sourceId: "orders", sourceDigest: digest, startLine: 1, endLine: 1, excerpt: "Current contract" }
  const externalIssue = { ...issue(), candidate: { ...issue().candidate, externalCitations: [source] }, verification: { ...issue().verification, externalEvidence: [source] } }
  const prior = createFinding({ id: findingIdSchema.parse(`${baseCore().generation}-1`), generation: baseCore().generation, issue: externalIssue, snapshot, serviceContextDigest: digest })
  const local = { ...issue("src/Local.java", "C-local"), verification: { ...issue("src/Local.java", "C-local").verification, match: { kind: "existing" as const, findingId: prior.id, reason: "Local recheck" } } }
  const cleared = matchVerifiedFindings({ state: { ...baseCore(), findings: [prior], nextFindingNumber: 2 }, issues: [local], snapshot, serviceContextDigest: null })
  expect("externalBinding" in cleared.findings[0]!).toBe(false)
  const refreshedIssue = { ...externalIssue, candidate: { ...externalIssue.candidate, changeLocation: { ...reference, path: "src/New.java" } }, verification: { ...externalIssue.verification, match: { kind: "existing" as const, findingId: prior.id, reason: "New integration path" } } }
  const refreshed = matchVerifiedFindings({ state: { ...baseCore(), findings: [prior], nextFindingNumber: 2 }, issues: [refreshedIssue], snapshot, serviceContextDigest: digest })
  expect(refreshed.findings[0]?.externalBinding).toMatchObject({ bundleDigest: digest, integrationPath: "src/New.java", sourceIds: ["orders"] })
})

test("the proposal rejects forged publication selection and missing excess-candidate coverage", () => {
  const reviewed = result()
  const verified = Array.from({ length: 6 }, (_, index) => ({
    ...issue(`src/Root${index}.java`, `C-${index}`),
    verification: { ...issue().verification, candidateId: `C-${index}`, match: { kind: "new" as const, reason: "distinct root" } },
  }))
  reviewed.followUp.verifiedCandidates = verified
  const build = () => buildStateProposal({ identity, execution, inputReceipt: { kind: "absent" }, prior: null,
    feedbackDigest: hashJson([]), reviewFingerprint: digest, result: reviewed })
  expect(build).toThrow("publication selection")
  reviewed.issues = verified.slice(0, 5)
  expect(build).toThrow("unpublished")
})

test("allocation tie-breaks ignore model IDs and preserve existing numbering", () => {
  const first = issue("same.java", "z-model"), second = issue("same.java", "a-model")
  first.candidate.trigger = "a trigger"; second.candidate.trigger = "z trigger"
  const allocate = (findings: typeof first[]) => allocateFindingIds({ generation: baseCore().generation, nextFindingNumber: 7, findings }).allocated.map(({ id, issue }) => ({ id, trigger: issue.candidate.trigger }))
  const relabelled = [second, first].map((issue, index) => ({ candidate: { ...issue.candidate, id: `other-${index}` }, verification: { ...issue.verification, candidateId: `other-${index}` } }))
  expect(allocate([first, second])).toEqual(allocate(relabelled))
  expect(allocate([first, second])[0]?.id).toEndWith("-7")
})
