import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { hashJson } from "./canonical-json"
import { candidateSchema } from "./contracts"
import { compareMetrics, computeMetrics, evalConfigSchema, frozenBatchSchema, judgementSchema, observationSchema, ratio, type FrozenBatch, type Judgement, type Observation } from "./eval-metrics"

export function vector() {
  const config = evalConfigSchema.parse({ schemaVersion: 1, experiment: "standard", repeats: 3, rules: { minPrecisionGain: 0, maxRecallDrop: 0, maxWallRatio: 1, maxTokenRatio: 1 } })
  const root = { rootId: "root-1", impact: "high-functional", businessRule: "rule", trigger: "trigger", rootCause: "cause", consequence: "failure", paths: ["A.java"] }
  const batch = frozenBatchSchema.parse({ schemaVersion: 1, batchId: randomUUID(), at: "2026-12-07T00:00:00Z", suite: "dev", viewsDirectory: "/nonexistent-evaluation-fixture", truthDigest: hashJson("truth"), config, configDigest: hashJson(config), prices: { schemaVersion: 1, entries: [] }, schedule: Array.from({ length: 5 }, (_, i) => ({ observationId: hashJson(i), caseId: i === 4 ? "normal" : "defect", familyId: "family", repeat: i + 1, arm: "standard", normal: i === 4, roots: i === 4 ? [] : [root], baseSha: "a".repeat(40), headSha: "b".repeat(40) })), provenance: { gitRevision: "a".repeat(40), dirtyWorktree: false, programDigest: hashJson("program"), promptDigests: { discovery: hashJson("discover"), verification: hashJson("verify") }, model: { providerId: "local", modelId: "model", endpoint: "http://localhost/v1" }, budgetPolicy: "segment-3-budget-v1", acceptance: "not-applicable" } })
  const ref = { side: "head", path: "A.java", startLine: 1, endLine: 1, excerpt: "broken();" }
  const candidate = candidateSchema.parse({ id: "C-1", changeLocation: ref, trigger: "trigger", consequence: "failure", rootCause: "cause", citations: [ref] })
  const observation = (index: number, patch: Partial<Observation> = {}) => {
    const body = { batchId: batch.batchId, observationId: batch.schedule[index]!.observationId, at: batch.at, physicalRunId: randomUUID(), status: "complete", failureCode: null, candidates: [candidate], verifications: [], displayedIds: [candidate.id], duplicateIds: [], cappedIds: [], candidateCap: [], candidateDigest: hashJson([candidate]), wallMs: 100, sessionWorkMs: 80, stages: [{ stage: "discover", ms: 80 }], usage: { kind: "known", inputTokens: 10, outputTokens: 5 }, physicalUsage: { kind: "known", inputTokens: 10, outputTokens: 5 }, evidence: {}, rechecks: [], ...patch }
    const { digest: _digest, ...withoutDigest } = body
    return observationSchema.parse({ ...withoutDigest, digest: hashJson(withoutDigest) })
  }
  const judge = (observation: Observation, patch: Partial<Judgement> = {}) => judgementSchema.parse({ judgementId: randomUUID(), batchId: batch.batchId, observationId: observation.observationId, observationDigest: observation.digest, candidateId: "C-1", predecessors: [], decision: "tp", rootId: "root-1", knownInFrozenTruth: true, actor: "maintainer", reason: "oracle and source", at: batch.at, ...patch })
  return { batch, observation, judge, candidate }
}
test("hand-calculated failure, budget and unfinished denominators remain four known defects", () => {
  const { batch, observation, judge } = vector()
  const complete = observation(0), budget = observation(1, { status: "budget-truncated", candidates: [], displayedIds: [], candidateDigest: hashJson([]) }), failed = observation(2, { status: "failed", candidates: [], displayedIds: [], candidateDigest: hashJson([]) }), normal = observation(4)
  const metrics = computeMetrics(batch, [complete, budget, failed, normal], [judge(complete), judge(normal, { decision: "fp", rootId: null, knownInFrozenTruth: false })])
  expect(metrics.recall).toEqual(ratio(1, 4)); expect(metrics.precision).toEqual(ratio(1, 2)); expect(metrics.normalFalseAlertRate).toEqual(ratio(1, 1))
  expect(metrics.falseNegatives).toBe(3); expect(metrics.counts.unfinished).toBe(1); expect(metrics.losses.executionFailed).toBe(2); expect(metrics.losses.budgetTruncated).toBe(1)
  expect(metrics.cost).toEqual({ kind: "unavailable", reason: "missing-price" })
})
test("pending claims, conflicting DAG tips, and explicit merges never pick a timestamp winner", () => {
  const { batch, observation, judge } = vector(); const item = observation(0)
  expect(computeMetrics(batch, [item], []).precision.kind).toBe("na")
  const a = judge(item), b = judge(item, { decision: "fp", rootId: null, knownInFrozenTruth: false, at: "2026-12-08T00:00:00Z" })
  expect(computeMetrics(batch, [item], [a, b]).precision).toMatchObject({ kind: "na", reason: "conflicting-adjudication" })
  const merge = judge(item, { predecessors: [a.judgementId, b.judgementId] })
  expect(computeMetrics(batch, [item], [a, b, merge]).precision).toEqual(ratio(1, 1))
})
test("zero denominators, unknown usage, false kills and recheck unknowns are explicit", () => {
  const { batch, observation, judge, candidate } = vector()
  const item = observation(0, { displayedIds: [], verifications: [{ candidateId: candidate.id, decision: "reject", reason: "reject", evidence: [candidate.changeLocation] }], physicalUsage: { kind: "unknown", reason: "no settlement" }, rechecks: [{ actual: "persists", predicted: "unknown-not-run" }, { actual: "addressed", predicted: "addressed" }] })
  const metrics = computeMetrics(batch, [item], [judge(item)])
  expect(metrics.precision).toEqual(ratio(0, 0)); expect(metrics.falseKills).toEqual(ratio(1, 1)); expect(metrics.recheck.unknownShare).toEqual(ratio(1, 2)); expect(metrics.recheck.addressed).toEqual(ratio(1, 1)); expect(metrics.cost).toEqual({ kind: "unavailable", reason: "unknown-usage" })
  expect(compareMetrics({ batch, metrics }, { batch, metrics }).decision).toBe("inconclusive")
})
test("duplicate root claims count once and paired physical usage is billed once", () => {
  const { batch, observation, judge, candidate } = vector(); const other = { ...candidate, id: "C-2" }
  const first = observation(0, { candidates: [candidate, other], candidateDigest: hashJson([candidate, other]), displayedIds: ["C-1", "C-2"] })
  const second = observation(1, { physicalRunId: first.physicalRunId })
  const metrics = computeMetrics(batch, [first, second], [judge(first), judge(first, { candidateId: "C-2" }), judge(second)])
  expect(metrics.truePositives).toBe(2); expect(metrics.repeatedFeedback).toBe(1); expect(metrics.tokens.settledInput).toBe(10)
})

test("dated sourced prices compute cost and novel roots never change frozen recall", () => {
  const { batch, observation, judge } = vector()
  batch.prices.entries = [{ providerId: "local", modelId: "model", effectiveDate: "2026-01-01", currency: "USD", inputPerMillion: 2, outputPerMillion: 4, basis: "test price" }, { providerId: "local", modelId: "model", effectiveDate: "2027-01-01", currency: "USD", inputPerMillion: 99, outputPerMillion: 99, basis: "future price" }]
  const item = observation(0)
  const metrics = computeMetrics(batch, [item], [judge(item, { rootId: "novel", knownInFrozenTruth: false })])
  expect(metrics.novelConfirmedRoots).toBe(1); expect(metrics.recall).toEqual(ratio(0, 4))
  expect(metrics.cost).toEqual({ kind: "known", currency: "USD", amount: 0.00004, priceDates: ["2026-01-01"] })
})

test("new high-impact misses retain the baseline and incompatible truth cannot compare", () => {
  const { batch, observation, judge } = vector()
  const items = [0, 1, 2, 3].map((index) => observation(index))
  const a = computeMetrics(batch, items, items.map((item) => judge(item)))
  const changed = items.slice(1)
  const b = computeMetrics(batch, changed, changed.map((item) => judge(item)))
  expect(compareMetrics({ batch, metrics: a }, { batch, metrics: b }).decision).toBe("keep-baseline")
  expect(compareMetrics({ batch, metrics: a }, { batch: { ...batch, truthDigest: hashJson("other truth") }, metrics: b }).decision).toBe("not-comparable")
})
