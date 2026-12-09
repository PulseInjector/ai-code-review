import { resolveModelRouting } from "./model-routing"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  BudgetExhaustedError, createBudget, workerPhaseDeadlines,
  withinDeadline, type Clock,
} from "./budget"
import { runReview } from "./review"
import type { DiscoveryWorker } from "./discovery"
import { emptyReadBudget, sumUsage, type PhaseDeadlines, type RuntimeResult } from "./runtime/contracts"
import type { ProgressEvent } from "./progress"
import type { Failure } from "./pr-contracts"
import { canStartBatch } from "./budget-policy"

type ManualClock = Clock & { advance: (ms: number) => void }
function manualClock(): ManualClock {
  let now = 0
  return {
    monotonicMs: () => now,
    wallTime: () => "2026-11-21T00:00:00.000Z",
    sleep: async () => {},
    advance: (ms: number) => { now += ms },
  }
}

describe("segment 3 shared budget", () => {
  test("Action admission consumes the original preparation and total budget across the child boundary", () => {
    const clock = manualClock()
    const budget = createBudget(clock, 600_000, 20_000)
    expect(budget.timeoutMs).toBe(600_000)
    expect(budget.startedAt).toBe("2026-11-20T23:59:40.000Z")
    expect(budget.remainingMs()).toBe(580_000)
    expect(budget.stageRemainingMs("prepare-init")).toBe(40_000)
    expect(budget.stageRemainingMs("discovery")).toBe(280_000)
    expect(workerPhaseDeadlines(budget).requestLimits).toEqual(workerPhaseDeadlines(createBudget(clock, 600_000)).requestLimits)
    clock.advance(40_000)
    expect(() => budget.assertRemaining("prepare-init")).toThrow(BudgetExhaustedError)
    expect(createBudget(clock, 600_000, 600_000).remainingMs()).toBe(0)
    for (const elapsed of [-1, 0.5, 600_001, NaN]) expect(() => createBudget(clock, 600_000, elapsed)).toThrow()
  })
  test("a batch starts with 30 seconds remaining and refuses 29", () => {
    expect(canStartBatch(1_000, 30_000)).toBe(false)
    expect(canStartBatch(1_000, 31_000)).toBe(true)
  })
  test.each(["new-only", "mixed", "old-only"] as const)("%s fixes all stage deadlines at command start", (profile) => {
    const clock = manualClock()
    const budget = createBudget(clock, 600_000)
    const deadlines = workerPhaseDeadlines(budget, profile)
    const start = deadlines.finalEpochMs - 600_000
    expect(deadlines.prepareInitEpochMs - start).toBe(60_000)
    expect(deadlines.analysisStopEpochMs - start).toBe(570_000)
    expect(deadlines.workerKillEpochMs - start).toBe(590_000)
    expect(deadlines.discoveryEpochMs! - start).toBe(profile === "new-only" ? 300_000 : profile === "mixed" ? 420_000 : 570_000)
    expect(deadlines.recheckEpochMs! - start).toBe(profile === "mixed" ? 240_000 : profile === "old-only" ? 570_000 : 300_000)
    clock.advance(20_000)
    const later = workerPhaseDeadlines(budget, profile)
    expect(later.recheckEpochMs! - later.finalEpochMs).toBe(deadlines.recheckEpochMs! - deadlines.finalEpochMs)
  })
  test("publish reserves its final ten seconds", () => {
    const clock = manualClock()
    const budget = createBudget(clock, 120_000)
    expect(budget.stageDeadline("publish")).toBe(110_000)
    clock.advance(110_000)
    expect(() => budget.assertRemaining("publish")).toThrow(BudgetExhaustedError)
    expect(budget.remainingMs()).toBe(10_000)
  })
})

describe("the boundary matrix drives orchestration", () => {
  let root: string
  let repo: string
  let baseSha: string
  let headSha: string

  const git = (args: string[]): string => {
    const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" })
    if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr))
    return new TextDecoder().decode(result.stdout).trim()
  }

  const candidate = {
    id: "C-1",
    changeLocation: { side: "head", path: "src/Service.java", startLine: 3, endLine: 3, excerpt: "    return List.of();" },
    trigger: "The caller has no orders",
    consequence: "The caller iterates a nullable result",
    rootCause: "The service returned null before this change",
    citations: [{ side: "head", path: "src/Service.java", startLine: 3, endLine: 3, excerpt: "    return List.of();" }],
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "review-boundary-"))
    repo = join(root, "repo")
    await mkdir(join(repo, "src"), { recursive: true })
    git(["init", "--quiet", "--initial-branch=main", repo])
    await writeFile(join(repo, "src/Service.java"), "class Service {\n  List<String> orders() {\n    return null;\n  }\n}\n")
    git(["-C", repo, "add", "-A"])
    git(["-C", repo, "-c", "user.name=Boundary Test", "-c", "user.email=boundary@example.invalid", "commit", "--quiet", "-m", "base"])
    baseSha = git(["-C", repo, "rev-parse", "HEAD"])
    await writeFile(join(repo, "src/Service.java"), "class Service {\n  List<String> orders() {\n    return List.of();\n  }\n}\n")
    git(["-C", repo, "add", "-A"])
    git(["-C", repo, "-c", "user.name=Boundary Test", "-c", "user.email=boundary@example.invalid", "commit", "--quiet", "-m", "head"])
    headSha = git(["-C", repo, "rev-parse", "HEAD"])
  })
  afterAll(async () => { await rm(root, { recursive: true, force: true }) })

  const discoveryText = JSON.stringify({ candidates: [candidate] })
  const emptyDiscoveryText = JSON.stringify({ candidates: [] })
  const phase = (name: string, status: "complete", text: string) => ({ name, status, text, usage: { kind: "known" as const, inputTokens: 5, outputTokens: 2 }, durationMs: 10 })

  const runtimeWith = (sessions: RuntimeResult["sessions"], failure: { status: "timeout" | "interrupted" | "failed"; code: Failure["code"] } | { status: "complete" }): RuntimeResult => {
    if (failure.status !== "complete") {
      return {
        status: failure.status,
        error: "worker exceeded the analysis deadline",
        code: failure.code,
        sessions,
        usage: { kind: "unknown", reason: "active session usage was not settled" },
        readBudget: emptyReadBudget(),
        cleanup: { hostClosed: true, forced: false },
        checkpointSequence: 1,
        submissions: [],
        requests: { records: [], capped: false },
        phaseDeadlines: null,
      }
    }
    return {
      status: "complete",
      sessions,
      usage: sumUsage(sessions),
      readBudget: emptyReadBudget(),
      cleanup: { hostClosed: true, forced: false },
      checkpointSequence: 1,
      submissions: [],
      requests: { records: [], capped: false },
      phaseDeadlines: null,
    }
  }

  const configuration = { apiKey: "boundary-key", routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "test", REVIEW_MODEL_BASE_URL: "https://example.invalid/v1", REVIEW_MODEL_ID: "reviewer" } }) }

  test("a run past the preparation cap stops during preparation without a model session", async () => {
    const clock = manualClock()
    const budget = createBudget(clock, 600_000)
    clock.advance(60_000)
    let workerCalls = 0
    const runWorker: DiscoveryWorker = async () => {
      workerCalls++
      throw new Error("the model must not start past the preparation cap")
    }
    // Export Git children run against the preparation cap, not the total budget: 240,000 ms of
    // total time remain, and the cap still refuses the first Git command.
    let rejected: unknown
    try {
      await runReview(
        { repo, base: baseSha, head: headSha, out: join(root, "boundary-preparation-cap") },
        { timing: { kind: "shared", budget }, model: () => configuration, runWorker },
      )
    } catch (error) {
      rejected = error
    }
    expect(workerCalls).toBe(0)
    expect(rejected).toBeInstanceOf(Error)
    expect((rejected as Error).message).toContain("review exceeded the run deadline during preparation")
  })

  test("a verification interrupted at the analysis boundary preserves the discovered checkpoint", async () => {
    const clock = manualClock()
    const budget = createBudget(clock, 600_000)
    const events: ProgressEvent[] = []
    let observedDeadlines: PhaseDeadlines | undefined
    const runWorker: DiscoveryWorker = async (options) => {
      observedDeadlines = options.phaseDeadlines
      // Discovery completed inside its window; verification was interrupted at the analysis stop.
      clock.advance(570_000)
      return runtimeWith([phase("discover", "complete", discoveryText)], { status: "timeout", code: "verification-timeout" })
    }
    const run = await runReview(
      { repo, base: baseSha, head: headSha, out: join(root, "boundary-analysis-stop") },
      { timing: { kind: "shared", budget }, model: () => configuration, runWorker, progress: (event) => events.push(event) },
    )
    // The worker received the same absolute phase plan the parent's timers use: the analysis stop
    // keeps the ten-second cleanup reserve and the kill epoch keeps the two-second write reserve
    // off one shared final deadline.
    expect(observedDeadlines?.analysisStopEpochMs).toBe(observedDeadlines!.finalEpochMs - 30_000)
    expect(observedDeadlines?.workerKillEpochMs).toBe(observedDeadlines!.finalEpochMs - 10_000)
    expect(observedDeadlines?.prepareInitEpochMs).toBe(observedDeadlines!.finalEpochMs - 540_000)
    expect(run.artifacts.result.status).toBe("failed")
    expect(run.failure?.checkpoint.kind).toBe("discovered")
    expect(run.failure?.failure.code).toBe("verification-timeout")
    // The surviving checkpoint reaches the replay artifacts.
    expect(JSON.parse(await readFile(join(run.runDirectory, "candidates.json"), "utf8"))).toHaveLength(1)
    expect(JSON.parse(await readFile(join(run.runDirectory, "verifications.json"), "utf8"))).toEqual([])
    expect(run.artifacts.result.coverage.unverifiedCandidateIds).toEqual(["C-1"])
    expect(events.at(-1)?.event).toBe("failure")
    expect(events.at(-1)?.remainingMs).toBe(30_000)
  })

  test("empty discovery completes without verification inside the window with the same final boundary", async () => {
    const clock = manualClock()
    const budget = createBudget(clock, 600_000)
    const events: ProgressEvent[] = []
    const runWorker: DiscoveryWorker = async () => {
      clock.advance(40_000)
      return runtimeWith([
        phase("discover", "complete", emptyDiscoveryText),
      ], { status: "complete" })
    }
    const run = await runReview(
      { repo, base: baseSha, head: headSha, out: join(root, "boundary-complete") },
      { timing: { kind: "shared", budget }, model: () => configuration, runWorker, progress: (event) => events.push(event) },
    )
    expect(run.artifacts.result.status).toBe("complete")
    expect(run.artifacts.result.issues).toEqual([])
    expect(run.artifacts.result.usage).toEqual({ kind: "known", inputTokens: 5, outputTokens: 2 })
    expect(run.discovery?.runtime.sessions.map(({ name }) => name)).toEqual(["discover"])
    expect(events.at(-1)?.event).toBe("end")
    expect(events.at(-1)?.remainingMs).toBe(560_000)
    expect(await readFile(join(run.runDirectory, "result.json"), "utf8")).toContain('"complete"')
  })

})

test("a hung parent operation is aborted on the exact final boundary", async () => {
  let now = 299_999
  let scheduled: (() => void) | undefined
  let currentSignal: AbortSignal | undefined
  const operation = withinDeadline(async (signal) => {
    currentSignal = signal
    return new Promise(() => {})
  }, 300_000, {
    now: () => now,
    schedule: (wait, callback) => {
      expect(wait).toBe(1)
      scheduled = callback
      return () => { scheduled = undefined }
    },
  })
  expect(currentSignal?.aborted).toBe(false)
  now++
  scheduled?.()
  expect(await operation).toEqual({ kind: "timed-out" })
  expect(currentSignal?.aborted).toBe(true)
})
