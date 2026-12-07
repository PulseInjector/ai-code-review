import { expect, test } from "bun:test"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { adjudicateEvaluation, compareEvaluations, reportEvaluation, runEvaluation } from "./eval"
import { openJournal, readHistory, resolveStoreLocation } from "./local-store"
import { vector } from "./eval-metrics.test"
import { z } from "zod"
import { resultToolResponse } from "./runtime/test-provider"
import { readEvaluation } from "./eval"
import { runReview } from "./review"
import { emptyReadBudget } from "./runtime/contracts"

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

test("a paired execution failure is one physical observation and never retries in the other arm", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "eval-paired-failure-"))
  try {
    const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "store"), REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:1/v1", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "{{SECRET_pbcgkz3w}}" }
    let calls = 0
    const result = await runEvaluation({ suite: "dev", configPath: "evals/configs/control-a-paired.json", out: join(scratch, "batch"), selection: { kind: "case", id: "dev-null:defect" } }, { env, review: async () => { calls++; throw new Error("failed before snapshot") } })
    const location = await resolveStoreLocation({ env, forbiddenCheckouts: [] }), data = await readEvaluation(result.batchId, location)
    expect(calls).toBe(3); expect(result.failed).toBe(6)
    expect(new Set(data.observations.map(({ physicalRunId }) => physicalRunId)).size).toBe(3)
    expect(data.observations.every(({ candidates }) => candidates.length === 0)).toBe(true)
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

test("paired Control A shares candidate digests and physical cost without leaking labels over HTTP", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "eval-control-a-"))
  const requests: string[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const raw = await request.text(); requests.push(raw)
    const parsed = z.object({ tool_choice: z.unknown().optional(), tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional() }).parse(JSON.parse(raw))
    if (parsed.tool_choice === "none") return new Response('data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } })
    const verify = parsed.tools?.some(({ function: tool }) => tool.name === "review_submit_verification")
    return resultToolResponse(verify ? "review_submit_verification" : "review_submit_discovery", verify ? '{"verifications":[]}' : '{"candidates":[]}')
  } })
  try {
    const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "store"), REVIEW_MODEL_PROVIDER_ID: "loopback", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "{{SECRET_pbcgkz3w}}" }
    const summary = await runEvaluation({ suite: "dev", configPath: "evals/configs/control-a-paired.json", out: join(scratch, "batch"), selection: { kind: "case", id: "dev-null:defect" } }, { env })
    expect(summary.failed).toBe(0); expect(summary.scheduled).toBe(6)
    const location = await resolveStoreLocation({ env, forbiddenCheckouts: [] })
    const batch = await readEvaluation(summary.batchId, location)
    expect(new Set(batch.observations.map(({ physicalRunId }) => physicalRunId)).size).toBe(3)
    for (let repeat = 1; repeat <= 3; repeat++) {
      const ids = batch.batch.schedule.filter((slot) => slot.repeat === repeat).map(({ observationId }) => observationId)
      const pair = batch.observations.filter((value) => ids.includes(value.observationId))
      expect(pair[0]?.candidateDigest).toBe(pair[1]?.candidateDigest)
      expect(pair[0]?.physicalRunId).toBe(pair[1]?.physicalRunId)
    }
    expect(requests.length).toBeGreaterThan(0)
    for (const raw of requests) for (const sentinel of ["S4_TRUTH_CONTROLLER_ONLY_", "JAVA_EVAL_ORACLE_OK", "EvalAssertions", "agent-maintainer", "knownInFrozenTruth"]) expect(raw).not.toContain(sentinel)
    await rm(join(scratch, "batch"), { recursive: true })
    await expect(reportEvaluation({ batchId: summary.batchId, location, out: join(scratch, "report") })).resolves.toHaveProperty("inputsDigest")
    const full = await runEvaluation({ suite: "dev", configPath: "evals/configs/control-a-full-flow.json", out: join(scratch, "full"), selection: { kind: "case", id: "dev-null:defect" } }, { env })
    expect(full.failed).toBe(0)
    const fullData = await readEvaluation(full.batchId, location)
    expect(new Set(fullData.observations.map(({ physicalRunId }) => physicalRunId)).size).toBe(6)
    for (const slot of fullData.batch.schedule) {
      const observation = fullData.observations.find(({ observationId }) => observationId === slot.observationId)!
      expect(observation.stages.map(({ stage }) => stage)).toEqual(slot.arm === "full-a" ? ["discover"] : ["discover", "verify"])
    }
  } finally { await server.stop(true); await rm(scratch, { recursive: true, force: true }) }
}, 60_000)

test("paired Arm A displays validated candidates without constructing keep decisions", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "eval-pair-candidate-"))
  try {
    const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "store"), REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:1/v1", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "{{SECRET_pbcgkz3w}}" }
    let runs = 0
    const summary = await runEvaluation({ suite: "dev", configPath: "evals/configs/control-a-paired.json", out: join(scratch, "batch"), selection: { kind: "case", id: "dev-null:defect" } }, { env, review: (input, options) => runReview(input, { ...options, runWorker: async (worker) => {
      runs++
      const path = "src/example/OrderService.java", lines = (await readFile(join(worker.materialDirectory, "head", path), "utf8")).trimEnd().split("\n")
      const line = lines.findIndex((value) => value.includes("return null;")) + 1
      const ref = { side: "head", path, startLine: line, endLine: line, excerpt: lines[line - 1]! }
      const candidate = { id: "C-1", changeLocation: ref, trigger: "missing customer", consequence: "NPE", rootCause: "null returned to caller", citations: [ref] }
      return { status: "complete", sessions: [{ name: "discover", status: "complete", text: JSON.stringify({ candidates: [candidate] }), usage: { kind: "known", inputTokens: 10, outputTokens: 5 }, durationMs: 10 }, { name: "verify", status: "complete", text: JSON.stringify({ verifications: [{ candidateId: "C-1", decision: "reject", reason: "scripted rejection", evidence: [ref] }] }), usage: { kind: "known", inputTokens: 20, outputTokens: 5 }, durationMs: 10 }], usage: { kind: "known", inputTokens: 30, outputTokens: 10 }, readBudget: emptyReadBudget(), cleanup: { hostClosed: true, forced: false }, checkpointSequence: 1, submission: { kind: "not-submitted" }, requests: { records: [], capped: false }, phaseDeadlines: worker.phaseDeadlines! }
    } }) })
    expect(runs).toBe(3); expect(summary.failed).toBe(0)
    const location = await resolveStoreLocation({ env, forbiddenCheckouts: [] }), data = await readEvaluation(summary.batchId, location)
    for (const slot of data.batch.schedule) {
      const observation = data.observations.find(({ observationId }) => observationId === slot.observationId)!
      expect(observation.displayedIds).toEqual(slot.arm === "paired-a" ? ["C-1"] : [])
      expect(observation.verifications.map(({ decision }) => decision)).toEqual(slot.arm === "paired-a" ? [] : ["reject"])
    }
    const report = JSON.parse(await readFile(join(scratch, "batch", "metrics.json"), "utf8"))
    expect(report.tokens.settledInput).toBe(90)
    expect(report.byArm["paired-a"].tokens.settledInput).toBe(30)
    expect(report.byArm["paired-b"].tokens.settledInput).toBe(90)
  } finally { await rm(scratch, { recursive: true, force: true }) }
})
