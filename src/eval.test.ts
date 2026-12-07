import { expect, test } from "bun:test"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { adjudicateEvaluation, compareEvaluations, reportEvaluation, runEvaluation } from "./eval"
import { openJournal, readHistory, resolveStoreLocation } from "./local-store"
import { vector } from "./eval-metrics.test"
import { z } from "zod"

test("frozen failed slots survive scratch deletion and reports recompute identical digests", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "eval-durable-"))
  try {
    const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "store"), REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:1/v1", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "synthetic-eval-secret" }
    const out = join(scratch, "batch")
    const batch = await runEvaluation({ suite: "dev", configPath: "evals/configs/baseline.json", out, selection: { kind: "case", id: "dev-null:defect" } }, { env, review: async () => { throw new Error("deliberate execution failure") } })
    expect(batch.failed).toBe(3); expect(batch.exitCode).toBe(1)
    const before = JSON.parse(await readFile(join(out, "metrics.json"), "utf8"))
    await rm(out, { recursive: true })
    const location = await resolveStoreLocation({ env, forbiddenCheckouts: [] })
    const report = await reportEvaluation({ batchId: batch.batchId, out: join(scratch, "report"), location })
    expect(report.inputsDigest).toBe(before.inputsDigest)
    const restored = JSON.parse(await readFile(report.metricsPath, "utf8"))
    expect(restored.recall.denominator).toBe(3); expect(restored.recall.numerator).toBe(0)
    const compared = await compareEvaluations({ baseline: batch.batchId, candidate: batch.batchId, out: join(scratch, "comparison"), location })
    expect(compared.decision).toBe("inconclusive")
  } finally { await rm(scratch, { recursive: true, force: true }) }
}, 30_000)

test("durable adjudications are idempotent and reject wrong observation references", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "eval-judgement-"))
  try {
    const location = await resolveStoreLocation({ env: { REVIEW_HISTORY_DIRECTORY: join(scratch, "store") }, forbiddenCheckouts: [] })
    const { batch, observation, judge } = vector(), item = observation(0)
    const journal = await openJournal({ location, scope: { kind: "eval", batchId: batch.batchId }, secrets: [], deadlineEpochMs: Date.now() + 30_000 })
    await journal.append({ kind: "batch-started", batch: z.json().parse(batch) }); await journal.append({ kind: "observation-finished", observation: z.json().parse(item) }); await journal.close()
    const judgement = judge(item)
    expect((await adjudicateEvaluation({ batchId: batch.batchId, decisions: [judgement], location })).accepted).toBe(1)
    expect((await adjudicateEvaluation({ batchId: batch.batchId, decisions: [judgement], location })).duplicate).toBe(1)
    await expect(adjudicateEvaluation({ batchId: batch.batchId, decisions: [{ ...judgement, reason: "different" }], location })).rejects.toThrow("conflicting judgement")
    await expect(adjudicateEvaluation({ batchId: batch.batchId, decisions: [{ ...judgement, judgementId: crypto.randomUUID(), candidateId: "missing" }], location })).rejects.toThrow("unknown observation")
  } finally { await rm(scratch, { recursive: true, force: true }) }
})

test("acceptance is stamped durably before model configuration fails", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "eval-acceptance-"))
  try {
    const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "store") }
    await expect(runEvaluation({ suite: "acceptance", configPath: "evals/configs/baseline.json", out: join(scratch, "batch"), selection: { kind: "family", id: "acc-null" } }, { env })).rejects.toThrow()
    const location = await resolveStoreLocation({ env, forbiddenCheckouts: [] })
    const history = await readHistory({ location, query: { kind: "acceptance" } })
    expect(history.records).toHaveLength(1)
    expect(history.records[0]?.kind).toBe("acceptance-observed")
  } finally { await rm(scratch, { recursive: true, force: true }) }
})
