import { BUDGET_POLICY_VERSION } from "./budget-policy"
import { z } from "zod"
import { discoveryPolicySchema } from "./orchestration"
import { modelRoutingSchema, priceTableSchema } from "./model-routing"
import { hashJson } from "./canonical-json"
import { historyCandidateSchema, historyVerificationSchema, historyUsageSchema, runtimeTraceSchema } from "./history-wire"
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
  variants: variantsSchema,
  configs: z.array(digestSchema).min(1)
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
  minimumMappingCoverage: margin,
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
  baseSha: z.string(),
  headSha: z.string(),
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
    repeats: z.int().min(1).max(20),
    rules: comparisonRulesSchema
  })
  .refine(
    (config) => config.experiment === "standard" || config.discovery.kind === "monolithic",
    "control experiments fix their discovery policies"
  )
export const pricesSchema = priceTableSchema
export const rootSchema = z.strictObject({
  rootId: z.string().min(1),
  locationState: z.enum(["resolved", "location-unresolved"]),
  severity: severitySchema,
  businessRule: z.string(),
  trigger: z.string(),
  rootCause: z.string(),
  consequence: z.string(),
  paths: z.array(z.string())
})
export const frozenCaseSchema = z.strictObject({
  caseId: z.string(), familyId: z.string(), leakageGroup: z.string().min(1),
  caseKind: z.enum(["defect", "clean", "unlabeled"]),
  baseSha: z.string(), headSha: z.string(), roots: z.array(rootSchema), followUps: z.array(followUpTaskSchema)
})
export const slotSchema = z.strictObject({
  observationId: digestSchema, caseId: z.string(), repeat: z.int().positive(), arm: armSchema,
  tasks: z.array(z.enum(["discovery", "recheck"]))
})
export const frozenBatchSchema = z
  .strictObject({
    schemaVersion: z.literal(6),
    batchId: z.uuidv4(),
    at: instantSchema,
    suite: z.string().min(1),
    viewsDirectory: z.string().startsWith("/"),
    truthDigest: digestSchema,
    evidenceClass: evidenceClassSchema,
    adapterVersion: z.enum(["internal-v2", "swr-bench-v2", "aacr-bench-v2-v2"]),
    matcherVersion: z.string(),
    config: evalConfigSchema,
    configDigest: digestSchema,
    prices: pricesSchema,
    cases: z.array(frozenCaseSchema).min(1),
    schedule: z.array(slotSchema).min(1),
    provenance: z.strictObject({
      gitRevision: z.string(),
      dirtyWorktree: z.boolean(),
      programDigest: digestSchema,
      promptDigests: z.strictObject({ discovery: digestSchema, verification: digestSchema }),
      routing: modelRoutingSchema,
      registryDigest: digestSchema,
      registeredVariants: variantsSchema,
      registeredConfigs: z.array(digestSchema).min(1),
      exposureReceipt: digestSchema.nullable(),
      budgetPolicy: z.literal(BUDGET_POLICY_VERSION),
      acceptance: z.enum(["not-applicable", "first-observation", "previously-observed"])
    })
  })
  .refine(
    (batch) =>
      new Set(batch.schedule.map((s) => JSON.stringify([s.caseId, s.arm, s.repeat]))).size === batch.schedule.length &&
      new Set(batch.schedule.map(({ observationId }) => observationId)).size === batch.schedule.length &&
      new Set(batch.cases.map(c => c.caseId)).size === batch.cases.length &&
      batch.schedule.every(s => batch.cases.some(c => c.caseId === s.caseId)) &&
      batch.configDigest === hashJson(batch.config),
    "invalid frozen schedule or config digest"
  )
export const observationBodySchema = z.strictObject({
  schemaVersion: z.literal(4),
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
  traces: z.array(runtimeTraceSchema).max(256),
  diagnostics: z.strictObject({
    repoFileCount: z.int().nonnegative().nullable(), admittedSnapshotBytes: z.int().nonnegative().nullable(),
    omittedPathsByReason: z.record(z.string(), z.int().nonnegative()), inlinePatchShare: z.number().min(0).max(1).nullable(),
    sessions: z.array(z.strictObject({
      phase: z.enum(["discover", "verify", "recheck"]), promptBytes: z.int().nonnegative().nullable(), toolRounds: z.int().nonnegative().nullable(),
      checkpointTriggered: z.boolean(), submitOnlyTriggered: z.boolean(), firstSubmissionRound: z.int().positive().nullable(),
      submissionRejections: z.int().nonnegative().nullable(), phaseDurationMs: z.int().nonnegative().nullable(),
    })).max(24),
    duplicateCallsBlocked: z.int().nonnegative().nullable(), logicalCalls: z.int().nonnegative().nullable(), wireAttempts: z.int().nonnegative().nullable(),
    discoverySubmissionState: z.enum(["nonempty", "empty", "failed"]), simulatedPublicationAdmitted: z.boolean(),
  }),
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
    "suppressed-by-failure",
    "displayed"
  ]),
  disposition: dispositionSchema,
  tolerantDisposition: dispositionSchema.nullable()
})
export const recheckReceiptSchema = z.strictObject({
  taskId: digestSchema, physicalRunId: z.uuidv4(), usage: historyUsageSchema, wallMs:z.number().nonnegative(), status:z.enum(["complete","partial","failed","skipped"]), evidence:z.json()
})
export const attemptSchema = z.strictObject({
  observationId: digestSchema,
  arm: armSchema,
  repeat: z.int().positive(),
  supportedTasks: z.array(z.enum(["discovery", "recheck"])),
  execution: z.enum(["complete", "partial", "budget-truncated", "failed", "skipped", "missing"]),
  recheckReceipts: z.array(recheckReceiptSchema),
  materialLoss: z.array(
    z.strictObject({ rootId: z.string(), reason: z.enum(["material-incomplete", "intentional-exclusion", "location-unresolved"]) })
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
      timingProvenance: z.enum(["measured", "projected"]),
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
    leakageGroup: z.string().min(1),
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
  proxy: z.strictObject({
    locatorRecall: metricSchema, locatorValidityStrict: metricSchema, locatorValidityTolerant: metricSchema,
    defectPrUnmatchedRate: metricSchema, cleanPrFpRate: metricSchema, mappingCoverage: metricSchema
  }).nullable(),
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

export const evaluationMetricsExportSchema = metricReportSchema.extend({
  byArm: z.record(z.string(), metricReportSchema).refine(v => Object.keys(v).every(k => armSchema.safeParse(k).success), "invalid arm key"),
  controlB: z.array(comparisonReportSchema.extend({ arm: armSchema }))
})
export function frozenSlot(batch: FrozenBatch, slot: FrozenBatch["schedule"][number]) {
  const definition = batch.cases.find(c => c.caseId === slot.caseId)
  if (!definition) throw new Error("missing frozen case definition")
  return { ...definition, ...slot }
}
export function projectedBatchFrameBytes(batch: FrozenBatch) {
  // Reserve more than the fixed frame-2 envelope, including redaction metadata.
  return Buffer.byteLength(JSON.stringify({ kind: "batch-started", batch })) + 4096
}
export function validateBatchFrameSize(batch: FrozenBatch) {
  const bytes = projectedBatchFrameBytes(batch)
  if (bytes > 4 * 1024 * 1024) throw new Error(`projected batch-started frame ${bytes} bytes exceeds 4194304 bytes`)
  return bytes
}
