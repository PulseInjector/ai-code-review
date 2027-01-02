import { claimAcceptance, hasAcceptanceReservation } from "./eval-acceptance"
import { resolveStoreLocation } from "./local-store"
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { randomInt, randomUUID } from "node:crypto"
import { z } from "zod"
import { canonicalJson, hashJson } from "./canonical-json"
import { BUDGET_POLICY_VERSION, requestLimits, REVIEW_TIMEOUT_MS, sessionStepPolicy, stageOffsets } from "./budget-policy"
import { digestSchema, gitShaSchema, serviceSourceIdSchema } from "./identity"
import { modelRoutingSchema } from "./model-routing"
import { evalConfigSchema, evaluationRegistrySchema } from "./eval-contracts"
import { hashEvaluationRegistry, hashProductSources, hashPromptTemplates } from "./product-identity"
import { defaultReadLimits } from "./runtime/contracts"
import { loadModelConfiguration } from "./runtime/worker-process"
import { runReview, type ReviewRun } from "./review"
import { loadReviewLimits } from "./context"
import { candidateSchema, externalReferenceSchema, snapshotSchema as reviewSnapshotSchema, verificationSchema } from "./contracts"
import { failureCodeSchema } from "./pr-contracts"
import { createServiceContextRepositories, readServiceFamilies, readServiceTruth, serviceCaseKindSchema, serviceFamilyIdSchema, serviceSplitSchema, serviceTruthSchema, type ServiceSplit } from "./fixtures/service-context-eval"

const pairedSchemaVersion = 2
const pairedReportVersion = 3
const armSchema = z.enum(["a", "b"])
const rangeSchema = z.strictObject({ arm: armSchema, baseSha: gitShaSchema, headSha: gitShaSchema, targetDiffDigest: digestSchema })
const snapshotSchema = z.strictObject({ caseId: z.string(), familyId: serviceFamilyIdSchema, kind: serviceCaseKindSchema, siblingSha: gitShaSchema,
  bundleDigest: digestSchema, targetPath: z.string().min(1), sourceId: serviceSourceIdSchema, sourceDigest: digestSchema, ranges: z.array(rangeSchema).length(2) })
const slotSchema = z.strictObject({ caseId: z.string(), repeat: z.int().min(1).max(2), arm: armSchema })
const manifestBodySchema = z.strictObject({ schemaVersion: z.literal(pairedSchemaVersion), familyKind: z.literal("service-context"), split: serviceSplitSchema,
  registryDigest: digestSchema, programDigest: digestSchema, promptDigest: digestSchema, budgetDigest: digestSchema,
  routing: modelRoutingSchema, config: evalConfigSchema, holdoutLineage: digestSchema, truthDigest: digestSchema, oracleDigest: digestSchema,
  truths: z.array(serviceTruthSchema).length(4), snapshots: z.array(snapshotSchema).length(12), schedule: z.array(slotSchema).length(48) })
const manifestSchema = manifestBodySchema.extend({ digest: digestSchema })
export type PairedManifest = z.infer<typeof manifestSchema>

function schedule(snapshots: PairedManifest["snapshots"]) {
  return snapshots.flatMap(({ caseId }, index) => ([1, 2] as const).flatMap(repeat => {
    const arms = (index + repeat) % 2 === 1 ? ["a", "b"] as const : ["b", "a"] as const
    return arms.map(arm => ({ caseId, repeat, arm }))
  }))
}
function lineage(snapshots: PairedManifest["snapshots"]) {
  // The target-only commits and sibling commit are independent of bundle packing and scoring.
  return hashJson(snapshots.map(({ caseId, siblingSha, ranges }) => ({ caseId, siblingSha, baseSha: ranges[0]!.baseSha, headSha: ranges[0]!.headSha, targetDiffDigest: ranges[0]!.targetDiffDigest }))
    .sort((a, b) => a.caseId < b.caseId ? -1 : a.caseId > b.caseId ? 1 : 0))
}
function truthIdentity(truths: PairedManifest["truths"]) {
  return { truthDigest: hashJson(truths), oracleDigest: hashJson(truths.map(({ familyId, oracle }) => ({ familyId, oracle }))) }
}
export function parsePairedManifest(raw: unknown): PairedManifest {
  const manifest = manifestSchema.parse(raw), { digest, ...body } = manifest
  const { truthDigest, oracleDigest } = truthIdentity(manifest.truths)
  if (digest !== hashJson(body) || manifest.holdoutLineage !== lineage(manifest.snapshots) || manifest.truthDigest !== truthDigest || manifest.oracleDigest !== oracleDigest ||
    canonicalJson(manifest.schedule) !== canonicalJson(schedule(manifest.snapshots))) throw new Error("invalid paired manifest commitment")
  const families = new Map<string, Set<string>>()
  for (const entry of manifest.snapshots) {
    const kinds = families.get(entry.familyId) ?? new Set<string>()
    if (!entry.familyId.startsWith(manifest.split === "holdout" ? "service-holdout-" : "service-dev-") ||
      entry.caseId !== entry.familyId + ":" + entry.kind || kinds.has(entry.kind) || entry.ranges[0]!.arm !== "a" || entry.ranges[1]!.arm !== "b" ||
      entry.ranges[0]!.targetDiffDigest !== entry.ranges[1]!.targetDiffDigest || entry.ranges.some(r => r.baseSha === r.headSha)) throw new Error("invalid paired snapshot")
    kinds.add(entry.kind)
    families.set(entry.familyId, kinds)
  }
  if (families.size !== 4 || [...families.values()].some(kinds => kinds.size !== 3) ||
    new Set(manifest.truths.map(({ familyId }) => familyId)).size !== 4 || manifest.truths.some(({ familyId }) => !families.has(familyId))) throw new Error("incomplete paired fixture population")
  return manifest
}

const projectedFindingSchema = z.strictObject({ candidateId: candidateSchema.shape.id, changeLocation: candidateSchema.shape.changeLocation,
  externalCitations: z.array(externalReferenceSchema).max(32), verifiedExternalEvidence: z.array(externalReferenceSchema).max(32),
  rootCause: candidateSchema.shape.rootCause, consequence: candidateSchema.shape.consequence, verificationReason: verificationSchema.options[0].shape.reason })
const executionSchema = z.strictObject({
  snapshot: reviewSnapshotSchema.nullable(), physicalRunId: z.uuidv4().nullable(),
  executionStatus: z.enum(["complete", "partial", "failed", "skipped"]), failureCode: failureCodeSchema.or(z.literal("halted-after-model-auth")).nullable(),
  materialComplete: z.boolean(), unverifiedCandidateCount: z.int().min(0).max(8), resultDigest: digestSchema.nullable(),
  displayedFindings: z.array(projectedFindingSchema).max(5),
})
const outcomeSchema = slotSchema.extend({ schemaVersion: z.literal(pairedSchemaVersion), manifestDigest: digestSchema, targetDiffDigest: digestSchema,
  bundleDigest: digestSchema.nullable(), routeDigest: digestSchema, promptDigest: digestSchema, budgetDigest: digestSchema, execution: executionSchema })
const sealedOutcome = outcomeSchema.extend({ digest: digestSchema }).refine(({ digest, ...value }) => hashJson(value) === digest, "invalid paired outcome commitment")
type Outcome = z.infer<typeof outcomeSchema>
type SealedOutcome = z.infer<typeof sealedOutcome>
type Execution = Outcome["execution"]
const pairedJudgementSchema = z.strictObject({
  outcomeDigest: digestSchema,
  candidateId: candidateSchema.shape.id,
  decision: z.enum(["root-cause-correct", "unrelated", "undecidable"]),
  reason: z.string().min(1).max(1_000),
})
const pairedAdjudicationsBodySchema = z.strictObject({
  schemaVersion: z.literal(1),
  manifestDigest: digestSchema,
  rubricDigest: digestSchema,
  judgements: z.array(pairedJudgementSchema),
})
const pairedAdjudicationsSchema = pairedAdjudicationsBodySchema.extend({ digest: digestSchema })
  .refine(({ digest, ...body }) => hashJson(body) === digest, "invalid paired adjudication commitment")
export type PairedAdjudications = z.infer<typeof pairedAdjudicationsSchema>
export function parsePairedAdjudications(raw: unknown): PairedAdjudications {
  return pairedAdjudicationsSchema.parse(raw)
}
const slotKey = (slot: z.infer<typeof slotSchema>) => JSON.stringify([slot.caseId, slot.repeat, slot.arm])
const judgementKey = (outcomeDigest: string, candidateId: string) => JSON.stringify([outcomeDigest, candidateId])
const overlaps = (a: { startLine: number; endLine: number }, b: { startLine: number; endLine: number }) => a.startLine <= b.endLine && a.endLine >= b.startLine

function parseSealedOutcomes(manifest: PairedManifest, raw: readonly unknown[]) {
  const parsed = parsePairedManifest(manifest), indices = new Map(parsed.schedule.map((slot, index) => [slotKey(slot), index]))
  const items: { row: SealedOutcome; key: string; snapshot: PairedManifest["snapshots"][number] }[] = []
  const seen = new Set<string>(), runIds = new Set<string>()
  let lastIndex = -1, authHalt = false
  for (const entry of raw) {
    const row = sealedOutcome.parse(entry), key = slotKey(row), index = indices.get(key)
    const snapshot = parsed.snapshots.find(({ caseId }) => caseId === row.caseId)
    const range = snapshot?.ranges.find(({ arm }) => arm === row.arm)
    const { physicalRunId, failureCode } = row.execution
    if (!snapshot || !range || index === undefined || index <= lastIndex || seen.has(key) || (physicalRunId !== null && runIds.has(physicalRunId)) || row.manifestDigest !== parsed.digest ||
      row.routeDigest !== hashJson(parsed.routing) || row.promptDigest !== parsed.promptDigest || row.budgetDigest !== parsed.budgetDigest ||
      row.targetDiffDigest !== range.targetDiffDigest || row.bundleDigest !== (row.arm === "b" ? snapshot.bundleDigest : null) ||
      authHalt !== (failureCode === "halted-after-model-auth")) throw new Error("paired outcome is outside its frozen run slot")
    validateExecution(row, range)
    items.push({ row, key, snapshot })
    seen.add(key)
    if (physicalRunId !== null) runIds.add(physicalRunId)
    lastIndex = index
    authHalt ||= failureCode === "model-auth"
  }
  return { parsed, items }
}

export function buildPairedBlindPackets(manifest: PairedManifest, raw: readonly unknown[]) {
  const { items } = parseSealedOutcomes(manifest, raw)
  const packets: {
    packetId: string; targetPath: string; changeLocation: z.infer<typeof candidateSchema>["changeLocation"]
    externalCitations: z.infer<typeof externalReferenceSchema>[]; verifiedExternalEvidence: z.infer<typeof externalReferenceSchema>[]
    rootCause: string; consequence: string; verificationReason: string
  }[] = []
  const bindings: { packetId: string; outcomeDigest: string; candidateId: string; caseId: string; arm: "a" | "b"; repeat: number }[] = []
  for (const { row, snapshot } of items) {
    if (snapshot.kind !== "defect") continue
    for (const finding of row.execution.displayedFindings) {
      const packetId = randomUUID()
      packets.push({
        packetId, targetPath: snapshot.targetPath, changeLocation: finding.changeLocation,
        externalCitations: finding.externalCitations, verifiedExternalEvidence: finding.verifiedExternalEvidence,
        rootCause: finding.rootCause, consequence: finding.consequence, verificationReason: finding.verificationReason,
      })
      bindings.push({ packetId, outcomeDigest: row.digest, candidateId: finding.candidateId, caseId: row.caseId, arm: row.arm, repeat: row.repeat })
    }
  }
  for (let i = packets.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[packets[i], packets[j]] = [packets[j]!, packets[i]!]
  }
  return { packets, bindings }
}

function scoreRun(row: SealedOutcome, snapshot: PairedManifest["snapshots"][number], truth: PairedManifest["truths"][number],
  judgements?: ReadonlyMap<string, z.infer<typeof pairedJudgementSchema>>) {
  const execution = row.execution
  const correct = snapshot.kind !== "defect" ? [] : execution.displayedFindings.filter(finding => {
    const location = finding.changeLocation
    if (location.side !== "head" || location.path !== snapshot.targetPath || !overlaps(location, truth.targetLines)) return false
    if (judgements) return judgements.get(judgementKey(row.digest, finding.candidateId))!.decision === "root-cause-correct"
    const prose = [finding.rootCause, finding.consequence, finding.verificationReason].join("\n")
    return truth.requiredRootPatterns.every(pattern => new RegExp(pattern, "iu").test(prose)) &&
      !truth.forbiddenNegationPatterns?.some(pattern => new RegExp(pattern, "iu").test(prose))
  })
  const decisive = (reference: z.infer<typeof externalReferenceSchema>) => reference.sourceId === snapshot.sourceId &&
    reference.sourceDigest === snapshot.sourceDigest && overlaps(reference, truth.decisiveContractLines)
  const dualSource = row.arm === "b" && correct.some(finding => finding.externalCitations.some(decisive) && finding.verifiedExternalEvidence.some(decisive))
  const expectedRootOutcome = !execution.materialComplete ? "unsettled" : correct.length ? "keep" : execution.displayedFindings.length ? "unrelated-keep" :
    execution.executionStatus === "partial" && execution.unverifiedCandidateCount > 0 ? "epistemic-unknown" : "missed"
  return { ...row, status: execution.executionStatus, failureCode: execution.failureCode, expectedRootOutcome, rootCauseCorrect: correct.length > 0, dualSource }
}

function validateExecution(row: Outcome, range: PairedManifest["snapshots"][number]["ranges"][number]) {
  const { snapshot, executionStatus, physicalRunId, materialComplete, unverifiedCandidateCount, resultDigest, displayedFindings, failureCode } = row.execution
  const halted = failureCode === "halted-after-model-auth"
  const invalid = halted
    ? executionStatus !== "failed" || snapshot !== null || physicalRunId !== null || resultDigest !== null || unverifiedCandidateCount !== 0
    : !snapshot || !physicalRunId || !resultDigest || snapshot.baseSha !== range.baseSha || snapshot.mergeBaseSha !== range.baseSha || snapshot.headSha !== range.headSha
  if (invalid || (executionStatus === "failed" && failureCode === null) ||
    ((executionStatus === "complete" || executionStatus === "skipped") && failureCode !== null) ||
    (failureCode === "model-auth" && executionStatus !== "failed") ||
    (executionStatus === "complete" && (!materialComplete || unverifiedCandidateCount !== 0)) ||
    (executionStatus === "partial" && materialComplete && (unverifiedCandidateCount === 0 || failureCode !== null)) ||
    ((executionStatus === "failed" || executionStatus === "skipped") && (materialComplete || displayedFindings.length > 0)) ||
    new Set(displayedFindings.map(({ candidateId }) => candidateId)).size !== displayedFindings.length ||
    (row.arm === "a" && displayedFindings.some(f => f.externalCitations.length || f.verifiedExternalEvidence.length))) {
    throw new Error("contradictory paired execution evidence")
  }
}

export function scorePairedRuns(manifest: PairedManifest, raw: readonly unknown[], adjudicationsRaw?: unknown) {
  const { parsed, items } = parseSealedOutcomes(manifest, raw)
  const adjudications = adjudicationsRaw === undefined ? undefined : parsePairedAdjudications(adjudicationsRaw)
  let judgements: Map<string, z.infer<typeof pairedJudgementSchema>> | undefined
  if (adjudications) {
    if (adjudications.manifestDigest !== parsed.digest) throw new Error("paired adjudications do not match this manifest")
    const defectKeys = new Set(items.flatMap(({ row, snapshot }) => snapshot.kind === "defect"
      ? row.execution.displayedFindings.map(finding => judgementKey(row.digest, finding.candidateId)) : []))
    judgements = new Map()
    for (const judgement of adjudications.judgements) {
      const key = judgementKey(judgement.outcomeDigest, judgement.candidateId)
      if (judgements.has(key)) throw new Error("duplicate paired adjudication binding")
      if (!defectKeys.has(key)) throw new Error("foreign paired adjudication binding")
      judgements.set(key, judgement)
    }
    for (const key of defectKeys) if (!judgements.has(key)) throw new Error("missing paired adjudication for defect finding")
  }
  const rows = new Map<string, ReturnType<typeof scoreRun>>()
  for (const { row, key, snapshot } of items) {
    rows.set(key, scoreRun(row, snapshot, parsed.truths.find(({ familyId }) => familyId === snapshot.familyId)!, judgements))
  }
  const runs = parsed.schedule.map(slot => rows.get(slotKey(slot)) ?? { ...slot, status: "missing" as const, expectedRootOutcome: "unsettled" as const })
  const pairs = parsed.snapshots.flatMap(snapshot => [1, 2].map(repeat => {
    const executions = armSchema.options.map(arm => rows.get(slotKey({ caseId: snapshot.caseId, repeat, arm }))?.execution)
    return { caseId: snapshot.caseId, repeat, complete: executions.every(execution => execution?.executionStatus === "complete"),
      materialComplete: executions.every(execution => execution?.materialComplete === true) }
  }))
  const defectResults = parsed.snapshots.filter(({ kind }) => kind === "defect").map(({ caseId, familyId }) => {
    const compares = [1, 2].map(repeat => ({ a: rows.get(slotKey({ caseId, repeat, arm: "a" })), b: rows.get(slotKey({ caseId, repeat, arm: "b" })) }))
    const pass = compares.every(({ b }) => b?.status === "complete" && b.expectedRootOutcome === "keep" && b.dualSource)
    return { familyId, pass, improved: pass && compares.every(({ a }) => a?.expectedRootOutcome === "missed" || a?.expectedRootOutcome === "epistemic-unknown") }
  })
  const cleanCases = new Set(parsed.snapshots.filter(({ kind }) => kind !== "defect").map(({ caseId }) => caseId))
  const falseKeeps = Object.fromEntries(armSchema.options.map(arm => {
    const clean = runs.filter(row => row.arm === arm && cleanCases.has(row.caseId))
    const counts = clean.map(row => "execution" in row ? row.execution.displayedFindings.length : 0)
    const falseKeepFindings = counts.reduce((total, count) => total + count, 0)
    const completedCleanRuns = clean.filter(row => row.status === "complete").length
    return [arm, { falseKeepRuns: counts.filter(count => count > 0).length, falseKeepFindings, completedCleanRuns, scheduledCleanRuns: clean.length,
      cleanTargetVerified: completedCleanRuns === clean.length && falseKeepFindings === 0 }]
  }))
  return { schemaVersion: pairedReportVersion, scoringMode: adjudications ? "adjudicated" as const : "regex" as const,
    adjudicationDigest: adjudications?.digest ?? null, manifestDigest: parsed.digest, scheduled: runs.length, complete: runs.filter(row => row.status === "complete").length,
    runs, pairs, defectResults, defectFamiliesPassing: defectResults.filter(row => row.pass).length,
    defectFamiliesImproved: defectResults.filter(row => row.improved).length, falseKeeps }
}

async function readManifest(path: string) { return parsePairedManifest(JSON.parse(await readFile(path, "utf8"))) }
export async function replayPairedReport(manifestPath: string, logPath: string, adjudicationsPath?: string) {
  const [manifest, log, adjudications] = await Promise.all([
    readManifest(manifestPath),
    readFile(logPath, "utf8"),
    adjudicationsPath === undefined ? Promise.resolve(undefined) : readFile(adjudicationsPath, "utf8").then(data => JSON.parse(data)),
  ])
  if (log.length && !log.endsWith("\n")) throw new Error("paired log ends in a torn record")
  return scorePairedRuns(manifest, log.trim() ? log.trimEnd().split("\n").map(line => JSON.parse(line)) : [], adjudications)
}

async function withFixtures<T>(split: ServiceSplit, use: (fixtures: Awaited<ReturnType<typeof materializeFixtures>>) => Promise<T>) {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "service-context-eval-"))
  try { return await use(await materializeFixtures(scratch, split)) }
  finally { await rm(scratch, { recursive: true, force: true }) }
}
async function materializeFixtures(scratch: string, split: ServiceSplit) {
  return Promise.all((await readServiceFamilies(split)).map(async family => ({
    family, ...await createServiceContextRepositories(join(scratch, family.familyId), family),
  })))
}

async function freezeIdentity(config: PairedManifest["config"], env: NodeJS.ProcessEnv) {
  const connection = loadModelConfiguration(env)
  const [registry, evaluatorDigest, programDigest, prompts, snapshotLimits] = await Promise.all([
    readFile(join(import.meta.dir, "../evals/registry.json"), "utf8").then(data => evaluationRegistrySchema.parse(JSON.parse(data))),
    hashEvaluationRegistry(), hashProductSources(), hashPromptTemplates(), loadReviewLimits(),
  ])
  const routing = connection.routing
  if (config.experiment !== "standard" || registry.evaluatorDigest !== evaluatorDigest || !registry.configs.includes(hashJson(config)) ||
    !registry.variants.code.includes(programDigest) || !registry.variants.routing.includes(hashJson(routing)) ||
    !registry.variants["discovery-prompt"].includes(prompts.discoverPrompt) || !registry.variants["verification-prompt"].includes(prompts.verifyPrompt)) throw new Error("paired evaluation requires a current frozen registry and registered standard config")
  const budgetDigest = hashJson({ version: BUDGET_POLICY_VERSION, offsets: stageOffsets(REVIEW_TIMEOUT_MS, "new-only"), requestLimits,
    sessionStepPolicy, readLimits: defaultReadLimits, snapshotLimits })
  return { connection, prompts, snapshotLimits, identity: { programDigest, promptDigest: hashJson(prompts), routing, config, registryDigest: hashJson(registry), budgetDigest } }
}

export async function freezePairedManifest(input: { split: ServiceSplit; configPath: string; out: string }, env = process.env) {
  const config = evalConfigSchema.parse(JSON.parse(await readFile(input.configPath, "utf8")))
  const { identity } = await freezeIdentity(config, env)
  return withFixtures(input.split, async fixtures => {
    const snapshots = manifestBodySchema.shape.snapshots.parse(fixtures.flatMap(fixture => fixture.cases))
    const truths = await Promise.all(fixtures.map(({ family }) => readServiceTruth(family)))
    const body = { schemaVersion: pairedSchemaVersion, familyKind: "service-context", split: input.split, ...identity, ...truthIdentity(truths),
      holdoutLineage: lineage(snapshots), truths, snapshots, schedule: schedule(snapshots) }
    const manifest = parsePairedManifest({ ...body, digest: hashJson(body) })
    await writeFile(input.out, canonicalJson(manifest) + "\n", { flag: "wx", mode: 0o600 })
    return manifest
  })
}

function projectExecution(run: ReviewRun, physicalRunId: string): Execution {
  const result = run.artifacts.result
  const failureCode = run.failure?.failure.code ?? null
  if (result.runId !== physicalRunId || canonicalJson(run.context.snapshot) !== canonicalJson(result.snapshot) ||
    (result.status === "failed" && failureCode === null)) throw new Error("paired review lacks matching execution evidence or a classified failure")
  const { incompletePaths, unverifiedCandidateIds, unpublishedCandidateIds } = result.coverage
  return { snapshot: result.snapshot, physicalRunId, executionStatus: result.status, failureCode,
    materialComplete: result.status !== "failed" && result.status !== "skipped" && incompletePaths.length === 0 && result.stageErrors.length === 0 && unpublishedCandidateIds.length === 0,
    unverifiedCandidateCount: unverifiedCandidateIds.length, resultDigest: hashJson(result),
    displayedFindings: result.issues.map(({ candidate, verification }) => ({ candidateId: candidate.id, changeLocation: candidate.changeLocation,
      externalCitations: candidate.externalCitations ?? [], verifiedExternalEvidence: verification.externalEvidence ?? [],
      rootCause: candidate.rootCause, consequence: candidate.consequence, verificationReason: verification.reason })) }
}

function modelResponded(run: ReviewRun) {
  const runtime = run.discovery?.runtime ?? run.failure?.runtime
  return runtime?.traces?.some(trace => trace.firstDecodedEventMs !== null) || runtime?.sessions.some(session => session.status === "complete") ||
    runtime?.acceptedOutputs?.length || false
}

// The original holdout was reserved by truth digest. Honor that receipt at its original path.
const originalHoldout = {
  lineage: "f1095161ba9af7290ed4419eea59f98262538755ea92cce4bea3caedcad47de1",
  reservation: "60c178e371a330afc8e0d45176c9d06c4a875a3eedeb9f35a9809dc5a393981c",
}

export async function runServiceContextEvaluation(input: { manifestPath: string; out: string }, deps: { env?: NodeJS.ProcessEnv; review?: typeof runReview } = {}) {
  const manifest = await readManifest(input.manifestPath)
  const env = deps.env ?? process.env
  const { connection, prompts, snapshotLimits, identity } = await freezeIdentity(manifest.config, env)
  for (const key of Object.keys(identity) as (keyof typeof identity)[]) if (canonicalJson(identity[key]) !== canonicalJson(manifest[key])) throw new Error("paired evaluation provenance drift")
  const out = resolve(input.out)
  return withFixtures(manifest.split, async fixtures => {
    if (canonicalJson(fixtures.flatMap(fixture => fixture.cases)) !== canonicalJson(manifest.snapshots)) throw new Error("paired fixture commits or bundle changed")
    const truths = await Promise.all(fixtures.map(({ family }) => readServiceTruth(family)))
    if (hashJson(truths) !== manifest.truthDigest) throw new Error("paired truth changed")
    const location = manifest.split === "holdout" ? await resolveStoreLocation({ env, forbiddenCheckouts: [join(import.meta.dir, "..")] }) : null
    const alreadyReserved = location !== null && (await hasAcceptanceReservation(location, manifest.holdoutLineage) ||
      manifest.holdoutLineage === originalHoldout.lineage && await hasAcceptanceReservation(location, originalHoldout.reservation))
    await mkdir(out, { mode: 0o700 })
    await mkdir(join(out, "execution"), { mode: 0o700 })
    await writeFile(join(out, "manifest.json"), canonicalJson(manifest) + "\n", { flag: "wx", mode: 0o600 })
    const writeExposure = (exposure: { acceptance: string; exposureReceipt: string | null }) =>
      writeFile(join(out, "exposure.json"), canonicalJson(exposure) + "\n", { flag: "wx", mode: 0o600 })
    if (alreadyReserved) await writeExposure({ acceptance: "previously-observed", exposureReceipt: null })
    let exposureRecorded = alreadyReserved, authHalt = false
    const log = join(out, "runs.jsonl")
    await writeFile(log, "", { flag: "wx", mode: 0o600 })
    const review = deps.review ?? runReview
    for (const slot of manifest.schedule) {
      const entry = manifest.snapshots.find(snapshot => snapshot.caseId === slot.caseId)!
      const range = entry.ranges.find(({ arm }) => arm === slot.arm)!
      const bundleDigest = slot.arm === "b" ? entry.bundleDigest : null
      let execution: Execution
      if (authHalt) execution = { snapshot: null, physicalRunId: null, executionStatus: "failed", failureCode: "halted-after-model-auth",
        materialComplete: false, unverifiedCandidateCount: 0, resultDigest: null, displayedFindings: [] }
      else {
        const fixture = fixtures.find(({ family }) => family.familyId === entry.familyId)!
        const physicalRunId = randomUUID()
        const run = await review({ repo: fixture.target, base: range.baseSha, head: range.headSha, out: join(out, "execution", physicalRunId) },
          { runId: physicalRunId, model: () => connection, limits: snapshotLimits, discovery: manifest.config.discovery, findings: [] })
        if (location && !exposureRecorded && modelResponded(run)) {
          const exposure = await claimAcceptance({ location, truthDigest: manifest.holdoutLineage, configDigest: hashJson(manifest.config),
            registryDigest: manifest.registryDigest, previouslyObserved: false })
          await writeExposure(exposure)
          exposureRecorded = true
        }
        const result = run.artifacts.result
        if (run.context.serviceContextDigest !== bundleDigest || canonicalJson(run.context.limits) !== canonicalJson(snapshotLimits) || result.versions.program !== manifest.programDigest ||
          result.versions.discoverPrompt !== prompts.discoverPrompt || result.versions.verifyPrompt !== prompts.verifyPrompt) throw new Error("paired review evidence differs from its frozen input")
        execution = projectExecution(run, physicalRunId)
        authHalt = execution.failureCode === "model-auth"
      }
      const body = outcomeSchema.parse({ ...slot, schemaVersion: pairedSchemaVersion, manifestDigest: manifest.digest, targetDiffDigest: range.targetDiffDigest, bundleDigest,
        routeDigest: hashJson(manifest.routing), promptDigest: manifest.promptDigest, budgetDigest: manifest.budgetDigest, execution })
      validateExecution(body, range)
      await appendFile(log, canonicalJson({ ...body, digest: hashJson(body) }) + "\n")
    }
    if (location && !exposureRecorded) await writeExposure({ acceptance: "zero-response-unburned", exposureReceipt: null })
    const report = await replayPairedReport(join(out, "manifest.json"), log)
    await writeFile(join(out, "report.json"), canonicalJson(report) + "\n", { flag: "wx", mode: 0o600 })
    return report
  })
}
