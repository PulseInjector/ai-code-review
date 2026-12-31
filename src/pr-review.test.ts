import { knownUsage } from "./fixtures/usage"
import { resolveModelRouting } from "./model-routing"
import { findingIdSchema } from "./identity"
import { actionsExecutionSchema, identitySchema, toPublicationReviewResult } from "./pr-contracts"
import { commentIdSchema } from "./identity"
import { canonicalJson, parseStateBlock } from "./comment"
import { hashProductSources, readProductCommit } from "./product-identity"
import { publishReview } from "./publish"
import { GitHubError, type ProductComment, type GitHubPublisher } from "./github"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { access, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { z } from "zod"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createBudget, systemClock, type Clock } from "./budget"
import { createGitHubReader, readExecutionContext, type FetchLike, type FixedRepository, type GitHubReader, type GitObservation } from "./github"
import { createJavaReviewRepository, type JavaReviewCommits } from "./fixtures/java-review"
import { dispatchCommand, parseCommand } from "./cli"
import { boundCoverageForPublication, requiredFindingPaths, runPrReview } from "./pr-review"
import { backupReceiptSchema, reviewResultFileSchema, runManifestFileSchema } from "./handoff"
import { runReview } from "./review"
import type { Candidate, Verification } from "./contracts"
import type { Failure } from "./pr-contracts"
import type { Sha256 } from "./identity"
import { emptyReadBudget, type RuntimeResult } from "./runtime/contracts"
import type { ProgressEvent } from "./progress"
import type { Finding } from "./finding"

const REPOSITORY = "PulseInjector/java-review"
const REPO_URL = "https://api.github.com/repos/PulseInjector/java-review"
const PULLS_URL = `${REPO_URL}/pulls/17`
const COMMENTS_URL = `${REPO_URL}/issues/17/comments?per_page=100&page=1`
const WORKFLOW_URL = `${REPO_URL}/actions/runs/987654321`
const workflowResponse = {
  id: 987654321, run_attempt: 1, created_at: "2026-11-21T10:00:00Z", run_started_at: "2026-11-21T10:00:05Z",
  status: "in_progress", event: "pull_request", repository: { id: 123456789 },
}
const botUser = { login: "github-actions[bot]", id: 41898282, type: "Bot" }
const marker = "<!-- ai-code-review:v1 repo=123456789 pr=17 -->"
const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex")

async function readHandoff(out: string) {
  return {
    result: reviewResultFileSchema.parse(JSON.parse(await readFile(join(out, "handoff", "review-result.json"), "utf8"))),
    manifest: runManifestFileSchema.parse(JSON.parse(await readFile(join(out, "handoff", "run-manifest.json"), "utf8"))),
  }
}

function manualClock(): Clock {
  return {
    monotonicMs: () => 0,
    wallTime: () => "2026-11-21T00:00:00.000Z",
    sleep: async () => {},
  }
}
const freshBudget = () => createBudget(manualClock(), 300_000)

test("required snapshot paths exclude closed findings and retain open integration anchors once", () => {
  const closed = { path: "deleted/Closed.java", tracking: { state: "closed" }, externalBinding: { integrationPath: "deleted/Closed.java" } } as Finding
  const open = { path: "src/Evidence.java", tracking: { state: "open" }, externalBinding: { integrationPath: "src/Integration.java" } } as Finding
  expect(requiredFindingPaths([closed, open, open])).toEqual(["src/Evidence.java", "src/Integration.java"])
  expect(requiredFindingPaths([closed])).toEqual([])
})

const failingFetch: FetchLike = async (input) => {
  throw new Error(`the local path must not call GitHub: ${String(input)}`)
}

function pullFixture(baseSha: string, headSha: string, overrides: Record<string, unknown> = {}): unknown {
  return {
    number: 17, state: "open", draft: false,
    base: { sha: baseSha, repo: { id: 123456789 } },
    head: { sha: headSha, repo: { id: 123456789 } },
    ...overrides,
  }
}

type PrApi = {
  pull?: { response?: unknown; notFound?: boolean }
  comments?: { list?: unknown[]; status?: number }
  workflow?: unknown
}

function apiFetch(api: PrApi): { fetchImpl: FetchLike; requests: string[] } {
  const requests: string[] = []
  const fetchImpl: FetchLike = async (input) => {
    const url = String(input)
    requests.push(url)
    if (url === REPO_URL) return jsonResponse({ id: 123456789, full_name: REPOSITORY })
    if (url === PULLS_URL) return api.pull?.notFound === true ? statusResponse(404) : jsonResponse(api.pull?.response ?? pullFixture("a".repeat(40), "b".repeat(40)))
    if (url === COMMENTS_URL) {
      if (api.comments?.status !== undefined) return statusResponse(api.comments.status)
      return jsonResponse(api.comments?.list ?? [])
    }
    if (url === WORKFLOW_URL) return jsonResponse(api.workflow ?? workflowResponse)
    throw new Error(`unexpected request: ${url}`)
  }
  return { fetchImpl, requests }
}

const jsonResponse = (value: unknown, headers?: Record<string, string>): Response =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json", ...headers } })
const statusResponse = (status: number): Response => new Response("", { status })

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
  return {
    status: "complete",
    sessions: [
      { name: "discover", status: "complete", text: JSON.stringify({ candidates }), usage: knownUsage(5, 2), durationMs: 10 },
      ...(candidates.length > 0 ? [{ name: "verify", status: "complete" as const, text: JSON.stringify({ verifications }), usage: knownUsage(7, 3), durationMs: 12 }] : []),
    ],
    usage: knownUsage(candidates.length > 0 ? 12 : 5, candidates.length > 0 ? 5 : 2), readBudget: emptyReadBudget(), cleanup: { hostClosed: true, forced: false },
    checkpointSequence: 1, submissions: [], requests: { records: [], capped: false }, phaseDeadlines: null,
  }
}
const worker = async (): Promise<RuntimeResult> => completed([candidate], [keep])

let root: string
let repo: string
let origin: string
let commits: JavaReviewCommits

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pr-review-")))
  repo = join(root, "repo")
  commits = await createJavaReviewRepository(repo)
  origin = join(root, "origin.git")
  const result = Bun.spawnSync(["git", "clone", "--bare", "--quiet", repo, origin], { stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr))
  const config = Bun.spawnSync(["git", "-C", origin, "config", "uploadpack.allowAnySHA1InWant", "true"], { stdout: "pipe", stderr: "pipe" })
  if (config.exitCode !== 0) throw new Error(new TextDecoder().decode(config.stderr))
})
afterAll(async () => { await rm(root, { recursive: true, force: true }) })

const localExecution = () => readExecutionContext({}, freshBudget(), { fetch: failingFetch }).then((resolved) => resolved.execution)
const testModelIdentity = () => configuration.routing
const failingModel = (): never => { throw new Error("the model credential must not load before included changes are proven") }

function trackFixedRepository(reader: GitHubReader, dispose = (fixed: FixedRepository) => fixed.dispose()) {
  let fixed: FixedRepository | undefined
  let disposals = 0
  const github: GitHubReader = {
    ...reader,
    async prepareFixedRepository(input) {
      const prepared = await reader.prepareFixedRepository(input)
      fixed = prepared
      return { ...prepared, dispose: () => { disposals++; return dispose(prepared) } }
    },
  }
  return {
    github,
    directory: () => {
      if (fixed === undefined) throw new Error("the test did not acquire a fixed repository")
      return dirname(fixed.directory)
    },
    disposals: () => disposals,
    cleanup: () => fixed?.dispose(),
  }
}

function trackDefectRepository(dispose?: (fixed: FixedRepository) => Promise<void>) {
  const api = apiFetch({ pull: { response: pullFixture(commits.baseSha, commits.defectSha) } })
  return trackFixedRepository(createGitHubReader({ GITHUB_TOKEN: "pr-review-token" }, {
    fetch: api.fetchImpl, gitRemoteUrl: () => origin, clock: manualClock(),
  }), dispose)
}

test.each(["normal", "late"] as const)("the fixed repository is gone before a %s worker returns", async (timing) => {
  const execution = await localExecution()
  const tracked = trackDefectRepository()
  let beforeAnalysis: "present" | "missing" | undefined
  try {
    const result = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out: join(root, `dispose-${timing}`) }, {
      github: tracked.github,
      execution,
      progress: () => {},
      model: () => configuration,
      modelIdentity: testModelIdentity,
      budget: createBudget(systemClock, 15_000),
      runWorker: async (input) => {
        beforeAnalysis = await lstat(tracked.directory()).then(() => "present", () => "missing")
        if (timing === "late") {
          if (input.phaseDeadlines === undefined) throw new Error("the late worker requires a kill deadline")
          await Bun.sleep(Math.max(0, input.phaseDeadlines.workerKillEpochMs + 50 - Date.now()))
        }
        return worker()
      },
    })
    expect(tracked.disposals()).toBe(1)
    await expect(lstat(tracked.directory())).rejects.toMatchObject({ code: "ENOENT" })
    expect(beforeAnalysis).toBe("missing")
    expect(result.outcome.kind).toBe("reviewed")
    if (result.outcome.kind !== "reviewed") throw new Error("unreachable")
    expect(result.outcome.result.status).toBe("complete")
    expect(result.outcome.result.issues.map(({ candidate: found }) => found.id)).toEqual([candidate.id])
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(await readFile(join(result.runDirectory, "result.json"), "utf8"))).toEqual(result.outcome.result)
  } finally {
    await tracked.cleanup()
  }
}, 20_000)

test("an export error disposes the repository once and keeps the primary failure", async () => {
  const execution = await localExecution()
  const tracked = trackDefectRepository(async (fixed) => {
    await fixed.dispose()
    throw new Error("secondary disposal failure")
  })
  const out = join(root, "dispose-export-error")
  try {
    const result = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out }, {
      github: tracked.github,
      execution,
      progress: (event) => {
        if (event.phase === "preparation" && event.event === "start") mkdirSync(join(out, "replay"))
      },
      model: failingModel,
      modelIdentity: testModelIdentity,
      budget: freshBudget(),
    })
    expect(result.outcome).toMatchObject({ kind: "failed", failure: { code: "snapshot-fetch", stage: "preparation", message: "out must be a new directory" } })
    expect(tracked.disposals()).toBe(1)
    await expect(lstat(tracked.directory())).rejects.toMatchObject({ code: "ENOENT" })
  } finally {
    await tracked.cleanup()
  }
})

test("a PR review reproduces the local review over the same fixed objects", async () => {
  const local = await runReview({ repo, base: commits.baseSha, head: commits.defectSha, out: join(root, "local-run") }, { model: () => configuration, runWorker: worker })
  const execution = await localExecution()
  const events: ProgressEvent[] = []
  const gitInvocations: GitObservation[] = []
  const api = apiFetch({ pull: { response: pullFixture(commits.baseSha, commits.defectSha) } })
  const github = createGitHubReader({ GITHUB_TOKEN: "pr-review-token" }, {
    fetch: api.fetchImpl,
    gitRemoteUrl: () => origin,
    clock: manualClock(),
    observeGit: (invocation) => gitInvocations.push(invocation),
  })
  const out = join(root, "pr-run")
  const command = parseCommand(["review", "--repository", REPOSITORY, "--pr", "17", "--config", "review.config.json", "--out", out])
  if (command.kind !== "review-pr") throw new Error("the PR CLI form did not parse")
  const outcome = await runPrReview(command, {
    github,
    execution,
    progress: (event) => events.push(event),
    model: () => configuration,
    modelIdentity: testModelIdentity,
    budget: freshBudget(),
    runWorker: worker,
  })
  expect(outcome.outcome.kind).toBe("reviewed")
  if (outcome.outcome.kind !== "reviewed") throw new Error("unreachable")
  expect(outcome.outcome.result.issues).toEqual(local.artifacts.result.issues)
  expect(outcome.outcome.result.snapshot).toEqual(local.artifacts.result.snapshot)
  expect(outcome.outcome.result.runId).toBe(execution.reviewRunId)
  expect(outcome.exitCode).toBe(0)
  expect((await readdir(out)).sort()).toEqual(["handoff", "replay", "replay-export"])
  const replay = join(out, "replay")
  expect(JSON.parse(await readFile(join(replay, "result.json"), "utf8")).runId).toBe(execution.reviewRunId)
  expect(JSON.parse(await readFile(join(replay, "candidates.json"), "utf8")))
    .toEqual(JSON.parse(await readFile(join(root, "local-run", "candidates.json"), "utf8")))
  expect(JSON.parse(await readFile(join(replay, "verifications.json"), "utf8")))
    .toEqual(JSON.parse(await readFile(join(root, "local-run", "verifications.json"), "utf8")))
  expect(outcome.runDirectory).toBe(replay)
  expect(outcome.handoffDirectory).toBe(join(out, "handoff"))
  expect(outcome.replayExportDirectory).toBe(join(out, "replay-export"))
  expect(outcome.replayIncomplete).toBe(false)
  const handoff = await readHandoff(out)
  expect(JSON.parse(JSON.stringify(handoff.result.identity))).toEqual({ repositoryId: "123456789", repository: REPOSITORY, pr: 17 })
  expect(handoff.result.backup).toEqual({ kind: "absent" })
  expect(handoff.manifest.config?.kind).toBe("product-default")
  expect(handoff.manifest.routing).toEqual(configuration.routing)
  expect(handoff.manifest.artifactName).toBeNull()
  expect(String(handoff.manifest.captured?.mergeBaseSha)).toBe(local.artifacts.result.snapshot.mergeBaseSha)

  const sequences = events.map(({ sequence }) => sequence)
  expect(new Set(sequences).size).toBe(sequences.length)
  expect(sequences).toEqual([...sequences].sort((left, right) => left - right))
  expect(events[0]?.phase).toBe("capture")
  expect(events.map(({ phase }) => phase)).toContain("preparation")
  expect(events.map(({ phase }) => phase)).toContain("verification")

  for (const invocation of gitInvocations.filter(({ args }) => args[0] === "init")) {
    await expect(access(invocation.args[3]!)).rejects.toThrow()
    await expect(access(dirname(invocation.args[3]!))).rejects.toThrow()
  }
})

test("the API head wins over a wrong event SHA and the run binds to the Actions identity", async () => {
  const eventRoot = await mkdtemp(join(tmpdir(), "pr-review-event-"))
  try {
    const eventPath = join(eventRoot, "event.json")
    await writeFile(eventPath, JSON.stringify({
      action: "synchronize",
      pull_request: { number: 17, head: { sha: "0".repeat(40) }, base: { sha: "1".repeat(40) } },
    }))
    const env: NodeJS.ProcessEnv = {
      GITHUB_REPOSITORY: REPOSITORY,
      GITHUB_REPOSITORY_ID: "123456789",
      GITHUB_RUN_ID: "987654321",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_TOKEN: "actions-token",
    }
    const resolved = await readExecutionContext(env, freshBudget(), { fetch: apiFetch({}).fetchImpl }, { pr: 17 })
    const execution = resolved.execution
    expect(execution.kind).toBe("actions")
    const api = apiFetch({ pull: { response: pullFixture(commits.baseSha, commits.defectSha) } })
    const github = createGitHubReader(env, { fetch: api.fetchImpl, gitRemoteUrl: () => origin, clock: manualClock() })
    const outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out: join(root, "pr-actions") }, {
      github,
      execution,
      progress: () => {},
      model: () => configuration,
      modelIdentity: testModelIdentity,
      ...(resolved.attemptStartedAt !== null ? { attemptStartedAt: resolved.attemptStartedAt } : {}),
      budget: freshBudget(),
      runWorker: worker,
    })
    expect(outcome.outcome.kind).toBe("reviewed")
    if (outcome.outcome.kind !== "reviewed") throw new Error("unreachable")
    expect(outcome.outcome.result.snapshot.headSha).toBe(commits.defectSha)
    expect(outcome.outcome.result.snapshot.baseSha).toBe(commits.baseSha)
    expect(outcome.outcome.result.runId).toBe("gh-987654321-1")
    expect(outcome.artifactName).toBe("ai-code-review-handoff-987654321-1")
    const handoff = await readHandoff(join(root, "pr-actions"))
    expect(handoff.manifest.replayArtifactName).toBe("ai-code-review-replay-987654321-1")
    expect(handoff.manifest.execution.reviewRunId).toBe("gh-987654321-1")
    expect(outcome.exitCode).toBe(0)
    // Detailed timing carries the workflow API's attempt start separately from command entry.
    const timing = JSON.parse(await readFile(join(root, "pr-actions", "replay", "timing.json"), "utf8"))
    expect(timing.attemptStartedAt).toBe("2026-11-21T10:00:05Z")
    expect(typeof timing.startedAt).toBe("string")
    expect(timing.startedAt).not.toBe(timing.attemptStartedAt)
  } finally {
    await rm(eventRoot, { recursive: true, force: true })
  }
})

test("draft, closed, and fork captures skip without a model session or a Git command", async () => {
  const cases = [
    ["draft", pullFixture(commits.baseSha, commits.defectSha, { draft: true })],
    ["closed", pullFixture(commits.baseSha, commits.defectSha, { state: "closed" })],
    ["fork", pullFixture(commits.baseSha, commits.defectSha, { head: { sha: commits.defectSha, repo: null } })],
  ] as const
  for (const [reason, pull] of cases) {
    const execution = await localExecution()
    const api = apiFetch({ pull: { response: pull } })
    const gitInvocations: GitObservation[] = []
    const github = createGitHubReader({ GITHUB_TOKEN: "pr-review-token" }, {
      fetch: api.fetchImpl,
      gitRemoteUrl: () => origin,
      clock: manualClock(),
      observeGit: (invocation) => gitInvocations.push(invocation),
    })
    const out = join(root, `skip-${reason}`)
    const outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out }, {
      github,
      execution,
      progress: () => {},
      // A skipped PR never loads the model credential, so the getter throws if anything calls it.
      model: failingModel,
      modelIdentity: testModelIdentity,
      budget: freshBudget(),
      runWorker: async (): Promise<RuntimeResult> => { throw new Error("the model must not start for a skipped PR") },
    })
    expect(outcome.outcome).toEqual({ kind: "skipped", reason, snapshot: null })
    expect(outcome.exitCode).toBe(0)
    expect(outcome.handoffDirectory).toBe(join(out, "handoff"))
    expect((await readHandoff(out)).result.backup).toEqual({ kind: "absent" })
    expect(gitInvocations).toEqual([])
    expect((await readdir(out)).sort()).toEqual(["handoff", "replay", "replay-export"])
  }
})

test("a capture failure produces a classified failed outcome without a snapshot", async () => {
  const execution = await localExecution()
  const api = apiFetch({ pull: { notFound: true } })
  const github = createGitHubReader({ GITHUB_TOKEN: "pr-review-token" }, { fetch: api.fetchImpl, clock: manualClock() })
  const out = join(root, "capture-failed")
  const outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out }, {
    github,
    execution,
    progress: () => {},
    model: () => configuration,
    modelIdentity: testModelIdentity,
    budget: freshBudget(),
  })
  expect(outcome.outcome.kind).toBe("failed")
  if (outcome.outcome.kind !== "failed") throw new Error("unreachable")
  expect(outcome.outcome.failure.code).toBe("github-not-found")
  expect(outcome.outcome.failure.stage).toBe("capture")
  expect(outcome.outcome.snapshot).toBeNull()
  expect(outcome.exitCode).toBe(1)
  expect(outcome.runDirectory).toBe(out)
  expect(outcome.handoffDirectory).toBeNull()
  expect(await readdir(out)).toEqual([])
})

test("a missing captured object fails preparation as snapshot-fetch and invents no merge base", async () => {
  const execution = await localExecution()
  const missingHead = "e".repeat(40)
  const api = apiFetch({ pull: { response: pullFixture(commits.baseSha, missingHead) } })
  const github = createGitHubReader({ GITHUB_TOKEN: "pr-review-token" }, {
    fetch: api.fetchImpl,
    gitRemoteUrl: () => origin,
    clock: manualClock(),
  })
  const out = join(root, "missing-object")
  const outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out }, {
    github,
    execution,
    progress: () => {},
    model: () => configuration,
    modelIdentity: testModelIdentity,
    budget: freshBudget(),
    runWorker: worker,
  })
  expect(outcome.outcome.kind).toBe("failed")
  if (outcome.outcome.kind !== "failed") throw new Error("unreachable")
  expect(outcome.outcome.failure.code).toBe("snapshot-fetch")
  expect(outcome.outcome.failure.stage).toBe("preparation")
  expect(outcome.outcome.snapshot).toBeNull()
  expect(outcome.exitCode).toBe(1)
  expect(JSON.parse(JSON.stringify((await readHandoff(out)).manifest.captured))).toEqual({
    baseSha: commits.baseSha,
    headSha: missingHead,
    mergeBaseSha: null,
    observedAt: "2026-11-21T00:00:00.000Z",
  })
  expect(outcome.handoffDirectory).toBe(join(out, "handoff"))
})

test("damaged state rebuilds while unavailable or oversized input preserves bounded backups", async () => {
  const execution = await localExecution()
  const body = `${marker}\nPrevious report text.`
  const present = apiFetch({
    pull: { response: pullFixture(commits.baseSha, commits.defectSha) },
    comments: { list: [{ id: 500, body, created_at: "2026-11-21T09:00:00Z", updated_at: "2026-11-21T09:30:00Z", user: botUser }] },
  })
  const presentOutcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out: join(root, "backup-present") }, {
    github: createGitHubReader({ GITHUB_TOKEN: "pr-review-token" }, { fetch: present.fetchImpl, gitRemoteUrl: () => origin, clock: manualClock() }),
    execution,
    progress: () => {},
    model: () => configuration,
    modelIdentity: testModelIdentity,
    budget: freshBudget(),
    runWorker: worker,
  })
  expect(presentOutcome.outcome.kind).toBe("reviewed")
  const presentHandoff = await readHandoff(join(root, "backup-present"))
  expect(JSON.parse(JSON.stringify(presentHandoff.result.backup))).toEqual({
    kind: "captured",
    commentId: "500",
    bodyDigest: sha256(body),
    updatedAt: "2026-11-21T09:30:00Z",
  })
  const savedBackup = z.strictObject({ body: z.string().nullable(), receipt: backupReceiptSchema }).parse(
    JSON.parse(await readFile(join(root, "backup-present", "replay", "previous-comment.json"), "utf8")),
  )
  if (savedBackup.body === null) throw new Error("the saved backup body is absent")
  expect(savedBackup.body).toBe(body)
  if (savedBackup.receipt.kind === "captured") {
    expect(sha256(savedBackup.body)).toBe(String(savedBackup.receipt.bodyDigest))
  } else throw new Error("unreachable")

  // Truncation cuts at a code-point boundary, so the saved bytes never exceed the 60,000-byte cap.
  // The 49-byte prefix makes the cap land mid-character inside the 3-byte run.
  const longBody = `${marker}\nx${"あ".repeat(20_000)}y`
  expect(Buffer.byteLength(longBody, "utf8")).toBeGreaterThan(60_000)
  const truncated = apiFetch({
    pull: { response: pullFixture(commits.baseSha, commits.defectSha) },
    comments: { list: [{ id: 500, body: longBody, created_at: "2026-11-21T09:00:00Z", updated_at: "2026-11-21T09:30:00Z", user: botUser }] },
  })
  const truncatedOutcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out: join(root, "backup-truncated") }, {
    github: createGitHubReader({ GITHUB_TOKEN: "pr-review-token" }, { fetch: truncated.fetchImpl, gitRemoteUrl: () => origin, clock: manualClock() }),
    execution,
    progress: () => {},
    model: () => configuration,
    modelIdentity: testModelIdentity,
    budget: freshBudget(),
    runWorker: worker,
  })
  expect(truncatedOutcome.outcome.kind).toBe("failed")
  const truncatedBody = (JSON.parse(await readFile(join(root, "backup-truncated", "replay", "previous-comment.json"), "utf8")) as { body: string }).body
  expect(Buffer.byteLength(truncatedBody, "utf8")).toBeLessThanOrEqual(60_000)
  // The character straddling the cap is dropped whole, so the cut stays clean.
  expect(truncatedBody).toBe(`${marker}\nx${"あ".repeat(19_983)}`)
  const truncatedReceipt = (await readHandoff(join(root, "backup-truncated"))).result.backup
  if (truncatedReceipt.kind === "captured") {
    expect(sha256(truncatedBody)).toBe(truncatedReceipt.bodyDigest)
  } else throw new Error("unreachable")

  // A classified comment-list failure keeps its own code instead of flattening to unavailable.
  const crossOrigin: FetchLike = async (input) => {
    const url = String(input)
    if (url === REPO_URL) return jsonResponse({ id: 123456789, full_name: REPOSITORY })
    if (url === PULLS_URL) return jsonResponse(pullFixture(commits.baseSha, commits.defectSha))
    if (url === COMMENTS_URL) {
      return jsonResponse(Array.from({ length: 100 }, (_, index) => ({
        id: index + 1, body: "discussion", created_at: "2026-11-21T09:00:00Z", updated_at: "2026-11-21T09:30:00Z", user: botUser,
      })), {
        link: `<https://example.invalid/comments?page=2>; rel="next"`,
      })
    }
    throw new Error(`unexpected request: ${url}`)
  }
  const crossOriginOutcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out: join(root, "backup-cross-origin") }, {
    github: createGitHubReader({ GITHUB_TOKEN: "pr-review-token" }, { fetch: crossOrigin, gitRemoteUrl: () => origin, clock: manualClock() }),
    execution,
    progress: () => {},
    model: () => configuration,
    modelIdentity: testModelIdentity,
    budget: freshBudget(),
    runWorker: worker,
  })
  expect(crossOriginOutcome.outcome.kind).toBe("failed")
  expect((await readHandoff(join(root, "backup-cross-origin"))).result.backup).toEqual({ kind: "unavailable", code: "comment-list-limit" })

  const unavailable = apiFetch({
    pull: { response: pullFixture(commits.baseSha, commits.defectSha) },
    comments: { status: 503 },
  })
  const unavailableOutcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out: join(root, "backup-unavailable") }, {
    github: createGitHubReader({ GITHUB_TOKEN: "pr-review-token" }, { fetch: unavailable.fetchImpl, gitRemoteUrl: () => origin, clock: manualClock() }),
    execution,
    progress: () => {},
    model: () => configuration,
    modelIdentity: testModelIdentity,
    budget: freshBudget(),
    runWorker: worker,
  })
  expect(unavailableOutcome.outcome.kind).toBe("failed")
  expect((await readHandoff(join(root, "backup-unavailable"))).result.backup).toEqual({ kind: "unavailable", code: "github-unavailable" })
  expect(unavailableOutcome.exitCode).toBe(1)
  expect(unavailable.requests.filter((url) => url === COMMENTS_URL)).toHaveLength(3)
})

test("an Actions run without model configuration fails initialization before capture", async () => {
  const eventRoot = await mkdtemp(join(tmpdir(), "pr-review-event-"))
  try {
    const eventPath = join(eventRoot, "event.json")
    await writeFile(eventPath, JSON.stringify({ action: "opened", pull_request: { number: 17 } }))
    const env: NodeJS.ProcessEnv = {
      GITHUB_REPOSITORY: REPOSITORY,
      GITHUB_REPOSITORY_ID: "123456789",
      GITHUB_RUN_ID: "987654321",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_TOKEN: "actions-token",
    }
    const execution = (await readExecutionContext(env, freshBudget(), { fetch: apiFetch({}).fetchImpl }, { pr: 17 })).execution
    const api = apiFetch({ pull: { response: pullFixture(commits.baseSha, commits.defectSha) } })
    const github = createGitHubReader(env, { fetch: api.fetchImpl, gitRemoteUrl: () => origin, clock: manualClock() })
    const outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out: join(root, "model-config-failed") }, {
      github,
      execution,
      progress: () => {},
      model: () => { throw new Error("REVIEW_MODEL_BASE_URL is required") },
      modelIdentity: (): never => { throw new Error("REVIEW_MODEL_BASE_URL is required") },
      budget: freshBudget(),
      runWorker: worker,
    })
    expect(outcome.outcome.kind).toBe("failed")
    if (outcome.outcome.kind !== "failed") throw new Error("unreachable")
    expect(outcome.outcome.failure.code).toBe("model-config")
    expect(outcome.outcome.failure.stage).toBe("initialization")
    expect(outcome.exitCode).toBe(1)
    expect(api.requests).toEqual([])
  } finally {
    await rm(eventRoot, { recursive: true, force: true })
  }
})

test("a PR review runs end to end on the production system clock", async () => {
  const execution = await localExecution()
  const api = apiFetch({ pull: { response: pullFixture(commits.baseSha, commits.defectSha) } })
  // No injected clock: the reader and the budget use the real monotonic clock, whose fractional
  // milliseconds must survive every subprocess boundary without ERR_INVALID_ARG_TYPE.
  const github = createGitHubReader({ GITHUB_TOKEN: "pr-review-token" }, { fetch: api.fetchImpl, gitRemoteUrl: () => origin })
  const outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out: join(root, "system-clock") }, {
    github,
    execution,
    progress: () => {},
    model: () => configuration,
    modelIdentity: testModelIdentity,
    budget: createBudget(systemClock, 300_000),
    runWorker: worker,
  })
  expect(outcome.outcome.kind).toBe("reviewed")
  expect(outcome.exitCode).toBe(0)
})

test("PR export runs Git in a credential-free environment while the fetch carries only the askpass token", async () => {
  const shimRoot = await mkdtemp(join(tmpdir(), "pr-review-shim-"))
  const realGit = Bun.which("git") ?? "/usr/bin/git"
  const recordPath = join(shimRoot, "child-env.txt")
  const shimPath = join(shimRoot, "git")
  await writeFile(shimPath, `#!/bin/sh\n{ printf 'COMMAND\\n'; env; printf '\\n'; } >> "${recordPath}"\nexec "${realGit}" "$@"\n`, { mode: 0o700 })
  const hostileObjectDir = join(shimRoot, "hostile-objects")
  await mkdir(hostileObjectDir)
  const previousPath = process.env.PATH
  const previous: Record<string, string | undefined> = {
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    GIT_OBJECT_DIRECTORY: process.env.GIT_OBJECT_DIRECTORY,
    GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
    GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0,
    GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0,
  }
  const restore = (): void => {
    process.env.PATH = previousPath
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  // The shim sits first on PATH, so every Git child of this run records the environment it
  // actually received while still delegating to the real Git. The ambient environment is hostile:
  // an inherited GIT_OBJECT_DIRECTORY would break every export command, and an inherited token or
  // config would leak into it.
  process.env.PATH = `${shimRoot}:${previousPath ?? ""}`
  process.env.GITHUB_TOKEN = "ambient-leak-token"
  process.env.GIT_OBJECT_DIRECTORY = hostileObjectDir
  process.env.GIT_CONFIG_COUNT = "1"
  process.env.GIT_CONFIG_KEY_0 = "core.ambient"
  process.env.GIT_CONFIG_VALUE_0 = "leaked"
  const fetchEnv: GitObservation[] = []
  let outcome: Awaited<ReturnType<typeof runPrReview>>
  try {
    const execution = await localExecution()
    const api = apiFetch({ pull: { response: pullFixture(commits.baseSha, commits.defectSha) } })
    const github = createGitHubReader({ GITHUB_TOKEN: "pr-review-token" }, {
      fetch: api.fetchImpl,
      gitRemoteUrl: () => origin,
      clock: manualClock(),
      observeGit: (invocation) => fetchEnv.push(invocation),
    })
    outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out: join(root, "credential-free-export") }, {
      github,
      execution,
      progress: () => {},
      model: () => configuration,
      modelIdentity: testModelIdentity,
      budget: freshBudget(),
      runWorker: worker,
    })
  } finally {
    restore()
  }
  // The run itself proves the export children never saw the hostile ambient values.
  expect(outcome.outcome.kind).toBe("reviewed")

  const blocks = (await readFile(recordPath, "utf8")).split("\n\n").filter((block) => block.trim() !== "")
  const exportEnvironments: Array<Map<string, string>> = []
  const fetchEnvironments: Array<Map<string, string>> = []
  for (const block of blocks) {
    const lines = block.split("\n")
    const env = new Map<string, string>()
    for (const line of lines.slice(1)) {
      const at = line.indexOf("=")
      if (at > 0) env.set(line.slice(0, at), line.slice(at + 1))
    }
    if (env.has("REVIEW_GIT_ASKPASS_TOKEN")) fetchEnvironments.push(env)
    else exportEnvironments.push(env)
  }
  expect(fetchEnvironments.length).toBeGreaterThan(0)
  expect(exportEnvironments.length).toBeGreaterThan(0)
  for (const env of fetchEnvironments) {
    expect(env.get("REVIEW_GIT_ASKPASS_TOKEN")).toBe("pr-review-token")
    expect(env.has("GITHUB_TOKEN")).toBe(false)
    expect(env.has("GIT_OBJECT_DIRECTORY")).toBe(false)
    expect(env.has("GIT_CONFIG_COUNT")).toBe(false)
  }
  for (const env of exportEnvironments) {
    // /bin/sh adds PWD, SHLVL, and sometimes _ to its own environment, so the recorded keys
    // ignore exactly those three shell additions.
    const keys = [...env.keys()].filter((key) => key !== "PWD" && key !== "_" && key !== "SHLVL").sort()
    expect(keys).toEqual(env.has("GIT_CONFIG_COUNT") ? ["GIT_ATTR_NOSYSTEM", "GIT_CONFIG_COUNT", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "PATH"] : ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "PATH"])
    expect(env.has("GITHUB_TOKEN")).toBe(false)
    expect(env.has("GIT_OBJECT_DIRECTORY")).toBe(false)
    if (env.has("GIT_CONFIG_COUNT")) expect(env.get("GIT_CONFIG_COUNT")).toBe("0")
  }
  // The askpass exchange happens for the fetch and the remote URL carries no credentials.
  const fetchInvocation = fetchEnv.find(({ args }) => args.includes("fetch"))
  expect(fetchInvocation).toBeDefined()
  expect(fetchInvocation?.args.find((arg) => arg === origin)).toBeDefined()
  for (const arg of fetchInvocation?.args ?? []) expect(arg).not.toContain("@")
  expect(fetchInvocation?.env.REVIEW_GIT_ASKPASS_TOKEN).toBe("pr-review-token")
  await rm(shimRoot, { recursive: true, force: true })
})

test("an intentionally excluded-only change skips without ever loading the model credential", async () => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "pr-review-omitted-"))
  const spawn = (args: string[]): string => {
    const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" })
    if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr))
    return new TextDecoder().decode(result.stdout).trim()
  }
  try {
    const repo = join(fixtureRoot, "repo")
    await mkdir(repo)
    spawn(["init", "--quiet", "--initial-branch=main", repo])
    await writeFile(join(repo, "src.txt"), "one\n")
    spawn(["-C", repo, "add", "-A"])
    spawn(["-C", repo, "-c", "user.name=PR Review Test", "-c", "user.email=pr@example.invalid", "commit", "--quiet", "-m", "base"])
    const baseSha = spawn(["-C", repo, "rev-parse", "HEAD"])
    await mkdir(join(repo, "secrets"))
    await writeFile(join(repo, "secrets/token.txt"), "credential-like\n")
    spawn(["-C", repo, "add", "-A"])
    spawn(["-C", repo, "-c", "user.name=PR Review Test", "-c", "user.email=pr@example.invalid", "commit", "--quiet", "-m", "head"])
    const headSha = spawn(["-C", repo, "rev-parse", "HEAD"])
    const bareOrigin = join(fixtureRoot, "origin.git")
    spawn(["clone", "--bare", "--quiet", repo, bareOrigin])
    spawn(["-C", bareOrigin, "config", "uploadpack.allowAnySHA1InWant", "true"])

    const execution = await localExecution()
    const api = apiFetch({ pull: { response: pullFixture(baseSha, headSha) } })
    const github = createGitHubReader({ GITHUB_TOKEN: "pr-review-token" }, { fetch: api.fetchImpl, gitRemoteUrl: () => bareOrigin, clock: manualClock() })
    const outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out: join(root, "all-omitted") }, {
      github,
      execution,
      progress: () => {},
      model: failingModel,
      modelIdentity: testModelIdentity,
      budget: freshBudget(),
      runWorker: async (): Promise<RuntimeResult> => { throw new Error("the model must not start for an all-omitted change") },
    })
    expect(outcome.outcome.kind).toBe("skipped")
    if (outcome.outcome.kind !== "skipped") throw new Error("unreachable")
    expect(outcome.outcome.reason).toBe("all-paths-excluded")
    const replay = JSON.parse(await readFile(join(root, "all-omitted/replay/result.json"), "utf8"))
    expect(replay.coverage.excludedPaths).toMatchObject([{ path: "secrets/token.txt", reason: "security-policy" }])
    expect(replay.coverage.incompletePaths).toEqual([])
    expect(outcome.exitCode).toBe(0)
    expect((await readHandoff(join(root, "all-omitted"))).manifest.routing).toEqual(configuration.routing)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test("coverage translation bounds every array, records exact overflow counts, and forces partial", () => {
  const untouched = boundCoverageForPublication({ includedPaths: ["a.java"], excludedPaths: [], incompletePaths: [], unverifiedCandidateIds: [], unpublishedCandidateIds: [], notes: ["kept"] })
  expect(untouched.truncated).toBe(false)
  expect(untouched.coverage.notes).toEqual(["kept"])

  const overflowing = boundCoverageForPublication({
    includedPaths: Array.from({ length: 2_050 }, (_, index) => `src/included-${index}.java`),
    excludedPaths: [], incompletePaths: Array.from({ length: 2_050 }, (_, index) => ({ path: `src/omitted-${index}.java`, reason: "snapshot-limit" as const })),
    unverifiedCandidateIds: Array.from({ length: 9 }, (_, index) => `C-${index}`),
    unpublishedCandidateIds: [],
    notes: [],
  })
  expect(overflowing.truncated).toBe(true)
  expect(overflowing.coverage.includedPaths).toHaveLength(2_000)
  expect(overflowing.coverage.unverifiedCandidateIds).toHaveLength(8)
  // The omitted array reserves a description slot per overflowing kind, then carries the exact
  // dropped-entry counts, which also makes the derived status partial.
  expect(overflowing.coverage.incompletePaths.map(({ path }) => path).slice(0, 1_997)).toEqual(Array.from({ length: 1_997 }, (_, index) => `src/omitted-${index}.java`))
  const descriptions = overflowing.coverage.incompletePaths.map(({ path }) => path).slice(1_997)
  expect(descriptions).toHaveLength(3)
  expect(descriptions.some((note) => note === "publication/includedPaths/50-entries-in-replay")).toBe(true)
  expect(descriptions.some((note) => note === "publication/incompletePaths/53-entries-in-replay")).toBe(true)
  expect(descriptions.some((note) => note === "publication/unverifiedCandidateIds/1-entries-in-replay")).toBe(true)

  const notesOverflow = boundCoverageForPublication({
    includedPaths: [],
    excludedPaths: [], incompletePaths: [],
    unverifiedCandidateIds: [],
    unpublishedCandidateIds: [],
    notes: Array.from({ length: 129 }, (_, index) => `note ${index}`),
  })
  expect(notesOverflow.truncated).toBe(true)
  expect(notesOverflow.coverage.notes).toHaveLength(128)
  expect(notesOverflow.coverage.incompletePaths.map(({ path }) => path)).toHaveLength(1)
  expect(notesOverflow.coverage.incompletePaths.map(({ path }) => path)[0]!.includes("publication/notes/1-entries-in-replay")).toBe(true)

  // A non-overflowing omitted array that descriptions would push over its cap overflows in its
  // own right, so the mixed boundary stays inside every publication cap.
  const mixed = boundCoverageForPublication({
    includedPaths: Array.from({ length: 2_001 }, (_, index) => `src/included-${index}.java`),
    excludedPaths: [], incompletePaths: Array.from({ length: 2_000 }, (_, index) => ({ path: `src/omitted-${index}.java`, reason: "snapshot-limit" as const })),
    unverifiedCandidateIds: [],
    unpublishedCandidateIds: [],
    notes: [],
  })
  expect(mixed.truncated).toBe(true)
  expect(mixed.coverage.includedPaths).toHaveLength(2_000)
  expect(mixed.coverage.incompletePaths.map(({ path }) => path)).toHaveLength(2_000)
  expect(mixed.coverage.incompletePaths.map(({ path }) => path).filter((entry) => entry.startsWith("src/omitted-"))).toHaveLength(1_998)
  expect(mixed.coverage.incompletePaths.map(({ path }) => path).some((entry) => entry === "publication/includedPaths/1-entries-in-replay")).toBe(true)
  expect(mixed.coverage.incompletePaths.map(({ path }) => path).some((entry) => entry === "publication/incompletePaths/2-entries-in-replay")).toBe(true)
})

test("a partial caused only by pending tool reads stays advisory", async () => {
  const execution = await localExecution()
  const api = apiFetch({ pull: { response: pullFixture(commits.baseSha, commits.defectSha) } })
  const github = createGitHubReader({ GITHUB_TOKEN: "pr-review-token" }, { fetch: api.fetchImpl, gitRemoteUrl: () => origin, clock: manualClock() })
  const pendingRead: RuntimeResult = {
    ...completed([candidate], [keep]),
    readBudget: {
      consumedBytes: 100,
      truncated: false,
      exhausted: false,
      records: [{
        sessionID: "session", callID: "call", tool: "read", firstLine: null, lastLine: null, path: "src/example/OrderService.java",
        limit: 1_024, status: "completed", returnedBytes: 100, truncated: false, pending: true,
      }],
    },
  }
  const outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out: join(root, "pending-reads") }, {
    github,
    execution,
    progress: () => {},
    model: () => configuration,
    modelIdentity: testModelIdentity,
    budget: freshBudget(),
    runWorker: async () => pendingRead,
  })
  expect(outcome.outcome.kind).toBe("reviewed")
  if (outcome.outcome.kind !== "reviewed") throw new Error("unreachable")
  expect(outcome.outcome.result.status).toBe("partial")
  expect(outcome.outcome.result.stageErrors).toEqual([])
  expect(outcome.exitCode).toBe(0)
})

const failedSessionRuntime = (options: {
  code: Failure["code"]
  discoveryText: string
  verificationText: string | null
  cleanup: RuntimeResult["cleanup"]
}): RuntimeResult => {
  const sessions: RuntimeResult["sessions"] = [{
    name: "discover", status: "complete", text: options.discoveryText,
    usage: knownUsage(5, 2), durationMs: 10,
  }]
  if (options.verificationText !== null) {
    sessions.push({ name: "verify", status: "complete", text: options.verificationText, usage: knownUsage(7, 3), durationMs: 12 })
  }
  return {
    status: "timeout",
    error: "worker exceeded the analysis deadline",
    code: options.code,
    sessions,
    usage: { kind: "unknown", reason: "active session usage was not settled" },
    readBudget: emptyReadBudget(),
    cleanup: options.cleanup,
    checkpointSequence: 3,
    submissions: [],
    requests: { records: [{ sequence: 1, phase: "discovery", sessionId: "session", kind: "primary", attempt: 1, startedAt: "2026-11-21T00:00:01.000Z", finishedAt: null, status: null, outcome: "started" }], capped: false },
    phaseDeadlines: null,
  }
}

async function reviewWithFailingRuntime(runtime: RuntimeResult, outName: string) {
  const execution = await localExecution()
  const api = apiFetch({ pull: { response: pullFixture(commits.baseSha, commits.defectSha) } })
  const github = createGitHubReader({ GITHUB_TOKEN: "pr-review-token" }, { fetch: api.fetchImpl, gitRemoteUrl: () => origin, clock: manualClock() })
  return runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out: join(root, outName) }, {
    github,
    execution,
    progress: () => {},
    model: () => configuration,
    modelIdentity: testModelIdentity,
    budget: freshBudget(),
    runWorker: async () => runtime,
  })
}

test("a verification timeout preserves the validated discovery checkpoint as a red partial", async () => {
  const runtime = failedSessionRuntime({
    code: "verification-timeout",
    discoveryText: JSON.stringify({ candidates: [candidate] }),
    verificationText: null,
    cleanup: { hostClosed: false, forced: true },
  })
  const outcome = await reviewWithFailingRuntime(runtime, "verification-timeout")
  expect(outcome.outcome.kind).toBe("reviewed")
  if (outcome.outcome.kind !== "reviewed") throw new Error("unreachable")
  expect(outcome.outcome.result.status).toBe("partial")
  expect(outcome.outcome.result.issues).toEqual([])
  expect(outcome.outcome.result.coverage.unverifiedCandidateIds).toEqual(["C-1"])
  expect(outcome.outcome.result.stageErrors).toEqual([{ code: "verification-timeout", stage: "verification", message: "worker exceeded the analysis deadline" }])
  expect(outcome.exitCode).toBe(1)
  const requests = JSON.parse(await readFile(join(outcome.runDirectory, "requests.json"), "utf8"))
  expect(requests.requests.records).toHaveLength(1)
  expect(requests.requests.records[0]).toMatchObject({ phase: "discovery", kind: "primary", attempt: 1 })
  expect(JSON.parse(await readFile(join(outcome.runDirectory, "candidates.json"), "utf8"))).toHaveLength(1)
  expect(JSON.parse(await readFile(join(outcome.runDirectory, "result.json"), "utf8"))).toEqual(outcome.outcome.result)
})

test("a request cap alone is an advisory partial", async () => {
  const runtime = failedSessionRuntime({
    code: "request-budget",
    discoveryText: JSON.stringify({ candidates: [candidate] }),
    verificationText: null,
    cleanup: { hostClosed: true, forced: false },
  })
  if (runtime.status === "complete") throw new Error("invalid fixture")
  runtime.status = "failed"
  const outcome = await reviewWithFailingRuntime(runtime, "request-budget")
  expect(outcome.outcome.kind).toBe("reviewed")
  if (outcome.outcome.kind !== "reviewed") throw new Error("unreachable")
  expect(outcome.outcome.result.status).toBe("partial")
  expect(outcome.outcome.result.coverage.unverifiedCandidateIds).toEqual(["C-1"])
  expect(outcome.outcome.result.stageErrors[0]?.code).toBe("request-budget")
  expect(outcome.exitCode).toBe(0)
})

test("a cleanup failure after validated verification keeps the accepted finds as a red partial", async () => {
  const runtime = failedSessionRuntime({
    code: "cleanup-failed",
    discoveryText: JSON.stringify({ candidates: [candidate] }),
    verificationText: JSON.stringify({ verifications: [keep] }),
    cleanup: { hostClosed: false, forced: false },
  })
  if (runtime.status === "complete") throw new Error("invalid fixture")
  runtime.status = "failed"
  runtime.error = "SDK host cleanup failed"
  const outcome = await reviewWithFailingRuntime(runtime, "cleanup-failed")
  expect(outcome.outcome.kind).toBe("reviewed")
  if (outcome.outcome.kind !== "reviewed") throw new Error("unreachable")
  expect(outcome.outcome.result.status).toBe("partial")
  expect(outcome.outcome.result.issues).toHaveLength(1)
  expect(outcome.outcome.result.issues[0]?.candidate.id).toBe("C-1")
  expect(outcome.outcome.result.coverage.unverifiedCandidateIds).toEqual([])
  expect(outcome.outcome.result.stageErrors[0]?.code).toBe("cleanup-failed")
  expect(outcome.exitCode).toBe(1)
})

test("a discovery timeout without validated work fails the review with its typed code", async () => {
  const runtime: RuntimeResult = {
    status: "timeout",
    error: "worker exceeded the analysis deadline",
    code: "discovery-timeout",
    sessions: [{ name: "discover", status: "interrupted", error: "the phase deadline elapsed before the session settled", code: "discovery-timeout", usage: { kind: "unknown", reason: "active session usage was not settled" } }],
    usage: { kind: "unknown", reason: "worker did not settle usage before the deadline" },
    readBudget: emptyReadBudget(),
    cleanup: { hostClosed: false, forced: true },
    checkpointSequence: 2,
    submissions: [{ name: "discover", sessionId: "session", submission: { kind: "acceptance-unknown", sessionId: "session", promptDigest: sha256("prompt") as Sha256 } }],
    requests: { records: [], capped: false },
    phaseDeadlines: null,
  }
  const outcome = await reviewWithFailingRuntime(runtime, "discovery-timeout")
  expect(outcome.outcome.kind).toBe("failed")
  if (outcome.outcome.kind !== "failed") throw new Error("unreachable")
  expect(outcome.outcome.failure.code).toBe("discovery-timeout")
  expect(outcome.outcome.failure.stage).toBe("discovery")
  expect(outcome.exitCode).toBe(1)
})

test("a real hung worker finishes inside the run budget and exports no sentinels", async () => {
  // The full real orchestration: real capture against injected API metadata, real Git fetch of
  // fixed objects through the askpass route, real export, and the production isolated worker
  // stalled on a loopback provider. The run must end inside its budget with the process group
  // gone, and no sentinel credential may survive into the replay export.
  const stallRoot = await mkdtemp(join(tmpdir(), "pr-review-stall-"))
  const api = apiFetch({ pull: { response: pullFixture(commits.baseSha, commits.defectSha) } })
  const tracked = trackFixedRepository(createGitHubReader({ GITHUB_TOKEN: "pr-review-sentinel-token" }, {
    fetch: api.fetchImpl,
    gitRemoteUrl: () => origin,
  }))
  let requests = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => {
    requests++
    return new Promise<Response>(() => {})
  } })
  const out = join(root, "real-hung-worker")
  try {
    const execution = await localExecution()
    const started = Date.now()
    const outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out }, {
      github: tracked.github,
      execution,
      progress: () => {},
      model: () => ({
        apiKey: "model-sentinel-key",
        routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "stalled" } }),
      }),
      modelIdentity: () => resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_ID: "stalled", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1` } }),
      budget: createBudget(systemClock, 20_000),
    })
    const elapsed = Date.now() - started
    expect(requests).toBeGreaterThan(0)
    expect(outcome.outcome.kind).toBe("failed")
    if (outcome.outcome.kind !== "failed") throw new Error("unreachable")
    expect(["discovery-timeout", "verification-timeout"]).toContain(outcome.outcome.failure.code)
    expect(outcome.exitCode).toBe(1)
    expect(outcome.outcome.failure.stage).toBe("discovery")
    // The run finished inside its own budget even though the provider never answered.
    expect(elapsed).toBeLessThan(25_000)
    expect(tracked.disposals()).toBe(1)
    await expect(lstat(tracked.directory())).rejects.toMatchObject({ code: "ENOENT" })
    const scan = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) await scan(path)
        else if (entry.isFile()) {
          const text = await readFile(path, "utf8")
          expect(text).not.toContain("model-sentinel-key")
          expect(text).not.toContain("pr-review-sentinel-token")
        }
      }
    }
    await scan(outcome.runDirectory)
  } finally {
    await tracked.cleanup()
    await server.stop(true)
    await rm(stallRoot, { recursive: true, force: true })
  }
}, 60_000)

test("invalid verification text under a recoverable runtime stop fails instead of a partial", async () => {
  // The worker reports a cleanup failure, but the completed verification text is invalid: the
  // parent's schema rejection outranks the recoverable stop, so no partial is published.
  const runtime: RuntimeResult = {
    status: "failed",
    error: "SDK host cleanup failed",
    code: "cleanup-failed",
    sessions: [
      { name: "discover", status: "complete", text: JSON.stringify({ candidates: [candidate] }), usage: knownUsage(5, 2), durationMs: 10 },
      { name: "verify", status: "complete", text: "not json", usage: knownUsage(7, 3), durationMs: 12 },
    ],
    usage: knownUsage(12, 5), readBudget: emptyReadBudget(),
    cleanup: { hostClosed: false, forced: false },
    checkpointSequence: 2, submissions: [], requests: { records: [], capped: false }, phaseDeadlines: null,
  }
  const outcome = await reviewWithFailingRuntime(runtime, "invalid-verification")
  expect(outcome.outcome.kind).toBe("failed")
  if (outcome.outcome.kind !== "failed") throw new Error("unreachable")
  expect(outcome.outcome.failure.code).toBe("model-format")
  expect(outcome.outcome.failure.stage).toBe("verification")
  expect(outcome.exitCode).toBe(1)
  // The validated discovery evidence is still retained in replay.
  expect(JSON.parse(await readFile(join(outcome.runDirectory, "candidates.json"), "utf8"))).toHaveLength(1)
  expect(JSON.parse(await readFile(join(outcome.runDirectory, "verifications.json"), "utf8"))).toEqual([])
})

test("a session with the wrong phase name never contributes a checkpoint", async () => {
  const runtime: RuntimeResult = {
    status: "timeout",
    error: "worker exceeded the analysis deadline",
    code: "verification-timeout",
    sessions: [
      { name: "discover", status: "complete", text: JSON.stringify({ candidates: [candidate] }), usage: knownUsage(5, 2), durationMs: 10 },
      { name: "title", status: "complete", text: JSON.stringify({ verifications: [keep] }), usage: knownUsage(7, 3), durationMs: 12 },
    ],
    usage: { kind: "unknown", reason: "active session usage was not settled" }, readBudget: emptyReadBudget(),
    cleanup: { hostClosed: false, forced: true },
    checkpointSequence: 2, submissions: [], requests: { records: [], capped: false }, phaseDeadlines: null,
  }
  const outcome = await reviewWithFailingRuntime(runtime, "wrong-phase-name")
  expect(outcome.outcome.kind).toBe("failed")
  if (outcome.outcome.kind !== "failed") throw new Error("unexpected phase metadata must fail closed")
  expect(outcome.outcome.failure.code).toBe("model-format")

})

test("fully verified empty work under a cleanup failure stays a red partial", async () => {
  const runtime: RuntimeResult = {
    status: "failed",
    error: "SDK host cleanup failed",
    code: "cleanup-failed",
    sessions: [
      { name: "discover", status: "complete", text: JSON.stringify({ candidates: [] }), usage: knownUsage(5, 2), durationMs: 10 },
    ],
    usage: knownUsage(5, 2), readBudget: emptyReadBudget(),
    cleanup: { hostClosed: false, forced: false },
    checkpointSequence: 2, submissions: [], requests: { records: [], capped: false }, phaseDeadlines: null,
  }
  const outcome = await reviewWithFailingRuntime(runtime, "verified-empty-cleanup")
  expect(outcome.outcome.kind).toBe("reviewed")
  if (outcome.outcome.kind !== "reviewed") throw new Error("unreachable")
  expect(outcome.outcome.result.status).toBe("partial")
  expect(outcome.outcome.result.issues).toEqual([])
  expect(outcome.outcome.result.coverage.unverifiedCandidateIds).toEqual([])
  expect(outcome.outcome.result.stageErrors.map((error) => error.code)).toContain("cleanup-failed")
  expect(JSON.parse(await readFile(join(outcome.runDirectory, "sessions.json"), "utf8")).map(({ name }: { name: string }) => name)).toEqual(["discover"])
  expect(outcome.exitCode).toBe(1)
})

test("an outright model failure keeps its code when the host close also fails", async () => {
  const runtime: RuntimeResult = {
    status: "failed",
    error: "provider rejected the request authentication",
    code: "model-auth",
    sessions: [
      { name: "discover", status: "failed", error: "provider rejected the request authentication", code: "model-auth", usage: { kind: "unknown", reason: "active session usage was not settled" } },
    ],
    usage: { kind: "unknown", reason: "worker usage was not settled" }, readBudget: emptyReadBudget(),
    cleanup: { hostClosed: false, forced: false, closeFailure: "the SDK host close failed after the model failure" },
    checkpointSequence: 1, submissions: [], requests: { records: [], capped: false }, phaseDeadlines: null,
  }
  const outcome = await reviewWithFailingRuntime(runtime, "auth-close-failure")
  expect(outcome.outcome.kind).toBe("failed")
  if (outcome.outcome.kind !== "failed") throw new Error("unreachable")
  expect(outcome.outcome.failure.code).toBe("model-auth")
  expect(outcome.exitCode).toBe(1)
  // The close failure is recorded beside the primary outcome instead of erasing it.
  const cleanup = JSON.parse(await readFile(join(outcome.runDirectory, "cleanup.json"), "utf8"))
  expect(cleanup.closeFailure).toContain("SDK host close failed")
  expect(cleanup.hostClosed).toBe(false)
})

test("a cleanup failure after validated verification retains the verifications in replay", async () => {
  const runtime = failedSessionRuntime({
    code: "cleanup-failed",
    discoveryText: JSON.stringify({ candidates: [candidate] }),
    verificationText: JSON.stringify({ verifications: [keep] }),
    cleanup: { hostClosed: false, forced: false },
  })
  if (runtime.status === "complete") throw new Error("invalid fixture")
  runtime.status = "failed"
  runtime.error = "SDK host cleanup failed"
  const outcome = await reviewWithFailingRuntime(runtime, "cleanup-replay-retention")
  expect(outcome.outcome.kind).toBe("reviewed")
  if (outcome.outcome.kind !== "reviewed") throw new Error("unreachable")
  expect(outcome.outcome.result.issues).toHaveLength(1)
  expect(JSON.parse(await readFile(join(outcome.runDirectory, "verifications.json"), "utf8"))).toHaveLength(1)
  expect(JSON.parse(await readFile(join(outcome.runDirectory, "candidates.json"), "utf8"))).toHaveLength(1)
  expect(JSON.parse(await readFile(join(outcome.runDirectory, "result.json"), "utf8"))).toEqual(outcome.outcome.result)
})

test.each(["rejected", "blank", "hanging"] as const)("%s fixed-repository disposal retains the verified work as a red partial", async (mode) => {
  const execution = await localExecution()
  const tracked = trackDefectRepository(async (fixed) => {
    await fixed.dispose()
    if (mode === "hanging") return new Promise<void>(() => {})
    throw new Error(mode === "blank" ? "" : "fixed repository disposal failed")
  })
  try {
    const started = Date.now()
    const outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out: join(root, `dispose-${mode}`) }, {
      github: tracked.github,
      execution,
      progress: () => {},
      model: () => configuration,
      modelIdentity: testModelIdentity,
      budget: createBudget(systemClock, 15_000),
      runWorker: worker,
    })
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(tracked.disposals()).toBe(1)
    await expect(lstat(tracked.directory())).rejects.toMatchObject({ code: "ENOENT" })
    expect(outcome.outcome.kind).toBe("reviewed")
    if (outcome.outcome.kind !== "reviewed") throw new Error("unreachable")
    expect(outcome.outcome.result.status).toBe("partial")
    expect(outcome.outcome.result.stageErrors).toMatchObject([{ code: "cleanup-failed", stage: "cleanup" }])
    expect(outcome.outcome.result.issues).toHaveLength(1)
    expect(outcome.exitCode).toBe(1)
    expect(JSON.parse(await readFile(join(outcome.runDirectory, "result.json"), "utf8"))).toEqual(outcome.outcome.result)
  } finally {
    await tracked.cleanup()
  }
}, 20_000)

test("an exhausted read allowance with no pending pages stays partial locally and on a PR", async () => {
  const runtime = completed([candidate], [keep])
  runtime.readBudget.exhausted = true
  const local = await runReview({ repo, base: commits.baseSha, head: commits.defectSha, out: join(root, "exhausted-local") }, { model: () => configuration, runWorker: async () => runtime })
  const api = apiFetch({ pull: { response: pullFixture(commits.baseSha, commits.defectSha) } })
  const outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out: join(root, "exhausted-pr") }, {
    github: createGitHubReader({ GITHUB_TOKEN: "test" }, { fetch: api.fetchImpl, gitRemoteUrl: () => origin }),
    execution: await localExecution(), progress: () => {}, model: () => configuration, modelIdentity: testModelIdentity,
    budget: freshBudget(), runWorker: async () => runtime,
  })
  expect(local.artifacts.result.status).toBe("partial")
  expect(outcome.outcome.kind).toBe("reviewed")
  if (outcome.outcome.kind !== "reviewed") throw new Error("expected usable partial")
  expect(outcome.outcome.result.status).toBe("partial")
  expect(outcome.outcome.result.coverage.notes).toContain("The tool read budget was exhausted.")
  expect(outcome.exitCode).toBe(0)
})

test("the replay export preserves every request, submission, and phase deadline", async () => {
  const runtime = completed([candidate], [keep])
  runtime.requests.records.push({ sequence: 1, phase: "discovery", sessionId: "discover", kind: "primary", attempt: 1,
    startedAt: "2026-11-21T10:00:00Z", finishedAt: "2026-11-21T10:00:01Z", status: 200, outcome: "response" })
  runtime.submissions = [{ name: "discover", sessionId: "discover", submission: { kind: "accepted", sessionId: "discover", userMessageId: "user-1", promptDigest: sha256("prompt") as Sha256 } }]
  runtime.phaseDeadlines = { prepareInitEpochMs: 60_000, discoveryEpochMs: 180_000, analysisStopEpochMs: 290_000, workerKillEpochMs: 298_000, finalEpochMs: 300_000 }
  const api = apiFetch({ pull: { response: pullFixture(commits.baseSha, commits.defectSha) } })
  const out = join(root, "request-export")
  const outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out }, {
    github: createGitHubReader({ GITHUB_TOKEN: "test" }, { fetch: api.fetchImpl, gitRemoteUrl: () => origin }),
    execution: await localExecution(), progress: () => {}, model: () => configuration, modelIdentity: testModelIdentity,
    budget: freshBudget(), runWorker: async () => runtime,
  })
  expect(outcome.replayIncomplete).toBe(false)
  const exported = JSON.parse(await readFile(join(out, "replay-export", "tool-trace.json"), "utf8"))
  const ledger = JSON.parse(await readFile(join(out, "replay", "requests.json"), "utf8"))
  expect(exported).toMatchObject(ledger)
  expect(exported.requests.records).toHaveLength(1)
})

test.each(["direct", "symlink"] as const)("PR output inside the caller checkout through a %s parent rejects before capture", async (kind) => {
  const parent = kind === "direct" ? repo : join(root, "caller-link")
  if (kind === "symlink") await symlink(repo, parent)
  const out = join(parent, `forbidden-${kind}`)
  const api = apiFetch({ pull: { response: pullFixture(commits.baseSha, commits.defectSha, { draft: true }) } })
  try {
    await expect(runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out }, {
      github: createGitHubReader({ GITHUB_TOKEN: "test" }, { fetch: api.fetchImpl }),
      execution: await localExecution(), progress: () => {}, model: failingModel, modelIdentity: testModelIdentity,
      budget: freshBudget(), callerDirectory: repo,
    })).rejects.toThrow("outside")
    expect(api.requests).toEqual([])
    expect(await lstat(out).then(() => true, () => false)).toBe(false)
  } finally { await rm(out, { recursive: true, force: true }) }
})

test.each(["complete", "partial", "skipped", "preparation-failed", "runtime-failed", "capture-failed", "interrupted"] as const)("the production dispatcher reports a handled %s PR journey", async (journey) => {
  const noChanges = journey === "skipped"
  const api = apiFetch({ pull: { response: pullFixture(commits.baseSha, noChanges ? commits.baseSha : commits.defectSha), notFound: journey === "capture-failed" } })
  const stdout: string[] = []
  const stderr: string[] = []
  const out = join(root, `dispatch-${journey}`)
  const runtime = journey === "interrupted" ? failedSessionRuntime({ code: "verification-timeout", discoveryText: JSON.stringify({ candidates: [candidate] }), verificationText: null, cleanup: { hostClosed: true, forced: false } }) : completed([candidate], [keep])
  if (journey === "partial") runtime.readBudget.exhausted = true
  const verificationSession = runtime.sessions[1]
  if (journey === "runtime-failed" && verificationSession?.status === "complete") verificationSession.text = "{broken JSON"
  const exitCode = await dispatchCommand(["review", "--repository", REPOSITORY, "--pr", "17", "--out", out,
    ...(journey === "preparation-failed" ? ["--config", "absent.json"] : [])], {
    stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
    prDependencies: async () => ({
      github: createGitHubReader({ GITHUB_TOKEN: "test" }, { fetch: api.fetchImpl, gitRemoteUrl: () => origin }),
      execution: await localExecution(), progress: () => {}, model: () => configuration, modelIdentity: testModelIdentity,
      budget: freshBudget(), runWorker: async () => runtime,
    }),
  })
  expect(stdout).toHaveLength(1)
  expect(stderr).toEqual([])
  const summary = JSON.parse(stdout[0]!)
  expect(summary.handoffDirectory).toBe(journey === "capture-failed" ? null : join(await realpath(out), "handoff"))
  const expectedKind = journey.endsWith("failed") ? "failed" : journey === "skipped" ? "skipped" : "reviewed"
  expect(summary.outcome.kind).toBe(expectedKind)
  if (expectedKind === "reviewed") expect(summary.outcome.result.status).toBe(journey === "interrupted" ? "partial" : journey)
  expect(exitCode).toBe(journey.endsWith("failed") || journey === "interrupted" ? 1 : 0)
  if (summary.handoffDirectory !== null) expect((await readHandoff(out)).result.outcome).toEqual(summary.outcome)
})

test.each(["skipped", "preparation-failed"] as const)("a captured canonical body survives the %s path without analysis", async (journey) => {
  const body = `${marker}\nprevious report`
  const api = apiFetch({
    pull: { response: pullFixture(commits.baseSha, commits.defectSha, { draft: journey === "skipped" }) },
    comments: { list: [{ id: 123, body, created_at: "2026-11-21T09:00:00Z", updated_at: "2026-11-21T09:30:00Z", user: botUser }] },
  })
  const out = join(root, `backup-without-analysis-${journey}`)
  const outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: journey === "skipped" ? "review.config.json" : "absent.json", out }, {
    github: createGitHubReader({ GITHUB_TOKEN: "test" }, { fetch: api.fetchImpl, gitRemoteUrl: () => origin }),
    execution: await localExecution(), progress: () => {}, model: failingModel, modelIdentity: testModelIdentity,
    budget: freshBudget(), runWorker: async () => { throw new Error("analysis must not start") },
  })
  expect(outcome.outcome.kind).toBe(journey === "skipped" ? "skipped" : "failed")
  expect((await readHandoff(out)).result.backup.kind).toBe("captured")
  const saved = JSON.parse(await readFile(join(out, "replay-export", "previous-comment.json"), "utf8"))
  expect(saved.body).toBe(body)
  expect(saved.receipt.bodyDigest).toBe(sha256(body))
})

test("the PR dispatcher keeps the last confirmed complete range through partial, failed and stale publications", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pr-scope-"))
  const fixtureRepo = join(directory, "repo")
  const fixtureOrigin = join(directory, "origin.git")
  const git = (...args: string[]) => {
    const child = Bun.spawnSync(["git", "-C", fixtureRepo, ...args], { stdout: "pipe", stderr: "pipe" })
    if (child.exitCode !== 0) throw new Error(new TextDecoder().decode(child.stderr))
    return new TextDecoder().decode(child.stdout).trim()
  }
  await mkdir(fixtureRepo)
  git("init", "--quiet", "--initial-branch=main")
  git("config", "user.name", "Scope Test")
  git("config", "user.email", "scope@example.invalid")
  const commit = (message: string) => { git("add", "-A"); git("commit", "--quiet", "-m", message); return git("rev-parse", "HEAD") }
  try {
    await writeFile(join(fixtureRepo, "A.java"), "class A { int n = 0; }\n")
    await writeFile(join(fixtureRepo, "B.java"), "class B { int n = 0; }\n")
    await writeFile(join(fixtureRepo, "review.config.json"), JSON.stringify({ maxChangedFiles: 1, maxPatchBytes: 262_144, maxSnapshotBytes: 8_388_608 }))
    const base = commit("base")
    await writeFile(join(fixtureRepo, "A.java"), "class A { int n = 1; }\n")
    const firstHead = commit("H1 complete")
    await writeFile(join(fixtureRepo, "A.java"), "class A { int n = 2; }\n")
    await writeFile(join(fixtureRepo, "B.java"), "class B { int n = 2; }\n")
    const secondHead = commit("H2 partial")
    await writeFile(join(fixtureRepo, "A.java"), "class A { int n = 3; }\n")
    const thirdHead = commit("H3 later")
    const cloned = Bun.spawnSync(["git", "clone", "--bare", "--quiet", fixtureRepo, fixtureOrigin], { stdout: "pipe", stderr: "pipe" })
    if (cloned.exitCode !== 0) throw new Error(new TextDecoder().decode(cloned.stderr))
    let currentHead = firstHead
    let currentExecution = scopeExecution("1000")
    let comments: ProductComment[] = []
    let writes = 0
    let failWrite = false
    let staleAfterWrite = false
    const api: FetchLike = async (input) => {
      const url = String(input)
      if (url === REPO_URL) return jsonResponse({ id: 123456789, full_name: REPOSITORY })
      if (url === PULLS_URL) return jsonResponse(pullFixture(base, currentHead))
      if (url === COMMENTS_URL) return jsonResponse(comments.map((comment) => ({ id: Number(comment.id), body: comment.body,
        created_at: comment.createdAt, updated_at: comment.updatedAt, user: botUser })))
      throw new Error(`unexpected scope API read ${url}`)
    }
    const reader = createGitHubReader({ GITHUB_TOKEN: "local-test-token" }, { fetch: api, gitRemoteUrl: () => fixtureOrigin })
    const github: GitHubPublisher = {
      ...reader,
      async readWorkflow() { return { repositoryId: identitySchema.parse({ repositoryId: "123456789", repository: REPOSITORY, pr: 17 }).repositoryId,
        runId: currentExecution.workflowRunId, currentAttempt: currentExecution.attempt, createdAt: currentExecution.triggeredAt,
        attemptStartedAt: currentExecution.startedAt, status: "in_progress", event: "workflow_dispatch" } },
      async readArtifactReceipt() { return { id: "1", name: `ai-code-review-handoff-${currentExecution.workflowRunId}-${currentExecution.attempt}`,
        workflowRunId: currentExecution.workflowRunId, bytes: 1, expired: false, digest: null } },
      async writeComment(input) {
        writes++
        if (failWrite) throw new GitHubError("injected write failure", "github-forbidden", 403)
        const saved: ProductComment = { id: commentIdSchema.parse(input.existingId ?? "501"), authorId: botUser.id.toString(), authorLogin: botUser.login,
          body: input.body, createdAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z" }
        comments = [saved]
        if (staleAfterWrite) currentHead = thirdHead
        return { kind: "confirmed", comment: { ...saved } }
      },
    }
    const firstReview = async (label: string, model = () => configuration) => {
      const stdout: string[] = []
      const out = join(directory, label)
      const exit = await dispatchCommand(["review", "--repository", REPOSITORY, "--pr", "17", "--out", out], {
        env: {}, stdout: (line) => stdout.push(line), stderr: () => {},
        prDependencies: async (_command, budget) => ({ github, execution: currentExecution, progress: () => {}, budget,
          model, modelIdentity: testModelIdentity, runWorker: async () => completed([], []), productCommit: await readProductCommit() }),
      })
      expect(exit).toBe(0)
      expect(stdout).toHaveLength(1)
      const handoff = await readHandoff(out)
      const manifest = JSON.parse(await readFile(join(out, "replay", "manifest.json"), "utf8"))
      return { out, handoff, manifest }
    }
    const publish = async (out: string) => publishReview({ kind: "publish", repository: REPOSITORY, pr: 17,
      packageDirectory: join(out, "handoff"), reviewJobResult: "success" }, { github, execution: currentExecution,
      progress: () => {}, budget: createBudget(systemClock, 120_000), productCommit: await readProductCommit(), programHash: await hashProductSources() })
    const first = await firstReview("H1")
    expect(first.manifest.scope).toMatchObject({ kind: "full", fromSha: base, fallbackReason: "no-checkpoint" })
    expect((await publish(first.out)).exitCode).toBe(0)
    expect(writes).toBe(2)
    const firstState = parseStateBlock(comments[0]!.body)
    expect(firstState.lastCompleteSnapshot?.snapshot.headSha).toBe(firstHead)
    currentExecution = scopeExecution("1001")
    currentHead = secondHead
    const partial = await firstReview("H2")
    expect(partial.handoff.result.outcome).toMatchObject({ kind: "reviewed", result: { status: "partial" } })
    expect(partial.manifest.scope).toMatchObject({ kind: "incremental", fromSha: firstHead, toSha: secondHead })
    expect((await publish(partial.out)).exitCode).toBe(0)
    expect(parseStateBlock(comments[0]!.body).lastCompleteSnapshot).toEqual(firstState.lastCompleteSnapshot)
    currentExecution = scopeExecution("1002")
    currentHead = thirdHead
    const later = await firstReview("H3")
    expect(later.manifest.scope).toMatchObject({ kind: "incremental", fromSha: firstHead, toSha: thirdHead })
    failWrite = true
    expect((await publish(later.out)).exitCode).toBe(1)
    expect(parseStateBlock(comments[0]!.body).lastCompleteSnapshot).toEqual(firstState.lastCompleteSnapshot)
    failWrite = false
    currentExecution = scopeExecution("1003")
    currentHead = secondHead
    const stale = await firstReview("stale")
    staleAfterWrite = true
    expect((await publish(stale.out)).publication).toMatchObject({ kind: "published", freshness: { kind: "stale" } })
    expect(parseStateBlock(comments[0]!.body).lastCompleteSnapshot).toEqual(firstState.lastCompleteSnapshot)
    staleAfterWrite = false
    currentExecution = scopeExecution("1004")
    currentHead = firstHead
    const same = await firstReview("same", failingModel)
    expect(same.handoff.result.outcome.kind).toBe("skipped")
    expect(same.manifest.scope).toMatchObject({ kind: "incremental", fromSha: firstHead, toSha: firstHead })
    expect(same.manifest.changes).toEqual([])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

function scopeExecution(id: string) {
  return actionsExecutionSchema.parse({ kind: "actions", reviewRunId: `gh-${id}-1`, workflowRunId: id, attempt: 1,
    trigger: { kind: "manual" }, triggeredAt: "2026-12-02T00:00:00Z", startedAt: "2026-12-02T00:00:00Z",
    runUrl: `https://github.com/${REPOSITORY}/actions/runs/${id}` })
}

test("the PR flow rechecks the same head and closes a code-fixed finding without changing its ID", async () => {
  const unsafeReason = `${configuration.apiKey} ghp_${"a".repeat(12)}\x07${"b".repeat(12)}`
  let currentExecution = scopeExecution("2000")
  let head = commits.defectSha
  let comments: ProductComment[] = []
  let unknown = false
  const observations: unknown[] = []
  const api: FetchLike = async (input) => {
    const url = String(input)
    if (url === REPO_URL) return jsonResponse({ id: 123456789, full_name: REPOSITORY })
    if (url === PULLS_URL) return jsonResponse(pullFixture(commits.baseSha, head))
    if (url === COMMENTS_URL) return jsonResponse(comments.map((comment) => ({ id: Number(comment.id), body: comment.body,
      created_at: comment.createdAt, updated_at: comment.updatedAt, user: botUser })))
    throw new Error(`unexpected recheck API read ${url}`)
  }
  const reader = createGitHubReader({ GITHUB_TOKEN: "local-test" }, { fetch: api, gitRemoteUrl: () => origin })
  const github: GitHubPublisher = { ...reader,
    async readWorkflow() { return { repositoryId: identitySchema.parse({ repositoryId: "123456789", repository: REPOSITORY, pr: 17 }).repositoryId,
      runId: currentExecution.workflowRunId, currentAttempt: currentExecution.attempt, createdAt: currentExecution.triggeredAt,
      attemptStartedAt: currentExecution.startedAt, status: "in_progress", event: "workflow_dispatch" } },
    async readArtifactReceipt() { return { id: "1", name: `ai-code-review-handoff-${currentExecution.workflowRunId}-${currentExecution.attempt}`,
      workflowRunId: currentExecution.workflowRunId, bytes: 1, expired: false, digest: null } },
    async writeComment(input) {
      const saved: ProductComment = { id: commentIdSchema.parse(input.existingId ?? "601"), authorId: String(botUser.id), authorLogin: botUser.login,
        body: input.body, createdAt: currentExecution.startedAt, updatedAt: currentExecution.startedAt }
      comments = [saved]
      return { kind: "confirmed", comment: saved }
    },
  }
  const journey = async (label: string) => {
    const out = join(root, `recheck-${label}`)
    const outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out }, {
      github, execution: currentExecution, progress: () => {}, model: () => configuration, modelIdentity: testModelIdentity,
      budget: createBudget(systemClock, 600_000), runWorker: async (options) => {
        if (!options.recheck) return completed([candidate], [keep])
        observations.push({ profile: options.phaseDeadlines?.profile, due: options.recheck.due.map(({ id }) => id) })
        const sessions: RuntimeResult["sessions"] = [{ name: "recheck-0", status: "complete", usage: knownUsage(1, 1),
          text: JSON.stringify({ results: options.recheck.due.map((finding) => ({ findingId: finding.id, trackingRevision: finding.trackingRevision,
            snapshot: options.recheck!.snapshot, verdict: unknown ? "unknown" : head === commits.fixSha ? "addressed" : "persists", reason: unsafeReason,
            evidence: unknown ? [] : [{ ...reference, excerpt: head === commits.fixSha ? "      return List.of();" : reference.excerpt }] })) }) }]
        if (options.prompts.length) sessions.push(...completed([], []).sessions)
        return { ...completed([], []), sessions, ...(unknown ? { readBudget: {
          consumedBytes: 130, truncated: true, exhausted: false,
          records: Array.from({ length: 130 }, (_, index) => ({ sessionID: "recheck", callID: `pending-${index}`, tool: "read" as const,
            path: join(options.materialDirectory, "head", reference.path), limit: 1, firstLine: 11, lastLine: 11,
            status: "completed" as const, returnedBytes: 1, truncated: true, pending: true, truncationKind: "line-limit" as const, nextOffset: 11 })),
        } } : {}) }
      },
    })
    expect(outcome.outcome.kind).toBe("reviewed")
    const handoff = await readHandoff(out)
    expect(JSON.stringify(handoff)).not.toContain(configuration.apiKey)
    expect(JSON.stringify(handoff)).not.toContain("ghp_")
    if (handoff.result.outcome.kind !== "reviewed") throw new Error("expected reviewed handoff")
    expect(JSON.parse(await readFile(join(out, "replay/result.json"), "utf8"))).toEqual(handoff.result.outcome.result)
    for (const { code } of handoff.result.outcome.result.followUp.rechecks) {
      if (code.kind === "unknown") {
        expect(code.reason).toBe("[redacted] [redacted]")
        expect(code.lastConclusive?.summary).not.toContain("ghp_")
      } else {
        expect(code.evidence.summary).toBe("[redacted] [redacted]")
        expect(code.evidence.reference).toEqual({ ...reference, excerpt: head === commits.fixSha ? "      return List.of();" : reference.excerpt })
      }
    }
    const publication = await publishReview({ kind: "publish", repository: REPOSITORY, pr: 17, packageDirectory: join(out, "handoff"), reviewJobResult: "success" }, {
      github, execution: currentExecution, progress: () => {}, budget: createBudget(systemClock, 120_000), productCommit: await readProductCommit(), programHash: await hashProductSources(),
    })
    expect(publication.exitCode).toBe(0)
    return { outcome, state: parseStateBlock(comments[0]!.body), out }
  }
  const first = await journey("first")
  const originalId = first.state.findings[0]!.id
  currentExecution = scopeExecution("2001")
  const same = await journey("same")
  expect(same.state.findings[0]?.id).toBe(originalId)
  expect(same.state.findings[0]?.code.kind).toBe("persists")
  expect(same.state.lastCompleteSnapshot?.execution.reviewRunId).toBe(currentExecution.reviewRunId)
  expect(observations).toEqual([{ profile: "old-only", due: [originalId] }])
  unknown = true
  currentExecution = scopeExecution("2002")
  const incomplete = await journey("unknown")
  expect(incomplete.state.findings[0]?.code).toMatchObject({ kind: "unknown", notRun: false })
  expect(incomplete.state.lastCompleteSnapshot).toEqual(same.state.lastCompleteSnapshot)
  if (incomplete.outcome.outcome.kind !== "reviewed") throw new Error("expected reviewed unknown follow-up")
  expect(incomplete.outcome.outcome.result.coverage.notes).toHaveLength(128)
  expect(incomplete.outcome.outcome.result.coverage.incompletePaths.some(({ path }) => path.startsWith("recheck/"))).toBe(true)
  unknown = false
  head = commits.fixSha
  currentExecution = scopeExecution("2003")
  const fixed = await journey("fixed")
  expect(fixed.state.findings[0]).toMatchObject({ id: originalId, tracking: { state: "closed", reason: "code-fixed" }, code: { kind: "addressed" } })
})

test("the production PR lifecycle applies authorized feedback before due work and preserves root-cause identity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pr-feedback-"))
  const fixtureRepo = join(directory, "repo")
  const fixtureOrigin = join(directory, "origin.git")
  await mkdir(fixtureRepo)
  const git = (...args: string[]) => {
    const child = Bun.spawnSync(["git", "-C", fixtureRepo, ...args], { stdout: "pipe", stderr: "pipe" })
    if (child.exitCode !== 0) throw new Error(new TextDecoder().decode(child.stderr))
    return new TextDecoder().decode(child.stdout).trim()
  }
  git("init", "--quiet", "--initial-branch=main")
  git("config", "user.name", "Feedback Test"); git("config", "user.email", "feedback@example.invalid")
  const commit = (message: string) => { git("add", "-A"); git("commit", "--quiet", "-m", message); return git("rev-parse", "HEAD") }
  await writeFile(join(fixtureRepo, "Service.java"), "Object a = List.of();\nObject b = List.of();\n")
  const base = commit("base")
  await writeFile(join(fixtureRepo, "Service.java"), "Object a = null;\nObject b = List.of();\n")
  const h1 = commit("root A")
  git("mv", "Service.java", "Moved.java")
  const h2 = commit("move A")
  await writeFile(join(fixtureRepo, "Moved.java"), "Object a = null;\nObject b = null;\n")
  const h3 = commit("root B")
  await writeFile(join(fixtureRepo, "Moved.java"), "Object a = null;\nObject b = List.of();\n")
  const h4 = commit("fix B")
  await writeFile(join(fixtureRepo, "Moved.java"), "Object a = null;\nObject b = null;\n")
  const h5 = commit("B recurs")
  const clone = Bun.spawnSync(["git", "clone", "--bare", "--quiet", fixtureRepo, fixtureOrigin], { stdout: "pipe", stderr: "pipe" })
  expect(clone.exitCode).toBe(0)
  let currentExecution = scopeExecution("3001")
  let head = h1
  let caseNo = 1
  let comments: ProductComment[] = []
  const replies: unknown[] = []
  let permissionAvailable = true
  let workerCalls = 0
  let idA = ""
  let idB = ""
  const api: FetchLike = async (input) => {
    const url = String(input)
    if (url === REPO_URL) return jsonResponse({ id: 123456789, full_name: REPOSITORY })
    if (url === PULLS_URL) return jsonResponse(pullFixture(base, head))
    if (url === COMMENTS_URL) return jsonResponse([...comments.map((item) => ({ id: Number(item.id), body: item.body,
      created_at: item.createdAt, updated_at: item.updatedAt, user: botUser })), ...replies])
    if (url === `${REPO_URL}/collaborators/author/permission`) {
      if (!permissionAvailable) return statusResponse(403)
      return jsonResponse({ permission: "maintain", user: { id: 7, login: "author" } })
    }
    throw new Error(`unexpected lifecycle read ${url}`)
  }
  const reader = createGitHubReader({ GITHUB_TOKEN: "scripted-token" }, { fetch: api, gitRemoteUrl: () => fixtureOrigin })
  const github: GitHubPublisher = { ...reader,
    async readWorkflow() { return { repositoryId: identitySchema.parse({ repositoryId: "123456789", repository: REPOSITORY, pr: 17 }).repositoryId,
      runId: currentExecution.workflowRunId, currentAttempt: currentExecution.attempt, createdAt: currentExecution.triggeredAt,
      attemptStartedAt: currentExecution.startedAt, status: "in_progress", event: "workflow_dispatch" } },
    async readArtifactReceipt() { return { id: "1", name: `ai-code-review-handoff-${currentExecution.workflowRunId}-${currentExecution.attempt}`,
      workflowRunId: currentExecution.workflowRunId, bytes: 1, expired: false, digest: null } },
    async writeComment(input) {
      const saved: ProductComment = { id: commentIdSchema.parse(input.existingId ?? "701"), authorId: String(botUser.id), authorLogin: botUser.login,
        body: input.body, createdAt: currentExecution.startedAt, updatedAt: currentExecution.startedAt }
      comments = [saved]
      return { kind: "confirmed", comment: saved }
    },
  }
  const reply = (id: string, command: string) => replies.push({ id: 800 + caseNo, body: `/ai-review ${id} ${command} reviewed by author`,
    created_at: `2026-12-04T00:00:0${caseNo}Z`, updated_at: `2026-12-04T00:00:0${caseNo}Z`, user: { id: 7, login: "author", type: "User" } })
  const runCase = async (denyAtPublish = false) => {
    const out = join(directory, `R${caseNo}`)
    const outcome = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out }, {
      github, execution: currentExecution, progress: () => {}, model: () => configuration, modelIdentity: testModelIdentity,
      budget: createBudget(systemClock, 600_000), runWorker: async (options) => {
        workerCalls++
        const path = caseNo <= 2 ? "Service.java" : "Moved.java"
        const sessions: RuntimeResult["sessions"] = []
        if (options.recheck) sessions.push({ name: "recheck-0", status: "complete", usage: knownUsage(1, 1),
          text: JSON.stringify({ results: options.recheck.due.map((finding) => {
            const b = finding.id === idB
            const fixed = b && caseNo === 5
            return { findingId: finding.id, trackingRevision: finding.trackingRevision, snapshot: options.recheck!.snapshot,
              verdict: fixed ? "addressed" : "persists", reason: "current evidence", evidence: [{ side: "head", path, startLine: b ? 2 : 1,
                endLine: b ? 2 : 1, excerpt: b ? fixed ? "Object b = List.of();" : "Object b = null;" : "Object a = null;" }] }
          }) }) })
        if (options.prompts.length) {
          const roots = caseNo === 1 ? ["A"] : caseNo === 3 ? ["A"] : caseNo === 4 ? ["A", "B"] : caseNo === 7 ? ["B"] : []
          const candidates: Candidate[] = roots.map((name) => ({ id: `C-${name}`, rootCause: `root ${name}`, trigger: "iteration", consequence: "null crash",
            changeLocation: { side: "head", path, startLine: name === "A" ? 1 : 2, endLine: name === "A" ? 1 : 2, excerpt: `Object ${name.toLowerCase()} = null;` },
            citations: [{ side: "head", path, startLine: name === "A" ? 1 : 2, endLine: name === "A" ? 1 : 2, excerpt: `Object ${name.toLowerCase()} = null;` }] }))
          const verifications: Verification[] = candidates.map((candidate) => ({ candidateId: candidate.id, decision: "keep", reason: "independently verified", evidence: [candidate.changeLocation],
            match: caseNo === 1 || candidate.id === "C-B" && caseNo === 4 ? { kind: "new", reason: "distinct cause" }
              : { kind: "existing", findingId: findingIdSchema.parse(candidate.id === "C-A" ? idA : idB), reason: "same cause" } }))
          sessions.push(...completed(candidates, verifications).sessions)
        }
        return { ...completed([], []), sessions }
      },
    })
    if (outcome.outcome.kind !== "reviewed") throw new Error(JSON.stringify(outcome))
    expect(outcome.outcome.kind).toBe("reviewed")
    expect(outcome.outcome.result.status).toBe("complete")
    const priorBody = comments[0]?.body
    if (denyAtPublish) permissionAvailable = false
    const published = await publishReview({ kind: "publish", repository: REPOSITORY, pr: 17, packageDirectory: join(out, "handoff"), reviewJobResult: "success" }, {
      github, execution: currentExecution, progress: () => {}, budget: createBudget(systemClock, 120_000), productCommit: await readProductCommit(), programHash: await hashProductSources(),
    })
    if (denyAtPublish) {
      expect(published.exitCode).toBe(1)
      expect(comments[0]?.body).toBe(priorBody)
      return parseStateBlock(comments[0]!.body)
    }
    expect(published.exitCode).toBe(0)
    const state = parseStateBlock(comments[0]!.body)
    expect(state.lastCompleteSnapshot?.snapshot.headSha).toBe(head)
    expect(state.findings).toEqual(outcome.outcome.result.followUp.findings)
    const markdown = await readFile(join(out, "replay/report.md"), "utf8")
    for (const finding of state.findings) { expect(markdown).toContain(finding.id); expect(comments[0]!.body).toContain(finding.id) }
    return state
  }
  try {
    const first = await runCase(); idA = first.findings[0]!.id
    caseNo = 2; currentExecution = scopeExecution("3002"); reply(idA, "defer")
    const deferred = await runCase(); expect(deferred.findings[0]?.tracking).toMatchObject({ state: "open", deferredBy: { commentId: "802" } })
    caseNo = 3; currentExecution = scopeExecution("3003"); head = h2
    const moved = await runCase(); expect(moved.findings[0]).toMatchObject({ id: idA, path: "Moved.java" })
    caseNo = 4; currentExecution = scopeExecution("3004"); head = h3; reply(idA, "accept-risk")
    const accepted = await runCase(); idB = accepted.findings.find(({ id }) => id !== idA)!.id
    expect(accepted.findings.find(({ id }) => id === idA)?.tracking).toMatchObject({ state: "closed", reason: "accepted-risk" })
    caseNo = 5; currentExecution = scopeExecution("3005"); head = h4
    const fixed = await runCase(); expect(fixed.findings.find(({ id }) => id === idB)?.tracking).toMatchObject({ state: "closed", reason: "code-fixed" })
    caseNo = 6; currentExecution = scopeExecution("3006"); reply(idA, "reopen")
    const reopened = await runCase(); expect(reopened.findings.find(({ id }) => id === idA)?.tracking.state).toBe("open")
    caseNo = 7; currentExecution = scopeExecution("3007"); head = h5
    const recurrence = await runCase(); expect(recurrence.findings.filter(({ tracking }) => tracking.state === "open")).toHaveLength(2)
    expect(recurrence.findings.map(({ id }) => String(id))).toEqual([idA, idB])
    caseNo = 8; currentExecution = scopeExecution("3008"); reply(idA, "accept-risk"); permissionAvailable = false
    const previousCalls = workerCalls
    const blocked = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out: join(directory, "unavailable") }, {
      github, execution: currentExecution, progress: () => {}, model: () => configuration, modelIdentity: testModelIdentity,
      budget: createBudget(systemClock, 600_000), runWorker: async () => { workerCalls++; return completed([], []) },
    })
    expect(blocked.outcome.kind).toBe("failed"); expect(workerCalls).toBe(previousCalls)
    permissionAvailable = true
    caseNo = 9; currentExecution = scopeExecution("3009")
    await runCase(true)
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 30_000)

test("the public dispatcher initializes, rebuilds, rejects unsafe state and survives deletion and replay", async () => {
  let currentExecution = scopeExecution("5001")
  let comments: ProductComment[] = []
  let workerCalls = 0
  let writes = 0
  let unavailable = false
  let oldCommand = ""
  const api: FetchLike = async (input) => {
    const url = String(input)
    if (url === REPO_URL) return jsonResponse({ id: 123456789, full_name: REPOSITORY })
    if (url === PULLS_URL) return jsonResponse(pullFixture(commits.baseSha, commits.defectSha))
    if (url === COMMENTS_URL) {
      if (unavailable) return statusResponse(403)
      return jsonResponse([...comments.map((item) => ({ id: Number(item.id), body: item.body, created_at: item.createdAt,
        updated_at: item.updatedAt, user: botUser })), ...(oldCommand ? [{ id: 900, body: oldCommand, created_at: currentExecution.startedAt,
        updated_at: currentExecution.startedAt, user: { id: 7, login: "author", type: "User" } }] : [])])
    }
    throw new Error(`unexpected recovery request ${url}`)
  }
  const reader = createGitHubReader({ GITHUB_TOKEN: "test" }, { fetch: api, gitRemoteUrl: () => origin })
  const github: GitHubPublisher = { ...reader,
    async readWorkflow() { return { repositoryId: identitySchema.parse({ repositoryId: "123456789", repository: REPOSITORY, pr: 17 }).repositoryId,
      runId: currentExecution.workflowRunId, currentAttempt: currentExecution.attempt, createdAt: currentExecution.triggeredAt,
      attemptStartedAt: currentExecution.startedAt, status: "in_progress", event: "workflow_dispatch" } },
    async readArtifactReceipt() { return { id: "1", name: `ai-code-review-handoff-${currentExecution.workflowRunId}-1`,
      workflowRunId: currentExecution.workflowRunId, bytes: 1, expired: false, digest: null } },
    async writeComment(input) {
      writes++
      const saved: ProductComment = { id: commentIdSchema.parse(input.existingId ?? String(700 + writes)),
        authorId: String(botUser.id), authorLogin: botUser.login, body: input.body,
        createdAt: currentExecution.startedAt, updatedAt: currentExecution.startedAt }
      comments = [saved]
      return { kind: "confirmed", comment: saved }
    },
  }
  const drive = async (name: string) => {
    const out = join(root, `recovery-${name}`)
    const exit = await dispatchCommand(["review", "--repository", REPOSITORY, "--pr", "17", "--out", out], {
      stdout: () => {}, stderr: () => {}, prDependencies: async (_command, budget) => ({ github, execution: currentExecution,
        progress: () => {}, model: () => configuration, modelIdentity: testModelIdentity, budget,
        runWorker: async () => { workerCalls++; return completed([candidate], [keep]) } }),
    })
    return { out, exit }
  }
  const publish = async (out: string) => dispatchCommand(["publish", "--repository", REPOSITORY, "--pr", "17",
    "--package", join(out, "handoff"), "--review-job-result", "success"], { stdout: () => {}, stderr: () => {},
    publishDependencies: async (_command, budget) => ({ github, execution: currentExecution, progress: () => {}, budget,
      productCommit: await readProductCommit(), programHash: await hashProductSources() }) })
  const first = await drive("first")
  expect(first.exit).toBe(0); expect(await publish(first.out)).toBe(0)
  const original = parseStateBlock(comments[0]!.body)
  const canonicalId = comments[0]!.id
  currentExecution = scopeExecution("5002")
  comments[0]!.body = `${marker}\nDamaged owned state`
  oldCommand = `/ai-review ${original.findings[0]!.id} reopen previous generation`
  const rebuilt = await drive("damaged")
  expect(rebuilt.exit).toBe(0); expect(await publish(rebuilt.out)).toBe(0)
  const repaired = parseStateBlock(comments[0]!.body)
  expect(comments[0]!.id).toBe(canonicalId)
  expect(repaired.generation).not.toBe(original.generation)
  expect(repaired.rebuildReceipt?.commentId).toBe(canonicalId)
  expect(repaired.lastCompleteSnapshot?.snapshot.headSha).toBe(commits.defectSha)
  expect(repaired.lastReport?.scope.fallbackReason).toBe("state-rebuilt")
  expect(repaired.lastReport?.followUp?.rejections).toHaveLength(1)
  const saved = comments[0]!.body
  const beforeReplay = writes
  expect(await publish(rebuilt.out)).toBe(0)
  expect(writes).toBe(beforeReplay); expect(comments[0]!.body).toBe(saved)
  for (const [index, value] of [
    { ...repaired, schemaVersion: 1 }, { ...repaired, identity: { ...repaired.identity, pr: 18 } },
  ].entries()) {
    currentExecution = scopeExecution(String(5010 + index))
    comments[0]!.body = `${marker}\n\n<!-- ai-code-review-state:v1\n${Buffer.from(canonicalJson(value)).toString("base64url")}\n-->`
    const before = workerCalls
    expect((await drive(`unsafe-${index}`)).exit).toBe(1)
    expect(workerCalls).toBe(before)
  }
  comments = [{ ...comments[0]!, body: `${marker}\nDamage` }, { ...comments[0]!, id: commentIdSchema.parse("799"), body: `${marker}\nDamage` }]
  expect((await drive("ambiguous")).exit).toBe(1)
  unavailable = true
  expect((await drive("unavailable")).exit).toBe(1)
  unavailable = false; comments = []; oldCommand = ""; currentExecution = scopeExecution("5020")
  const deleted = await drive("deleted")
  expect(deleted.exit).toBe(0); expect(await publish(deleted.out)).toBe(0)
  expect(parseStateBlock(comments[0]!.body).generation).not.toBe(repaired.generation)
  expect(parseStateBlock(comments[0]!.body).rebuildReceipt).toBeNull()
  expect(parseStateBlock(comments[0]!.body).lastCompleteSnapshot).not.toBeNull()
}, 30_000)

test("finding prose is scrubbed before the proposal and handoff receive identical results", async () => {
  const tracked = trackDefectRepository()
  const secret = `ghp_${"a".repeat(12)}\x07${"b".repeat(12)}`
  const prose = `${secret} ${configuration.apiKey}`
  const out = join(root, "scrub-prose")
  const result = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out }, {
    github: tracked.github, execution: await localExecution(), progress: () => {}, model: () => configuration,
    modelIdentity: testModelIdentity, budget: freshBudget(),
    runWorker: async () => ({
      ...completed([{ ...candidate, trigger: prose, consequence: prose, rootCause: prose }], [{ ...keep, reason: prose, match: { kind: "new", reason: prose } }]),
      usage: { kind: "unknown", reason: prose },
      readBudget: { ...emptyReadBudget(), records: [{ sessionID: "session", callID: "call", tool: "read", firstLine: null, lastLine: null, path: prose, limit: 100, status: "completed", returnedBytes: 10, truncated: false, pending: true }] },
    }),
  })
  expect(result.outcome.kind).toBe("reviewed")
  const handoff = await readHandoff(out)
  const text = JSON.stringify(handoff)
  expect(text).not.toContain("ghp_")
  expect(text).not.toContain(configuration.apiKey)
  const replay = JSON.parse(await readFile(join(out, "replay/result.json"), "utf8"))
  if (handoff.result.outcome.kind !== "reviewed") throw new Error("expected reviewed handoff")
  expect(replay).toEqual(handoff.result.outcome.result)
  expect(handoff.result.outcome.result.coverage.notes).toContain("Uncovered tool request: read [redacted] [redacted].")
  expect(handoff.result.outcome.result.issues[0]?.candidate.changeLocation).toEqual(reference)
  expect(handoff.result.outcome.result.issues[0]?.verification.evidence).toEqual([reference])
  expect(handoff.result.outcome.result.issues[0]?.verification).toMatchObject({ reason: "[redacted] [redacted]", match: { reason: "[redacted] [redacted]" } })
  expect(handoff.result.proposal?.draft.findings[0]?.rootCause).toBe("[redacted] [redacted]")
})

test("control-only nonempty prose remains valid after scrubbing", async () => {
  const tracked = trackDefectRepository(), out = join(root, "scrub-controls")
  const result = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out }, {
    github: tracked.github, execution: await localExecution(), progress: () => {}, model: () => configuration,
    modelIdentity: testModelIdentity, budget: freshBudget(),
    runWorker: async () => completed([{ ...candidate, trigger: "\x07" }], [{ ...keep, reason: "\x07" }]),
  })
  expect(result.outcome.kind).toBe("reviewed")
  const handoff = await readHandoff(out)
  if (handoff.result.outcome.kind !== "reviewed") throw new Error("expected reviewed handoff")
  expect(handoff.result.outcome.result.issues[0]?.candidate.trigger).toBe("[redacted]")
  expect(handoff.result.outcome.result.issues[0]?.verification.reason).toBe("[redacted]")
})

test("early preparation failures scrub active GitHub tokens and URL userinfo before handoff", async () => {
  const tracked = trackDefectRepository(), out = join(root, "scrub-early-failure")
  const previousToken = process.env.GITHUB_TOKEN
  const token = "active-github-test-token"
  process.env.GITHUB_TOKEN = token
  try {
    const result = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out }, {
      github: { ...tracked.github, prepareFixedRepository: async () => { throw new GitHubError(`${token} ghp_${"a".repeat(12)}\x07${"b".repeat(12)} https://user:fixture-pass@example.invalid`, "snapshot-fetch") } },
      execution: await localExecution(), progress: () => {}, model: failingModel, modelIdentity: testModelIdentity, budget: freshBudget(),
    })
    expect(result.outcome).toMatchObject({ kind: "failed", failure: { message: "[redacted] [redacted] https://[redacted]@example.invalid" } })
    const handoff = await readHandoff(out)
    expect(handoff.result.outcome).toEqual(result.outcome.kind === "reviewed" ? { ...result.outcome, result: toPublicationReviewResult(result.outcome.result) } : result.outcome)
    expect(JSON.stringify(handoff)).not.toContain(token)
  } finally {
    if (previousToken === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = previousToken
  }
})

test("handoff assembly failures scrub the already loaded model key", async () => {
  const tracked = trackDefectRepository()
  const out = join(root, `scrub-loaded-failure-${configuration.apiKey}-ghp_${"a".repeat(12)}\x07${"b".repeat(12)}`)
  const result = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out }, {
    github: tracked.github, execution: await localExecution(), progress: () => {}, model: () => configuration,
    modelIdentity: testModelIdentity, budget: freshBudget(),
    runWorker: async () => {
      await mkdir(join(out, "replay/work-plan.json"))
      return completed([candidate], [keep])
    },
  })
  expect(result.outcome.kind).toBe("failed")
  const handoff = await readHandoff(out)
  expect(handoff.result.outcome).toEqual(result.outcome.kind === "reviewed" ? { ...result.outcome, result: toPublicationReviewResult(result.outcome.result) } : result.outcome)
  expect(JSON.stringify(handoff)).not.toContain(configuration.apiKey)
  expect(JSON.stringify(handoff)).not.toContain("ghp_")
})

test("follow-up coverage additions remain publishable when incompleteness already fills capacity", async () => {
  const { prOutcomeSchema } = await import("./pr-contracts")
  const { scopeFixture } = await import("./fixtures/review-scope")
  const { digestSchema, gitShaSchema } = await import("./identity")
  const snapshot = { baseSha: gitShaSchema.parse("a".repeat(40)), headSha: gitShaSchema.parse("b".repeat(40)), mergeBaseSha: gitShaSchema.parse("a".repeat(40)) }
  const digest = digestSchema.parse("c".repeat(64))
  const coverage = boundCoverageForPublication({ includedPaths: [], excludedPaths: [], incompletePaths: [
    ...Array.from({ length: 2_000 }, (_, index) => ({ path: `src/omitted-${index}.java`, reason: "snapshot-limit" as const })),
    { path: "recheck/g1-F1", reason: "unfinished" }, { path: "runtime/pending-matches", reason: "unfinished" },
  ], unverifiedCandidateIds: [], unpublishedCandidateIds: [], notes: [] }).coverage
  expect(coverage.incompletePaths).toHaveLength(2_000)
  expect(coverage.incompletePaths.at(-1)).toMatchObject({ path: "publication/incompletePaths/3-entries-in-replay", reason: "runtime-limit" })
  expect(prOutcomeSchema.safeParse({ kind: "reviewed", result: { runId: "gh-100-1", snapshot, scope: scopeFixture(snapshot, digest), status: "partial", skip: null, issues: [], coverage, stageErrors: [], usage: knownUsage(0, 0), versions: { program: digest, sdk: "2.2.7", config: digest, discoverPrompt: digest, verifyPrompt: digest }, durationMs: 1 } }).success).toBe(true)
})

async function partialPublicationJourney(label: string, runWorker: NonNullable<Parameters<typeof runPrReview>[1]["runWorker"]>) {
  const execution = scopeExecution("6000"), out = join(root, `s6-partial-${label}`)
  let comments: ProductComment[] = []
  const api: FetchLike = async (input) => {
    const url = String(input)
    if (url === REPO_URL) return jsonResponse({ id: 123456789, full_name: REPOSITORY })
    if (url === PULLS_URL) return jsonResponse(pullFixture(commits.baseSha, commits.defectSha))
    if (url === COMMENTS_URL) return jsonResponse(comments.map((comment) => ({ id: Number(comment.id), body: comment.body, created_at: comment.createdAt, updated_at: comment.updatedAt, user: botUser })))
    throw new Error(`unexpected partial journey request: ${url}`)
  }
  const reader = createGitHubReader({ GITHUB_TOKEN: "injected-partial-key" }, { fetch: api, gitRemoteUrl: () => origin })
  const github: GitHubPublisher = { ...reader,
    async readWorkflow() { return { repositoryId: identitySchema.parse({ repositoryId: "123456789", repository: REPOSITORY, pr: 17 }).repositoryId, runId: execution.workflowRunId, currentAttempt: execution.attempt, createdAt: execution.triggeredAt, attemptStartedAt: execution.startedAt, status: "in_progress", event: "workflow_dispatch" } },
    async readArtifactReceipt() { return { id: "1", name: `ai-code-review-handoff-${execution.workflowRunId}-${execution.attempt}`, workflowRunId: execution.workflowRunId, bytes: 1, expired: false, digest: null } },
    async writeComment(input) {
      const saved: ProductComment = { id: commentIdSchema.parse(input.existingId ?? "901"), authorId: String(botUser.id), authorLogin: botUser.login, body: input.body, createdAt: execution.startedAt, updatedAt: execution.startedAt }
      comments = [saved]
      return { kind: "confirmed", comment: saved }
    },
  }
  const review = await runPrReview({ repository: REPOSITORY, pr: 17, config: "review.config.json", out }, { github, execution, progress: () => {}, model: () => configuration, modelIdentity: testModelIdentity, budget: createBudget(systemClock, 600_000), runWorker })
  const handoff = await readHandoff(out)
  expect(handoff.result.outcome).toEqual(review.outcome.kind === "reviewed" ? { ...review.outcome, result: toPublicationReviewResult(review.outcome.result) } : review.outcome)
  expect(handoff.result.proposal?.kind).toBe("blocked")
  const publication = await publishReview({ kind: "publish", repository: REPOSITORY, pr: 17, packageDirectory: join(out, "handoff"), reviewJobResult: review.exitCode ? "failure" : "success" }, { github, execution, progress: () => {}, budget: createBudget(systemClock, 120_000), productCommit: await readProductCommit(), programHash: await hashProductSources() })
  expect(publication.publication.kind).toBe("published")
  expect(parseStateBlock(comments[0]!.body).lastCompleteSnapshot).toBeNull()
  await rm(publication.evidenceDirectory, { recursive: true, force: true })
  return { review, publication, handoff }
}

test.each(["verify", "discovery-complete-verification", "discovery-incomplete-verification"] as const)("salvaged %s survives full PR reduction, handoff and publication", async (scenario) => {
  const { hashText } = await import("./canonical-json")
  const { salvagePhase } = await import("./runtime/review-output")
  const { canonicalizeCandidates } = await import("./contracts")
  const { resolvePhasePrompt } = await import("./runtime/opencode-v227")
  const { review, publication } = await partialPublicationJourney(`salvage-${scenario}`, async (input) => {
    const runtime = completed([candidate], [keep]), snapshot = input.phaseValidation!.snapshot
    const verify = scenario === "verify", name = verify ? "verify" : "discover"
    const text = JSON.stringify(verify ? { verifications: [keep] } : { candidates: [candidate] })
    const prompt = verify ? resolvePhasePrompt(input.prompts[1]!.text, JSON.stringify({ candidates: [candidate], identities: canonicalizeCandidates([candidate], snapshot).occurrences })) : input.prompts[0]!.text
    const promptDigest = hashText(prompt), code = verify ? "verification-timeout" : "discovery-timeout"
    runtime.acceptedOutputs = [{ sessionId: "salvaged", promptDigest, snapshot, phase: name, candidateIds: verify ? [candidate.id] : [], callId: "call", text }]
    runtime.submissions = [{ name, sessionId: "salvaged", submission: { kind: "submitting", sessionId: "salvaged", promptDigest, baselineUserIds: [], submittedAt: "2026-12-12T00:00:00Z" } }]
    runtime.sessions[verify ? 1 : 0] = salvagePhase({ name, sessionID: "salvaged", status: "timeout", code, error: "accepted phase deadline", usage: { kind: "unknown", reason: "deadline" } }, runtime, { promptDigest, snapshot, phase: name, candidateIds: verify ? [candidate.id] : [] })
    if (scenario === "discovery-incomplete-verification") runtime.sessions.splice(1)
    return { ...runtime, status: "timeout", code, error: "accepted phase deadline" }
  })
  expect(review.outcome).toMatchObject({ kind: "reviewed", result: { status: "partial", stageErrors: [{ code: scenario === "verify" ? "verification-timeout" : "discovery-timeout", stage: scenario === "verify" ? "verification" : "discovery", message: "accepted phase deadline" }] } })
  if (review.outcome.kind !== "reviewed") throw new Error("expected usable partial")
  expect(review.outcome.result.issues.map(({ candidate }) => candidate.id)).toEqual(scenario === "discovery-incomplete-verification" ? [] : [candidate.id])
  expect(review.outcome.result.coverage.unverifiedCandidateIds).toEqual(scenario === "discovery-incomplete-verification" ? [candidate.id] : [])
  expect(review.exitCode).toBe(1)
  expect(publication.exitCode).toBe(1)
})

test.each(["verification-timeout", "breaker-open", "step-budget-exhausted"] as const)("a recoverable second batch %s publishes prior verified keeps as partial", async (code) => {
  const candidates = Array.from({ length: 5 }, (_, index) => ({ ...candidate, id: `C-${index + 1}`, rootCause: `cause ${index}` }))
  const { review, publication } = await partialPublicationJourney(`multi-batch-${code}`, async () => ({ ...completed(candidates, []), status: "timeout", code, error: "second batch stopped",
    sessions: [completed(candidates, []).sessions[0]!, { name: "verify", status: "complete", text: JSON.stringify({ verifications: candidates.slice(0, 4).map(({ id }) => ({ ...keep, candidateId: id })) }), usage: knownUsage(7, 3) }, { name: "verify-1", status: "timeout", code, error: "second batch stopped", usage: { kind: "unknown", reason: "deadline" } }] }))
  expect(review.outcome).toMatchObject({ kind: "reviewed", result: { status: "partial", coverage: { unverifiedCandidateIds: ["C-5"] }, stageErrors: [{ code }] } })
  if (review.outcome.kind !== "reviewed") throw new Error("expected usable partial")
  expect(review.outcome.result.issues.map(({ candidate }) => candidate.id)).toEqual(["C-1", "C-2", "C-3", "C-4"])
  expect(publication.exitCode).toBe(review.exitCode)
})

test("review and publish agree on every recoverable partial exit code", async () => {
  const { recoverableFailureCodes } = await import("./pr-contracts")
  for (const code of recoverableFailureCodes) {
    const { review, publication } = await partialPublicationJourney(`exit-${code}`, async () => failedSessionRuntime({ code, discoveryText: JSON.stringify({ candidates: [candidate] }), verificationText: null, cleanup: { hostClosed: true, forced: false } }))
    expect(review.outcome).toMatchObject({ kind: "reviewed", result: { status: "partial", stageErrors: [{ code }] } })
    const expected = code === "read-budget" || code === "request-budget" ? 0 : 1
    expect(review.exitCode).toBe(expected)
    expect(publication.exitCode).toBe(expected)
  }
})

test("publication coverage accepts exact capacities and records each one-entry overflow", () => {
  const paths = Array.from({ length: 2_000 }, (_, index) => "path-" + index)
  const exact = {
    includedPaths: paths, incompletePaths: paths.map((path) => ({ path, reason: "unfinished" as const })),
    excludedPaths: paths.map((path) => ({ path, reason: "noise" as const, ruleId: "noise.fixture", source: "registry" as const, sourceSha: null })),
    unverifiedCandidateIds: Array.from({ length: 8 }, (_, index) => "C-" + index),
    unpublishedCandidateIds: Array.from({ length: 8 }, (_, index) => "U-" + index),
    notes: Array.from({ length: 128 }, (_, index) => "note " + index),
  } satisfies Parameters<typeof boundCoverageForPublication>[0]
  expect(boundCoverageForPublication(exact)).toEqual({ coverage: exact, truncated: false })
  for (const key of Object.keys(exact) as (keyof typeof exact)[]) {
    const result = boundCoverageForPublication({ ...exact, [key]: [...exact[key], exact[key][0]] })
    expect(result.truncated).toBe(true)
    expect(result.coverage[key]).toHaveLength(exact[key].length)
    expect(result.coverage.incompletePaths).toContainEqual({ path: "publication/" + key + "/" + (key === "incompletePaths" ? 2 : 1) + "-entries-in-replay", reason: "runtime-limit" })
  }
})
