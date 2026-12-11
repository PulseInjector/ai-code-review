import { knownUsage } from "./fixtures/usage"
import { resolveModelRouting } from "./model-routing"
import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { hashJson } from "./canonical-json"
import { candidateSchema } from "./contracts"
import { compareMetrics, compareControlB, computeMetrics, armSchema, evalConfigSchema, frozenBatchSchema, judgementSchema, observationSchema, ratio, type FrozenBatch, type Judgement, type Observation } from "./eval-metrics"

export function vector() {
  const config = evalConfigSchema.parse({ schemaVersion: 2, discovery: { kind: "monolithic" }, experiment: "standard", repeats: 3, rules: { minPrecisionGain: 0, maxRecallDrop: 0, maxWallRatio: 1, maxTokenRatio: 1 } })
  const root = { rootId: "root-1", impact: "high-functional", businessRule: "rule", trigger: "trigger", rootCause: "cause", consequence: "failure", paths: ["A.java"] }
  const batch = frozenBatchSchema.parse({ schemaVersion: 3, batchId: randomUUID(), at: "2026-12-07T00:00:00Z", suite: "dev", viewsDirectory: "/nonexistent-evaluation-fixture", truthDigest: hashJson("truth"), config, configDigest: hashJson(config), prices: { schemaVersion: 1, entries: [] }, schedule: Array.from({ length: 5 }, (_, i) => ({ observationId: hashJson(i), caseId: i === 4 ? "normal" : "defect", familyId: "family", repeat: i + 1, arm: "standard", normal: i === 4, roots: i === 4 ? [] : [root], baseSha: "a".repeat(40), headSha: "b".repeat(40) })), provenance: { gitRevision: "a".repeat(40), dirtyWorktree: false, programDigest: hashJson("program"), promptDigests: { discovery: hashJson("discover"), verification: hashJson("verify") }, routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_ID: "model", REVIEW_MODEL_BASE_URL: "http://localhost/v1" } }), registryDigest: hashJson("registry"), budgetPolicy: "segment-3-budget-v1", acceptance: "not-applicable" } })
  const ref = { side: "head", path: "A.java", startLine: 1, endLine: 1, excerpt: "broken();" }
  const candidate = candidateSchema.parse({ id: "C-1", changeLocation: ref, trigger: "trigger", consequence: "failure", rootCause: "cause", citations: [ref] })
  const observation = (index: number, patch: Partial<Observation> = {}) => {
    const body = { batchId: batch.batchId, observationId: batch.schedule[index]!.observationId, at: batch.at, physicalRunId: randomUUID(), status: "complete", failureCode: null, candidates: [candidate], verifications: [], displayedIds: [candidate.id], duplicateIds: [], cappedIds: [], candidateCap: [], candidateDigest: hashJson([candidate]), wallMs: 100, sessionWorkMs: 80, stages: [{ stage: "discover", ms: 80 }], usage: knownUsage(10, 5), physicalUsage: knownUsage(10, 5), evidence: {}, rechecks: [], ...patch }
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
  expect(metrics.cost).toEqual({ kind: "unavailable", reason: "unknown-usage" })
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
  batch.schedule = [batch.schedule[0]!]
  const metrics = computeMetrics(batch, [item], [judge(item, { rootId: "novel", knownInFrozenTruth: false })])
  expect(metrics.novelConfirmedRoots).toBe(1); expect(metrics.recall).toEqual(ratio(0, 1))
  expect(metrics.cost).toEqual({ kind: "known", currency: "USD", amount: 0.00004, priceDates: ["2026-01-01"] })
})

test("new high-impact misses retain the baseline and incompatible truth cannot compare", () => {
  const { batch, observation, judge } = vector()
  batch.schedule = batch.schedule.slice(0, 4)
  const items = [0, 1, 2, 3].map((index) => observation(index))
  const a = computeMetrics(batch, items, items.map((item) => judge(item)))
  const changed = [observation(0, { candidates: [], displayedIds: [], candidateDigest: hashJson([]) }), ...items.slice(1)]
  const b = computeMetrics(batch, changed, changed.slice(1).map((item) => judge(item)))
  expect(compareMetrics({ batch, metrics: a }, { batch, metrics: b }).decision).toBe("keep-baseline")
  expect(compareMetrics({ batch, metrics: a }, { batch: { ...batch, truthDigest: hashJson("other truth") }, metrics: b }).decision).toBe("not-comparable")
})

function comparedVector(decisions: ("tp" | "fp" | "none")[] = ["tp", "tp", "tp", "tp", "none"], wallMs = 100, tokens = 10) {
  const { batch, observation, judge } = vector()
  const observations = decisions.map((decision, index) => observation(index, { wallMs, usage: knownUsage(tokens, 0), physicalUsage: knownUsage(tokens, 0), ...(decision === "none" ? { candidates: [], displayedIds: [], candidateDigest: hashJson([]) } : {}) }))
  const judgements = observations.flatMap((item, index) => decisions[index] === "none" ? [] : [judge(item, decisions[index] === "fp" ? { decision: "fp", rootId: null, knownInFrozenTruth: false } : {})])
  return { batch, observations, judgements, metrics: computeMetrics(batch, observations, judgements) }
}
const compare = (a: ReturnType<typeof comparedVector>, b = a) => compareMetrics(a, b).decision

test.each(["baseline", "candidate"] as const)("a dirty %s batch cannot establish a promotable comparison", (side) => {
  const baseline = comparedVector(), candidate = comparedVector(undefined, 50, 5)
  const selected = side === "baseline" ? baseline : candidate
  selected.batch.provenance.dirtyWorktree = true
  const result = compareMetrics(baseline, candidate)
  expect(result.decision).toBe("not-comparable")
  expect(result.reasons.join(" ")).toContain("Dirty worktree")
  expect(result.changedFactors).toEqual([])
})

test("different experiment kinds are not comparable", () => {
  const baseline = comparedVector(), candidate = comparedVector(undefined, 50, 5)
  candidate.batch.config.experiment = "control-a-paired"
  expect(compareMetrics(baseline, candidate)).toMatchObject({ decision: "not-comparable", changedFactors: [] })
})

const changeFactor = {
  code: (batch: FrozenBatch) => { batch.provenance.programDigest = hashJson("new code") },
  "discovery-prompt": (batch: FrozenBatch) => { batch.provenance.promptDigests.discovery = hashJson("new discovery"); batch.provenance.registryDigest = hashJson("new registry") },
  "verification-prompt": (batch: FrozenBatch) => { batch.provenance.promptDigests.verification = hashJson("new verification") },
  routing: (batch: FrozenBatch) => { batch.provenance.routing = resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_ID: "another-model", REVIEW_MODEL_BASE_URL: "http://localhost/v1" } }) },
  "discovery-policy": (batch: FrozenBatch) => { batch.config.discovery = { kind: "forced-specialists" } },
}

test.each(["code", "discovery-prompt", "verification-prompt", "routing", "discovery-policy"] as const)("a single %s change preserves comparison", (factor) => {
  const baseline = comparedVector(), candidate = comparedVector(undefined, 50, 5)
  changeFactor[factor](candidate.batch)
  expect(compareMetrics(baseline, candidate)).toMatchObject({ decision: "promote", changedFactors: [factor] })
})

test.each(["template", "registry"] as const)("discovery %s alone counts as a discovery-prompt change", (part) => {
  const baseline = comparedVector(), candidate = comparedVector(undefined, 50, 5)
  if (part === "template") candidate.batch.provenance.promptDigests.discovery = hashJson("new discovery")
  else candidate.batch.provenance.registryDigest = hashJson("new registry")
  expect(compareMetrics(baseline, candidate)).toMatchObject({ decision: "promote", changedFactors: ["discovery-prompt"] })
})

test.each(["discovery-prompt", "verification-prompt", "code"] as const)("%s plus routing cannot establish single-factor attribution", (factor) => {
  const baseline = comparedVector(), candidate = comparedVector(undefined, 50, 5)
  changeFactor.routing(candidate.batch)
  changeFactor[factor](candidate.batch)
  const result = compareMetrics(baseline, candidate)
  expect(result.decision).toBe("not-comparable")
  expect(result.changedFactors).toEqual([factor, "routing"])
  expect(result.reasons.join(" ")).toContain("single-factor attribution")
  for (const changed of result.changedFactors) expect(result.reasons.join(" ")).toContain(changed)
})

test.each(["unfinished", "failed", "budget-truncated", "skipped", "partial"] as const)("%s normal execution cannot confirm a zero-alert pass or promote", (status) => {
  const a = comparedVector(), b = comparedVector(undefined, 50, 5)
  b.observations = status === "unfinished" ? b.observations.slice(0, 4) : b.observations.map((observation, index) => index === 4 ? { ...observation, status } : observation)
  b.metrics = computeMetrics(b.batch, b.observations, b.judgements)
  expect(b.metrics.normalFalseAlertRate).toMatchObject({ kind: "na", numerator: 0, denominator: 1, pending: 1, reason: "incomplete-evaluation" })
  expect(compare(a, b)).toBe("inconclusive")
  expect(compare(b, a)).toBe("inconclusive")
})

test("unfinished execution and unknown logical or physical tokens block comparison and settled bills", () => {
  for (const kind of ["unfinished", "logical", "physical"] as const) {
    const a = comparedVector(), b = comparedVector(undefined, 50, 5)
    if (kind === "unfinished") b.observations.shift()
    else b.observations[0] = { ...b.observations[0]!, [kind === "logical" ? "usage" : "physicalUsage"]: { kind: "unknown", reason: "unsettled" } }
    b.batch.prices.entries = [{ providerId: "local", modelId: "model", effectiveDate: "2026-01-01", currency: "USD", inputPerMillion: 1, outputPerMillion: 1, basis: "test" }]
    b.metrics = computeMetrics(b.batch, b.observations, b.judgements)
    expect(b.metrics.cost).toEqual({ kind: "unavailable", reason: "unknown-usage" })
    expect(compare(a, b)).toBe("inconclusive")
    expect(compare(b, a)).toBe("inconclusive")
  }
})

test.each(["caseId", "familyId", "repeat", "arm", "normal", "baseSha", "headSha", "roots"] as const)("full slot identity rejects changed %s", (field) => {
  const a = comparedVector(), b = comparedVector(undefined, 50, 5), slot = b.batch.schedule[0]!
  const changes = { caseId: "different", familyId: "different", repeat: 99, arm: "full-b", normal: true, baseSha: "c".repeat(40), headSha: "d".repeat(40), roots: [] }
  b.batch = frozenBatchSchema.parse({ ...b.batch, schedule: [{ ...slot, [field]: changes[field] }, ...b.batch.schedule.slice(1)] })
  expect(compare(a, b)).toBe("not-comparable")
})

test("preregistered rules must match and every repository configuration remains valid", async () => {
  const a = comparedVector(), b = comparedVector(undefined, 50, 5)
  b.batch.config.rules.maxTokenRatio = 2
  expect(compare(a, b)).toBe("not-comparable")
  for (const name of ["baseline", "control-a-paired", "control-a-full-flow"]) expect(evalConfigSchema.safeParse(await Bun.file(`evals/configs/${name}.json`).json()).success).toBe(true)
})

test("recall gain never overrides a precision drop or a normal false-alert regression", () => {
  const a = comparedVector(["tp", "tp", "none", "none", "none"])
  expect(compare(a, comparedVector(["tp", "tp", "tp", "fp", "none"]))).toBe("keep-baseline")
  const normalA = comparedVector(["tp", "fp", "none", "none", "none"])
  expect(compare(normalA, comparedVector(["tp", "tp", "tp", "none", "fp"]))).toBe("keep-baseline")
})

test("quality improvements and same-quality efficiency gains both promote within resource limits", () => {
  const baseline = comparedVector(["tp", "tp", "none", "none", "none"])
  expect(compare(baseline, comparedVector(["tp", "tp", "tp", "none", "none"]))).toBe("promote")
  expect(compare(comparedVector(["tp", "tp", "fp", "none", "none"]), baseline)).toBe("promote")
  expect(compare(comparedVector(), comparedVector(undefined, 99))).toBe("promote")
  expect(compare(comparedVector(), comparedVector(undefined, 100, 9))).toBe("promote")
  expect(compare(comparedVector())).toBe("keep-baseline")
  expect(comparedVector().metrics.version).toBe("metrics-v3")
})

test("normal alert improvement can promote with tied precision and recall", () => {
  const a = comparedVector(["tp", "tp", "fp", "none", "none"]), b = comparedVector(["tp", "tp", "none", "none", "fp"])
  expect(compare(b, a)).toBe("promote")
  expect(compare(a, b)).toBe("keep-baseline")
})

test("positive precision thresholds stay strict and prohibit efficiency-only promotion", () => {
  const a = comparedVector(["tp", "tp", "fp", "fp", "none"]), b = comparedVector(["tp", "tp", "fp", "none", "none"])
  const gain = b.metrics.precision.kind === "value" && a.metrics.precision.kind === "value" ? b.metrics.precision.value - a.metrics.precision.value : 0
  for (const value of [a, b]) value.batch.config.rules.minPrecisionGain = gain
  expect(compare(a, b)).toBe("keep-baseline")
  for (const value of [a, b]) value.batch.config.rules.minPrecisionGain = gain / 2
  expect(compare(a, b)).toBe("promote")
  b.metrics = { ...a.metrics, tokens: { ...a.metrics.tokens, settledInput: 0 } }
  expect(compare(a, b)).toBe("keep-baseline")
})

test("latency and token limits constrain both promotion paths and zero normal denominators are neutral", () => {
  for (const [wall, tokens] of [[101, 5], [50, 11]]) expect(compare(comparedVector(), comparedVector(undefined, wall, tokens))).toBe("keep-baseline")
  const a = comparedVector(), b = comparedVector(undefined, 90, 9)
  for (const value of [a, b]) {
    value.batch.schedule.pop(); value.observations.pop()
    value.metrics = computeMetrics(value.batch, value.observations, value.judgements)
    expect(value.metrics.normalFalseAlertRate).toEqual(ratio(0, 0))
  }
  expect(compare(a, b)).toBe("promote")
})

test("explicit undecidable tips are separate from pending and never masquerade as missing judgements", () => {
  const { batch, observation, judge } = vector()
  const item = observation(4), undecidable = judge(item, { decision: "undecidable", rootId: null, knownInFrozenTruth: false })
  batch.schedule = [batch.schedule[4]!]
  const displayed = computeMetrics(batch, [item], [undecidable])
  expect(displayed.pendingAdjudications).toBe(0)
  expect(displayed.undecidableClaims).toBe(1)
  expect(displayed.displayedUndecidable).toBe(1)
  expect(displayed.precision).toMatchObject({ kind: "na", reason: "undecidable-adjudication", pending: 0 })
  expect(displayed.normalFalseAlertRate).toMatchObject({ kind: "na", reason: "undecidable-adjudication", pending: 0 })
  const hidden = { ...item, displayedIds: [] }
  const metrics = computeMetrics(batch, [hidden], [undecidable])
  expect(metrics.pendingAdjudications).toBe(0)
  expect(metrics.normalFalseAlertRate).toEqual(ratio(0, 1))
  expect(metrics.undecidableClaims).toBe(1)
  expect(computeMetrics(batch, [item], []).pendingAdjudications).toBe(1)
  const conflict = [undecidable, judge(item, { decision: "fp", rootId: null, knownInFrozenTruth: false })]
  expect(computeMetrics(batch, [item], conflict).pendingAdjudications).toBe(1)
})

test("tiered token attribution uses both model prices and refuses incomplete phase accounting", () => {
  const { batch, observation, judge } = vector()
  batch.schedule = [batch.schedule[0]!]
  batch.provenance.routing = resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_ID: "model", REVIEW_VERIFICATION_MODEL_ID: "verifier", REVIEW_MODEL_BASE_URL: "http://localhost/v1" } })
  batch.prices.entries = ["model", "verifier"].map((modelId, index) => ({ providerId: "local", modelId, effectiveDate: "2026-01-01", currency: "USD", inputPerMillion: index + 1, outputPerMillion: index + 2, basis: "test" }))
  const sessions = [{ name: "discover", modelId: "model", usage: knownUsage(7, 3) }, { name: "verify", modelId: "verifier", usage: knownUsage(3, 2) }]
  const item = observation(0, { evidence: { sessions } })
  const metrics = computeMetrics(batch, [item], [judge(item)])
  expect(metrics.tokens.byModel).toEqual({ "local/model": { input: 7, output: 3 }, "local/verifier": { input: 3, output: 2 } })
  expect(metrics.cost.kind).toBe("known")
  if (metrics.cost.kind === "known") expect(metrics.cost.amount).toBeCloseTo(0.000025, 12)
  const missing = observation(0, { evidence: { sessions: sessions.slice(0, 1) } })
  expect(computeMetrics(batch, [missing], [judge(missing)]).cost).toEqual({ kind: "unavailable", reason: "unknown-usage" })
})

test("Control B compares matching cases across arms and retains the baseline without quality gain", () => {
  const { batch, observation, judge } = vector()
  batch.config.experiment = "control-b"
  batch.config.rules.minPrecisionGain = 0.01
  const first = batch.schedule[0]!
  batch.schedule = ["monolithic", "forced-specialists", "tiered-specialists"].map((arm) => ({ ...first, arm: armSchema.parse(arm), observationId: hashJson(arm) }))
  const items = batch.schedule.map((_slot, index) => observation(index))
  const comparisons = compareControlB(batch, items, items.map((item) => judge(item)))
  expect(comparisons.map(({ arm, decision }) => ({ arm, decision }))).toEqual([{ arm: "forced-specialists", decision: "keep-baseline" }, { arm: "tiered-specialists", decision: "keep-baseline" }])
  expect(comparisons.map(({ changedFactors }) => changedFactors)).toEqual([[], []])
})

test("a true candidate lost at admission is distinct from discovery misses and verification false kills", () => {
  const { batch, observation, judge, candidate } = vector()
  batch.schedule = [batch.schedule[0]!]
  const item = observation(0, { status: "partial", candidates: [], candidateCap: [candidate], candidateDigest: hashJson([]), displayedIds: [] })
  const metrics = computeMetrics(batch, [item], [judge(item)])
  expect(metrics.recall).toEqual(ratio(0, 1))
  expect(metrics.losses).toMatchObject({ candidateCap: 1, candidateCapClaims: 1, discoveryMiss: 0, verificationReject: 0 })
  expect(metrics.falseKills).toEqual(ratio(0, 0))
})

test("matching failed defect slots with settled usage cannot justify promotion", () => {
  const { batch, observation, judge } = vector()
  batch.schedule = batch.schedule.slice(0, 2)
  const good = observation(0), failed = observation(1, { status: "failed", candidates: [], displayedIds: [], candidateDigest: hashJson([]) })
  const metrics = computeMetrics(batch, [good, failed], [judge(good)])
  expect(metrics.tokens.unknownRuns).toBe(0)
  expect(metrics.counts.failed).toBe(1)
  expect(compareMetrics({ batch, metrics }, { batch, metrics }).decision).toBe("inconclusive")
})


test("missing token categories block totals without changing evaluation contracts", () => {
  const { batch, observation } = vector()
  const item = observation(0)
  if (item.usage.kind !== "known") throw new Error("fixture requires known usage")
  const usage = { ...item.usage, cacheRead: null, missing: { ...item.usage.missing, cacheRead: 1 } }
  const modified = observation(0, { usage, physicalUsage: usage })
  const report = computeMetrics(batch, [modified], [])
  expect(report.tokens.unknownRuns).toBe(1)
  expect(report.cost).toEqual({ kind: "unavailable", reason: "unknown-usage" })
})
