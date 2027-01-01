import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { freezePairedManifest, parsePairedManifest, replayPairedReport, runServiceContextEvaluation, scorePairedRuns, type PairedManifest } from "./eval-service-context"
import { reserveAcceptance } from "./eval-acceptance"
import { resolveStoreLocation } from "./local-store"
import { canonicalJson, hashJson } from "./canonical-json"
import { runReview, type ReviewOptions } from "./review"
import { runtimeFailure } from "./runtime/contracts"
import { emptyUsage } from "./usage"

const env = { REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_ID: "model", REVIEW_MODEL_BASE_URL: "http://localhost/v1", REVIEW_MODEL_API_KEY: "paired-test-key" }
let dir: string, manifestPath: string, manifest: PairedManifest
beforeAll(async () => {
  dir = await mkdtemp(join(await realpath(tmpdir()), "service-paired-"))
  manifestPath = join(dir, "manifest.json")
  manifest = await freezePairedManifest({ split: "holdout", configPath: "evals/configs/external-proxy.json", out: manifestPath }, env)
}, 15_000)
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }) })

const seal = <T extends object>(body: T) => ({ ...body, digest: hashJson(body) })
function row(slot: PairedManifest["schedule"][number]) {
  const entry = manifest.snapshots.find(({ caseId }) => caseId === slot.caseId)!
  const { baseSha, headSha, targetDiffDigest } = entry.ranges.find(({ arm }) => arm === slot.arm)!
  const external = { sourceId: entry.sourceId, sourceDigest: entry.sourceDigest, startLine: 1, endLine: 1, excerpt: "export function reverseCallback() {}" }
  const finding = { candidateId: "C-1", changeLocation: { side: "head", path: entry.targetPath, startLine: 2, endLine: 2, excerpt: "refresh()" },
    externalCitations: slot.arm === "b" ? [external] : [], verifiedExternalEvidence: slot.arm === "b" ? [external] : [],
    rootCause: "The entitlement refresh triggers a billing cycle", consequence: "Requests never complete", verificationReason: "The reverse callback re-enters the service" }
  return { ...slot, schemaVersion: 2, manifestDigest: manifest.digest, targetDiffDigest, bundleDigest: slot.arm === "b" ? entry.bundleDigest : null,
    routeDigest: hashJson(manifest.routing), promptDigest: manifest.promptDigest, budgetDigest: manifest.budgetDigest,
    execution: { physicalRunId: crypto.randomUUID(), snapshot: { baseSha, headSha, mergeBaseSha: baseSha }, executionStatus: "complete",
      failureCode: null, materialComplete: true, unverifiedCandidateCount: 0, resultDigest: hashJson(slot), displayedFindings: slot.arm === "b" ? [finding] : [] } }
}
const cycleDefect = () => manifest.schedule.filter(({ caseId }) => caseId === "service-holdout-cycle:defect").map(row)

test("replay recomputes improvement from epistemic unknowns and misses on settled material", async () => {
  const log = join(dir, "score.jsonl")
  const rows = cycleDefect().map(slot => seal({ ...slot, execution: slot.arm === "a" && slot.repeat === 1 ? {
    ...slot.execution, executionStatus: "partial", unverifiedCandidateCount: 1,
  } : slot.execution }))
  expect(manifest.schedule.slice(0, 4).map(({ arm }) => arm)).toEqual(["a", "b", "b", "a"])
  const score = scorePairedRuns(manifest, rows)
  expect(score).toMatchObject({ scheduled: 48, complete: 3, defectFamiliesPassing: 1, defectFamiliesImproved: 1 })
  expect(score.runs.filter(run => run.status === "missing")).toHaveLength(44)
  expect(score.runs.find(run => run.caseId === rows[0]!.caseId && run.arm === "a" && run.repeat === 1)?.expectedRootOutcome).toBe("epistemic-unknown")
  expect(scorePairedRuns(manifest, rows.filter(slot => slot.arm === "a" || slot.repeat === 1)).defectFamiliesPassing).toBe(0)
  await writeFile(log, rows.map(canonicalJson).join("\n") + "\n")
  expect(await replayPairedReport(manifestPath, log)).toEqual(score)
  await writeFile(log, rows.map(canonicalJson).join("\n"))
  await expect(replayPairedReport(manifestPath, log)).rejects.toThrow("torn record")
})

test("root scoring distinguishes an unrelated keep and requires one finding with both decisive citations", () => {
  const rows = cycleDefect(), b = rows.find(slot => slot.arm === "b")!, a = rows.find(slot => slot.arm === "a")!
  const finding = b.execution.displayedFindings[0]!
  a.execution.displayedFindings = [{ ...finding, rootCause: "A malformed payload hits a type error", externalCitations: [], verifiedExternalEvidence: [] }]
  const score = scorePairedRuns(manifest, rows.map(seal))
  expect(score.runs.find(slot => slot.caseId === a.caseId && slot.arm === "a" && slot.repeat === a.repeat)).toMatchObject({ expectedRootOutcome: "unrelated-keep", rootCauseCorrect: false })
  expect(score.defectFamiliesPassing).toBe(1)
  expect(score.defectFamiliesImproved).toBe(0)
  const sibling = { ...finding.externalCitations[0]!, startLine: 2, endLine: 2 }
  for (const displayedFindings of [
    [{ ...finding, changeLocation: { ...finding.changeLocation, startLine: 1, endLine: 1 } }],
    [{ ...finding, externalCitations: [sibling] }],
    [{ ...finding, verifiedExternalEvidence: [sibling] }],
    [{ ...finding, externalCitations: [{ ...sibling, startLine: 1, sourceDigest: hashJson("other source") }] }],
    [{ ...finding, rootCause: "The entitlement refresh creates no cycle" }],
    [{ ...finding, externalCitations: [] }, { ...finding, candidateId: "C-2", verifiedExternalEvidence: [] }],
  ]) {
    b.execution.displayedFindings = displayedFindings
    expect(scorePairedRuns(manifest, rows.map(seal)).defectFamiliesPassing).toBe(0)
  }
  const provider = manifest.schedule.filter(({ caseId }) => caseId === "service-holdout-provider:defect").map(row)
  for (const slot of provider) for (const card of slot.execution.displayedFindings) card.rootCause = "The page size does not exceed the limit of 50"
  expect(scorePairedRuns(manifest, provider.map(seal)).defectFamiliesPassing).toBe(0)
})

test("clean metrics sum each displayed finding and require all scheduled runs to complete", () => {
  const rows = manifest.schedule.filter(({ caseId }) => !caseId.endsWith(":defect")).map(row)
  for (const slot of rows) if (slot.arm === "b") slot.execution.displayedFindings = []
  const first = rows.find(slot => slot.arm === "a")!
  const anchor = { side: "head", path: "src/clean.js", startLine: 2, endLine: 2, excerpt: "clean()" }
  first.execution.displayedFindings = ["C-1", "C-2"].map(candidateId => ({ candidateId, changeLocation: anchor,
    externalCitations: [], verifiedExternalEvidence: [], rootCause: "Claim", consequence: "Effect", verificationReason: "Verified" }))
  expect(scorePairedRuns(manifest, rows.map(seal)).falseKeeps).toEqual({
    a: { falseKeepRuns: 1, falseKeepFindings: 2, completedCleanRuns: 16, scheduledCleanRuns: 16, cleanTargetVerified: false },
    b: { falseKeepRuns: 0, falseKeepFindings: 0, completedCleanRuns: 16, scheduledCleanRuns: 16, cleanTargetVerified: true },
  })
  expect(scorePairedRuns(manifest, []).falseKeeps.a).toEqual({ falseKeepRuns: 0, falseKeepFindings: 0, completedCleanRuns: 0, scheduledCleanRuns: 16, cleanTargetVerified: false })
})

test("paired replay rejects row tampering, contradictory projections, and foreign provenance", () => {
  const [a, b] = cycleDefect().sort((x, y) => x.arm < y.arm ? -1 : 1)
  const body = a!
  const sealed = seal(body)
  expect(() => scorePairedRuns(manifest, [{ ...sealed, budgetDigest: hashJson("different budget") }])).toThrow("commitment")
  expect(() => scorePairedRuns(manifest, [sealed, sealed])).toThrow("frozen run slot")
  expect(() => scorePairedRuns(manifest, [seal({ ...body, dualSource: true })])).toThrow("dualSource")
  expect(() => scorePairedRuns(manifest, [seal({ ...body, execution: { ...body.execution, resultDigest: null } })])).toThrow("contradictory")
  expect(() => scorePairedRuns(manifest, [seal({ ...body, execution: { ...body.execution, snapshot: { ...body.execution.snapshot, headSha: "e".repeat(40) } } })])).toThrow("contradictory")
  const bFinding = cycleDefect().find(slot => slot.arm === "b")!.execution.displayedFindings[0]!
  expect(() => scorePairedRuns(manifest, [seal({ ...b!, execution: { ...b!.execution, displayedFindings: [bFinding] } })])).toThrow("contradictory")
  expect(() => scorePairedRuns(manifest, [seal({ ...body, promptDigest: hashJson("another prompt") })])).toThrow("frozen run slot")
})

test("scoring edits preserve holdout lineage and change only their committed truth identity", () => {
  const { digest: _, ...body } = manifest
  const truths = body.truths.map(truth => ({ ...truth, sentinel: truth.sentinel + "_TEST", requiredRootPatterns: ["test", "pattern"] }))
  const updated = parsePairedManifest(seal({ ...body, truths, truthDigest: hashJson(truths) }))
  expect(updated.holdoutLineage).toBe(manifest.holdoutLineage)
  expect(updated.oracleDigest).toBe(manifest.oracleDigest)
  expect(updated.truthDigest).not.toBe(manifest.truthDigest)
  expect(() => parsePairedManifest(seal({ ...body, holdoutLineage: hashJson(truths) }))).toThrow("manifest commitment")
})

const reviewWith = (input: Parameters<typeof runReview>[0], options: ReviewOptions, mode: "auth" | "empty" | "quota") => runReview(input, {
  ...options,
  runWorker: async worker => mode === "empty" ? { status: "complete", phaseDeadlines: worker.phaseDeadlines!,
    sessions: [{ name: "discover", status: "complete", text: '{"candidates":[]}', usage: emptyUsage() }],
    usage: emptyUsage(), readBudget: { consumedBytes: 0, exhausted: false, truncated: false, records: [] }, cleanup: { hostClosed: true, forced: false },
    requests: { capped: false, records: [] }, submissions: [], checkpointSequence: 1,
  } : { ...runtimeFailure("scripted terminal provider failure", "failed", false, "model-auth"), phaseDeadlines: worker.phaseDeadlines!,
    requests: { capped: false, records: [{ sequence: 1, sessionId: "discover", phase: "discovery", kind: "primary", attempt: 1,
      startedAt: "2026-12-31T00:00:00Z", finishedAt: "2026-12-31T00:00:00Z", status: mode === "quota" ? 429 : 401, outcome: "response", failureClass: mode }] },
  },
})

test("provenance drift aborts the paired runner before the next slot", async () => {
  let calls = 0
  const out = join(dir, "drift"), REVIEW_HISTORY_DIRECTORY = join(dir, "drift-store")
  await expect(runServiceContextEvaluation({ manifestPath, out }, { env: { ...env, REVIEW_HISTORY_DIRECTORY }, review: async (input, options) => {
    calls++
    const run = await reviewWith(input, options ?? {}, "auth")
    run.artifacts.result.versions.program = hashJson("foreign program")
    return run
  } })).rejects.toThrow("differs from its frozen input")
  expect(calls).toBe(1)
  expect(await readFile(join(out, "runs.jsonl"), "utf8")).toBe("")
}, 15_000)

test.each(["auth", "quota"] as const)("first-slot %s halts all 47 remaining slots and leaves holdout exposure unburned", async mode => {
  let calls = 0
  const out = join(dir, mode), REVIEW_HISTORY_DIRECTORY = join(dir, mode + "-store")
  const report = await runServiceContextEvaluation({ manifestPath, out }, { env: { ...env, REVIEW_HISTORY_DIRECTORY }, review: (input, options) => {
    calls++
    return reviewWith(input, options ?? {}, mode)
  } })
  expect(calls).toBe(1)
  expect(report).toMatchObject({ scheduled: 48, complete: 0 })
  expect(report.runs[0]).toMatchObject({ status: "failed", failureCode: "model-auth", expectedRootOutcome: "unsettled" })
  expect(report.runs.slice(1)).toHaveLength(47)
  expect(report.runs.slice(1).every(run => "failureCode" in run && run.status === "failed" && run.failureCode === "halted-after-model-auth" && run.expectedRootOutcome === "unsettled")).toBe(true)
  expect(await Bun.file(join(out, "exposure.json")).json()).toEqual({ acceptance: "zero-response-unburned", exposureReceipt: null })
  expect(await Bun.file(join(REVIEW_HISTORY_DIRECTORY, "acceptance-reservations", manifest.holdoutLineage, "reservation.json")).exists()).toBe(false)
}, 15_000)

test("the first settled response claims holdout exposure once and an existing reservation is retained", async () => {
  const REVIEW_HISTORY_DIRECTORY = join(dir, "response-store"), testEnv = { ...env, REVIEW_HISTORY_DIRECTORY }
  const out = join(dir, "response")
  let calls = 0
  const report = await runServiceContextEvaluation({ manifestPath, out }, { env: testEnv,
    review: (input, options) => reviewWith(input, options ?? {}, ++calls === 1 ? "empty" : "auth"),
  })
  expect(calls).toBe(2)
  expect(report.complete).toBe(1)
  const receiptPath = join(REVIEW_HISTORY_DIRECTORY, "acceptance-reservations", manifest.holdoutLineage, "reservation.json")
  const receipt = await readFile(receiptPath, "utf8")
  expect(await Bun.file(join(out, "exposure.json")).json()).toEqual({ acceptance: "first-observation", exposureReceipt: hashJson(JSON.parse(receipt)) })
  const repeat = join(dir, "response-repeat")
  await runServiceContextEvaluation({ manifestPath, out: repeat }, { env: testEnv, review: (input, options) => reviewWith(input, options ?? {}, "auth") })
  expect(await Bun.file(join(repeat, "exposure.json")).json()).toEqual({ acceptance: "previously-observed", exposureReceipt: null })
  expect(await readFile(receiptPath, "utf8")).toBe(receipt)
}, 20_000)

test("a reservation from the original holdout still blocks a fresh first-observation claim", async () => {
  const REVIEW_HISTORY_DIRECTORY = join(dir, "original-store"), testEnv = { ...env, REVIEW_HISTORY_DIRECTORY }
  const location = await resolveStoreLocation({ env: testEnv, forbiddenCheckouts: [] })
  const truthDigest = "60c178e371a330afc8e0d45176c9d06c4a875a3eedeb9f35a9809dc5a393981c"
  await reserveAcceptance({ location, truthDigest, configDigest: hashJson(manifest.config), registryDigest: manifest.registryDigest, slots: 1, previouslyObserved: false })
  const out = join(dir, "original-reservation")
  await runServiceContextEvaluation({ manifestPath, out }, { env: testEnv, review: (input, options) => reviewWith(input, options ?? {}, "auth") })
  expect(await Bun.file(join(out, "exposure.json")).json()).toEqual({ acceptance: "previously-observed", exposureReceipt: null })
  expect(await Bun.file(join(REVIEW_HISTORY_DIRECTORY, "acceptance-reservations", manifest.holdoutLineage, "reservation.json")).exists()).toBe(false)
}, 15_000)
