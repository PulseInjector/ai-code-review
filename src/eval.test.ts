import { knownUsage } from "./fixtures/usage"
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { adjudicateEvaluation, compareEvaluations, executeEvalCommand, pendingEvaluation, preflightEvaluation, reportEvaluation, runEvaluation } from "./eval"
import { openJournal, readHistory, resolveStoreLocation } from "./local-store"
import { vector } from "./fixtures/eval"
import { z } from "zod"
import { resultToolResponse } from "./runtime/test-provider"
import { readEvaluation } from "./eval"
import { runReview } from "./review"
import { hashJson } from "./canonical-json"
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
    expect(restored.endToEnd.rootLosses.length).toBe(3); expect(restored.endToEnd.capture.value).toEqual({numerator:"0",denominator:"1"})
    const compared = await compareEvaluations({ baseline: batch.batchId, candidate: batch.batchId, out: join(scratch, "comparison"), location })
    const frozen = await readEvaluation(batch.batchId, location)
    expect(compared.verdict).toBe(frozen.batch.provenance.dirtyWorktree ? "not-comparable" : "reproducibility-check")
    expect(compared.changedFactors).toEqual([])
    expect(await readFile(join(compared.out, "summary.md"), "utf8")).toContain("Changed factors: none.")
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
    if(parsed.tools?.some(({function:tool})=>tool.name==="review_submit_rechecks"))return resultToolResponse("review_submit_rechecks", '{"results":[]}')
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
      expect(pair[0]?.candidateDigest).toBe(hashJson([]))
      expect(pair[0]?.physicalUsage).toEqual(pair[1]?.physicalUsage)
      expect(pair.every(o=>o.sessionWorkMs>=0)).toBe(true)
      expect(pair.every(o=>o.usage.kind==="known")).toBe(true)
      for (const observation of pair) {
        expect(observation.status).toBe("complete")
        if(batch.batch.schedule.find(s=>s.observationId===observation.observationId)?.arm!=="paired-a")expect(observation.usage).toEqual(observation.physicalUsage)
        expect(observation.stages.filter(({stage})=>!stage.startsWith("recheck")).map(({ stage }) => stage)).toEqual(["discover"])
        expect(z.object({sessions:z.array(z.object({name:z.string(),status:z.string()}))}).parse(observation.evidence).sessions.some(s=>s.name==="discover"&&s.status==="complete")).toBe(true)
        expect(observation.sessionWorkMs).toBe(observation.stages.reduce((sum,s)=>sum+s.ms,0))
      }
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
      expect(observation.status).toBe("complete")
      expect(observation.stages.filter(({stage})=>!stage.startsWith("recheck")).map(({ stage }) => stage)).toEqual(["discover"])
      expect(observation.usage).toEqual(observation.physicalUsage)
    }
    const standard = await runEvaluation({ suite: "dev", configPath: "evals/configs/baseline.json", out: join(scratch, "standard"), selection: { kind: "case", id: "dev-null:defect" } }, { env })
    expect(standard.failed).toBe(0)
    const standardData = await readEvaluation(standard.batchId, location)
    expect(standardData.observations).toHaveLength(3)
    for (const observation of standardData.observations) {
      expect(observation.status).toBe("complete")
      expect(observation.candidateDigest).toBe(hashJson([]))
      expect(observation.stages.filter(({stage})=>!stage.startsWith("recheck")).map(({ stage }) => stage)).toEqual(["discover"])
      expect(observation.usage).toEqual(observation.physicalUsage)
    }
    expect(requests.every((raw) => !raw.includes('"name":"review_submit_verification"'))).toBe(true)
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
      return { status: "complete", sessions: [{ name: "discover", status: "complete", text: JSON.stringify({ candidates: [candidate] }), usage: knownUsage(10, 5), durationMs: 10 }, { name: "verify", status: "complete", text: JSON.stringify({ verifications: [{ candidateId: "C-1", decision: "reject", reason: "scripted rejection", evidence: [ref] }] }), usage: knownUsage(20, 5), durationMs: 10 }], usage: knownUsage(30, 10), readBudget: emptyReadBudget(), cleanup: { hostClosed: true, forced: false }, checkpointSequence: 1, submissions: [], requests: { records: [], capped: false }, phaseDeadlines: worker.phaseDeadlines! }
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

for (const shape of ["reversed-chain", "diamond"] as const) {
  test(`${shape}: every durable append prefix is readable and the exact input retries idempotently`, async () => {
    const nodes = shape === "diamond" ? 4 : 2
    for (let k = 1; k < nodes; k++) {
      const scratch = await mkdtemp(join(await realpath(tmpdir()), "eval-dag-prefix-"))
      try {
        const location = await resolveStoreLocation({ env: { REVIEW_HISTORY_DIRECTORY: join(scratch, "store") }, forbiddenCheckouts: [] })
        const { batch, observation, judge } = vector(), item = observation(0)
        const journal = await openJournal({ location, scope: { kind: "eval", batchId: batch.batchId }, secrets: [], deadlineEpochMs: Date.now() + 30_000 })
        await journal.append({ kind: "batch-started", batch: z.json().parse(batch) })
        await journal.append({ kind: "observation-finished", observation: z.json().parse(item) })
        await journal.close()
        const parent = judge(item), left = judge(item, { predecessors: [parent.judgementId] }), right = judge(item, { predecessors: [parent.judgementId] })
        const merge = judge(item, { predecessors: [left.judgementId, right.judgementId] })
        const decisions = shape === "diamond" ? [merge, right, left, parent] : [left, parent]
        let persisted = 0
        await expect(adjudicateEvaluation({ batchId: batch.batchId, decisions, location }, { openJournal: async (input) => {
          const actual = await openJournal(input)
          return { close: () => actual.close(), append: async (event) => {
            const result = await actual.append(event)
            if (++persisted === k) throw new Error("injected write failure after durable append")
            return result
          } }
        } })).rejects.toThrow("injected write failure")
        const partial = await readEvaluation(batch.batchId, location)
        expect(partial.judgements).toHaveLength(k)
        const ids = new Set(partial.judgements.map(({ judgementId }) => judgementId))
        expect(partial.judgements.every(({ predecessors }) => predecessors.every((id) => ids.has(id)))).toBe(true)
        const retried = await adjudicateEvaluation({ batchId: batch.batchId, decisions, location })
        expect(retried.accepted).toBe(nodes - k)
        expect(retried.duplicate).toBe(k)
        expect((await readEvaluation(batch.batchId, location)).judgements).toHaveLength(nodes)
        expect((await adjudicateEvaluation({ batchId: batch.batchId, decisions, location })).accepted).toBe(0)
      } finally { await rm(scratch, { recursive: true, force: true }) }
    }
  })
}

test("historical frame versions fail closed without changing frozen records", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "eval-frozen-wire-"))
  try {
    const snapshot = z.object({ reviewFrames: z.array(z.json()), evalFrames: z.array(z.json()), inputsDigest: z.string() }).parse(JSON.parse(await readFile(new URL("./testdata/history-wire.json", import.meta.url), "utf8")))
    const location = await resolveStoreLocation({ env: { REVIEW_HISTORY_DIRECTORY: join(scratch, "store") }, forbiddenCheckouts: [] })
    const batchId = "10000000-0000-4000-8000-000000000001"
    const name = "20261207T000000Z-1-10000000-0000-4000-8000-000000000003.jsonl"
    for (const [directory, frames] of [[join(location.root, "journals", "review"), snapshot.reviewFrames], [join(location.root, "journals", "eval", batchId), snapshot.evalFrames]] as const) {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await writeFile(join(directory, name), frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n", { mode: 0o600 })
    }
    const reviews = await readHistory({ location, query: { kind: "runs" } })
    expect(reviews.issues.map(({ code }) => code)).toEqual(["unsupported-version"])
    expect(reviews.records).toEqual([])
    const stored = await readHistory({ location, query: { kind: "batch", batchId } })
    expect(stored.issues.map(({ code }) => code)).toEqual(["unsupported-version"])
    expect(stored.records).toEqual([])
    await expect(readEvaluation(batchId, location)).rejects.toThrow()
    await expect(reportEvaluation({ batchId, location, out: join(scratch, "report") })).rejects.toThrow()
    expect(snapshot.inputsDigest).toBe("1acf20123095be1ef7b2cc9c65e387208998df1663aa6a6d13b497f81cc75102")
  } finally { await rm(scratch, { recursive: true, force: true }) }
})

test("acceptance preflight is read-only, needs no labels, and writes zero acceptance markers", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "eval-preflight-"))
  try {
    const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "store"), REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:1/v1", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "preflight-private-sentinel" }
    const result = await executeEvalCommand(["preflight", "--suite", "acceptance", "--config", "evals/configs/baseline.json", "--out", join(scratch, "batch"), "--family", "acc-null"], env)
    expect(result).toMatchObject({ status: "ready", caseIds: ["acc-null:defect", "acc-null:normal", "acc-null:fix"], priceCoverage: { kind: "unavailable", reason: "missing-price" } })
    expect(JSON.stringify(result)).not.toContain(env.REVIEW_MODEL_API_KEY)
    const location = await resolveStoreLocation({ env, forbiddenCheckouts: [] })
    expect((await readHistory({ location, query: { kind: "acceptance" } })).records).toHaveLength(0)
    expect(await readdir(scratch)).toEqual([])
  } finally { await rm(scratch, { recursive: true, force: true }) }
})

test("preflight rejects unsafe outputs, config/catalog mismatches and invalid model settings without writes", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "eval-preflight-invalid-"))
  try {
    const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "store"), REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:1/v1", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "preflight-private-sentinel" }
    const input = { suite: "dev", configPath: "evals/configs/baseline.json", out: join(scratch, "batch") } satisfies Parameters<typeof preflightEvaluation>[0]
    for (const out of [scratch, join(scratch, "absent", "out"), join(import.meta.dir, "preflight-forbidden")]) await expect(preflightEvaluation({ ...input, out }, env)).rejects.toThrow()
    await expect(preflightEvaluation({ ...input, selection: { kind: "case", id: "acc-null:defect" } }, env)).rejects.toThrow("matched no cases")
    await expect(preflightEvaluation({ ...input, configPath: "package.json" }, env)).rejects.toThrow()
    await expect(preflightEvaluation(input, { ...env, REVIEW_MODEL_API_KEY: "" })).rejects.toThrow("model environment configuration is invalid")
    await expect(executeEvalCommand(["preflight", "--suite", "dev", "--config", input.configPath, "--out", input.out, "--case", "dev-null:defect", "--family", "dev-null"], env)).rejects.toThrow("select a family or a case")
    const result = await preflightEvaluation({ ...input, selection: { kind: "case", id: "dev-null:fix" } }, env)
    expect(result.caseIds).toEqual(["dev-null:fix"])
    expect(await readdir(scratch)).toEqual([])
  } finally { await rm(scratch, { recursive: true, force: true }) }
})

test("pending lists exact digests and sorted DAG tips, and excludes explicit undecidable adjudications", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "eval-pending-"))
  try {
    const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "store") }
    const location = await resolveStoreLocation({ env, forbiddenCheckouts: [] })
    const { batch, observation, judge } = vector(), items = [observation(0), observation(1, { displayedIds: [] }), observation(2)]
    const a = judge(items[1]!), b = judge(items[1]!, { decision: "fp", rootId: null, knownInFrozenTruth: false })
    const journal = await openJournal({ location, scope: { kind: "eval", batchId: batch.batchId }, secrets: [], deadlineEpochMs: Date.now() + 30_000 })
    await journal.append({ kind: "batch-started", batch: z.json().parse(batch) })
    for (const item of items) await journal.append({ kind: "observation-finished", observation: z.json().parse(item) })
    for (const judgement of [a, b, judge(items[2]!, { decision: "undecidable", rootId: null, knownInFrozenTruth: false })]) await journal.append({ kind: "judgement", judgement: z.json().parse(judgement) })
    await journal.close()
    const before = await readHistory({ location, query: { kind: "batch", batchId: batch.batchId } })
    const pending = await pendingEvaluation({ batchId: batch.batchId, location })
    expect(pending.claims).toEqual([
      { batchId: batch.batchId, observationId: items[0]!.observationId, observationDigest: items[0]!.digest, candidateId: "C-1", caseId: "defect", repeat: 1, arm: "standard", displayed: true, status: "unadjudicated", currentTips: [], candidate: items[0]!.candidates[0]! },
      { batchId: batch.batchId, observationId: items[1]!.observationId, observationDigest: items[1]!.digest, candidateId: "C-1", caseId: "defect", repeat: 2, arm: "standard", displayed: false, status: "conflicting", currentTips: [a.judgementId, b.judgementId].sort(), candidate: items[1]!.candidates[0]! },
    ])
    expect(await executeEvalCommand(["pending", "--batch", batch.batchId], env)).toMatchObject({ ...pending, exitCode: 0 })
    const after = await readHistory({ location, query: { kind: "batch", batchId: batch.batchId } })
    expect(after.digest).toBe(before.digest)
    expect(after.scannedShards).toBe(before.scannedShards)
  } finally { await rm(scratch, { recursive: true, force: true }) }
})

test("B-arm duplicate dispositions and bounded scrubbed diagnostics survive scratch deletion", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "eval-b-diagnostics-"))
  try {
    const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "store"), REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:1/v1", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "diagnostic-private-sentinel" }
    const summary = await runEvaluation({ suite: "dev", configPath: "evals/configs/control-a-paired.json", out: join(scratch, "batch"), selection: { kind: "case", id: "dev-null:defect" } }, { env, review: (input, options) => runReview(input, { ...options, runWorker: async (worker) => {
      const path = "src/example/OrderService.java", lines = (await readFile(join(worker.materialDirectory, "head", path), "utf8")).trimEnd().split("\n")
      const line = lines.findIndex((value) => value.includes("return null;")) + 1
      const ref = { side: "head", path, startLine: line, endLine: line, excerpt: lines[line - 1]! }
      const candidates = ["C-1", "C-2"].map((id) => ({ id, changeLocation: ref, trigger: "missing customer", consequence: "NPE", rootCause: "null returned to caller", citations: [ref] }))
      return { status: "complete", sessions: [{ name: "discover", status: "complete", text: JSON.stringify({ candidates }), usage: knownUsage(10, 5), durationMs: 10 }, { name: "verify", status: "complete", text: JSON.stringify({ verifications: candidates.map(({ id }) => ({ candidateId: id, decision: "keep", reason: "source confirms failure", match:{kind:"new",reason:"independent scripted claim"}, evidence: [ref] })) }), usage: knownUsage(20, 5), durationMs: 10 }], usage: knownUsage(30, 10), readBudget: emptyReadBudget(), cleanup: { hostClosed: true, forced: false, closeFailure: `sanitized diagnostic ${env.REVIEW_MODEL_API_KEY}` }, checkpointSequence: 1, submissions: [{ name: "discover", sessionId: env.REVIEW_MODEL_API_KEY, submission: { kind: "accepted", sessionId: env.REVIEW_MODEL_API_KEY, userMessageId: "user-1", promptDigest: hashJson("prompt") } }], requests: { records: Array.from({ length: 256 }, (_, index) => ({ sequence: index + 1, phase: "discovery", sessionId: env.REVIEW_MODEL_API_KEY, kind: "primary", attempt: 1, startedAt: "2026-12-07T00:00:00Z", finishedAt: "2026-12-07T00:00:01Z", status: 200, outcome: "response" })), capped: true }, phaseDeadlines: worker.phaseDeadlines! }
    } }) })
    const location = await resolveStoreLocation({ env, forbiddenCheckouts: [] })
    await rm(join(scratch, "batch"), { recursive: true })
    const data = await readEvaluation(summary.batchId, location)
    for (const slot of data.batch.schedule) {
      const observation = data.observations.find(({ observationId }) => observationId === slot.observationId)!
      expect(observation.duplicateIds).toEqual(["C-2"])
      expect(observation.displayedIds).toEqual(["C-1"])
      const evidence = z.object({ cleanup: z.object({ hostClosed: z.boolean(), closeFailure: z.string() }), submissions: z.array(z.object({ submission: z.object({ kind: z.string(), sessionId: z.string() }) })), requests: z.object({ records: z.array(z.json()), capped: z.boolean() }) }).parse(observation.evidence)
      expect(evidence.cleanup.hostClosed).toBe(true)
      expect(evidence.submissions[0]?.submission.kind).toBe("accepted")
      expect(evidence.requests.records).toHaveLength(256)
      expect(evidence.requests.capped).toBe(true)
      expect(JSON.stringify(observation)).not.toContain(env.REVIEW_MODEL_API_KEY)
      expect(Buffer.byteLength(JSON.stringify(observation))).toBeLessThan(256 * 1024)
    }
  } finally { await rm(scratch, { recursive: true, force: true }) }
})

test("paired Arm A never displays candidates without a complete discovery session", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "eval-pair-incomplete-"))
  try {
    const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "store"), REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:1/v1", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "paired-private-sentinel" }
    const summary = await runEvaluation({ suite: "dev", configPath: "evals/configs/control-a-paired.json", out: join(scratch, "batch"), selection: { kind: "case", id: "dev-null:defect" } }, { env, review: async (input, options) => {
      const run = await runReview(input, { ...options, runWorker: async (worker) => {
        const path = "src/example/OrderService.java", lines = (await readFile(join(worker.materialDirectory, "head", path), "utf8")).trimEnd().split("\n")
        const line = lines.findIndex((value) => value.includes("return null;")) + 1
        const ref = { side: "head", path, startLine: line, endLine: line, excerpt: lines[line - 1]! }
        return { status: "complete", sessions: [{ name: "discover", status: "complete", text: JSON.stringify({ candidates: [{ id: "C-1", changeLocation: ref, trigger: "missing customer", consequence: "NPE", rootCause: "nullable result", citations: [ref] }] }), usage: knownUsage(10, 5) }, { name: "verify", status: "complete", text: JSON.stringify({ verifications: [{ candidateId: "C-1", decision: "reject", reason: "scripted rejection", evidence: [ref] }] }), usage: knownUsage(10, 5) }], usage: knownUsage(20, 10), readBudget: emptyReadBudget(), cleanup: { hostClosed: true, forced: false }, checkpointSequence: 1, submissions: [], requests: { records: [], capped: false }, phaseDeadlines: worker.phaseDeadlines! }
      } })
      if (!run.discovery) throw new Error("missing scripted discovery")
      run.discovery.runtime.sessions = [{ name: "discover", status: "timeout", code: "discovery-timeout", error: "interrupted discovery", usage: knownUsage(10, 5) }]
      return run
    } })
    const location = await resolveStoreLocation({ env, forbiddenCheckouts: [] }), data = await readEvaluation(summary.batchId, location)
    for (const slot of data.batch.schedule.filter(({ arm }) => arm === "paired-a")) {
      const observation = data.observations.find(({ observationId }) => observationId === slot.observationId)!
      expect(observation.candidates).toHaveLength(1)
      expect(observation.displayedIds).toEqual([])
    }
  } finally { await rm(scratch, { recursive: true, force: true }) }
})

test("Control B freezes and executes three policies with separate physical runs and no label leakage", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "eval-control-b-")), requests: string[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const text = await request.text(); requests.push(text)
    const parsed = z.object({ tool_choice: z.unknown().optional() }).parse(JSON.parse(text))
    if (parsed.tool_choice === "none") return new Response('data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } })
    if(text.includes("review_submit_rechecks"))return resultToolResponse("review_submit_rechecks",'{"results":[]}')
    return resultToolResponse("review_submit_discovery", '{"candidates":[]}')
  } })
  try {
    const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "store"), REVIEW_MODEL_PROVIDER_ID: "loopback", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "control-b-test-key" }
    const configPath = join(scratch, "control-b.json")
    const config = JSON.parse(await readFile("evals/configs/control-b.json", "utf8")); config.repeats = 3
    await writeFile(configPath, JSON.stringify(config))
    const result = await executeEvalCommand(["--suite", "dev", "--config", configPath, "--out", join(scratch, "batch"), "--case", "dev-null:defect"], env)
    expect(result).toHaveProperty("scheduled", 9)
    if (!("batchId" in result)) throw new Error("missing batch")
    const location = await resolveStoreLocation({ env, forbiddenCheckouts: [] }), data = await readEvaluation(String(result.batchId), location)
    expect(new Set(data.observations.map(({ physicalRunId }) => physicalRunId)).size).toBe(9)
    for (const slot of data.batch.schedule) {
      const observation = data.observations.find(({ observationId }) => observationId === slot.observationId)!
      expect(observation.status).toBe("complete")
      expect(observation.stages.filter(s=>!s.stage.startsWith("recheck"))).toHaveLength(slot.arm === "forced-specialists" ? 3 : 1)
      expect(observation.evidence).toMatchObject({ "configuration.json": { orchestration: { kind: slot.arm }, discovery: { tier: "lite", kind: slot.arm === "forced-specialists" ? "specialists" : "monolithic" } } })
    }
    for (const request of requests) for (const sentinel of ["S4_TRUTH_CONTROLLER_ONLY_", "JAVA_EVAL_ORACLE_OK", "EvalAssertions", "knownInFrozenTruth"]) expect(request).not.toContain(sentinel)
    const before = JSON.parse(await readFile(join(scratch, "batch/metrics.json"), "utf8"))
    await rm(join(scratch, "batch"), { recursive: true })
    const report = await reportEvaluation({ batchId: data.batch.batchId, out: join(scratch, "recomputed"), location })
    expect(report.inputsDigest).toBe(before.inputsDigest)
    const restored = JSON.parse(await readFile(report.metricsPath, "utf8"))
    expect(restored.controlB).toHaveLength(2)
    expect(restored.byArm.monolithic.endToEnd.rootLosses.length).toBe(3)
  } finally { await server.stop(true); await rm(scratch, { recursive: true, force: true }) }
}, 30_000)

test("verification timeout preserves specialist merge and candidate-cap evidence in evaluation history", async () => {
  const { specialistTimeoutWorker } = await import("./fixtures/specialist-timeout")
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "eval-failed-merge-"))
  try {
    const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "store"), REVIEW_MODEL_BASE_URL: "http://127.0.0.1:9/v1", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "merge-key" }
    const out = join(scratch, "batch")
    const summary = await runEvaluation({ suite: "dev", configPath: "evals/configs/baseline.json", out, selection: { kind: "case", id: "dev-null:defect" } }, { env, review: (input, options) => runReview(input, { ...options, discovery: { kind: "forced-specialists" }, runWorker: specialistTimeoutWorker }) })
    await rm(out, { recursive: true })
    const data = await readEvaluation(summary.batchId, await resolveStoreLocation({ env, forbiddenCheckouts: [] }))
    expect(data.observations).toHaveLength(3)
    for (const observation of data.observations) {
      expect(observation.status).toBe("budget-truncated")
      expect(observation.candidateCap).toHaveLength(2)
      expect(observation.candidates).toHaveLength(8)
      const evidence = z.object({ "discovery-merge.json": z.object({ rawCandidates: z.array(z.unknown()) }) }).parse(observation.evidence)
      expect(evidence["discovery-merge.json"].rawCandidates).toHaveLength(18)
    }
  } finally { await rm(scratch, { recursive: true, force: true }) }
}, 30_000)

test("blind follow-ups execute on fixed persist and fix snapshots and retain unknowns and invalid citations", async()=>{
 const scratch=await mkdtemp(join(await realpath(tmpdir()),"s7-blind-follow-up-"))
 const counts=new Map<string,number>(),seen:string[]=[]
 try {
  const env={REVIEW_HISTORY_DIRECTORY:join(scratch,"store"),REVIEW_MODEL_PROVIDER_ID:"local",REVIEW_MODEL_BASE_URL:"http://127.0.0.1:1/v1",REVIEW_MODEL_ID:"model",REVIEW_MODEL_API_KEY:"scripted"}
  const result=await runEvaluation({suite:"dev",configPath:"evals/configs/baseline.json",out:join(scratch,"batch"),selection:{kind:"family",id:"dev-null"}},{env,review:(input,options)=>runReview(input,{...options,runWorker:async(worker)=>{
   const recheck=worker.recheck, path="src/example/OrderService.java",lines=(await readFile(join(worker.materialDirectory,"head",path),"utf8")).trimEnd().split("\n")
   const sessions=[]
   if(recheck){
    const prompt=JSON.stringify(recheck);seen.push(prompt)
    for(const sentinel of ["actual","adjudicationDigest","S4_TRUTH_CONTROLLER_ONLY_","JAVA_EVAL_ORACLE_OK","agent-maintainer","expected","paired-a"])expect(prompt).not.toContain(sentinel)
    const current=(counts.get(recheck.snapshot.headSha)??0)+1;counts.set(recheck.snapshot.headSha,current)
    const line=lines.findIndex(l=>l.includes("if (!orders.containsKey"))+1,reference={side:"head",path,startLine:line,endLine:line,excerpt:current===3?"invalid source citation":lines[line-1]!}
    sessions.push({name:"recheck-0",status:"complete" as const,text:JSON.stringify({results:recheck.due.map(f=>({findingId:f.id,trackingRevision:f.trackingRevision,snapshot:recheck.snapshot,verdict:current===2?"unknown":lines.some(l=>l.includes("return null;"))?"persists":"addressed",reason:"Independent current-source inspection.",evidence:current===2?[]:[reference]}))}),usage:knownUsage(2,1),durationMs:1})
   }
   sessions.push({name:"discover",status:"complete" as const,text:'{"candidates":[]}',usage:knownUsage(2,1),durationMs:1})
   return {status:"complete",sessions,usage:knownUsage(sessions.length*2,sessions.length),readBudget:emptyReadBudget(),cleanup:{hostClosed:true,forced:false},checkpointSequence:1,submissions:[],requests:{records:[],capped:false},phaseDeadlines:worker.phaseDeadlines!}
  }})})
  const location=await resolveStoreLocation({env,forbiddenCheckouts:[]}),data=await readEvaluation(result.batchId,location)
  expect(seen).toHaveLength(6);expect(result.exitCode).toBe(1)
  const outcomes=data.observations.flatMap(o=>o.rechecks.map(r=>r.predicted))
  expect(outcomes.filter(o=>o==="persists")).toHaveLength(1);expect(outcomes.filter(o=>o==="addressed")).toHaveLength(1)
  expect(outcomes.filter(o=>o==="unknown-model")).toHaveLength(2);expect(outcomes.filter(o=>o==="unknown-not-run")).toHaveLength(2)
  expect(data.batch.schedule.flatMap(s=>s.followUps)).toHaveLength(6)
  const metrics=JSON.parse(await readFile(join(scratch,"batch/metrics.json"),"utf8"))
  expect(metrics.endToEnd.recheckBalancedAccuracy).toEqual({kind:"applicable",value:{numerator:"1",denominator:"3"}})
  const report=await reportEvaluation({batchId:data.batch.batchId,out:join(scratch,"replay"),location})
  expect(await readFile(report.metricsPath,"utf8")).toBe(await readFile(join(scratch,"batch/metrics.json"),"utf8"))
 }finally{await rm(scratch,{recursive:true,force:true})}
},30000)
