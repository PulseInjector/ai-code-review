import { usageTotals } from "./usage"
import { discoveryPolicySchema } from "./orchestration"
import { modelRoutingSchema, priceTableSchema, lookupModelPrice } from "./model-routing"
import { z } from "zod"
import { hashJson } from "./canonical-json"
import { historyCandidateSchema, historyVerificationSchema, historyUsageSchema } from "./history-wire"
import { digestSchema, instantSchema } from "./identity"

export const armSchema = z.enum(["standard", "paired-a", "paired-b", "full-a", "full-b", "monolithic", "forced-specialists", "tiered-specialists"])
export const evalConfigSchema = z.strictObject({
  schemaVersion: z.literal(2), discovery: discoveryPolicySchema, experiment: z.enum(["standard", "control-a-paired", "control-a-full-flow", "control-b"]), repeats: z.int().min(3).max(20),
  rules: z.strictObject({ minPrecisionGain: z.number().min(0).max(1), maxRecallDrop: z.literal(0), maxWallRatio: z.number().positive(), maxTokenRatio: z.number().positive() }),
}).refine((config) => config.experiment === "standard" || config.discovery.kind === "monolithic", "control experiments fix their discovery policies")
export const pricesSchema = priceTableSchema
const rootSchema = z.strictObject({ rootId: z.string(), impact: z.literal("high-functional"), businessRule: z.string(), trigger: z.string(), rootCause: z.string(), consequence: z.string(), paths: z.array(z.string()) })
export const slotSchema = z.strictObject({ observationId: digestSchema, caseId: z.string(), familyId: z.string(), repeat: z.int().positive(), arm: armSchema, normal: z.boolean(), roots: z.array(rootSchema), baseSha: z.string(), headSha: z.string() })
export const frozenBatchSchema = z.strictObject({
  schemaVersion: z.literal(3), batchId: z.uuidv4(), at: instantSchema, suite: z.enum(["dev", "acceptance"]),
  viewsDirectory: z.string().startsWith("/"),
  truthDigest: digestSchema, config: evalConfigSchema, configDigest: digestSchema, prices: pricesSchema,
  schedule: z.array(slotSchema).min(1),
  provenance: z.strictObject({ gitRevision: z.string(), dirtyWorktree: z.boolean(), programDigest: digestSchema, promptDigests: z.strictObject({ discovery: digestSchema, verification: digestSchema }), routing: modelRoutingSchema, registryDigest: digestSchema, budgetPolicy: z.literal("segment-3-budget-v1"), acceptance: z.enum(["not-applicable", "first-observation", "previously-observed"]) }),
}).refine((batch) => new Set(batch.schedule.map(({ observationId }) => observationId)).size === batch.schedule.length && batch.configDigest === hashJson(batch.config), "invalid frozen schedule or config digest")
export const observationBodySchema = z.strictObject({
  batchId: z.uuidv4(), observationId: digestSchema, at: instantSchema, physicalRunId: z.uuidv4(),
  status: z.enum(["complete", "partial", "budget-truncated", "failed", "skipped"]), failureCode: z.string().nullable(),
  candidates: z.array(historyCandidateSchema), verifications: z.array(historyVerificationSchema), displayedIds: z.array(z.string()), duplicateIds: z.array(z.string()), cappedIds: z.array(z.string()), candidateCap: z.array(historyCandidateSchema),
  candidateDigest: digestSchema, wallMs: z.number().nonnegative(), sessionWorkMs: z.number().nonnegative(), stages: z.array(z.strictObject({ stage: z.string(), ms: z.number().nonnegative() })),
  usage: historyUsageSchema, physicalUsage: historyUsageSchema,
  evidence: z.json(),
  rechecks: z.array(z.strictObject({ actual: z.enum(["persists", "addressed"]), predicted: z.enum(["persists", "addressed", "unknown-model", "unknown-not-run"]) })),
})
export const observationSchema = observationBodySchema.extend({ digest: digestSchema }).refine(({ digest, ...body }) => digest === hashJson(body) && body.candidateDigest === hashJson(body.candidates) && new Set([...body.candidates, ...body.candidateCap].map(({ id }) => id)).size === body.candidates.length + body.candidateCap.length && body.displayedIds.every((id) => body.candidates.some((candidate) => candidate.id === id)), "observation digest or candidates mismatch")
export const judgementSchema = z.strictObject({
  judgementId: z.uuidv4(), batchId: z.uuidv4(), observationId: digestSchema, observationDigest: digestSchema,
  candidateId: z.string(), predecessors: z.array(z.uuidv4()), decision: z.enum(["tp", "fp", "undecidable"]), rootId: z.string().nullable(), knownInFrozenTruth: z.boolean(),
  actor: z.string().min(1), reason: z.string().min(1), at: instantSchema,
}).refine((value) => value.decision === "tp" ? value.rootId !== null : value.rootId === null && !value.knownInFrozenTruth, "only true positives bind a root")
export type FrozenBatch = z.infer<typeof frozenBatchSchema>
export type Observation = z.infer<typeof observationSchema>
export type Judgement = z.infer<typeof judgementSchema>
export type Arm = z.infer<typeof armSchema>
export type Ratio = { kind: "value"; numerator: number; denominator: number; value: number; pending: 0 } | { kind: "na"; numerator: number; denominator: number; pending: number; reason: "zero-denominator" | "pending-adjudication" | "conflicting-adjudication" | "incomplete-evaluation" | "undecidable-adjudication" }
export type Distribution = { kind: "empty" } | { kind: "observed"; count: number; min: number; median: number; max: number; values: number[] }
export type Cost = { kind: "known"; currency: "USD"; amount: number; priceDates: string[] } | { kind: "unavailable"; reason: "missing-price" | "unknown-usage" }
export function ratio(numerator: number, denominator: number, pending = 0, conflict = false, unavailable?: "incomplete-evaluation" | "undecidable-adjudication"): Ratio {
  if (unavailable) return { kind: "na", numerator, denominator, pending, reason: unavailable }
  if (conflict || pending || denominator === 0) return { kind: "na", numerator, denominator, pending, reason: conflict ? "conflicting-adjudication" : pending ? "pending-adjudication" : "zero-denominator" }
  return { kind: "value", numerator, denominator, value: numerator / denominator, pending: 0 }
}
export function distribution(values: number[]): Distribution {
  if (!values.length) return { kind: "empty" }
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2)
  return { kind: "observed", count: sorted.length, min: sorted[0]!, median: sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2, max: sorted.at(-1)!, values: [...values] }
}
const subject = (value: Pick<Judgement, "observationId" | "candidateId">) => `${value.observationId}:${value.candidateId}`
export function resolveJudgements(judgements: readonly Judgement[]) {
  const ids = new Map<string, Judgement>()
  for (const judgement of judgements) {
    const previous = ids.get(judgement.judgementId)
    if (previous && hashJson(previous) !== hashJson(judgement)) throw new Error("conflicting judgement ID")
    ids.set(judgement.judgementId, judgement)
  }
  const visit = (value: Judgement, visiting: Set<string>) => {
    if (visiting.has(value.judgementId)) throw new Error("cyclic judgement predecessors")
    for (const id of value.predecessors) {
      const parent = ids.get(id)
      if (!parent || subject(parent) !== subject(value) || parent.batchId !== value.batchId || parent.observationDigest !== value.observationDigest) throw new Error("invalid judgement predecessor")
      visit(parent, new Set([...visiting, value.judgementId]))
    }
  }
  for (const judgement of ids.values()) visit(judgement, new Set())
  const superseded = new Set([...ids.values()].flatMap(({ predecessors }) => predecessors))
  const tips = new Map<string, Judgement[]>()
  for (const judgement of ids.values()) if (!superseded.has(judgement.judgementId)) tips.set(subject(judgement), [...tips.get(subject(judgement)) ?? [], judgement])
  return tips
}

export function computeMetrics(batch: FrozenBatch, observations: readonly Observation[], judgements: readonly Judgement[], arm?: Arm) {
  const schedule = batch.schedule.filter((slot) => arm === undefined || slot.arm === arm)
  const byId = new Map(observations.map((observation) => [observation.observationId, observation]))
  const tips = resolveJudgements(judgements)
  const counts = { scheduled: schedule.length, complete: 0, partial: 0, budgetTruncated: 0, failed: 0, skipped: 0, unfinished: 0 }
  const losses = { executionFailed: 0, budgetTruncated: 0, discoveryMiss: 0, candidateCap: 0, candidateCapClaims: 0, verificationReject: 0, verificationUnknown: 0, displayDedup: 0, publishCap: 0, pending: 0 }
  let tp = 0, fp = 0, fn = 0, knownFound = 0, knownTotal = 0, pending = 0, pendingRoots = 0, unresolvedClaims = 0, conflicts = false, novel = 0, undecidable = 0, repeated = 0, falseKills = 0, discoveredTrue = 0, normalTotal = 0, normalAlerts = 0, normalPending = 0, normalIncomplete = 0, normalUndecidable = 0, displayedUndecidable = 0, undecidableRoots = 0
  let persistsTotal = 0, persistsCorrect = 0, addressedTotal = 0, addressedCorrect = 0, unknownModel = 0, unknownNotRun = 0
  const walls: number[] = [], works: number[] = [], spread: number[] = [], stages = new Map<string, number[]>(), physical = new Map<string, Observation>()
  const highMisses: string[] = []
  for (const slot of schedule) {
    knownTotal += slot.roots.length
    if (slot.normal) normalTotal++
    const observation = byId.get(slot.observationId)
    if (!observation) { counts.unfinished++; if (slot.normal) { normalPending++; normalIncomplete++ }; fn += slot.roots.length; losses.executionFailed += slot.roots.length; highMisses.push(...slot.roots.map(({ rootId }) => `${slot.caseId}:${slot.repeat}:${rootId}`)); continue }
    if (observation.status === "budget-truncated") counts.budgetTruncated++
    else counts[observation.status]++
    walls.push(observation.wallMs); works.push(observation.sessionWorkMs)
    for (const stage of observation.stages) stages.set(stage.stage, [...stages.get(stage.stage) ?? [], stage.ms])
    physical.set(observation.physicalRunId, observation)
    const totals = usageTotals(observation.usage)
    if (totals) spread.push(totals.inputTokens + totals.outputTokens)
    for (const recheck of observation.rechecks) {
      if (recheck.actual === "persists") { persistsTotal++; if (recheck.predicted === "persists") persistsCorrect++ }
      else { addressedTotal++; if (recheck.predicted === "addressed") addressedCorrect++ }
      if (recheck.predicted === "unknown-model") unknownModel++
      if (recheck.predicted === "unknown-not-run") unknownNotRun++
    }
    const cappedRoots = new Set<string>(), displayedRoots = new Set<string>(), discoveredRoots = new Set<string>(), rejectedRoots = new Set<string>(), unknownRoots = new Set<string>()
    let unresolved = 0, undecided = 0, displayedUndecided = 0, wrong = false
    for (const candidate of [...observation.candidates, ...observation.candidateCap]) {
      const revisions = tips.get(`${observation.observationId}:${candidate.id}`) ?? []
      if (revisions.length !== 1) { unresolved++; if (observation.displayedIds.includes(candidate.id)) pending++; if (revisions.length > 1) conflicts = true; continue }
      const judgement = revisions[0]!
      const displayed = observation.displayedIds.includes(candidate.id)
      if (judgement.decision === "undecidable") { undecidable++; undecided++; if (displayed) { displayedUndecidable++; displayedUndecided++ }; continue }
      if (judgement.decision === "fp") { if (displayed) { fp++; wrong = true }; continue }
      const root = judgement.rootId!
      if (observation.candidateCap.some(({ id }) => id === candidate.id)) { cappedRoots.add(root); continue }
      discoveredRoots.add(root)
      if (!displayed) {
        const verification = observation.verifications.find(({ candidateId }) => candidateId === candidate.id)
        if (observation.duplicateIds.includes(candidate.id)) losses.displayDedup++
        else if (observation.cappedIds.includes(candidate.id)) losses.publishCap++
        else if (verification?.decision === "reject") rejectedRoots.add(root)
        else if (verification?.decision === "unknown" || !verification) unknownRoots.add(root)
      }
      if (displayed) {
        if (displayedRoots.has(root)) repeated++
        else { displayedRoots.add(root); tp++; if (!judgement.knownInFrozenTruth) novel++ }
      }
    }
    discoveredTrue += discoveredRoots.size
    const killedRoots = [...rejectedRoots].filter((root) => !displayedRoots.has(root))
    falseKills += killedRoots.length; losses.verificationReject += killedRoots.length
    losses.verificationUnknown += [...unknownRoots].filter((root) => !displayedRoots.has(root) && !rejectedRoots.has(root)).length
    unresolvedClaims += unresolved
    for (const root of slot.roots) {
      if (displayedRoots.has(root.rootId)) knownFound++
      else {
        fn++; highMisses.push(`${slot.caseId}:${slot.repeat}:${root.rootId}`)
        if (unresolved) { pendingRoots++; losses.pending++ }
        else if (undecided) { undecidableRoots++; losses.pending++ }
        else if (observation.status === "failed") losses.executionFailed++
        else if (observation.status === "budget-truncated") losses.budgetTruncated++
        else if (!discoveredRoots.has(root.rootId) && cappedRoots.has(root.rootId)) losses.candidateCap++
        else if (!discoveredRoots.has(root.rootId)) losses.discoveryMiss++
      }
    }
    losses.candidateCapClaims += observation.candidateCap.length
    if (slot.normal) {
      if (wrong) normalAlerts++
      if (unresolved || observation.status !== "complete") normalPending++
      if (observation.status !== "complete") normalIncomplete++
      if (displayedUndecided) normalUndecidable++
    }
  }
  let input = 0, output = 0, unknownRuns = 0, amount = 0, missingPrice = false
  let logicalInput = 0, logicalOutput = 0, logicalUnknown = 0
  for (const slot of schedule) {
    const observation = byId.get(slot.observationId)
    const totals = observation ? usageTotals(observation.usage) : null
    if (!totals) logicalUnknown++
    else { logicalInput += totals.inputTokens; logicalOutput += totals.outputTokens }
  }
  const priceDates = new Set<string>(), byModel: Record<string, { input: number; output: number }> = {}
  for (const observation of physical.values()) {
    const usage = arm === undefined ? observation.physicalUsage : observation.usage
    const totals = usageTotals(usage)
    if (!totals) { unknownRuns++; continue }
    input += totals.inputTokens; output += totals.outputTokens
    const routing = batch.provenance.routing
    const singleModel = routing.discovery.id === routing.verification.id
    const parsed = z.object({ sessions: z.array(z.object({ name: z.string(), modelId: z.string(), usage: historyUsageSchema })) }).safeParse(observation.evidence)
    const sessions = parsed.success ? parsed.data.sessions.filter((session) => arm !== "paired-a" || session.name === "discover") : []
    const attributed = singleModel ? [{ modelId: routing.discovery.id, usage }] : sessions
    if (!singleModel && (sessions.some((session) => usageTotals(session.usage) === null) ||
      sessions.reduce((sum, session) => sum + (usageTotals(session.usage)?.inputTokens ?? 0), 0) !== totals.inputTokens ||
      sessions.reduce((sum, session) => sum + (usageTotals(session.usage)?.outputTokens ?? 0), 0) !== totals.outputTokens)) { unknownRuns++; continue }
    for (const session of attributed) {
      const sessionTotals = usageTotals(session.usage)
      if (!sessionTotals) continue
      const key = `${routing.discovery.providerId}/${session.modelId}`
      byModel[key] = { input: (byModel[key]?.input ?? 0) + sessionTotals.inputTokens, output: (byModel[key]?.output ?? 0) + sessionTotals.outputTokens }
      const price = lookupModelPrice(batch.prices, { providerId: routing.discovery.providerId, modelId: session.modelId }, batch.at.slice(0, 10))
      if (!price) missingPrice = true
      else { amount += (sessionTotals.inputTokens * price.inputPerMillion + sessionTotals.outputTokens * price.outputPerMillion) / 1_000_000; priceDates.add(price.effectiveDate) }
    }
  }
  const cost: Cost = unknownRuns || logicalUnknown || counts.unfinished ? { kind: "unavailable", reason: "unknown-usage" } : missingPrice || !physical.size ? { kind: "unavailable", reason: "missing-price" } : { kind: "known", currency: "USD", amount, priceDates: [...priceDates].sort() }
  const inputsDigest = hashJson({ batch, observations: [...observations].sort((a, b) => a.observationId.localeCompare(b.observationId)), judgements: [...judgements].sort((a, b) => a.judgementId.localeCompare(b.judgementId)), arm: arm ?? null })
  const version: "metrics-v3" = "metrics-v3"
  return { version, inputsDigest, counts, precision: ratio(tp, tp + fp, pending, conflicts, displayedUndecidable ? "undecidable-adjudication" : undefined), recall: ratio(knownFound, knownTotal, pendingRoots, conflicts, undecidableRoots ? "undecidable-adjudication" : undefined), normalFalseAlertRate: ratio(normalAlerts, normalTotal, normalPending, conflicts, normalIncomplete ? "incomplete-evaluation" : normalUndecidable ? "undecidable-adjudication" : undefined), truePositives: tp, falsePositives: fp, falseNegatives: fn, pendingKnownRoots: pendingRoots, novelConfirmedRoots: novel, undecidableClaims: undecidable, displayedUndecidable, repeatedFeedback: repeated, falseKills: ratio(falseKills, discoveredTrue, unresolvedClaims, conflicts, undecidable ? "undecidable-adjudication" : undefined), pendingAdjudications: unresolvedClaims, losses, highMisses,
    recheck: { persists: ratio(persistsCorrect, persistsTotal), addressed: ratio(addressedCorrect, addressedTotal), unknownShare: ratio(unknownModel + unknownNotRun, persistsTotal + addressedTotal), unknownModel, unknownNotRun },
    duration: { wallMs: distribution(walls), sessionWorkMs: distribution(works), stages: [...stages].map(([stage, values]) => ({ stage, distribution: distribution(values) })) }, tokens: { settledInput: input, settledOutput: output, unknownRuns, logicalInput, logicalOutput, logicalUnknown, accounting: arm === undefined ? "physical-runs" : "logical-arm", byModel, spread: distribution(spread) }, cost }
}
export type MetricReport = ReturnType<typeof computeMetrics>
export function compareControlB(batch: FrozenBatch, observations: readonly Observation[], judgements: readonly Judgement[]) {
  if (batch.config.experiment !== "control-b") return []
  const project = (arm: Arm) => ({
    batch: { ...batch, schedule: batch.schedule.filter((slot) => slot.arm === arm).map((slot) => ({ ...slot, arm: "standard" as const })) },
    metrics: computeMetrics(batch, observations, judgements, arm),
  })
  return (["forced-specialists", "tiered-specialists"] as const).map((arm) => ({ arm, ...compareMetrics(project("monolithic"), project(arm)) }))
}
type ComparisonFactor = "code" | "discovery-prompt" | "verification-prompt" | "routing" | "discovery-policy"
export function compareMetrics(baseline: { batch: FrozenBatch; metrics: MetricReport }, candidate: { batch: FrozenBatch; metrics: MetricReport }) {
  const a = baseline.metrics, b = candidate.metrics
  const left = baseline.batch.provenance, right = candidate.batch.provenance
  const changedFactors: ComparisonFactor[] = []
  if (left.programDigest !== right.programDigest) changedFactors.push("code")
  if (left.promptDigests.discovery !== right.promptDigests.discovery || left.registryDigest !== right.registryDigest) changedFactors.push("discovery-prompt")
  if (left.promptDigests.verification !== right.promptDigests.verification) changedFactors.push("verification-prompt")
  if (hashJson(left.routing) !== hashJson(right.routing)) changedFactors.push("routing")
  if (hashJson(baseline.batch.config.discovery) !== hashJson(candidate.batch.config.discovery)) changedFactors.push("discovery-policy")
  const decision = (kind: "promote" | "keep-baseline" | "inconclusive" | "not-comparable", reasons: string[]) => ({ decision: kind, baselineBatchId: baseline.batch.batchId, candidateBatchId: candidate.batch.batchId, changedFactors, changedCases: [...new Set([...a.highMisses, ...b.highMisses].filter((key) => a.highMisses.includes(key) !== b.highMisses.includes(key)))], reasons })
  const shape = (batch: FrozenBatch) => batch.schedule.map(({ caseId, familyId, repeat, arm, normal, baseSha, headSha, roots }) => ({ caseId, familyId, repeat, arm, normal, baseSha, headSha, roots })).sort((x, y) => hashJson(x).localeCompare(hashJson(y)))
  if (baseline.batch.suite !== candidate.batch.suite || baseline.batch.truthDigest !== candidate.batch.truthDigest || hashJson(shape(baseline.batch)) !== hashJson(shape(candidate.batch)) || hashJson(baseline.batch.config.rules) !== hashJson(candidate.batch.config.rules)) return decision("not-comparable", ["Suites, frozen truth, full evaluation inputs, and preregistered rules must match."])
  if (left.dirtyWorktree || right.dirtyWorktree) return decision("not-comparable", ["Dirty worktree batches cannot establish a promotable comparison."])
  if (baseline.batch.config.experiment !== candidate.batch.config.experiment || left.budgetPolicy !== right.budgetPolicy) return decision("not-comparable", ["Experiments and frozen budget policies must match."])
  if (changedFactors.length > 1) return decision("not-comparable", [`Mixed factors cannot establish single-factor attribution: ${changedFactors.join(", ")}.`])
  if ([a, b].some((value) => value.counts.unfinished > 0 || value.counts.failed > 0 || value.counts.budgetTruncated > 0 || value.counts.partial > 0 || value.counts.skipped > 0 || value.tokens.logicalUnknown > 0 || value.tokens.unknownRuns > 0)) return decision("inconclusive", ["Execution or logical/physical usage is incomplete; settled tokens are only a subtotal."])
  if ([a, b].some((value) => value.normalFalseAlertRate.kind === "na" && value.normalFalseAlertRate.reason !== "zero-denominator")) return decision("inconclusive", ["Normal-case evaluation is incomplete, pending, conflicting, or undecidable."])
  if ([a.precision, b.precision, a.recall, b.recall].some((value) => value.kind === "na") || a.pendingAdjudications || b.pendingAdjudications) return decision("inconclusive", ["Quality ratios have pending, conflicting, undecidable adjudications, or empty denominators."])
  if (b.highMisses.some((key) => !a.highMisses.includes(key))) return decision("keep-baseline", ["The candidate introduces a high-impact functional miss."])
  if (a.precision.kind !== "value" || b.precision.kind !== "value" || a.recall.kind !== "value" || b.recall.kind !== "value") return decision("inconclusive", ["Quality is unavailable."])
  if (a.duration.wallMs.kind === "empty" || b.duration.wallMs.kind === "empty") return decision("inconclusive", ["Latency is unavailable."])
  const rules = candidate.batch.config.rules
  const normalA = a.normalFalseAlertRate.kind === "value" ? a.normalFalseAlertRate.value : 0
  const normalB = b.normalFalseAlertRate.kind === "value" ? b.normalFalseAlertRate.value : 0
  const total = (value: MetricReport) => value.tokens.settledInput + value.tokens.settledOutput
  const aWall = a.duration.wallMs.median, bWall = b.duration.wallMs.median, aTokens = total(a), bTokens = total(b)
  if (b.recall.value < a.recall.value || b.precision.value < a.precision.value || normalB > normalA || bWall > aWall * rules.maxWallRatio || bTokens > aTokens * rules.maxTokenRatio) return decision("keep-baseline", ["The candidate regresses quality or exceeds the frozen latency/token limits."])
  const qualityGain = b.recall.value > a.recall.value || b.precision.value - a.precision.value > rules.minPrecisionGain || rules.minPrecisionGain === 0 && (b.precision.value > a.precision.value || normalB < normalA)
  const efficiencyGain = rules.minPrecisionGain === 0 && b.recall.value === a.recall.value && b.precision.value === a.precision.value && (bWall < aWall || bTokens < aTokens)
  if (!qualityGain && !efficiencyGain) return decision("keep-baseline", ["The candidate has no qualifying quality or efficiency improvement."])
  return decision("promote", [qualityGain ? "The candidate improves quality without regression and meets the frozen resource limits." : "The candidate preserves quality with strictly lower latency or tokens within the frozen resource limits."])
}

export function renderMetricSummary(metrics: MetricReport): string {
  const show = (value: Ratio) => `${value.kind === "value" ? value.value.toFixed(4) : `N/A (${value.reason})`} [${value.numerator}/${value.denominator}; pending ${value.pending}]`
  return `# Evaluation report\n\nInputs digest: \`${metrics.inputsDigest}\`.\n\nScheduled: ${metrics.counts.scheduled}. Complete: ${metrics.counts.complete}. Partial: ${metrics.counts.partial}. Budget truncated: ${metrics.counts.budgetTruncated}. Failed: ${metrics.counts.failed}. Unfinished: ${metrics.counts.unfinished}.\n\nPrecision: ${show(metrics.precision)}.\n\nKnown-defect recall: ${show(metrics.recall)}.\n\nNormal false-alert rate: ${show(metrics.normalFalseAlertRate)}.\n\nPending adjudications: ${metrics.pendingAdjudications}. Undecidable claims: ${metrics.undecidableClaims} (${metrics.displayedUndecidable} displayed).\n\nVerification false kills: ${show(metrics.falseKills)}.\n\nLosses: ${JSON.stringify(metrics.losses)}.\n\nSettled physical token subtotal: ${metrics.tokens.settledInput} input, ${metrics.tokens.settledOutput} output; ${metrics.tokens.unknownRuns} unknown runs.\n\nCost: ${metrics.cost.kind === "known" ? `${metrics.cost.amount} USD` : `unavailable (${metrics.cost.reason})`}.\n`
}
