import { claimAcceptance } from "./eval-acceptance"
import { resolveStoreLocation } from "./local-store"
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { randomUUID } from "node:crypto"
import { z } from "zod"
import { canonicalJson, hashJson } from "./canonical-json"
import { requestLimits, REVIEW_TIMEOUT_MS, stageOffsets } from "./budget-policy"
import { digestSchema, gitShaSchema } from "./identity"
import { modelRoutingSchema } from "./model-routing"
import { evalConfigSchema, evaluationRegistrySchema } from "./eval-contracts"
import { hashEvaluationRegistry, hashProductSources, hashPromptTemplates } from "./product-identity"
import { loadModelConfiguration } from "./runtime/worker-process"
import { runReview } from "./review"
import { createServiceContextRepositories, readServiceFamilies, readServiceTruth, serviceCaseKindSchema, serviceFamilyIdSchema, serviceSplitSchema, type ServiceSplit } from "./fixtures/service-context-eval"

const armSchema = z.enum(["a", "b"])
const rangeSchema = z.strictObject({ arm: armSchema, baseSha: gitShaSchema, headSha: gitShaSchema, targetDiffDigest: digestSchema })
const snapshotSchema = z.strictObject({ caseId: z.string(), familyId: serviceFamilyIdSchema, kind: serviceCaseKindSchema, siblingSha: gitShaSchema,
  bundleDigest: digestSchema, targetPath: z.string().min(1), sourceId: z.string().min(1), ranges: z.array(rangeSchema).length(2) })
const slotSchema = z.strictObject({ caseId: z.string(), repeat: z.int().min(1).max(2), arm: armSchema })
const manifestBodySchema = z.strictObject({ schemaVersion: z.literal(1), familyKind: z.literal("service-context"), split: serviceSplitSchema,
  registryDigest: digestSchema, programDigest: digestSchema, promptDigest: digestSchema, budgetDigest: digestSchema,
  routing: modelRoutingSchema, config: evalConfigSchema, exposureIdentity: digestSchema,
  snapshots: z.array(snapshotSchema).length(12), schedule: z.array(slotSchema).length(48) })
const manifestSchema = manifestBodySchema.extend({ digest: digestSchema })
export type PairedManifest = z.infer<typeof manifestSchema>

function schedule(snapshots: PairedManifest["snapshots"]) {
  return snapshots.flatMap(({ caseId }, index) => ([1, 2] as const).flatMap(repeat => {
    const arms = (index + repeat) % 2 === 1 ? ["a", "b"] as const : ["b", "a"] as const
    return arms.map(arm => ({ caseId, repeat, arm }))
  }))
}
export function parsePairedManifest(raw: unknown): PairedManifest {
  const manifest = manifestSchema.parse(raw), { digest, ...body } = manifest
  if (digest !== hashJson(body) || canonicalJson(manifest.schedule) !== canonicalJson(schedule(manifest.snapshots))) throw new Error("invalid paired manifest commitment")
  const families = new Map<string, Set<string>>()
  for (const entry of manifest.snapshots) {
    const kinds = families.get(entry.familyId) ?? new Set<string>()
    if (!entry.familyId.startsWith(manifest.split === "holdout" ? "service-holdout-" : "service-dev-") ||
      entry.caseId !== entry.familyId + ":" + entry.kind || kinds.has(entry.kind) || entry.ranges[0]!.arm !== "a" || entry.ranges[1]!.arm !== "b" ||
      entry.ranges[0]!.targetDiffDigest !== entry.ranges[1]!.targetDiffDigest || entry.ranges.some(r => r.baseSha === r.headSha)) throw new Error("invalid paired snapshot")
    kinds.add(entry.kind)
    families.set(entry.familyId, kinds)
  }
  if (families.size !== 4 || [...families.values()].some(kinds => kinds.size !== 3)) throw new Error("incomplete paired fixture population")
  return manifest
}

const outcomeSchema = slotSchema.extend({ physicalRunId: z.uuidv4(), manifestDigest: digestSchema, targetDiffDigest: digestSchema,
  bundleDigest: digestSchema.nullable(), routeDigest: digestSchema, promptDigest: digestSchema, budgetDigest: digestSchema,
  status: z.enum(["complete", "partial", "failed", "skipped"]), decision: z.enum(["keep", "missed", "unknown", "none"]),
  rootCauseCorrect: z.boolean(), dualSource: z.boolean(), resultDigest: digestSchema.nullable() })
const sealedOutcome = outcomeSchema.extend({ digest: digestSchema }).refine(({ digest, ...value }) => hashJson(value) === digest, "invalid paired outcome commitment")
type Outcome = z.infer<typeof outcomeSchema>
const slotKey = (slot: z.infer<typeof slotSchema>) => JSON.stringify([slot.caseId, slot.repeat, slot.arm])

export function scorePairedRuns(manifest: PairedManifest, raw: readonly unknown[]) {
  const parsed = parsePairedManifest(manifest), slots = new Set(parsed.schedule.map(slotKey)), rows = new Map<string, Outcome>(), runIds = new Set<string>()
  for (const entry of raw) {
    const row = sealedOutcome.parse(entry), key = slotKey(row)
    const snapshot = manifest.snapshots.find(({ caseId }) => caseId === row.caseId)
    if (!snapshot || !slots.has(key) || rows.has(key) || runIds.has(row.physicalRunId) || row.manifestDigest !== manifest.digest ||
      row.routeDigest !== hashJson(manifest.routing) || row.promptDigest !== manifest.promptDigest || row.budgetDigest !== manifest.budgetDigest ||
      row.targetDiffDigest !== snapshot.ranges[0]!.targetDiffDigest || row.bundleDigest !== (row.arm === "b" ? snapshot.bundleDigest : null) ||
      (row.dualSource && row.arm !== "b") || (row.rootCauseCorrect && (row.decision !== "keep" || snapshot.kind !== "defect"))) throw new Error("paired outcome is outside its frozen run slot")
    rows.set(key, row)
    runIds.add(row.physicalRunId)
  }
  const runs = parsed.schedule.map(slot => rows.get(slotKey(slot)) ?? { ...slot, status: "missing" as const, decision: "unknown" as const })
  const pairs = parsed.snapshots.flatMap(snapshot => [1, 2].map(repeat => ({ caseId: snapshot.caseId, repeat,
    complete: (["a", "b"] as const).every(arm => rows.get(slotKey({ caseId: snapshot.caseId, repeat, arm }))?.status === "complete") })))
  const defectResults = parsed.snapshots.filter(({ kind }) => kind === "defect").map(({ caseId, familyId }) => {
    const compares = [1, 2].map(repeat => ({ a: rows.get(slotKey({ caseId, repeat, arm: "a" })), b: rows.get(slotKey({ caseId, repeat, arm: "b" })) }))
    const pass = compares.every(({ b }) => b?.status === "complete" && b.decision === "keep" && b.rootCauseCorrect && b.dualSource)
    return { familyId, pass, improved: pass && compares.every(({ a }) => a?.status === "complete" && (a.decision === "missed" || a.decision === "unknown")) }
  })
  const cleanCases = new Set(parsed.snapshots.filter(({ kind }) => kind !== "defect").map(({ caseId }) => caseId))
  const falseKeeps = Object.fromEntries(armSchema.options.map(arm => {
    const clean = runs.filter(row => row.arm === arm && cleanCases.has(row.caseId))
    return [arm, { count: clean.filter(row => row.decision === "keep").length, scheduled: clean.length }]
  }))
  return { schemaVersion: 1, manifestDigest: parsed.digest, scheduled: runs.length, complete: runs.filter(row => row.status === "complete").length,
    runs, pairs, defectResults, defectFamiliesPassing: defectResults.filter(row => row.pass).length,
    defectFamiliesImproved: defectResults.filter(row => row.improved).length, falseKeeps }
}

async function readManifest(path: string) { return parsePairedManifest(JSON.parse(await readFile(path, "utf8"))) }
export async function replayPairedReport(manifestPath: string, logPath: string) {
  const [manifest, log] = await Promise.all([readManifest(manifestPath), readFile(logPath, "utf8")])
  if (log.length && !log.endsWith("\n")) throw new Error("paired log ends in a torn record")
  return scorePairedRuns(manifest, log.trim() ? log.trimEnd().split("\n").map(line => JSON.parse(line)) : [])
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
  const [registry, evaluatorDigest, programDigest, prompts] = await Promise.all([
    readFile(join(import.meta.dir, "../evals/registry.json"), "utf8").then(data => evaluationRegistrySchema.parse(JSON.parse(data))),
    hashEvaluationRegistry(), hashProductSources(), hashPromptTemplates(),
  ])
  const routing = connection.routing
  if (config.experiment !== "standard" || registry.evaluatorDigest !== evaluatorDigest || !registry.configs.includes(hashJson(config)) ||
    !registry.variants.code.includes(programDigest) || !registry.variants.routing.includes(hashJson(routing)) ||
    !registry.variants["discovery-prompt"].includes(prompts.discoverPrompt) || !registry.variants["verification-prompt"].includes(prompts.verifyPrompt)) throw new Error("paired evaluation requires a current frozen registry and registered standard config")
  const budgetDigest = hashJson({ version: "segment-8-budget-v1", offsets: stageOffsets(REVIEW_TIMEOUT_MS, "new-only"), requestLimits })
  return { connection, prompts, identity: { programDigest, promptDigest: hashJson(prompts), routing, config, registryDigest: hashJson(registry), budgetDigest } }
}

export async function freezePairedManifest(input: { split: ServiceSplit; configPath: string; out: string }, env = process.env) {
  const config = evalConfigSchema.parse(JSON.parse(await readFile(input.configPath, "utf8")))
  const { identity } = await freezeIdentity(config, env)
  return withFixtures(input.split, async fixtures => {
    const snapshots = fixtures.flatMap(fixture => fixture.cases)
    const truth = await Promise.all(fixtures.map(({ family }) => readServiceTruth(family)))
    const exposureIdentity = hashJson({ familyKind: "service-context", split: input.split, truth })
    const body = { schemaVersion: 1, familyKind: "service-context", split: input.split, ...identity, exposureIdentity, snapshots, schedule: schedule(manifestBodySchema.shape.snapshots.parse(snapshots)) }
    const manifest = parsePairedManifest({ ...body, digest: hashJson(body) })
    await writeFile(input.out, canonicalJson(manifest) + "\n", { flag: "wx", mode: 0o600 })
    return manifest
  })
}

export async function runServiceContextEvaluation(input: { manifestPath: string; out: string }, deps: { env?: NodeJS.ProcessEnv; review?: typeof runReview } = {}) {
  const manifest = await readManifest(input.manifestPath)
  const env = deps.env ?? process.env
  const { connection, prompts, identity } = await freezeIdentity(manifest.config, env)
  for (const key of Object.keys(identity) as (keyof typeof identity)[]) if (canonicalJson(identity[key]) !== canonicalJson(manifest[key])) throw new Error("paired evaluation provenance drift")
  const out = resolve(input.out)
  return withFixtures(manifest.split, async fixtures => {
    if (canonicalJson(fixtures.flatMap(fixture => fixture.cases)) !== canonicalJson(manifest.snapshots)) throw new Error("paired fixture commits or bundle changed")
    const truths = await Promise.all(fixtures.map(({ family }) => readServiceTruth(family)))
    if (hashJson({ familyKind: "service-context", split: manifest.split, truth: truths }) !== manifest.exposureIdentity) throw new Error("paired truth changed")
    await mkdir(out, { mode: 0o700 })
    await mkdir(join(out, "execution"), { mode: 0o700 })
    await writeFile(join(out, "manifest.json"), canonicalJson(manifest) + "\n", { flag: "wx", mode: 0o600 })
    if (manifest.split === "holdout") {
      const location = await resolveStoreLocation({ env, forbiddenCheckouts: [join(import.meta.dir, "..")] })
      const exposure = await claimAcceptance({ location, truthDigest: manifest.exposureIdentity, configDigest: hashJson(manifest.config),
        registryDigest: manifest.registryDigest, previouslyObserved: false })
      await writeFile(join(out, "exposure.json"), canonicalJson(exposure) + "\n", { flag: "wx", mode: 0o600 })
    }
    const log = join(out, "runs.jsonl")
    await writeFile(log, "", { flag: "wx", mode: 0o600 })
    const review = deps.review ?? runReview
    for (const slot of manifest.schedule) {
      const entry = manifest.snapshots.find(snapshot => snapshot.caseId === slot.caseId)!
      const fixture = fixtures.find(({ family }) => family.familyId === entry.familyId)!
      const truth = truths.find(({ familyId }) => familyId === entry.familyId)!
      const range = entry.ranges.find(({ arm }) => arm === slot.arm)!, physicalRunId = randomUUID()
      const body: Outcome = { ...slot, physicalRunId, manifestDigest: manifest.digest, targetDiffDigest: range.targetDiffDigest, bundleDigest: slot.arm === "b" ? entry.bundleDigest : null,
        routeDigest: hashJson(manifest.routing), promptDigest: manifest.promptDigest, budgetDigest: manifest.budgetDigest,
        status: "failed", decision: "unknown", rootCauseCorrect: false, dualSource: false, resultDigest: null }
      try {
        const run = await review({ repo: fixture.target, base: range.baseSha, head: range.headSha, out: join(out, "execution", physicalRunId) },
          { runId: physicalRunId, model: () => connection, discovery: manifest.config.discovery, findings: [] })
        const result = run.artifacts.result
        if (run.context.serviceContextDigest !== body.bundleDigest || result.versions.program !== manifest.programDigest ||
          result.versions.discoverPrompt !== prompts.discoverPrompt || result.versions.verifyPrompt !== prompts.verifyPrompt) throw new Error("paired review evidence differs from its frozen input")
        const issues = result.issues
        const correct = issues.filter(({ candidate, verification }) => candidate.changeLocation.path === entry.targetPath &&
          truth.requiredRootPatterns.every(pattern => new RegExp(pattern, "iu").test(candidate.rootCause + " " + candidate.consequence + " " + verification.reason)))
        const dualSource = correct.some(({ candidate, verification }) => candidate.externalCitations?.some(source => source.sourceId === entry.sourceId &&
          verification.externalEvidence?.some(evidence => evidence.sourceId === source.sourceId && evidence.sourceDigest === source.sourceDigest)))
        body.status = result.status
        body.decision = issues.length ? "keep" : result.status !== "complete" || run.discovery?.verifications.some(v => v.decision === "unknown") ? "unknown" : entry.kind === "defect" ? "missed" : "none"
        body.rootCauseCorrect = entry.kind === "defect" && correct.length > 0
        body.dualSource = slot.arm === "b" && entry.kind === "defect" && dualSource
        body.resultDigest = hashJson(result)
      } catch { /* Retain the failed physical run in the frozen denominator. */ }
      await appendFile(log, canonicalJson({ ...body, digest: hashJson(body) }) + "\n")
    }
    const report = await replayPairedReport(input.manifestPath, log)
    await writeFile(join(out, "report.json"), canonicalJson(report) + "\n", { flag: "wx", mode: 0o600 })
    return report
  })
}
