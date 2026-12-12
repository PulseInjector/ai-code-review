import { z } from "zod"
import { discoveryPolicySchema } from "./orchestration"
import { modelRoutingSchema, priceTableSchema } from "./model-routing"
import { hashJson } from "./canonical-json"
import { historyCandidateSchema, historyVerificationSchema, historyUsageSchema } from "./history-wire"
import { digestSchema, instantSchema } from "./identity"
import { findingSchema } from "./finding"

export const severitySchema = z.enum(["critical", "high", "medium", "low", "unknown"])
export const evidenceClassSchema = z.enum(["human-adjudicated", "automated-locator-proxy"])
export const rationalSchema = z.strictObject({
  numerator: z.string().regex(/^-?(?:0|[1-9][0-9]*)$/u),
  denominator: z.string().regex(/^[1-9][0-9]*$/u)
})
export type Rational = z.infer<typeof rationalSchema>
export const metricSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("applicable"), value: rationalSchema }),
  z.strictObject({ kind: z.literal("not-applicable"), reason: z.string() }),
  z.strictObject({ kind: z.literal("unavailable"), reason: z.string() })
])
export type Metric = z.infer<typeof metricSchema>
const margin = rationalSchema.refine(
  (v) => BigInt(v.numerator) >= 0n && BigInt(v.numerator) <= BigInt(v.denominator),
  "margin must be in [0,1]"
)
export const factors = [
  "code",
  "discovery-prompt",
  "verification-prompt",
  "routing",
  "discovery-policy",
  "verification-policy"
] as const
export const variantsSchema = z.strictObject({
  code: z.array(digestSchema).min(1),
  "discovery-prompt": z.array(digestSchema).min(1),
  "verification-prompt": z.array(digestSchema).min(1),
  routing: z.array(digestSchema).min(1),
  "discovery-policy": z.array(digestSchema).min(1),
  "verification-policy": z.array(digestSchema).min(1)
})
export const evaluationRegistrySchema = z.strictObject({
  schemaVersion: z.literal(1),
  evaluatorDigest: digestSchema,
  variants: variantsSchema
})
export const comparisonRulesSchema = z.strictObject({
  primaryEndpoint: z.enum(["capture", "groundedValidity", "cleanQuietRate", "recheckBalancedAccuracy"]),
  deltaMin: margin,
  margins: z.strictObject({
    highRecall: margin,
    groundedValidity: margin,
    cleanQuietRate: margin,
    recheckBalancedAccuracy: margin,
    verificationFalseKillRate: margin,
    falseAddressedRate: margin
  }),
  maxUndecidableShare: margin,
  minimumCoverage: margin,
  requiredCapabilities: z.array(z.enum(["discovery", "clean", "recheck"])),
  maxMedianRatio: rationalSchema.refine((v) => BigInt(v.numerator) > 0n),
  maxP90Ratio: rationalSchema.refine((v) => BigInt(v.numerator) > 0n),
  maxWallRatio: rationalSchema.refine((v) => BigInt(v.numerator) > 0n),
  maxCaseRatio: rationalSchema.refine((v) => BigInt(v.numerator) > 0n),
  minimumCostSaving: margin,
  minimumLatencySaving: margin,
  scope: z.enum(["fixed-corpus", "family-clustered"]),
  seed: z.int().nonnegative(),
  resamples: z.int().min(100).max(10000),
  alpha: margin.refine((v) => BigInt(v.numerator) > 0n && BigInt(v.numerator) * 2n < BigInt(v.denominator)),
  mde: z.strictObject({
    target: margin,
    priorFamilyEffects: z.array(rationalSchema),
    requiredFamilies: z.int().min(20),
    minimumPower: margin
  }),
  exactSignFlipLimit: z.int().min(1).max(1048576)
})
export const followUpTaskSchema = z.strictObject({
  taskId: digestSchema,
  actual: z.enum(["persists", "addressed"]),
  adjudicationDigest: digestSchema,
  prior: findingSchema
})
export const armSchema = z.enum([
  "standard",
  "paired-a",
  "paired-b",
  "full-a",
  "full-b",
  "monolithic",
  "forced-specialists",
  "tiered-specialists"
])
export const evalConfigSchema = z
  .strictObject({
    schemaVersion: z.literal(3),
    discovery: discoveryPolicySchema,
    experiment: z.enum(["standard", "control-a-paired", "control-a-full-flow", "control-b"]),
    repeats: z.int().min(3).max(20),
    rules: comparisonRulesSchema
  })
  .refine(
    (config) => config.experiment === "standard" || config.discovery.kind === "monolithic",
    "control experiments fix their discovery policies"
  )
export const pricesSchema = priceTableSchema
export const rootSchema = z.strictObject({
  rootId: z.string().min(1),
  severity: severitySchema,
  businessRule: z.string(),
  trigger: z.string(),
  rootCause: z.string(),
  consequence: z.string(),
  paths: z.array(z.string())
})
export const slotSchema = z.strictObject({
  observationId: digestSchema,
  caseId: z.string(),
  familyId: z.string(),
  repeat: z.int().positive(),
  arm: armSchema,
  caseKind: z.enum(["defect", "clean", "unlabeled"]),
  tasks: z.array(z.enum(["discovery", "recheck"])),
  followUps: z.array(followUpTaskSchema),
  roots: z.array(rootSchema),
  baseSha: z.string(),
  headSha: z.string()
})
export const frozenBatchSchema = z
  .strictObject({
    schemaVersion: z.literal(4),
    batchId: z.uuidv4(),
    at: instantSchema,
    suite: z.string().min(1),
    viewsDirectory: z.string().startsWith("/"),
    truthDigest: digestSchema,
    evidenceClass: evidenceClassSchema,
    adapterVersion: z.enum(["internal-v2", "swr-bench-v1", "aacr-bench-v2-v1"]),
    matcherVersion: z.string(),
    config: evalConfigSchema,
    configDigest: digestSchema,
    prices: pricesSchema,
    schedule: z.array(slotSchema).min(1),
    provenance: z.strictObject({
      gitRevision: z.string(),
      dirtyWorktree: z.boolean(),
      programDigest: digestSchema,
      promptDigests: z.strictObject({ discovery: digestSchema, verification: digestSchema }),
      routing: modelRoutingSchema,
      registryDigest: digestSchema,
      registeredVariants: variantsSchema,
      exposureReceipt: digestSchema.nullable(),
      budgetPolicy: z.literal("segment-3-budget-v1"),
      acceptance: z.enum(["not-applicable", "first-observation", "previously-observed"])
    })
  })
  .refine(
    (batch) =>
      new Set(batch.schedule.map((s) => JSON.stringify([s.caseId, s.arm, s.repeat]))).size === batch.schedule.length &&
      new Set(batch.schedule.map(({ observationId }) => observationId)).size === batch.schedule.length &&
      batch.configDigest === hashJson(batch.config),
    "invalid frozen schedule or config digest"
  )
export const observationBodySchema = z.strictObject({
  schemaVersion: z.literal(2),
  batchId: z.uuidv4(),
  observationId: digestSchema,
  at: instantSchema,
  physicalRunId: z.uuidv4(),
  status: z.enum(["complete", "partial", "budget-truncated", "failed", "skipped"]),
  failureCode: z.string().nullable(),
  candidates: z.array(historyCandidateSchema),
  verifications: z.array(historyVerificationSchema),
  displayedIds: z.array(z.string()),
  duplicateIds: z.array(z.string()),
  cappedIds: z.array(z.string()),
  candidateCap: z.array(historyCandidateSchema),
  candidateDigest: digestSchema,
  wallMs: z.number().nonnegative(),
  sessionWorkMs: z.number().nonnegative(),
  stages: z.array(z.strictObject({ stage: z.string(), ms: z.number().nonnegative() })),
  usage: historyUsageSchema,
  physicalUsage: historyUsageSchema,
  evidence: z.json(),
  rechecks: z.array(
    z.strictObject({
      taskId: digestSchema,
      predicted: z.enum(["persists", "addressed", "unknown-model", "unknown-not-run"]),
      evidenceDigest: digestSchema
    })
  )
})
export const observationSchema = observationBodySchema
  .extend({ digest: digestSchema })
  .refine(
    ({ digest, ...body }) =>
      digest === hashJson(body) &&
      body.candidateDigest === hashJson(body.candidates) &&
      new Set([...body.candidates, ...body.candidateCap].map(({ id }) => id)).size ===
        body.candidates.length + body.candidateCap.length &&
      body.displayedIds.every((id) => body.candidates.some((candidate) => candidate.id === id)),
    "observation digest or candidates mismatch"
  )
export const judgementSchema = z
  .strictObject({
    judgementId: z.uuidv4(),
    batchId: z.uuidv4(),
    observationId: digestSchema,
    observationDigest: digestSchema,
    candidateId: z.string(),
    predecessors: z.array(z.uuidv4()),
    decision: z.enum(["tp", "fp", "undecidable"]),
    rootId: z.string().nullable(),
    knownInFrozenTruth: z.boolean(),
    actor: z.string().min(1),
    reason: z.string().min(1),
    at: instantSchema
  })
  .refine(
    (value) => (value.decision === "tp" ? value.rootId !== null : value.rootId === null && !value.knownInFrozenTruth),
    "only true positives bind a root"
  )
export type FrozenBatch = z.infer<typeof frozenBatchSchema>
export type Observation = z.infer<typeof observationSchema>
export type Judgement = z.infer<typeof judgementSchema>
export type Arm = z.infer<typeof armSchema>

export const dispositionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("known"), rootId: z.string() }),
  z.strictObject({ kind: z.literal("novel"), rootId: z.string() }),
  z.strictObject({ kind: z.literal("false-positive") }),
  z.strictObject({ kind: z.literal("undecidable") }),
  z.strictObject({ kind: z.literal("pending"), reason: z.string() })
])
export const occurrenceSchema = z.strictObject({
  id: z.string(),
  contentDigest: digestSchema,
  displayed: z.boolean(),
  stage: z.enum([
    "candidate-cap",
    "verification-reject",
    "verification-unknown",
    "display-dedup",
    "publication-cap",
    "displayed"
  ]),
  disposition: dispositionSchema
})
export const attemptSchema = z.strictObject({
  observationId: digestSchema,
  arm: armSchema,
  repeat: z.int().positive(),
  supportedTasks: z.array(z.enum(["discovery", "recheck"])),
  execution: z.enum(["complete", "partial", "budget-truncated", "failed", "skipped", "missing"]),
  materialLoss: z.array(
    z.strictObject({ rootId: z.string(), reason: z.enum(["material-incomplete", "intentional-exclusion"]) })
  ),
  occurrences: z.array(occurrenceSchema),
  rechecks: z.array(
    z.strictObject({
      taskId: digestSchema,
      actual: z.enum(["persists", "addressed"]),
      predicted: z.enum(["persists", "addressed", "unknown-model", "unknown-not-run"]),
      provenance: digestSchema
    })
  ),
  receipt: z
    .strictObject({
      physicalRunId: z.uuidv4(),
      route: modelRoutingSchema,
      physicalUsage: historyUsageSchema,
      logicalUsage: historyUsageSchema,
      sessions: z.array(z.strictObject({ name: z.string(), modelId: z.string(), usage: historyUsageSchema })),
      wallMs: z.int().nonnegative(),
      sessionWorkMs: z.int().nonnegative()
    })
    .nullable()
})
export const normalizedCaseSchema = z
  .strictObject({
    source: z.string(),
    caseId: z.string(),
    familyId: z.string(),
    snapshot: z.strictObject({ baseSha: z.string(), headSha: z.string() }),
    caseKind: z.enum(["defect", "clean", "unlabeled"]),
    evidenceClass: evidenceClassSchema,
    supportedTasks: z.array(z.enum(["discovery", "recheck"])),
    roots: z.array(rootSchema),
    attempts: z.array(attemptSchema).min(1)
  })
  .refine(
    (v) =>
      (v.caseKind !== "defect" || v.roots.length > 0) && new Set(v.roots.map((r) => r.rootId)).size === v.roots.length,
    "defect cases require distinct roots"
  )
export type NormalizedEvaluationCase = z.infer<typeof normalizedCaseSchema>
export type Attempt = z.infer<typeof attemptSchema>
export type Occurrence = z.infer<typeof occurrenceSchema>
export type Severity = z.infer<typeof severitySchema>
export const sealedBodySchema = z.strictObject({
  cases: z.array(normalizedCaseSchema).min(1),
  batch: frozenBatchSchema,
  judgmentsDigest: digestSchema,
  arm: armSchema.nullable()
})
export const sealedEvaluationSchema = sealedBodySchema
  .extend({ inputsDigest: digestSchema })
  .brand<"SealedEvaluation">()
export type SealedEvaluation = z.infer<typeof sealedEvaluationSchema>
export const comparisonReportSchema = z.strictObject({
  comparisonSchemaVersion: z.literal(1),
  verdict: z.enum(["promote", "keep-baseline", "inconclusive", "not-comparable", "reproducibility-check"]),
  promotionTier: z.enum(["none", "provisional", "confirmed"]),
  inferenceScope: z.enum(["fixed-corpus", "family-clustered"]),
  evidenceClass: evidenceClassSchema,
  baselineBatchId: z.uuidv4(),
  candidateBatchId: z.uuidv4(),
  changedFactors: z.array(z.enum(factors)),
  changedRoots: z.array(z.strictObject({ caseId: z.string(), rootId: z.string() })),
  gates: z.array(
    z.strictObject({
      stage: z.int().min(0).max(4),
      code: z.string(),
      passed: z.boolean(),
      evidence: z.json(),
      bound: rationalSchema.nullable(),
      threshold: rationalSchema.nullable()
    })
  ),
  evidenceQuality: z.enum(["complete", "incomplete", "invalid"]),
  reasonCodes: z.array(z.string())
})
export type ComparisonReport = z.infer<typeof comparisonReportSchema>

const cardLedgerSchema = z.strictObject({
  occurrenceId: z.string(),
  contentDigest: digestSchema,
  disposition: z.enum([
    "confirmed_known",
    "confirmed_novel",
    "duplicate_of_credited_root",
    "false_positive",
    "undecidable",
    "pending"
  ]),
  rootId: z.string().nullable(),
  duplicateKnown: z.boolean()
})
export const qualityReportSchema = z.strictObject({
  completionRate: metricSchema,
  attemptDenominator: z.int().nonnegative(),
  capture: metricSchema,
  severityPass: z.record(z.string(), z.strictObject({ "1": metricSchema, "3": metricSchema, n: metricSchema })),
  severity: z.record(z.string(), metricSchema),
  pass: z.strictObject({ "1": metricSchema, "3": metricSchema, n: metricSchema }),
  groundedValidity: metricSchema,
  pooledGroundedValidity: metricSchema,
  omittedValidity: z.array(z.strictObject({ caseId: z.string(), cards: z.int().nonnegative() })),
  augmentedValidity: metricSchema,
  distinctClaimPrecision: metricSchema,
  duplicateShare: metricSchema,
  novelConfirmedYield: metricSchema,
  silentDefectRate: metricSchema,
  cleanQuietRate: metricSchema,
  cleanAlertBurden: metricSchema,
  cleanUniqueAlertsPer100: metricSchema,
  maxCleanAlertSeverity: severitySchema.nullable(),
  recheckBalancedAccuracy: metricSchema,
  recheck: z.strictObject({
    persists: metricSchema,
    addressed: metricSchema,
    persistsCount: z.int().nonnegative(),
    addressedCount: z.int().nonnegative(),
    falseAddressedRate: metricSchema,
    unknownShare: metricSchema
  }),
  verificationFalseKillRate: metricSchema,
  ledger: z.strictObject({
    displayed: z.int().nonnegative(),
    confirmed_known: z.int().nonnegative(),
    confirmed_novel: z.int().nonnegative(),
    duplicate_of_credited_root: z.int().nonnegative(),
    duplicate_known: z.int().nonnegative(),
    false_positive: z.int().nonnegative(),
    undecidable: z.int().nonnegative(),
    pending: z.int().nonnegative(),
    rows: z.array(z.strictObject({ caseId: z.string(), observationId: digestSchema, cards: z.array(cardLedgerSchema) }))
  }),
  pooledCapture: z.strictObject({
    captured: z.int().nonnegative(),
    scheduled: z.int().nonnegative(),
    ratio: metricSchema
  }),
  claimSuppressions: z.record(z.string(), z.int().nonnegative()),
  rootLosses: z.array(
    z.strictObject({
      caseId: z.string(),
      rootId: z.string(),
      observationId: digestSchema,
      reason: z.string().nullable()
    })
  ),
  cleanTruthInvalidated: z.boolean()
})
export const metricReportSchema = z.strictObject({
  version: z.literal("metrics-v4"),
  inputsDigest: digestSchema,
  evidenceClass: evidenceClassSchema,
  counts: z.strictObject({
    scheduled: z.int().nonnegative(),
    complete: z.int().nonnegative(),
    failed: z.int().nonnegative(),
    unfinished: z.int().nonnegative(),
    partial: z.int().nonnegative(),
    skipped: z.int().nonnegative()
  }),
  completionRate: metricSchema,
  endToEnd: qualityReportSchema,
  perProtocol: qualityReportSchema,
  pendingAdjudications: z.int().nonnegative(),
  undecidableShare: metricSchema,
  tokens: z.strictObject({
    settledInput: z.number().nonnegative(),
    settledOutput: z.number().nonnegative(),
    unknownRuns: z.int().nonnegative(),
    physicalRuns: z.int().nonnegative(),
    logicalObservations: z.int().nonnegative()
  }),
  cost: metricSchema,
  costUnit: z.literal("micro-USD"),
  priceDates: z.array(z.iso.date()),
  timing: z.array(z.strictObject({ observationId: digestSchema, wallMs: z.int().nonnegative().nullable() }))
})
