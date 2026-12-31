import { expect, test } from "bun:test"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { freezePairedManifest, replayPairedReport, scorePairedRuns } from "./eval-service-context"
import { canonicalJson, hashJson } from "./canonical-json"

const env = { REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_ID: "model", REVIEW_MODEL_BASE_URL: "http://localhost/v1", REVIEW_MODEL_API_KEY: "scripted-paired" }

test("a frozen holdout retains missing pairs and reproduces its descriptive score from the log", async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "service-paired-"))
  try {
    const manifestPath = join(dir, "manifest.json"), log = join(dir, "runs.jsonl")
    const manifest = await freezePairedManifest({ split: "holdout", configPath: "evals/configs/external-proxy.json", out: manifestPath }, env)
    const first = manifest.snapshots[0]!
    expect(manifest.schedule.slice(0, 4).map(({ arm }) => arm)).toEqual(["a", "b", "b", "a"])
    const rows = manifest.schedule.filter(({ caseId }) => caseId === first.caseId).map(slot => {
      const body = { ...slot, physicalRunId: crypto.randomUUID(), manifestDigest: manifest.digest, targetDiffDigest: first.ranges[0]!.targetDiffDigest,
        bundleDigest: slot.arm === "b" ? first.bundleDigest : null, routeDigest: hashJson(manifest.routing), promptDigest: manifest.promptDigest,
        budgetDigest: manifest.budgetDigest, status: "complete", decision: slot.arm === "b" ? "keep" : "missed", rootCauseCorrect: slot.arm === "b", dualSource: slot.arm === "b", resultDigest: hashJson(slot) }
      return { ...body, digest: hashJson(body) }
    })
    const score = scorePairedRuns(manifest, rows)
    expect(score).toMatchObject({ scheduled: 48, complete: 4, defectFamiliesPassing: 1, defectFamiliesImproved: 1, falseKeeps: { a: { count: 0, scheduled: 16 }, b: { count: 0, scheduled: 16 } } })
    expect(score.runs.filter(run => run.status === "missing")).toHaveLength(44)
    expect(scorePairedRuns(manifest, rows.filter((_, index) => index !== 2)).defectFamiliesPassing).toBe(0)
    expect(() => scorePairedRuns(manifest, [...rows, rows[0]])).toThrow()
    await writeFile(log, rows.map(canonicalJson).join("\n") + "\n")
    expect(await replayPairedReport(manifestPath, log)).toEqual(score)
  } finally { await rm(dir, { recursive: true, force: true }) }
}, 15_000)
