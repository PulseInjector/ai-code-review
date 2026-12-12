import { expect, test } from "bun:test"
import { automaticFollowUpLimitSchema, decideAutomaticAdmission, nextUnconvergedAutoRuns } from "./churn-guard"
import { hashJson } from "./canonical-json"
import { commentStateSchema, initializeState } from "./state"
import { actionsExecutionSchema, identitySchema, type Trigger } from "./pr-contracts"
import { commentIdSchema } from "./identity"
import type { CommentObservation } from "./github"

const identity = identitySchema.parse({ repository: "owner/repo", repositoryId: "123", pr: 17 })
const execution = actionsExecutionSchema.parse({ kind: "actions", workflowRunId: "1234", attempt: 1, reviewRunId: "gh-1234-1",
  trigger: { kind: "pull-request", action: "opened" }, triggeredAt: "2026-12-08T00:00:00Z", startedAt: "2026-12-08T00:00:00Z",
  runUrl: "https://github.com/owner/repo/actions/runs/1234/attempts/1" })
const absent: CommentObservation = { kind: "absent", duplicateIds: [], humanMarkerIds: [], feedbackDigest: hashJson([]) }
function previous(count: number): CommentObservation {
  return { kind: "valid", duplicateIds: [], humanMarkerIds: [], feedbackDigest: hashJson([]),
    canonical: { id: commentIdSchema.parse("500"), body: "", authorId: "41898282", authorLogin: "github-actions[bot]", createdAt: execution.startedAt, updatedAt: execution.startedAt },
    state: commentStateSchema.parse({ schemaVersion: 4, identity, ...initializeState({ identity, execution, receipt: { kind: "absent" } }),
      consecutiveUnconvergedAutoRuns: count, lastReport: null, duplicateCommentIds: [], additionalDuplicateCount: 0,
      lastAttempt: { status: "failed", execution, snapshot: null, resultDigest: null, artifactDigest: null, freshness: { kind: "not-reviewed" },
        failure: { code: "model-auth", stage: "initialization", message: "failed" } } }) }
}

test("opt-in push pauses exactly after the initial run and N unconverged follow-ups", () => {
  for (const followUpLimit of [0, 2, 20]) {
    for (let used = 0; used <= followUpLimit + 2; used++) {
      const decision = decideAutomaticAdmission({ trigger: { kind: "pull-request", action: "synchronize" }, attempt: 1, followUpLimit, previousComment: previous(used) })
      expect(decision.kind).toBe(used >= 1 + followUpLimit ? "pause" : "admit")
      expect(decision).toMatchObject({ used, totalAllowed: followUpLimit + 1 })
    }
  }
})

test("active triggers, initial events, retries, and missing or damaged state permit recovery", () => {
  const triggers: Trigger[] = [{ kind: "manual" }, { kind: "comment", commentId: commentIdSchema.parse("500") },
    { kind: "pull-request", action: "opened" }, { kind: "pull-request", action: "reopened" }, { kind: "pull-request", action: "ready_for_review" }]
  for (const trigger of triggers) expect(decideAutomaticAdmission({ trigger, attempt: 1, followUpLimit: 0, previousComment: previous(10) }).kind).toBe("admit")
  expect(decideAutomaticAdmission({ trigger: { kind: "pull-request", action: "synchronize" }, attempt: 2, followUpLimit: 0, previousComment: previous(10) })).toMatchObject({ kind: "admit", basis: "same-run-rerun" })
  const valid = previous(10)
  if (valid.kind !== "valid") throw new Error("valid fixture required")
  const damaged: CommentObservation = { kind: "invalid", canonical: valid.canonical, reason: "damaged", duplicateIds: [], humanMarkerIds: [], feedbackDigest: hashJson([]) }
  for (const previousComment of [absent, damaged]) expect(decideAutomaticAdmission({ trigger: { kind: "pull-request", action: "synchronize" }, attempt: 1, followUpLimit: 0, previousComment })).toMatchObject({ kind: "admit", basis: "no-prior-limit" })
})

test("published counter resets only on convergence and never doubles a retry or skipped run", () => {
  const input = { priorCount: 3, trigger: { kind: "pull-request", action: "synchronize" } as const, resultStatus: "partial" as const, openFindingCount: 1, sameRun: false }
  expect(nextUnconvergedAutoRuns(input)).toBe(4)
  expect(nextUnconvergedAutoRuns({ ...input, resultStatus: "failed" })).toBe(4)
  expect(nextUnconvergedAutoRuns({ ...input, resultStatus: "skipped" })).toBe(3)
  expect(nextUnconvergedAutoRuns({ ...input, sameRun: true })).toBe(3)
  expect(nextUnconvergedAutoRuns({ ...input, trigger: { kind: "manual" } })).toBe(3)
  expect(nextUnconvergedAutoRuns({ ...input, trigger: { kind: "comment", commentId: commentIdSchema.parse("500") } })).toBe(3)
  expect(nextUnconvergedAutoRuns({ ...input, resultStatus: "complete", openFindingCount: 0 })).toBe(0)
  expect(nextUnconvergedAutoRuns({ ...input, openFindingCount: 0 })).toBe(4)
})

test("allowance input and current comment schema fail closed", () => {
  for (const invalid of ["-1", "21", "2.0", "02", "", "NaN", "2\n"]) expect(automaticFollowUpLimitSchema.safeParse(invalid).success).toBe(false)
  const valid = previous(2)
  if (valid.kind !== "valid") throw new Error("valid fixture required")
  for (const schemaVersion of [1, 2, 3]) expect(commentStateSchema.safeParse({ ...valid.state, schemaVersion }).success).toBe(false)
  expect(commentStateSchema.safeParse({ ...valid.state, consecutiveUnconvergedAutoRuns: -1 }).success).toBe(false)
})
