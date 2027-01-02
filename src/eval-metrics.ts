import { canonicalJson, hashJson } from "./canonical-json"
import { lookupModelPrice } from "./model-routing"
import { tokenCategories, usageTotals } from "./usage"
import {
  metricReportSchema,
  frozenSlot,
  comparisonReportSchema,
  factors,
  sealedBodySchema,
  sealedEvaluationSchema,
  type Attempt,
  type FrozenBatch,
  type ComparisonReport,
  type Metric,
  type NormalizedEvaluationCase,
  type Occurrence,
  type Rational,
  type SealedEvaluation,
  type Severity
} from "./eval-contracts"

const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? (a < 0n ? -a : a) : gcd(b, a % b))
export function rational(n: number | bigint, d: number | bigint = 1): Rational {
  const a = BigInt(n),
    b = BigInt(d)
  if (b <= 0n) throw new Error("rational denominator must be positive")
  const g = gcd(a, b)
  return { numerator: String(a / g), denominator: String(b / g) }
}
export const add = (a: Rational, b: Rational) =>
  rational(
    BigInt(a.numerator) * BigInt(b.denominator) + BigInt(b.numerator) * BigInt(a.denominator),
    BigInt(a.denominator) * BigInt(b.denominator)
  )
export const negate = (a: Rational) => rational(-BigInt(a.numerator), BigInt(a.denominator))
export const subtract = (a: Rational, b: Rational) => add(a, negate(b))
export const multiply = (a: Rational, b: Rational) =>
  rational(BigInt(a.numerator) * BigInt(b.numerator), BigInt(a.denominator) * BigInt(b.denominator))
export const compareRational = (a: Rational, b: Rational) => {
  const d = BigInt(a.numerator) * BigInt(b.denominator) - BigInt(b.numerator) * BigInt(a.denominator)
  return d < 0n ? -1 : d > 0n ? 1 : 0
}
const mean = (v: Rational[]) => multiply(v.reduce(add, rational(0)), rational(1, v.length))
export const applicable = (value: Rational): Metric => ({ kind: "applicable", value })
export const unavailable = (reason: string): Metric => ({ kind: "unavailable", reason })
export const notApplicable = (reason: string): Metric => ({ kind: "not-applicable", reason })
const ratio = (n: number, d: number, reason = "no-claims"): Metric =>
  d ? applicable(rational(n, d)) : unavailable(reason)
const macro = (v: Metric[], absent: string): Metric => {
  const values = v.flatMap((m) => (m.kind === "applicable" ? [m.value] : []))
  return values.length ? applicable(mean(values)) : (v.find((m) => m.kind === "unavailable") ?? notApplicable(absent))
}
const order = <T>(values: readonly T[], key: (v: T) => string) =>
  [...values].sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)
function canonicalCases(cases: readonly NormalizedEvaluationCase[]) {
  return order(cases, (c) => c.caseId).map((c) => ({
    ...c,
    supportedTasks: [...c.supportedTasks].sort(),
    roots: order(c.roots, (r) => r.rootId),
    attempts: order(c.attempts, (a) => a.observationId).map((a) => ({
      ...a,
      occurrences: order(a.occurrences, (o) => o.id),
      materialLoss: order(a.materialLoss, (r) => r.rootId),
      rechecks: order(a.rechecks, (r) => r.taskId)
    }))
  }))
}
export function sealEvaluation(raw: unknown): SealedEvaluation {
  const body = sealedBodySchema.parse(raw)
  const ids = new Set<string>(),
    cases = new Set<string>(),
    receipts = new Map<string, string>()
  for (const c of body.cases) {
    if (cases.has(c.caseId) || c.evidenceClass !== body.batch.evidenceClass)
      throw new Error("conflicting normalized case identity")
    cases.add(c.caseId)
    for (const a of c.attempts) {
      const scheduled = body.batch.schedule.find((s) => s.observationId === a.observationId)
      const slot = scheduled && frozenSlot(body.batch, scheduled)
      if (
        !slot ||
        ids.has(a.observationId) ||
        slot.caseId !== c.caseId ||
        slot.familyId !== c.familyId ||
        slot.leakageGroup !== c.leakageGroup ||
        slot.arm !== a.arm ||
        slot.repeat !== a.repeat ||
        slot.caseKind !== c.caseKind ||
        canonicalJson(order(slot.roots, (r) => r.rootId)) !== canonicalJson(order(c.roots, (r) => r.rootId)) ||
        slot.baseSha !== c.snapshot.baseSha ||
        slot.headSha !== c.snapshot.headSha
      )
        throw new Error("normalized schedule mismatch")
      ids.add(a.observationId)
      if (new Set(a.occurrences.map((o) => o.id)).size !== a.occurrences.length)
        throw new Error("duplicate occurrence identity")
      for (const o of a.occurrences) {
        const d = o.disposition
        if (d.kind === "known" && !c.roots.some((r) => r.rootId === d.rootId && r.locationState === "resolved")) throw new Error("unknown or unresolved frozen root")
        if (c.evidenceClass === "human-adjudicated" && o.tolerantDisposition !== null || c.evidenceClass === "automated-locator-proxy" && o.tolerantDisposition === null) throw new Error("invalid tolerant disposition evidence class")
        const tolerant = o.tolerantDisposition
        if (tolerant?.kind === "known" && !c.roots.some(r => r.rootId === tolerant.rootId && r.locationState === "resolved")) throw new Error("unknown tolerant frozen root")
      }
      for (const r of a.recheckReceipts) {
        const signature=canonicalJson({route:body.batch.provenance.routing.recheck,physicalUsage:r.usage})
        const previous=receipts.get(r.physicalRunId)
        if (previous !== undefined && previous !== signature) throw new Error("physical-usage-conflict")
        receipts.set(r.physicalRunId,signature)
      }
      if (a.receipt) {
        const signature = canonicalJson({
          route: a.receipt.route,
          physicalUsage: a.receipt.physicalUsage,
          sessions: a.receipt.sessions
        })
        const previous = receipts.get(a.receipt.physicalRunId)
        if (previous !== undefined && previous !== signature) throw new Error("physical-usage-conflict")
        receipts.set(a.receipt.physicalRunId, signature)
      }
    }
  }
  if (ids.size !== body.batch.schedule.length) throw new Error("missing normalized scheduled slot")
  if (body.arm !== null && !body.batch.schedule.some((s) => s.arm === body.arm))
    throw new Error("unknown comparison arm")
  const canonical = {
    ...body,
    batch: {
      ...body.batch,
      cases: order(body.batch.cases, c => c.caseId).map(c => ({ ...c, roots: order(c.roots, r => r.rootId) })),
      schedule: order(body.batch.schedule, (s) => s.observationId)
    },
    cases: canonicalCases(body.cases)
  }
  return sealedEvaluationSchema.parse({ ...canonical, inputsDigest: hashJson(canonical) })
}
function verifySeal(seal: SealedEvaluation) {
  const { inputsDigest, ...body } = sealedEvaluationSchema.parse(seal)
  const checked = sealEvaluation(body)
  if (checked.inputsDigest !== inputsDigest) throw new Error("inputs-digest-mismatch")
  return checked
}
const selectedCases = (s: SealedEvaluation) =>
  s.cases
    .map((c) => {
      const attempts = c.attempts.filter((a) => s.arm === null || a.arm === s.arm)
      return { ...c, attempts, supportedTasks: [...new Set(attempts.flatMap((a) => a.supportedTasks))].sort() }
    })
    .filter((c) => c.attempts.length)
const rootKey = (caseId: string, rootId: string) => canonicalJson([caseId, rootId])
const unresolved = (o: Occurrence) => o.disposition.kind === "pending" || o.disposition.kind === "undecidable"
const knownRoot = (o: Occurrence, rootId: string) => o.disposition.kind === "known" && o.disposition.rootId === rootId
const hit = (a: Attempt, rootId: string) => a.occurrences.some((o) => o.displayed && knownRoot(o, rootId))
const lossStages = [
  "candidate-cap",
  "verification-reject",
  "verification-unknown",
  "display-dedup",
  "publication-cap",
  "suppressed-by-failure"
] as const
function lossFor(a: Attempt, rootId: string): string | null {
  if (hit(a, rootId)) return null
  const occurrences = a.occurrences.filter((o) => knownRoot(o, rootId))
  const furthest = Math.max(-1, ...occurrences.map(o => lossStages.findIndex(s => s === o.stage)))
  const later = a.occurrences.filter(o => unresolved(o) && (o.displayed || lossStages.findIndex(s => s === o.stage) > furthest))
  if (later.length) return later.some(o => o.disposition.kind === "pending") ? "pending" : "undecidable"
  if (furthest >= 0) return lossStages[furthest]!
  const material = a.materialLoss.find((m) => m.rootId === rootId)
  if (material) return material.reason
  if (["failed", "skipped", "missing"].includes(a.execution)) return "execution-unavailable"
  if (a.execution !== "complete") return "material-incomplete"
  return "discovery-miss"
}
const choose = (n: number, k: number): bigint => {
  if (k > n) return 0n
  let result = 1n
  for (let i = 1; i <= k; i++) result = (result * BigInt(n - i + 1)) / BigInt(i)
  return result
}
function capture(cases: NormalizedEvaluationCase[], severity?: Severity, k = 1): Metric {
  const prs = cases
    .filter((c) => c.caseKind === "defect")
    .flatMap((c) => {
      const roots = c.roots.filter((r) => severity === undefined || r.severity === severity)
      if (!roots.length || !c.attempts.length) return []
      if (c.attempts.length < k) return [notApplicable("insufficient-repeats")]
      return [
        applicable(
          mean(
            roots.map((r) =>
              rational(r.locationState === "location-unresolved" ? 0n : choose(c.attempts.filter((a) => hit(a, r.rootId)).length, k), choose(c.attempts.length, k))
            )
          )
        )
      ]
    })
  if (prs.some((p) => p.kind === "not-applicable" && p.reason === "insufficient-repeats"))
    return notApplicable("insufficient-repeats")
  return macro(prs, severity ? "no-roots-in-stratum" : "no-defect-cases")
}
function ledger(a: Attempt) {
  const displayed = order(
      a.occurrences.filter((o) => o.displayed),
      (o) => `${o.contentDigest}:${o.id}`
    ),
    credited = new Set<string>()
  return displayed.map((o) => {
    const d = o.disposition
    if (d.kind === "known" || d.kind === "novel") {
      const key = `${d.kind}:${d.rootId}`,
        duplicate = credited.has(key)
      credited.add(key)
      return {
        occurrenceId: o.id,
        contentDigest: o.contentDigest,
        disposition: duplicate
          ? "duplicate_of_credited_root"
          : d.kind === "known"
            ? "confirmed_known"
            : "confirmed_novel",
        rootId: d.rootId,
        duplicateKnown: duplicate && d.kind === "known"
      }
    }
    return {
      occurrenceId: o.id,
      contentDigest: o.contentDigest,
      disposition: d.kind === "false-positive" ? "false_positive" : d.kind,
      rootId: null,
      duplicateKnown: false
    }
  })
}
function qualityValidity(cases: NormalizedEvaluationCase[]): Metric {
  return macro(cases.map(c => {
    const cards = c.attempts.flatMap(a => ledger(a))
    const n = cards.filter(c => c.disposition === "confirmed_known").length
    return ratio(n, n + cards.filter(c => c.duplicateKnown || c.disposition === "false_positive").length)
  }), "no-claims")
}
function quality(cases: NormalizedEvaluationCase[], evidenceClass = cases[0]?.evidenceClass ?? "human-adjudicated") {
  const rows = cases.flatMap((c) =>
    c.attempts.map((a) => ({ caseId: c.caseId, observationId: a.observationId, cards: ledger(a) }))
  )
  const allCards = rows.flatMap((r) => r.cards),
    count = (kind: string) => allCards.filter((c) => c.disposition === kind).length
  const omittedValidity: { caseId: string; cards: number }[] = []
  const validity = macro(
    cases.map((c) => {
      const cards = rows.filter((r) => r.caseId === c.caseId).flatMap((r) => r.cards)
      const n = cards.filter((c) => c.disposition === "confirmed_known").length
      const d = n + cards.filter((c) => c.duplicateKnown || c.disposition === "false_positive").length
      if (!d) omittedValidity.push({ caseId: c.caseId, cards: cards.length })
      return ratio(n, d)
    }),
    "no-claims"
  )
  const clean = cases.filter((c) => c.caseKind === "clean"),
    defect = cases.filter((c) => c.caseKind === "defect")
  const rechecks = cases.flatMap((c) => c.attempts.flatMap((a) => a.rechecks))
  const persists = rechecks.filter((r) => r.actual === "persists"),
    addressed = rechecks.filter((r) => r.actual === "addressed")
  const persistsAcc = ratio(
    persists.filter((r) => r.predicted === "persists").length,
    persists.length,
    "missing-persists-class"
  )
  const addressedAcc = ratio(
    addressed.filter((r) => r.predicted === "addressed").length,
    addressed.length,
    "missing-addressed-class"
  )
  const hasRechecks = cases.some((c) => c.supportedTasks.includes("recheck"))
  const recheckBalancedAccuracy = !hasRechecks
    ? notApplicable("task-absent")
    : persistsAcc.kind === "applicable" && addressedAcc.kind === "applicable"
      ? applicable(mean([persistsAcc.value, addressedAcc.value]))
      : unavailable("missing-recheck-class")
  let falseKills = 0,
    discovered = 0,
    unknownVerification = cases.some(c => c.evidenceClass === "automated-locator-proxy" && c.attempts.some(a => a.occurrences.some(o => o.stage === "verification-reject" && unresolved(o))))
  const rootLosses = cases.flatMap((c) =>
    c.attempts.flatMap((a) =>
      c.roots.map((r) => ({
        caseId: c.caseId,
        rootId: r.rootId,
        observationId: a.observationId,
        reason: r.locationState === "location-unresolved" ? "location-unresolved" : lossFor(a, r.rootId)
      }))
    )
  )
  for (const c of cases)
    for (const a of c.attempts)
      for (const r of c.roots) {
        const occurrences = a.occurrences.filter((o) => knownRoot(o, r.rootId) && o.stage !== "candidate-cap")
        if (occurrences.length) {
          discovered++
          if (!hit(a, r.rootId) && (occurrences.some((o) => o.stage === "verification-unknown") || a.occurrences.some(o => o.stage !== "candidate-cap" && unresolved(o))))
            unknownVerification = true
          if (occurrences.every((o) => o.stage === "verification-reject") && !a.occurrences.some(o => o.stage !== "candidate-cap" && unresolved(o)))
            falseKills++
        }
      }
  const cleanTruthInvalidated = clean.some((c) =>
    c.attempts.some((a) => a.occurrences.some((o) => o.disposition.kind === "novel"))
  )
  const cleanAttempts = clean.flatMap((c) => c.attempts),
    defectAttempts = defect.flatMap((c) => c.attempts)
  const distinct = new Map<string, string>()
  for (const c of cases)
    for (const a of c.attempts)
      for (const o of a.occurrences.filter((o) => o.displayed)) {
        const d = o.disposition
        if (d.kind === "known" || d.kind === "novel") distinct.set(rootKey(c.caseId, d.rootId), "true")
        else if (d.kind === "false-positive") distinct.set(rootKey(c.caseId, o.contentDigest), "false")
      }
  const isProxy = evidenceClass === "automated-locator-proxy"
  const tolerantCases = cases.map(c => ({ ...c, attempts: c.attempts.map(a => ({ ...a, occurrences: a.occurrences.map(o => ({ ...o, disposition: o.tolerantDisposition ?? o.disposition })) })) }))
  const allRoots = cases.flatMap(c => c.roots)
  return {
    proxy: isProxy ? {
      locatorRecall: capture(cases), locatorValidityStrict: validity,
      locatorValidityTolerant: qualityValidity(tolerantCases),
      defectPrUnmatchedRate: macro(defect.map(c => ratio(c.attempts.filter(a => !c.roots.some(r => hit(a,r.rootId))).length,c.attempts.length)), "no-defect-cases"),
      cleanPrFpRate: macro(clean.map(c => ratio(c.attempts.filter(a => a.occurrences.some(o => o.displayed)).length,c.attempts.length)), "no-clean-cases"),
      mappingCoverage: allRoots.length ? ratio(allRoots.filter(r => r.locationState === "resolved").length,allRoots.length) : notApplicable("no-roots")
    } : null,
    capture: capture(cases),
    severity: Object.fromEntries(
      (["critical", "high", "medium", "low", "unknown"] as const).map((s) => [s, capture(cases, s)])
    ),
    severityPass: Object.fromEntries(
      (["critical", "high", "medium", "low", "unknown"] as const).map((s) => [
        s,
        {
          "1": capture(cases, s),
          "3": capture(cases, s, 3),
          n: macro(
            defect.map((c) => capture([c], s, c.attempts.length)),
            "no-roots-in-stratum"
          )
        }
      ])
    ),
    pass: {
      "1": capture(cases),
      "3": capture(cases, undefined, 3),
      n: macro(
        defect.map((c) => capture([c], undefined, c.attempts.length)),
        "no-defect-cases"
      )
    },
    groundedValidity: validity,
    pooledGroundedValidity: ratio(
      count("confirmed_known"),
      count("confirmed_known") + allCards.filter((c) => c.duplicateKnown).length + count("false_positive")
    ),
    omittedValidity,
    augmentedValidity: ratio(count("confirmed_known") + count("confirmed_novel"), allCards.length),
    distinctClaimPrecision: ratio([...distinct.values()].filter((d) => d === "true").length, distinct.size),
    duplicateShare: ratio(count("duplicate_of_credited_root"), allCards.length),
    novelConfirmedYield: ratio(
      count("confirmed_novel"),
      cases.reduce((n, c) => n + c.attempts.length, 0)
    ),
    silentDefectRate: defectAttempts.length
      ? ratio(defectAttempts.filter((a) => !a.occurrences.some((o) => o.displayed)).length, defectAttempts.length)
      : notApplicable("no-defect-cases"),
    cleanQuietRate: cleanTruthInvalidated
      ? unavailable("clean-truth-invalidated")
      : macro(
          clean.map((c) =>
            ratio(
              c.attempts.filter((a) => a.execution === "complete" && !a.occurrences.some((o) => o.displayed)).length,
              c.attempts.length
            )
          ),
          "no-clean-cases"
        ),
    cleanAlertBurden: clean.length
      ? ratio(
          cleanAttempts.reduce((n, a) => n + a.occurrences.filter((o) => o.displayed).length, 0),
          cleanAttempts.length
        )
      : notApplicable("no-clean-cases"),
    cleanUniqueAlertsPer100: clean.length
      ? applicable(
          rational(
            new Set(cleanAttempts.flatMap((a) => a.occurrences.filter((o) => o.displayed).map((o) => o.contentDigest)))
              .size * 100,
            cleanAttempts.length
          )
        )
      : notApplicable("no-clean-cases"),
    maxCleanAlertSeverity: cleanAttempts.some((a) => a.occurrences.some((o) => o.displayed)) ? "unknown" : null,
    recheckBalancedAccuracy,
    recheck: {
      persists: hasRechecks ? persistsAcc : notApplicable("task-absent"),
      addressed: hasRechecks ? addressedAcc : notApplicable("task-absent"),
      persistsCount: persists.length,
      addressedCount: addressed.length,
      falseAddressedRate: hasRechecks
        ? ratio(persists.filter((r) => r.predicted === "addressed").length, persists.length, "missing-persists-class")
        : notApplicable("task-absent"),
      unknownShare: hasRechecks
        ? ratio(rechecks.filter((r) => r.predicted.startsWith("unknown")).length, rechecks.length, "missing-rechecks")
        : notApplicable("task-absent")
    },
    verificationFalseKillRate: unknownVerification
      ? unavailable("unknown-verification")
      : discovered
        ? ratio(falseKills, discovered)
        : notApplicable("no-discovered-true-roots"),
    ledger: {
      displayed: allCards.length,
      confirmed_known: count("confirmed_known"),
      confirmed_novel: count("confirmed_novel"),
      duplicate_of_credited_root: count("duplicate_of_credited_root"),
      duplicate_known: allCards.filter((c) => c.duplicateKnown).length,
      false_positive: count("false_positive"),
      undecidable: count("undecidable"),
      pending: count("pending"),
      rows
    },
    pooledCapture: {
      captured: rootLosses.filter((r) => r.reason === null).length,
      scheduled: rootLosses.length,
      ratio: rootLosses.length
        ? ratio(rootLosses.filter((r) => r.reason === null).length, rootLosses.length)
        : notApplicable("no-defect-cases")
    },
    claimSuppressions: Object.fromEntries(
      lossStages.map((stage) => [
        stage,
        cases.reduce(
          (n, c) =>
            n +
            c.attempts.reduce((n, a) => n + a.occurrences.filter((o) => !o.displayed && o.stage === stage).length, 0),
          0
        )
      ])
    ),
    rootLosses,
    cleanTruthInvalidated
  }
}
export function computeMetrics(input: SealedEvaluation) {
  const seal = verifySeal(input),
    cases = selectedCases(seal),
    attempts = cases.flatMap((c) => c.attempts)
  const endToEnd = quality(cases, seal.batch.evidenceClass),
    perProtocol = quality(
      cases
        .map((c) => ({ ...c, roots: c.roots.filter(r => c.evidenceClass !== "automated-locator-proxy" || r.locationState === "resolved"), attempts: c.attempts.filter((a) => a.execution === "complete") }))
        .filter((c) => c.attempts.length),
      seal.batch.evidenceClass
    )
  const physical = new Map<string, Pick<NonNullable<Attempt["receipt"]>, "physicalRunId" | "route" | "physicalUsage" | "logicalUsage" | "sessions">>()
  for (const a of attempts) {
    if (a.receipt) physical.set(a.receipt.physicalRunId,a.receipt)
    for (const r of a.recheckReceipts) physical.set(r.physicalRunId,{physicalRunId:r.physicalRunId,route:{...seal.batch.provenance.routing,discovery:seal.batch.provenance.routing.recheck,verification:seal.batch.provenance.routing.recheck},physicalUsage:r.usage,logicalUsage:r.usage,sessions:[]})
  }
  let cost = rational(0),
    missingPrice = false,
    unknownUsage = false,
    settledInput = 0,
    settledOutput = 0
  const priceDates = new Set<string>()
  for (const receipt of physical.values()) {
    const usage = seal.arm === null ? receipt.physicalUsage : receipt.logicalUsage,
      totals = usageTotals(usage)
    if (!totals || usageTotals(receipt.physicalUsage) === null) {
      unknownUsage = true
      continue
    }
    settledInput += totals.inputTokens
    settledOutput += totals.outputTokens
    const single = receipt.route.discovery.id === receipt.route.verification.id
    const sessions = single
      ? [{ modelId: receipt.route.discovery.id, usage }]
      : receipt.sessions.filter((s) => seal.arm !== "paired-a" || s.name.startsWith("discover"))
    if (
      !single &&
      (sessions.length === 0 ||
        tokenCategories.some(
          (k) =>
            usage.kind !== "known" ||
            sessions.some((s) => s.usage.kind !== "known" || s.usage[k] === null || s.usage.missing[k]) ||
            sessions.reduce((n, s) => n + (s.usage.kind === "known" ? (s.usage[k] ?? 0) : 0), 0) !== usage[k]
        ))
    ) {
      unknownUsage = true
      continue
    }
    for (const session of sessions) {
      if (session.usage.kind !== "known" || !usageTotals(session.usage)) {
        unknownUsage = true
        continue
      }
      const price = lookupModelPrice(
        seal.batch.prices,
        {
          providerId: receipt.route.discovery.providerId,
          modelId: session.modelId,
          endpoint: receipt.route.discovery.endpoint
        },
        seal.batch.at.slice(0, 10)
      )
      if (!price) {
        missingPrice = true
        continue
      }
      priceDates.add(price.effectiveDate)
      for (const k of tokenCategories)
        cost = add(cost, rational(BigInt(session.usage[k] ?? 0) * BigInt(price.microUsdPerMillion[k]), 1_000_000n))
    }
  }
  const counts = {
    scheduled: attempts.length,
    complete: attempts.filter((a) => a.execution === "complete").length,
    failed: attempts.filter((a) => a.execution === "failed").length,
    unfinished: attempts.filter((a) => a.execution === "missing").length,
    partial: attempts.filter((a) => a.execution === "partial" || a.execution === "budget-truncated").length,
    skipped: attempts.filter((a) => a.execution === "skipped").length
  }
  const pendingAdjudications = attempts.reduce(
    (n, a) => n + a.occurrences.filter((o) => o.disposition.kind === "pending").length,
    0
  )
  const undecidable = attempts.reduce(
    (n, a) => n + a.occurrences.filter((o) => o.disposition.kind === "undecidable").length,
    0
  )
  const occurrences = attempts.reduce((n, a) => n + a.occurrences.length, 0)
  return metricReportSchema.parse({
    version: "metrics-v4",
    inputsDigest: seal.inputsDigest,
    evidenceClass: seal.batch.evidenceClass,
    counts,
    completionRate: ratio(counts.complete, counts.scheduled),
    endToEnd: {
      ...endToEnd,
      completionRate: ratio(counts.complete, counts.scheduled),
      attemptDenominator: counts.scheduled
    },
    perProtocol: {
      ...perProtocol,
      completionRate: ratio(counts.complete, counts.scheduled),
      attemptDenominator: counts.complete
    },
    pendingAdjudications,
    undecidableShare: occurrences ? ratio(undecidable, occurrences) : applicable(rational(0)),
    tokens: {
      settledInput,
      settledOutput,
      unknownRuns: [...physical.values()].filter((r) => !usageTotals(r.physicalUsage)).length,
      physicalRuns: physical.size,
      logicalObservations: attempts.length
    },
    cost:
      unknownUsage || attempts.some((a) => !a.receipt)
        ? unavailable("unknown-usage")
        : missingPrice || !physical.size
          ? unavailable("missing-price")
          : applicable(cost),
    costUnit: "micro-USD",
    priceDates: [...priceDates].sort(),
    timing: attempts.map((a) => ({ observationId: a.observationId, wallMs: a.receipt?.wallMs ?? null }))
  })
}
export type MetricReport = ReturnType<typeof computeMetrics>

const shape = (s: SealedEvaluation) =>
  selectedCases(s)
    .map((c) => ({
      ...c,
      attempts: c.attempts.length,
      source: c.source,
      roots: c.roots,
      supportedTasks: c.supportedTasks.filter(t => s.batch.config.rules.requiredCapabilities.includes(t))
    }))
    .map(({ caseId, familyId, leakageGroup, snapshot, caseKind, roots, attempts, supportedTasks }) => ({
      caseId,
      familyId,
      leakageGroup,
      snapshot,
      caseKind,
      roots,
      attempts,
      supportedTasks
    }))
const variants = (s: SealedEvaluation) => ({
  code: s.batch.provenance.programDigest,
  "discovery-prompt": s.batch.provenance.promptDigests.discovery,
  "verification-prompt": s.batch.provenance.promptDigests.verification,
  routing: hashJson(s.batch.provenance.routing),
  "discovery-policy": hashJson(
    s.batch.config.experiment === "control-b" && s.arm === "forced-specialists"
      ? { kind: "forced-specialists" }
      : s.batch.config.experiment === "control-b" && s.arm === "tiered-specialists"
        ? { kind: "tiered-specialists", classifierVersion: "scope-v1" }
        : s.batch.config.discovery
  ),
  "verification-policy": hashJson(s.arm === "full-a" || s.arm === "paired-a" ? "discovery-only" : "verified")
})
function metricDelta(a: Metric, b: Metric): Rational | null {
  return a.kind === "applicable" && b.kind === "applicable" ? subtract(b.value, a.value) : null
}
export function seeded(seed: number) {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t)
    return (t ^ (t >>> 14)) >>> 0
  }
  return (n: number) => {
    if (!Number.isSafeInteger(n) || n < 1 || n > 0x100000000) throw new Error("invalid PRNG bound")
    const limit = 0x100000000 - (0x100000000 % n)
    let value: number
    do { value = next() } while (value >= limit)
    return value % n
  }
}
function percentile(values: Rational[], fraction: Rational, upper = false) {
  const sorted = [...values].sort(compareRational)
  const n = BigInt(sorted.length - 1) * BigInt(fraction.numerator),
    d = BigInt(fraction.denominator)
  const index = Number((n + (upper ? d - 1n : 0n)) / d)
  return sorted[index]!
}
function endpoint(cases: NormalizedEvaluationCase[], key: string): Metric {
  const q = quality(cases)
  if (key === "highRecall") return q.severity.high ?? notApplicable("no-high-roots")
  if (key === "groundedValidity") return q.groundedValidity
  if (key === "cleanQuietRate") return q.cleanQuietRate
  if (key === "recheckBalancedAccuracy") return q.recheckBalancedAccuracy
  if (key === "verificationFalseKillRate") return q.verificationFalseKillRate
  if (key === "falseAddressedRate") return q.recheck.falseAddressedRate
  return q.capture
}
export function bounds(a: SealedEvaluation, b: SealedEvaluation, key: string) {
  const left = selectedCases(a),
    right = selectedCases(b),
    rules = b.batch.config.rules
  const samples: Rational[] = [],
    random = seeded(rules.seed)
  const families = [...new Set(left.map((c) => c.leakageGroup))].sort()
  for (let i = 0; i < rules.resamples; i++) {
    const chosen =
      rules.scope === "family-clustered" ? families.map(() => families[random(families.length)]!) : families
    const la: NormalizedEvaluationCase[] = [],
      lb: NormalizedEvaluationCase[] = []
    for (const [drawIndex, f] of chosen.entries())
      for (const c of left.filter((c) => c.leakageGroup === f)) {
        const d = right.find((d) => d.caseId === c.caseId)!
        const sorted = (attempts: Attempt[]) =>
          order(attempts, (x) => canonicalJson({ ...x, observationId: "", repeat: 0, receipt: null })).map((x) => x)
        const ca = sorted(c.attempts),
          cb = sorted(d.attempts)
        const caseId = `${c.caseId}#${drawIndex}`
        la.push({ ...c, caseId, attempts: rules.scope === "family-clustered" ? ca : ca.map(() => ca[random(ca.length)]!) })
        lb.push({ ...d, caseId, attempts: rules.scope === "family-clustered" ? cb : cb.map(() => cb[random(cb.length)]!) })
      }
    const delta = metricDelta(endpoint(la, key), endpoint(lb, key))
    if (delta) samples.push(delta)
  }
  return samples.length === rules.resamples
    ? { lower: percentile(samples, rules.alpha), upper: percentile(samples, subtract(rational(1), rules.alpha), true) }
    : null
}
export function exactSignFlip(effects: Rational[], limit: number): Metric {
  const groups = new Map<string, { effect: Rational; count: number }>()
  for (const effect of effects) {
    if (BigInt(effect.numerator) === 0n) continue
    const absolute = rational(
      BigInt(effect.numerator) < 0n ? -BigInt(effect.numerator) : BigInt(effect.numerator),
      BigInt(effect.denominator)
    )
    const key = canonicalJson(absolute),
      group = groups.get(key)
    groups.set(key, { effect: absolute, count: (group?.count ?? 0) + 1 })
  }
  const entries = [...groups.values()]
  if (entries.reduce((n, g) => n * (g.count + 1), 1) > limit) return unavailable("exact-computation-limit")
  const observed = effects.reduce(add, rational(0))
  let extremes = 0n
  const visit = (index: number, sum: Rational, weight: bigint) => {
    const group = entries[index]
    if (!group) {
      if (compareRational(sum, observed) >= 0) extremes += weight
      return
    }
    for (let k = 0; k <= group.count; k++)
      visit(index + 1, add(sum, multiply(group.effect, rational(2 * k - group.count))), weight * choose(group.count, k))
  }
  visit(0, rational(0), 1n)
  return applicable(rational(extremes, 2n ** BigInt(entries.reduce((n, g) => n + g.count, 0))))
}

export function mdePreflight(rules: FrozenBatch["config"]["rules"], families: number) {
  const pilot = rules.mde.priorFamilyEffects,
    pilotMean = pilot.length ? mean(pilot) : rational(0)
  const variance =
    pilot.length > 1
      ? multiply(
          pilot.map((v) => multiply(subtract(v, pilotMean), subtract(v, pilotMean))).reduce(add, rational(0)),
          rational(1, pilot.length - 1)
        )
      : null
  const signal = multiply(rational(families), multiply(rules.mde.target, rules.mde.target)),
    noise = variance ? multiply(rational(4), variance) : null
  const powerBound =
    noise && compareRational(signal, rational(0)) > 0
      ? multiply(signal, rational(BigInt(add(signal, noise).denominator), BigInt(add(signal, noise).numerator)))
      : null
  return {
    method: "pilot-variance-cantelli" as const,
    pilotFamilies: pilot.length,
    powerBound,
    reason: pilot.length < rules.mde.requiredFamilies ? "insufficient-pilot-families" : !variance || compareRational(variance, rational(0)) <= 0 ? "degenerate-pilot-variance" : "power-bound",
    passes:
      variance !== null && compareRational(variance, rational(0)) > 0 &&
      pilot.length >= rules.mde.requiredFamilies &&
      families >= rules.mde.requiredFamilies &&
      powerBound !== null &&
      compareRational(powerBound, rules.mde.minimumPower) >= 0 &&
      compareRational(powerBound, subtract(rational(1), rules.alpha)) >= 0
  }
}

export function compareMetrics(rawA: SealedEvaluation, rawB: SealedEvaluation): ComparisonReport {
  const a = verifySeal(rawA),
    b = verifySeal(rawB),
    am = computeMetrics(a),
    bm = computeMetrics(b),
    rules = b.batch.config.rules
  const va = variants(a),
    vb = variants(b),
    changedFactors = factors.filter((f) => va[f] !== vb[f])
  const gates: ComparisonReport["gates"] = [],
    left = selectedCases(a),
    right = selectedCases(b)
  const changedRoots = left.flatMap((c) =>
    c.roots.flatMap((r) => {
      const d = right.find((d) => d.caseId === c.caseId)
      return d &&
        compareRational(
          rational(c.attempts.filter((a) => hit(a, r.rootId)).length, c.attempts.length),
          rational(d.attempts.filter((a) => hit(a, r.rootId)).length, d.attempts.length)
        ) !== 0
        ? [{ caseId: c.caseId, rootId: r.rootId }]
        : []
    })
  )
  const gate = (
    stage: number,
    code: string,
    passed: boolean,
    evidence: unknown = null,
    bound: Rational | null = null,
    threshold: Rational | null = null
  ) => {
    gates.push({ stage, code, passed, evidence: JSON.parse(canonicalJson(evidence)), bound, threshold })
    return passed
  }
  const result = (
    verdict: ComparisonReport["verdict"],
    code: string,
    tier: ComparisonReport["promotionTier"] = "none"
  ) =>
    comparisonReportSchema.parse({
      comparisonSchemaVersion: 1,
      verdict,
      promotionTier: tier,
      inferenceScope: rules.scope,
      evidenceClass: b.batch.evidenceClass,
      baselineBatchId: a.batch.batchId,
      candidateBatchId: b.batch.batchId,
      changedFactors,
      changedRoots,
      gates,
      evidenceQuality:
        verdict === "not-comparable" ? "invalid" : verdict === "inconclusive" ? "incomplete" : "complete",
      reasonCodes: [code]
    })
  const mismatch: string[] = []
  for (const key of ["suite", "truthDigest", "evidenceClass", "adapterVersion", "matcherVersion"] as const)
    if (a.batch[key] !== b.batch[key]) mismatch.push(`${key}-mismatch`)
  if (
    a.batch.provenance.registryDigest !== b.batch.provenance.registryDigest ||
    canonicalJson(a.batch.provenance.registeredVariants) !== canonicalJson(b.batch.provenance.registeredVariants)
  )
    mismatch.push("registry-mismatch")
  if ([a,b].some(s => !s.batch.provenance.registeredConfigs.includes(s.batch.configDigest))) mismatch.push("unregistered-config")
  if (canonicalJson(shape(a)) !== canonicalJson(shape(b))) mismatch.push("schedule-mismatch")
  if (
    canonicalJson(a.batch.config.rules) !== canonicalJson(b.batch.config.rules) ||
    a.batch.config.experiment !== b.batch.config.experiment
  )
    mismatch.push("rules-mismatch")
  if ([a, b].some(s => s.batch.suite.startsWith("external-local:"))) mismatch.push("local-unverified-fixture")
  if ([a, b].some((s) => s.batch.provenance.dirtyWorktree)) mismatch.push("dirty-inputs")
  if ([a, b].some((s) => factors.some((f) => !s.batch.provenance.registeredVariants[f].includes(variants(s)[f]))))
    mismatch.push("unregistered-treatment")
  if ([a, b].some((s) => s.arm === null && new Set(s.batch.schedule.map((v) => v.arm)).size > 1))
    mismatch.push("arm-selection-required")
  const sharedReceipts = new Map<string, string>()
  for (const s of [a, b])
    for (const c of s.cases)
      for (const attempt of c.attempts)
        if (attempt.receipt) {
          const r = attempt.receipt,
            signature = canonicalJson({ route: r.route, physicalUsage: r.physicalUsage })
          const previous = sharedReceipts.get(r.physicalRunId)
          if (previous !== undefined && previous !== signature) mismatch.push("physical-usage-conflict")
          sharedReceipts.set(r.physicalRunId, signature)
        }
  if (changedFactors.length > 1) mismatch.push("multiple-treatment-factors")
  for (const capability of rules.requiredCapabilities)
    if (
      [left, right].some((cases) =>
        capability === "clean"
          ? !cases.some((c) => c.caseKind === "clean")
          : !cases.some((c) => c.supportedTasks.includes(capability))
      )
    )
      mismatch.push(`required-${capability}-absent`)
  if (!gate(0, "comparability", !mismatch.length, mismatch)) return result("not-comparable", mismatch.sort().join(","))
  if (changedFactors.length === 0) {
    gate(0, "unchanged-treatment", true)
    return result("reproducibility-check", "unchanged-treatment")
  }
  const lostCritical = left.flatMap((c) => {
    const attempts = right.find((d) => d.caseId === c.caseId)!.attempts
    const unhitCritical = c.roots.filter(
      (r) =>
        r.severity === "critical" &&
        c.attempts.every((a) => hit(a, r.rootId)) &&
        attempts.every((a) => !hit(a, r.rootId))
    )
    if (!unhitCritical.length || attempts.some((a) => a.execution === "missing")) return []
    const rescueCapacity = attempts.reduce(
      (n, a) => n + a.occurrences.filter((o) => o.displayed && unresolved(o)).length,
      0
    )
    return rescueCapacity < unhitCritical.length ? unhitCritical.map((r) => rootKey(c.caseId, r.rootId)) : []
  })
  if (!gate(1, "critical-deterministic-loss", !lostCritical.length, lostCritical))
    return result("keep-baseline", "critical-deterministic-loss")
  // Quietness is a hard veto only if every possible completion still violates its margin.
  const cleanA = am.endToEnd.cleanQuietRate
  const cleanBest = macro(
    right
      .filter((c) => c.caseKind === "clean")
      .map((c) => ratio(c.attempts.filter((a) => (a.execution === "complete" || a.execution === "missing") && !a.occurrences.some((o) => o.displayed)).length, c.attempts.length)),
    "no-clean-cases"
  )
  const quietBest = metricDelta(cleanA, cleanBest)
  if (
    !gate(
      1,
      "quietness-completion-bound",
      right.some(c => c.caseKind === "clean" && c.attempts.some(a => a.occurrences.some(o => o.displayed && unresolved(o)))) || quietBest === null || compareRational(quietBest, negate(rules.margins.cleanQuietRate)) >= 0,
      null,
      quietBest,
      negate(rules.margins.cleanQuietRate)
    )
  )
    return result("keep-baseline", "quietness-regression")
  if ([am, bm].some((m) => m.endToEnd.cleanTruthInvalidated)) return result("inconclusive", "clean-truth-invalidated")
  const complete = [am, bm].every(
    (m) =>
      m.pendingAdjudications === 0 &&
      m.undecidableShare.kind === "applicable" &&
      compareRational(m.undecidableShare.value, rules.maxUndecidableShare) <= 0 &&
      m.completionRate.kind === "applicable" &&
      compareRational(m.completionRate.value, rules.minimumCoverage) >= 0
  )
  if (!gate(1, "evidence-complete", complete)) return result("inconclusive", "incomplete-quality-evidence")
  if (b.batch.evidenceClass === "automated-locator-proxy") {
    const coverage = [am,bm].every(m => m.endToEnd.proxy?.mappingCoverage.kind === "applicable" && compareRational(m.endToEnd.proxy.mappingCoverage.value,rules.minimumMappingCoverage) >= 0)
    if (!gate(1,"mapping-coverage",coverage)) return result("inconclusive","insufficient-mapping-coverage")
  }
  if (rules.scope === "fixed-corpus" && [left,right].some(cs => cs.some(c => c.attempts.length < 3))) return result("inconclusive","insufficient-repeats")
  for (const key of [
    "highRecall",
    "groundedValidity",
    "cleanQuietRate",
    "recheckBalancedAccuracy",
    "verificationFalseKillRate",
    "falseAddressedRate"
  ] as const) {
    const av = endpoint(left, key),
      bv = endpoint(right, key)
    const capability = key === "cleanQuietRate" ? "clean" : ["recheckBalancedAccuracy","falseAddressedRate"].includes(key) ? "recheck" : "discovery"
    if ((av.kind === "not-applicable" || bv.kind === "not-applicable") && !rules.requiredCapabilities.includes(capability) || av.kind === "not-applicable" && bv.kind === "not-applicable") {
      gate(2, `${key}-not-applicable`, true, { baseline: av, candidate: bv })
      continue
    }
    const bound = bounds(a, b, key),
      value = ["verificationFalseKillRate", "falseAddressedRate"].includes(key) ? bound?.upper : bound?.lower
    if (!value) return result("inconclusive", `${key}-bound-unavailable`)
    const threshold = ["verificationFalseKillRate", "falseAddressedRate"].includes(key)
      ? rules.margins[key]
      : negate(rules.margins[key])
    if (
      !gate(
        2,
        `${key}-non-inferiority`,
        ["verificationFalseKillRate", "falseAddressedRate"].includes(key)
          ? compareRational(value, threshold) <= 0
          : compareRational(value, threshold) >= 0,
        null,
        value,
        threshold
      )
    )
      return result("keep-baseline", `${key}-regression`)
  }
  for (const c of left.filter((c) => c.caseKind === "defect")) {
    const d = right.find((d) => d.caseId === c.caseId)!,
      delta = metricDelta(capture([c]), capture([d]))
    if (
      delta &&
      !gate(
        2,
        `case-${c.caseId}-capture`,
        compareRational(delta, negate(rules.margins.highRecall)) >= 0,
        null,
        delta,
        negate(rules.margins.highRecall)
      )
    )
      return result("keep-baseline", "per-case-quality-regression")
  }
  const primary = bounds(a, b, rules.primaryEndpoint)?.lower ?? null
  const qualityGain = primary !== null && compareRational(primary, rules.deltaMin) > 0
  gate(3, "quality-superiority", qualityGain, null, primary, rules.deltaMin)
  const costSaving =
    am.cost.kind === "applicable" && bm.cost.kind === "applicable" && compareRational(am.cost.value, rational(0)) > 0
      ? subtract(
          rational(1),
          multiply(bm.cost.value, rational(BigInt(am.cost.value.denominator), BigInt(am.cost.value.numerator)))
        )
      : null
  const caseQuantile = (values: Rational[], p: Rational) => {
    if (compareRational(p, rational(1, 2)) === 0 && values.length % 2 === 0) {
      const sorted = [...values].sort(compareRational)
      return mean([sorted[sorted.length / 2 - 1]!, sorted[sorted.length / 2]!])
    }
    return percentile(values, p, true)
  }
  const dividePositive = (num: Rational, den: Rational) =>
    multiply(num, rational(BigInt(den.denominator), BigInt(den.numerator)))
  const caseTiming = left.map((c) => {
    const d = right.find((x) => x.caseId === c.caseId)
    if (!d || !c.attempts.length || !d.attempts.length) return null
    const ax = c.attempts.map((a) => a.receipt),
      bx = d.attempts.map((a) => a.receipt)
    if (
      ax.some((r) => !r || r.timingProvenance !== "measured" || r.wallMs <= 0) ||
      bx.some((r) => !r || r.timingProvenance !== "measured" || r.wallMs <= 0)
    )
      return null
    const va = ax.map((r) => rational(r!.wallMs)),
      vb = bx.map((r) => rational(r!.wallMs))
    return {
      caseId: c.caseId,
      medianRatio: dividePositive(caseQuantile(vb, rational(1, 2)), caseQuantile(va, rational(1, 2))),
      p90Ratio: dividePositive(caseQuantile(vb, rational(9, 10)), caseQuantile(va, rational(9, 10))),
      maxRatio: dividePositive(caseQuantile(vb, rational(1)), caseQuantile(va, rational(1)))
    }
  })
  const completeTiming = caseTiming.length > 0 && caseTiming.every((t) => t !== null)
  const medianRatios = caseTiming.flatMap((t) => (t ? [t.medianRatio] : []))
  const p90Ratios = caseTiming.flatMap((t) => (t ? [t.p90Ratio] : []))
  const maxRatios = caseTiming.flatMap((t) => (t ? [t.maxRatio] : []))
  const latencyGuard =
    completeTiming &&
    compareRational(caseQuantile(medianRatios, rational(1, 2)), rules.maxMedianRatio) <= 0 &&
    compareRational(caseQuantile(medianRatios, rational(9, 10)), rules.maxP90Ratio) <= 0 &&
    compareRational(caseQuantile(p90Ratios, rational(9, 10)), rules.maxP90Ratio) <= 0 &&
    compareRational(caseQuantile(maxRatios, rational(1)), rules.maxWallRatio) <= 0 &&
    caseTiming.every(
      (t) =>
        t !== null &&
        compareRational(t.medianRatio, rules.maxCaseRatio) <= 0 &&
        compareRational(t.maxRatio, rules.maxCaseRatio) <= 0
    )
  const latencyGain =
    completeTiming &&
    compareRational(caseQuantile(medianRatios, rational(1, 2)), subtract(rational(1), rules.minimumLatencySaving)) < 0
  const efficiencyGain =
    latencyGuard && ((costSaving !== null && compareRational(costSaving, rules.minimumCostSaving) > 0) || latencyGain)
  gate(3, "efficiency-superiority", efficiencyGain, { latencyGuard }, costSaving, rules.minimumCostSaving)
  if (!qualityGain && !efficiencyGain) return result("keep-baseline", "no-qualifying-improvement")
  if (!qualityGain) {
    gate(4,"efficiency-provisional-only",true)
    return result("promote","efficiency-provisional-only","provisional")
  }
  const families = [...new Set(left.map((c) => c.leakageGroup))].sort()
  const snapshotGroups = new Map<string,string>()
  let clonedSnapshots = false
  for (const c of left) {
    const key = canonicalJson(c.snapshot), previous = snapshotGroups.get(key)
    if (previous && previous !== c.leakageGroup) clonedSnapshots = true
    snapshotGroups.set(key,c.leakageGroup)
  }
  if (clonedSnapshots || !a.batch.provenance.exposureReceipt || !b.batch.provenance.exposureReceipt ||
    a.batch.batchId !== b.batch.batchId && a.batch.provenance.exposureReceipt !== b.batch.provenance.exposureReceipt ||
    rules.scope !== "family-clustered" ||
    a.batch.suite !== "acceptance" ||
    b.batch.suite !== "acceptance" ||
    families.length < 20 ||
    b.batch.provenance.acceptance !== "first-observation" ||
    a.batch.provenance.acceptance !== "first-observation"
  ) {
    gate(4, "fixed-corpus-only", true, { families: families.length, acceptance: b.batch.provenance.acceptance })
    return result("promote", "fixed-corpus-promotion", "provisional")
  }
  const effects = families.flatMap((f) => {
    const delta = metricDelta(
      endpoint(
        left.filter((c) => c.leakageGroup === f),
        rules.primaryEndpoint
      ),
      endpoint(
        right.filter((c) => c.leakageGroup === f),
        rules.primaryEndpoint
      )
    )
    return delta ? [delta] : []
  })
  const inference = exactSignFlip(effects, rules.exactSignFlipLimit)
  const mde = mdePreflight(rules, families.length)

  const confirmed =
    a.batch.evidenceClass === "human-adjudicated" &&
    effects.length === families.length &&
    inference.kind === "applicable" &&
    compareRational(inference.value, rules.alpha) <= 0 &&
    mde.passes
  gate(4, "clustered-inference", confirmed, { inference, mde })
  return result(
    "promote",
    confirmed ? "confirmed-promotion" : "inference-limits-provisional",
    confirmed ? "confirmed" : "provisional"
  )
}
export function renderMetricSummary(m: MetricReport): string {
  const show = (v: Metric) =>
    v.kind === "applicable" ? `${v.value.numerator}/${v.value.denominator}` : `${v.kind} (${v.reason})`
  const proxy = m.endToEnd.proxy
  const proxySummary = proxy ? `
locator_recall: ${show(proxy.locatorRecall)}.

locator_validity_strict: ${show(proxy.locatorValidityStrict)}.

locator_validity_tolerant: ${show(proxy.locatorValidityTolerant)}.

defect_pr_unmatched_rate: ${show(proxy.defectPrUnmatchedRate)}.

clean_pr_fp_rate: ${show(proxy.cleanPrFpRate)}.

mapping_coverage: ${show(proxy.mappingCoverage)}.
` : ""
  return `# Evaluation report\n\nInputs digest: \`${m.inputsDigest}\`.\n\nEvidence: ${m.evidenceClass}. Scheduled: ${m.counts.scheduled}. Complete: ${m.counts.complete}.\n\nEnd-to-End capture: ${show(m.endToEnd.capture)}.\n\n${m.evidenceClass === "human-adjudicated" ? "Grounded displayed-card validity:" : "Displayed-card locator agreement (strict):"} ${show(m.endToEnd.groundedValidity)}.\n\nClean-PR quietness: ${show(m.endToEnd.cleanQuietRate)}.\n\nBlind follow-up balanced accuracy: ${show(m.endToEnd.recheckBalancedAccuracy)}.\n\nPending adjudications: ${m.pendingAdjudications}.\n\nPhysical runs: ${m.tokens.physicalRuns}. Cost (${m.costUnit}): ${show(m.cost)}.\n${proxySummary}`
}
