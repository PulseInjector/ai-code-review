import { knownUsage } from "./fixtures/usage"
import { resolveModelRouting } from "./model-routing"
import { expect, test } from "bun:test"
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { executeReview } from "./review-engine"
import { createJavaReviewRepository } from "./fixtures/java-review"
import { emptyReadBudget, workerInputSchema } from "./runtime/contracts"
import { reviewResultSchema } from "./contracts"
import { reviewResultFileSchema } from "./handoff"
import { serializeWorkerInput } from "./runtime/worker-process"
import { createBudget, systemClock } from "./budget"

test("Arm A runs only discovery with shared review reservations and cannot be a handoff", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "engine-observation-"))
  try {
    const repo = join(scratch, "repo"), commits = await createJavaReviewRepository(repo)
    const budget = createBudget({ ...systemClock, monotonicMs: () => 0 }, 600_000)
    const result = await executeReview({ purpose: "eval-discovery-observation", input: { repo, base: commits.baseSha, head: commits.defectSha, out: join(scratch, "observation") }, experiment: { batchId: crypto.randomUUID(), observationId: "a".repeat(64) }, options: { timing: { kind: "shared", budget }, model: () => ({ routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "test", REVIEW_MODEL_BASE_URL: "http://localhost/v1", REVIEW_MODEL_ID: "test" } }), apiKey: "{{SECRET_pbcgkz3w}}" }), runWorker: async (options) => {
      expect(options.prompts.map(({ name }) => name)).toEqual(["discover"])
      expect(options.purpose).toBe("eval-discovery-observation")
      const wire = JSON.parse(serializeWorkerInput(options, options.phaseDeadlines!))
      expect(workerInputSchema.safeParse({ ...wire, prompts: [...wire.prompts, { name: "verify", text: "forbidden" }] }).success).toBe(false)
      expect(workerInputSchema.safeParse({ ...wire, purpose: "arm-a-unsplit" }).success).toBe(false)
      const { purpose: _purpose, ...missingPurpose } = wire
      expect(workerInputSchema.safeParse(missingPurpose).success).toBe(false)
      expect(options.phaseDeadlines!.discoveryEpochMs).toBe(options.phaseDeadlines!.finalEpochMs - 300_000)
      expect(options.phaseDeadlines!.analysisStopEpochMs).toBe(options.phaseDeadlines!.finalEpochMs - 30_000)
      return { status: "complete", sessions: [{ name: "discover", status: "complete", text: '{"candidates":[]}', usage: knownUsage(2, 1) }], usage: knownUsage(2, 1), readBudget: emptyReadBudget(), cleanup: { hostClosed: true, forced: false }, checkpointSequence: 1, submissions: [], requests: { records: [], capped: false }, phaseDeadlines: options.phaseDeadlines! }
    } } })
    expect(result.kind).toBe("candidate-observation"); expect(result.terminal).toBe("complete")
    expect(reviewResultSchema.safeParse(result).success).toBe(false)
    expect(reviewResultFileSchema.safeParse(result).success).toBe(false)
    const files = await readdir(join(scratch, "observation"))
    expect(files).not.toContain("result.json"); expect(files).not.toContain("report.md")
    expect(files).toContain("observation.json")
    expect(workerInputSchema.safeParse({ purpose: "eval-discovery-observation" }).success).toBe(false)
  } finally { await rm(scratch, { recursive: true, force: true }) }
})
