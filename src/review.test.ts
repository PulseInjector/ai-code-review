import { knownUsage } from "./fixtures/usage"
import { resolveModelRouting } from "./model-routing"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createJavaReviewRepository, type JavaReviewCommits } from "./fixtures/java-review"
import { runReview } from "./review"
import type { Candidate, Verification } from "./contracts"
import type { Sha256 } from "./identity"
import { emptyReadBudget, sumUsage, type RuntimeResult } from "./runtime/contracts"

let root: string
let repo: string
let commits: JavaReviewCommits
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "review-command-"))
  repo = join(root, "repo")
  commits = await createJavaReviewRepository(repo)
})
afterAll(async () => { await rm(root, { recursive: true, force: true }) })

const configuration = {
  apiKey: "test-key",
  routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "test", REVIEW_MODEL_BASE_URL: "https://example.invalid/v1", REVIEW_MODEL_ID: "reviewer" } }),
}
const reference = { side: "head", path: "src/example/OrderService.java", startLine: 11, endLine: 11, excerpt: "      return null;" } satisfies Candidate["changeLocation"]
const candidate: Candidate = {
  id: "C-1", changeLocation: reference, trigger: "Missing customer", consequence: "NullPointerException in caller", rootCause: "Caller iterates a nullable result", citations: [reference],
}
const keep: Verification = { candidateId: "C-1", decision: "keep", reason: "Caller has no guard", evidence: [reference] }

function completed(candidates: Candidate[], verifications: Verification[]): RuntimeResult {
  const sessions: RuntimeResult["sessions"] = [
    { name: "discover", status: "complete", text: JSON.stringify({ candidates }), usage: knownUsage(5, 2), durationMs: 10 },
    ...Array.from({ length: candidates.length === 0 ? 0 : Math.max(1, Math.ceil(verifications.length / 4)) }, (_, index) => ({ name: index === 0 ? "verify" : `verify-${index}`, status: "complete" as const, text: JSON.stringify({ verifications: verifications.slice(index * 4, index * 4 + 4) }), usage: knownUsage(7, 3), durationMs: 12 })),
  ]
  return {
    status: "complete",
    sessions,
    usage: sumUsage(sessions), readBudget: emptyReadBudget(), cleanup: { hostClosed: true, forced: false },
    checkpointSequence: 1, submissions: [{ name: "discover", sessionId: "session", submission: { kind: "accepted", sessionId: "session", userMessageId: "message", promptDigest: "a".repeat(64) as Sha256 } }],
    requests: { records: [], capped: false }, phaseDeadlines: null,
  }
}

function input(name: string) {
  return { repo, base: commits.baseSha, head: commits.defectSha, out: join(root, name) }
}

test("writes replayable reports and exact verified evidence from a fixed snapshot", async () => {
  const run = await runReview(input("complete with spaces"), { model: () => configuration, runWorker: async (options) => {
    const deadlines = options.phaseDeadlines
    if (deadlines === undefined) throw new Error("the review must pass absolute phase deadlines to the worker")
    expect(deadlines.analysisStopEpochMs).toBeGreaterThan(Date.now())
    expect(deadlines.prepareInitEpochMs).toBeLessThanOrEqual(deadlines.analysisStopEpochMs)
    expect(options.timeoutMs).toBeLessThanOrEqual(600_000)
    return completed([candidate], [keep])
  } })
  expect(run.artifacts.result.status).toBe("complete")
  expect(run.artifacts.result.issues).toHaveLength(1)
  expect(run.artifacts.result.snapshot.headSha).toBe(commits.defectSha)
  expect(run.artifacts.result.usage).toEqual(knownUsage(12, 5))
  const markdown = await readFile(join(run.runDirectory, "report.md"), "utf8")
  expect(markdown).toContain("OrderService.java:11-11")
  expect(markdown).toContain("return null;")
  for (const file of ["manifest.json", "input.json", "configuration.json", "prompts.json", "candidates.json", "verifications.json", "tool-trace.json", "sessions.json", "versions.json", "coverage.json", "cleanup.json"]) {
    const text = await readFile(join(run.runDirectory, file), "utf8")
    expect(text).not.toContain(configuration.apiKey)
    expect(() => JSON.parse(text)).not.toThrow()
  }
  const timing = JSON.parse(await readFile(join(run.runDirectory, "timing.json"), "utf8"))
  expect(timing.phases.map((phase: { durationMs: number }) => phase.durationMs)).toEqual([10, 12])
})

test("verification failure retains candidates, usage and stage without publishing", async () => {
  const run = await runReview(input("missing-verification"), { model: () => configuration, runWorker: async () => completed([candidate], []) })
  expect(run.artifacts.result.status).toBe("failed")
  expect(run.artifacts.result.issues).toEqual([])
  expect(run.artifacts.result.stageErrors[0]?.stage).toBe("verification")
  expect(run.artifacts.result.coverage.unverifiedCandidateIds).toEqual(["C-1"])
  expect(run.artifacts.result.usage.kind).toBe("known")
  expect(JSON.parse(await readFile(join(run.runDirectory, "candidates.json"), "utf8"))).toHaveLength(1)
})

test("malformed discovery and out-of-range citations fail in discovery", async () => {
  const malformed = completed([], [])
  const first = malformed.sessions[0]
  if (first?.status !== "complete") throw new Error("invalid test phase")
  first.text = "{invalid JSON"
  const run = await runReview(input("malformed"), { model: () => configuration, runWorker: async () => malformed })
  expect(run.artifacts.result.status).toBe("failed")
  expect(run.artifacts.result.stageErrors[0]?.stage).toBe("discovery")
  expect(JSON.parse(await readFile(join(run.runDirectory, "sessions.json"), "utf8"))[0].text).toBe("{invalid JSON")
  const invalid = { ...candidate, changeLocation: { ...reference, startLine: 99, endLine: 99 } }
  const invalidRun = await runReview(input("invalid-citation"), { model: () => configuration, runWorker: async () => completed([invalid], [keep]) })
  expect(invalidRun.artifacts.result.status).toBe("failed")
  expect(invalidRun.artifacts.result.stageErrors[0]?.message).toContain("line range")
})

test("interrupted verification preserves known discovery candidates and unknown usage", async () => {
  const runtime = completed([candidate], [])
  runtime.sessions.splice(1)
  const failed: RuntimeResult = { ...runtime, status: "timeout", error: "worker exceeded the run deadline", code: "verification-timeout", usage: { kind: "unknown", reason: "active verification usage was not settled" }, cleanup: { hostClosed: false, forced: true } }
  const run = await runReview(input("timeout"), { model: () => configuration, runWorker: async () => failed })
  expect(run.artifacts.result.status).toBe("failed")
  expect(run.artifacts.result.stageErrors[0]?.stage).toBe("verification")
  expect(run.artifacts.result.coverage.unverifiedCandidateIds).toEqual(["C-1"])
  expect(run.artifacts.result.usage.kind).toBe("unknown")
  expect(JSON.parse(await readFile(join(run.runDirectory, "cleanup.json"), "utf8")).forced).toBe(true)
})

test("unknown and pending tool pages mark a review partial", async () => {
  const runtime = completed([candidate], [{ candidateId: "C-1", decision: "unknown", reason: "Caller unavailable", evidence: [] }])
  runtime.readBudget.records.push({ sessionID: "s", callID: "c", tool: "read", firstLine: null, lastLine: null, path: "head/src/Caller.java", limit: 100,
    status: "completed", returnedBytes: 100, truncated: true, pending: true, nextOffset: 101 })
  const run = await runReview(input("unknown"), { model: () => configuration, runWorker: async () => runtime })
  expect(run.artifacts.result.status).toBe("partial")
  expect(run.artifacts.result.issues).toEqual([])
  expect(run.artifacts.result.coverage.unverifiedCandidateIds).toEqual(["C-1"])
  expect(run.artifacts.result.coverage.notes.join(" ")).toContain("next offset 101")
})

test("completed continuation pages do not leave a review partial", async () => {
  const runtime = completed([], [])
  runtime.readBudget.truncated = true
  const run = await runReview(input("resumed-read"), { model: () => configuration, runWorker: async () => runtime })
  expect(run.artifacts.result.status).toBe("complete")
})

test("a bounded paginated read does not leave a review partial", async () => {
  const runtime = completed([], [])
  runtime.readBudget.records.push({ sessionID: "s", callID: "page", tool: "read", firstLine: null, lastLine: null, path: "head/src/Caller.java", limit: 100,
    status: "completed", returnedBytes: 100, truncationKind: "pagination", truncated: false, pending: false, nextOffset: 101 })
  const run = await runReview(input("pagination"), { model: () => configuration, runWorker: async () => runtime })
  expect(run.artifacts.result.status).toBe("complete")
  expect(run.artifacts.result.coverage.notes.join(" ")).not.toContain("Uncovered tool request")
})

test.each([
  { tool: "grep", truncationKind: "search-limit", pending: false },
  { tool: "glob", truncationKind: "search-limit", pending: false },
  { tool: "grep", truncationKind: "read-budget", pending: true },
  { tool: "read", truncationKind: "line-limit", pending: true },
] as const)("tool coverage reflects $tool $truncationKind", async ({ tool, truncationKind, pending }) => {
  const runtime = completed([], [])
  runtime.readBudget.truncated = true
  runtime.readBudget.records.push({ sessionID: "s", callID: "truncated", tool, truncationKind, pending,
    firstLine: null, lastLine: null, path: "head/src", limit: 100, status: "completed", returnedBytes: 100, truncated: true })
  const run = await runReview(input(tool + "-" + truncationKind), { model: () => configuration, runWorker: async () => runtime })
  expect(run.artifacts.result.status).toBe(pending ? "partial" : "complete")
  expect(run.artifacts.result.coverage.incompletePaths).toEqual(pending ? [{ path: "runtime/tool-pages", reason: "runtime-limit" }] : [])
})

test("publication cap and exact duplicates preserve all candidate records", async () => {
  const candidates = Array.from({ length: 7 }, (_, index) => ({ ...candidate, id: `C-${index + 1}`, rootCause: `Distinct root cause ${index}` }))
  const verifications = candidates.map(({ id }) => ({ ...keep, candidateId: id }))
  const run = await runReview(input("cap"), { model: () => configuration, runWorker: async () => completed(candidates, verifications) })
  expect(run.artifacts.result.status).toBe("partial")
  expect(run.artifacts.result.issues).toHaveLength(5)
  expect(run.artifacts.result.coverage.unpublishedCandidateIds).toEqual(["C-6", "C-7"])
  expect(run.artifacts.result.coverage.unverifiedCandidateIds).toEqual([])
  const duplicate = { ...candidate, id: "C-2" }
  const grouped = await runReview(input("duplicate"), { model: () => configuration, runWorker: async () => completed([candidate, duplicate], [keep, { ...keep, candidateId: "C-2" }]) })
  expect(grouped.artifacts.result.issues).toHaveLength(1)
  expect(grouped.discovery?.candidates).toHaveLength(2)
})

test("no changes skip the model and zero included changes report partial coverage", async () => {
  const runWorker = async (): Promise<RuntimeResult> => { throw new Error("model must not start") }
  const skipped = await runReview({ ...input("skipped"), head: commits.baseSha }, { runWorker })
  expect(skipped.artifacts.result.status).toBe("skipped")
  const partial = await runReview(input("no-material"), { runWorker, limits: { maxChangedFiles: 0, maxSnapshotBytes: 8388608, maxPatchBytes: 262144 } })
  expect(partial.artifacts.result.status).toBe("partial")
  expect(partial.artifacts.result.coverage.incompletePaths.map(({ path }) => path)).toContain("src/example/OrderService.java")
})

test("verified peers survive incomplete specialist coverage as a partial public review", async () => {
  const run = await runReview(input("partial-specialists"), { discovery: { kind: "forced-specialists" }, model: () => configuration, runWorker: async () => {
    const result = completed([], [])
    result.sessions = [
      { name: "discover-boundary", status: "complete", text: JSON.stringify({ candidates: [candidate] }), usage: knownUsage(2, 1) },
      { name: "discover-logic", status: "complete", text: '{"candidates":[]}', usage: knownUsage(2, 1) },
      { name: "discover-contract", status: "timeout", code: "discovery-timeout", error: "deadline", usage: { kind: "unknown", reason: "not settled" } },
      { name: "verify", status: "complete", text: JSON.stringify({ verifications: [{ ...keep, candidateId: "B-1" }] }), usage: knownUsage(2, 1) },
    ]
    result.usage = sumUsage(result.sessions)
    return result
  } })
  expect(run.artifacts.result.status).toBe("partial")
  expect(run.artifacts.result.issues.map(({ candidate }) => candidate.id)).toEqual(["B-1"])
  expect(run.artifacts.result.coverage.notes.some((note) => note.includes("contract") && note.includes("timeout"))).toBe(true)
})

test("accepted verification at its deadline produces a partial local report with verified keeps", async () => {
  const { hashText } = await import("./canonical-json")
  const run = await runReview(input("salvaged-verification"), { model: () => configuration, runWorker: async (worker) => {
    const output = completed([candidate], [keep])
    const text = JSON.stringify({ verifications: [keep] })
    const { canonicalizeCandidates } = await import("./contracts")
    const { resolvePhasePrompt } = await import("./runtime/opencode-v227")
    const promptDigest = hashText(resolvePhasePrompt(worker.prompts[1]!.text, JSON.stringify({ candidates: [candidate], identities: canonicalizeCandidates([candidate], worker.phaseValidation!.snapshot).occurrences })))
    const snapshot = worker.phaseValidation!.snapshot
    output.sessions[1] = { name: "verify", sessionID: "salvaged", status: "timeout", code: "verification-timeout", error: "deadline", usage: { kind: "unknown", reason: "unfinished request" },
      salvage: { kind: "accepted", sessionId: "salvaged", promptDigest, snapshot, candidateIds: [candidate.id], callIds: ["call"], textDigest: hashText(text) } }
    return { ...output, status: "timeout", code: "verification-timeout", error: "deadline",
      submissions: [...output.submissions, { name: "verify", sessionId: "salvaged", submission: { kind: "accepted", sessionId: "salvaged", userMessageId: "u", promptDigest } }],
      acceptedOutputs: [{ sessionId: "salvaged", promptDigest, snapshot, candidateIds: [candidate.id], phase: "verify", callId: "call", text }], acceptedOutputsCapped: false }
  } })
  expect(run.artifacts.result).toMatchObject({ status: "partial", issues: [{ candidate: { id: "C-1" } }] })
  expect(run.failure?.runtime?.sessions[1]).toMatchObject({ status: "timeout", salvage: { kind: "accepted" } })
  expect(run.artifacts.result.stageErrors).not.toHaveLength(0)
})

test("a timed-out second verification batch retains the first batch's keeps in a local partial", async () => {
  const candidates = Array.from({ length: 5 }, (_, index) => ({ ...candidate, id: `C-${index + 1}`, rootCause: `cause ${index}` }))
  const run = await runReview(input("second-batch-timeout"), { model: () => configuration, runWorker: async () => {
    const runtime = completed(candidates, candidates.slice(0, 4).map(({ id }) => ({ ...keep, candidateId: id })))
    runtime.sessions.push({ name: "verify-1", status: "timeout", code: "verification-timeout", error: "deadline", usage: { kind: "unknown", reason: "deadline" } })
    return { ...runtime, status: "timeout", code: "verification-timeout", error: "deadline" }
  } })
  expect(run.artifacts.result).toMatchObject({ status: "partial", coverage: { unverifiedCandidateIds: ["C-5"] } })
  expect(run.artifacts.result.issues.map(({ candidate }) => candidate.id)).toEqual(["C-1", "C-2", "C-3", "C-4"])
  expect(run.failure?.checkpoint.kind).toBe("verified")
})
