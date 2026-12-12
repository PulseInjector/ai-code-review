import { knownUsage } from "./fixtures/usage"
import { expect, test } from "bun:test"
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { createJavaReviewRepository } from "./fixtures/java-review"
import { runReview } from "./review"
import { readHistory, resolveStoreLocation } from "./local-store"
import { RUNTIME_TIMEOUT_MS } from "./runtime/worker-process"
import { emptyReadBudget } from "./runtime/contracts"
import { fileURLToPath } from "node:url"
import { dispatchCommand, isHelpOnlyCommand, parseCommand, parseReviewInput, reviewPrSummaryLine } from "./cli"

const localArgs = ["--repo", "/tmp/java review", "--base", "main", "--head", "defect", "--out", "/tmp/review-1"]

test("the legacy local invocation retains its parsed shape", () => {
  expect(parseCommand(["--", ...localArgs])).toEqual({
    kind: "review-local",
    input: { repo: "/tmp/java review", base: "main", head: "defect", out: "/tmp/review-1" },
  })
  expect(parseReviewInput(localArgs)).toEqual({ repo: "/tmp/java review", base: "main", head: "defect", out: "/tmp/review-1" })
})

test("local parsing requires only base and defaults repo, head, and output", () => {
  expect(parseReviewInput(["--base", "main"], "/tmp/working tree")).toEqual({ repo: "/tmp/working tree", base: "main", head: "HEAD" })
  expect(parseCommand(["--base", "main"], "/tmp/working tree")).toEqual({
    kind: "review-local", input: { repo: "/tmp/working tree", base: "main", head: "HEAD" },
  })
})

test("the PR command parses a default config and an explicit config", () => {
  expect(parseCommand(["review", "--repository", "PulseInjector/java-review", "--pr", "17", "--out", "/tmp/review-17"])).toEqual({
    kind: "review-pr", repository: "PulseInjector/java-review", pr: 17, config: "review.config.json", out: "/tmp/review-17",
  })
  expect(parseCommand(["review", "--repository", "PulseInjector/java-review", "--pr", "18", "--config", "config/review.json", "--out", "/tmp/review-18"]))
    .toMatchObject({ kind: "review-pr", pr: 18, config: "config/review.json" })
})

test("the publish grammar is parsed without dispatching publication", () => {
  expect(parseCommand([
    "publish", "--repository", "PulseInjector/java-review", "--pr", "17", "--package", "/tmp/handoff", "--review-job-result", "failure",
  ])).toEqual({
    kind: "publish", repository: "PulseInjector/java-review", pr: 17, packageDirectory: "/tmp/handoff", reviewJobResult: "failure",
  })
})

test.each([
  ["unknown option", ["review", "--repository", "o/r", "--pr", "1", "--out", "/tmp/out", "--extra", "x"]],
  ["duplicate option", ["review", "--repository", "o/r", "--repository", "o/r", "--pr", "1", "--out", "/tmp/out"]],
  ["missing option value", ["review", "--repository", "o/r", "--pr", "1", "--out"]],
  ["positional extra", ["review", "--repository", "o/r", "--pr", "1", "--out", "/tmp/out", "extra"]],
  ["zero PR", ["review", "--repository", "o/r", "--pr", "0", "--out", "/tmp/out"]],
  ["negative PR", ["review", "--repository", "o/r", "--pr", "-1", "--out", "/tmp/out"]],
  ["local and PR options", ["--repo", "/tmp/repo", "--base", "main", "--head", "fix", "--out", "/tmp/out", "--repository", "o/r"]],
  ["review and publish options", ["review", "--repository", "o/r", "--pr", "1", "--out", "/tmp/out", "--package", "/tmp/pkg"]],
])("rejects %s", (_name, argv) => {
  expect(() => parseCommand(argv)).toThrow()
})

test("help is recognized only as a help-only command", () => {
  expect(isHelpOnlyCommand(["--", "--help"])).toBe(true)
  expect(isHelpOnlyCommand(["review", "-h"])).toBe(true)
  expect(isHelpOnlyCommand(["review", "--help", "--repository", "o/r"])).toBe(false)
})

test("a handled PR outcome serializes as one JSON summary line", () => {
  const line = reviewPrSummaryLine({
    outcome: { kind: "failed", failure: { code: "github-unavailable", stage: "capture", message: "read failed" }, snapshot: null },
    runDirectory: "/tmp/review-17",
    handoffDirectory: null,
    replayExportDirectory: null,
    replayIncomplete: true,
    omittedTraceBytes: 0,
    artifactName: null,
    exitCode: 1,
  })
  expect(line.split(/\r?\n/u)).toHaveLength(1)
  expect(JSON.parse(line)).toMatchObject({ outcome: { kind: "failed" }, replayIncomplete: true, omittedTraceBytes: 0 })
})

async function invoke(...args: string[]) {
  const cli = fileURLToPath(new URL("./cli.ts", import.meta.url))
  const child = Bun.spawn([process.execPath, "--no-env-file", cli, ...args], {
    env: { ...process.env, GITHUB_TOKEN: "cli-test-sentinel" }, stdout: "pipe", stderr: "pipe",
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

test("help exits before reading credentials", async () => {
  const result = await invoke("review", "--help")
  expect(result.exitCode).toBe(0)
  expect(result.stdout).toContain("--repository <owner/name>")
  expect(result.stderr).toBe("")
})

test("local help marks repo, head, and output as optional", async () => {
  const result = await invoke("--help")
  expect(result.exitCode).toBe(0)
  expect(result.stdout).toBe("usage: bun run src/cli.ts [--repo <path>] --base <revision> [--head <revision>] [--out <new-directory>] [--plan]\n")
})

test("invalid CLI input writes a sanitized error and no JSON summary", async () => {
  const result = await invoke("review", "--unknown", "cli-test-sentinel")
  expect(result.exitCode).toBe(1)
  expect(result.stdout).toBe("")
  expect(result.stderr).not.toContain("cli-test-sentinel")
})

test("minimal local review defaults repo, head, and private output, then prints JSON and a human summary", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "cli-empty-verified-"))
  const previousCwd = process.cwd()
  try {
    const repo = join(scratch, "repo"), commits = await createJavaReviewRepository(repo)
    const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "store"), REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:1/v1", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "empty-review-test-key" }
    const stdout: string[] = [], stderr: string[] = []
    const sessions = [{ name: "discover", status: "complete" as const, text: '{"candidates":[]}', usage: knownUsage(11, 3), durationMs: 17 }]
    process.chdir(repo)
    const exit = await dispatchCommand(["--base", commits.baseSha], {
      env, cwd: repo, stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
      localReview: (input, options) => runReview(input, { ...options, runWorker: async (worker) => {
        expect(input).toMatchObject({ repo, base: commits.baseSha, head: "HEAD" })
        expect(worker.prompts.map(({ name }) => name)).toEqual(["discover", "verify"])
        return { status: "complete", sessions, usage: sessions[0]!.usage, readBudget: emptyReadBudget(), cleanup: { hostClosed: true, forced: false },
          checkpointSequence: 1, submissions: [], requests: { records: [], capped: false }, phaseDeadlines: worker.phaseDeadlines! }
      } }),
    })
    expect(exit).toBe(0)
    expect(stdout).toHaveLength(1)
    const summary = JSON.parse(stdout[0]!)
    const out = summary.runDirectory as string
    expect(out).toStartWith(join(scratch, "store", "runs") + "/")
    expect(basename(out)).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{12}$/u)
    expect(summary.result.snapshot).toMatchObject({ baseSha: commits.baseSha, headSha: commits.guardedSha })
    expect(stderr).toHaveLength(1)
    expect(stderr[0]).toContain(`Report: ${join(out, "report.md")}`)
    expect(stderr[0]).toContain("Review complete: 0 verified issue(s).")
    expect(stderr[0]).not.toContain(env.REVIEW_MODEL_API_KEY)
    expect((await lstat(join(scratch, "store"))).mode & 0o777).toBe(0o700)
    expect((await lstat(join(scratch, "store", "runs"))).mode & 0o777).toBe(0o700)
    expect(summary.history.kind).toBe("committed")
    expect(summary.result).toMatchObject({ status: "complete", issues: [], usage: sessions[0]!.usage,
      coverage: { excludedPaths: [], incompletePaths: [], unverifiedCandidateIds: [], unpublishedCandidateIds: [], notes: [] }, stageErrors: [] })
    const json = async (name: string) => JSON.parse(await readFile(join(out, name), "utf8"))
    expect(await json("sessions.json")).toEqual(sessions)
    expect((await json("timing.json")).phases).toEqual([{ name: "discover", durationMs: 17 }])
    expect(await json("usage.json")).toEqual({ ...sessions[0]!.usage, phases: [{ phase: "discover", modelId: null, usage: sessions[0]!.usage }] })
    expect(await json("coverage.json")).toEqual(summary.result.coverage)
    expect(await json("versions.json")).toEqual(summary.result.versions)
    expect(summary.result.versions.discoverPrompt).toMatch(/^[a-f0-9]{64}$/u)
    expect(summary.result.versions.verifyPrompt).toMatch(/^[a-f0-9]{64}$/u)
    const location = await resolveStoreLocation({ env, forbiddenCheckouts: [] })
    await rm(out, { recursive: true })
    const history = await readHistory({ location, query: { kind: "runs", runId: summary.result.runId } })
    expect(history.issues).toEqual([])
    const finished = history.records.find(({ kind }) => kind === "run-finished")
    expect(finished).toMatchObject({ kind: "run-finished", evidence: { result: summary.result, candidates: [], verifications: [],
      sessions, timing: { phases: [{ name: "discover", durationMs: 17 }] }, terminalFailure: "none" } })
  } finally { process.chdir(previousCwd); await rm(scratch, { recursive: true, force: true }) }
})

test("missing local model configuration reports only variable names and setup steps", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "cli-missing-model-"))
  try {
    const repo = join(scratch, "repo"), commits = await createJavaReviewRepository(repo)
    const stdout: string[] = [], stderr: string[] = []
    const exit = await dispatchCommand(["--repo", repo, "--base", commits.baseSha, "--head", commits.defectSha, "--out", join(scratch, "run")], {
      env: { REVIEW_HISTORY_DIRECTORY: join(scratch, "store"), REVIEW_MODEL_API_KEY: "{{SECRET_sensitivetest}}" },
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
    })
    expect(exit).toBe(1)
    expect(stdout).toHaveLength(1)
    expect(JSON.parse(stdout[0]!).result).toMatchObject({ status: "failed" })
    expect(stderr).toHaveLength(1)
    expect(stderr[0]).toContain("REVIEW_MODEL_BASE_URL")
    expect(stderr[0]).toContain("REVIEW_MODEL_ID")
    expect(stderr[0]).toContain(".env.example")
    expect(stderr[0]).toContain("bun run verify doctor --live")
    expect(stderr[0]).not.toContain("sensitivetest")
  } finally { await rm(scratch, { recursive: true, force: true }) }
})

test.each(["017", "00017", "+17", "17.0", " 17", "17 "])("noncanonical PR text %s rejects at both command boundaries", (pr) => {
  expect(() => parseCommand(["review", "--repository", "o/r", "--pr", pr, "--out", "/tmp/out"])).toThrow()
  expect(() => parseCommand(["publish", "--repository", "o/r", "--pr", pr, "--package", "/tmp/pkg", "--review-job-result", "success"])).toThrow()
})

test("eval help advertises preflight and pending and the public CLI rejects malformed utility options", async () => {
  const help = await invoke("eval", "--help")
  expect(help.exitCode).toBe(0)
  expect(help.stdout).toContain("eval -- preflight --suite dev|acceptance")
  expect(help.stdout).toContain("eval -- pending --batch <uuid>")
  for (const args of [["eval", "pending"], ["eval", "pending", "--batch", "bad"], ["eval", "preflight", "--suite", "dev"]]) {
    const result = await invoke(...args)
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
  }
})

for (const terminal of ["timed-out-review", "early-failure"] as const) {
  test(`${terminal}: local history commits terminal evidence and seals after the full review budget`, async () => {
    const scratch = await mkdtemp(join(await realpath(tmpdir()), "cli-history-deadline-"))
    const now = Date.now
    try {
      const repo = join(scratch, "repo"), commits = await createJavaReviewRepository(repo)
      const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "store"), REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:1/v1", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "deadline-private-key" }
      const stdout: string[] = [], stderr: string[] = []
      const exit = await dispatchCommand(["--repo", repo, "--base", commits.baseSha, "--head", commits.defectSha, "--out", join(scratch, "run")], {
        env, stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
        localReview: async (input, options) => {
          if (terminal === "early-failure") { Date.now = () => now() + RUNTIME_TIMEOUT_MS; throw new Error("preparation used the full budget") }
          const run = await runReview(input, { ...options, runWorker: async (worker) => ({ status: "timeout", code: "discovery-timeout", error: "scripted review deadline", sessions: [], usage: { kind: "unknown", reason: "deadline" }, readBudget: emptyReadBudget(), cleanup: { hostClosed: true, forced: false }, checkpointSequence: 0, submissions: [], requests: { records: [], capped: false }, phaseDeadlines: worker.phaseDeadlines! }) })
          Date.now = () => now() + RUNTIME_TIMEOUT_MS
          return run
        },
      })
      Date.now = now
      expect(exit).toBe(1)
      const location = await resolveStoreLocation({ env, forbiddenCheckouts: [] })
      const history = await readHistory({ location, query: { kind: "runs" } })
      expect(history.issues).toEqual([])
      expect(history.records.some(({ kind }) => kind === (terminal === "early-failure" ? "run-failed-before-snapshot" : "run-finished"))).toBe(true)
      const directory = join(location.root, "journals", "review")
      const frames = (await readFile(join(directory, (await readdir(directory))[0]!), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
      expect(frames.at(-1).event.kind).toBe("shard-sealed")
      if (terminal === "timed-out-review") {
        expect(stderr).toHaveLength(1)
        expect(stderr[0]).toContain("Review failed")
        expect(JSON.parse(stdout[0]!).history.kind).toBe("committed")
        expect(frames[1].event.evidence.terminalFailure).toBe("budget-truncated")
      }
    } finally { Date.now = now; await rm(scratch, { recursive: true, force: true }) }
  })
}

test("planning is deterministic, needs no model key, and creates no history or output", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "cli-plan-"))
  try {
    const repo = join(scratch, "repo"), commits = await createJavaReviewRepository(repo)
    const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "absent-store") }, outputs: string[] = []
    const args = ["--plan", "--repo", repo, "--base", commits.baseSha, "--head", commits.defectSha]
    const deps = { env, stdout: (line: string) => outputs.push(line), stderr: () => {} }
    expect(await dispatchCommand(args, deps)).toBe(0)
    expect(await dispatchCommand(args, deps)).toBe(0)
    expect(outputs[0]).toBe(outputs[1])
    expect(JSON.parse(outputs[0]!)).toMatchObject({ snapshot: { baseSha: commits.baseSha, headSha: commits.defectSha }, models: { kind: "unconfigured", missing: ["REVIEW_MODEL_BASE_URL", "REVIEW_MODEL_ID"] }, skip: null })
    expect(await readdir(scratch)).toEqual(["repo"])
    expect(() => parseCommand([...args, "--out", join(scratch, "out")])).toThrow()
    const errors: string[] = []
    expect(await dispatchCommand(args, { ...deps, env: { REVIEW_MODEL_ID: "valid", REVIEW_MODEL_BASE_URL: "https://user:secret@provider.test" }, stderr: (line) => errors.push(line) })).toBe(1)
    expect(errors.join()).not.toContain("secret")
  } finally { await rm(scratch, { recursive: true, force: true }) }
})

test("telemetry validates dates and reads an empty store without creating it", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "cli-telemetry-"))
  try {
    const outputs: string[] = [], errors: string[] = []
    const deps = { env: { REVIEW_HISTORY_DIRECTORY: join(scratch, "absent") }, stdout: (line: string) => outputs.push(line), stderr: (line: string) => errors.push(line) }
    expect(await dispatchCommand(["history", "telemetry"], deps)).toBe(0)
    expect(JSON.parse(outputs[0]!)).toMatchObject({ runs: 0, terminalStates: {}, unfinishedRuns: 0, salvagedSessions: 0, issues: [], usage: { kind: "known", evidence: "no-requests" } })
    for (const value of ["2026-02-30", "2026-12-01T00:00:00", "yesterday", "2026-13-01"]) expect(await dispatchCommand(["history", "telemetry", "--since", value], deps)).toBe(1)
    for (const value of ["2026-12-01", "2026-12-01T00:00:00-05:00"]) expect(await dispatchCommand(["history", "telemetry", "--format", "text", "--since", value], deps)).toBe(0)
    expect(await readdir(scratch)).toEqual([])
  } finally { await rm(scratch, { recursive: true, force: true }) }
})

test("PR planning disposes its fixed repository on success and analysis failure", async () => {
  const { createBudget, systemClock } = await import("./budget")
  const { planPullRequest } = await import("./planning")
  const { createGitHubReader } = await import("./github")
  const { gitShaSchema, digestSchema, repositoryNameSchema, repositoryIdSchema, prNumberSchema } = await import("./identity")
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "cli-pr-plan-"))
  try {
    const repo = join(scratch, "repo"), commits = await createJavaReviewRepository(repo)
    let disposed = 0
    const github = { ...createGitHubReader({ GITHUB_TOKEN: "injected-no-network" }),
      capturePullRequest: async () => ({ identity: { repository: repositoryNameSchema.parse("o/r"), repositoryId: repositoryIdSchema.parse("1"), pr: prNumberSchema.parse(1) }, baseSha: gitShaSchema.parse(commits.baseSha), headSha: gitShaSchema.parse(commits.defectSha), observedAt: "2026-12-12T00:00:00Z", eligibility: { kind: "review" as const } }),
      prepareFixedRepository: async () => ({ directory: repo, config: { maxChangedFiles: 50, maxPatchBytes: 262144, maxSnapshotBytes: 8388608 }, configSource: { kind: "product-default" as const, digest: digestSchema.parse("a".repeat(64)) }, dispose: async () => { disposed++ } }),
    }
    const command = parseCommand(["review", "--plan", "--repository", "o/r", "--pr", "1"])
    expect(command.kind).toBe("plan-pr")
    const outputs: string[] = []
    expect(await dispatchCommand(["review", "--plan", "--repository", "o/r", "--pr", "1"], { env: {}, planDependencies: { github, budget: createBudget(systemClock, 600_000) }, stdout: (line) => outputs.push(line) })).toBe(0)
    expect(disposed).toBe(1)
    expect(JSON.parse(outputs[0]!)).toMatchObject({ snapshot: { headSha: commits.defectSha } })
    await rm(repo, { recursive: true, force: true })
    await expect(planPullRequest({ repository: "o/r", pr: 1, config: "review.config.json" }, { github, budget: createBudget(systemClock, 600_000) }, {})).rejects.toThrow()
    expect(disposed).toBe(2)
  } finally { await rm(scratch, { recursive: true, force: true }) }
})

test.each(["fork", "closed", "draft"] as const)("PR planning skips %s before fetching fixed material", async (reason) => {
  const { createBudget, systemClock } = await import("./budget")
  const { createGitHubReader } = await import("./github")
  const { gitShaSchema, repositoryNameSchema, repositoryIdSchema, prNumberSchema } = await import("./identity")
  let prepares = 0
  const github = { ...createGitHubReader({ GITHUB_TOKEN: "injected-no-network" }),
    capturePullRequest: async () => ({ identity: { repository: repositoryNameSchema.parse("o/r"), repositoryId: repositoryIdSchema.parse("1"), pr: prNumberSchema.parse(1) }, baseSha: gitShaSchema.parse("a".repeat(40)), headSha: gitShaSchema.parse("b".repeat(40)), observedAt: "2026-12-12T00:00:00Z", eligibility: { kind: "skip" as const, reason } }),
    prepareFixedRepository: async (): Promise<never> => { prepares++; throw new Error("ineligible PR must not fetch") },
  }
  const outputs: string[] = []
  const command = ["review", "--plan", "--repository", "o/r", "--pr", "1"]
  for (let index = 0; index < 2; index++) expect(await dispatchCommand(command, { env: {}, planDependencies: { github, budget: createBudget(systemClock, 600_000) }, stdout: (line) => outputs.push(line) })).toBe(0)
  expect(prepares).toBe(0)
  expect(outputs[0]).toBe(outputs[1])
  expect(JSON.parse(outputs[0]!)).toEqual({ snapshot: null, changedPaths: [], includedPaths: [], excludedPaths: [], incompletePaths: [], diagnostics: [], patchBudget: { limitBytes: 0, admittedBytes: 0 }, contextBudget: { limitBytes: 0, maxChangedFiles: 0, admittedBytes: 0 }, models: { kind: "unconfigured", missing: ["REVIEW_MODEL_BASE_URL", "REVIEW_MODEL_ID"] }, skip: { reason } })
})

test("specialist verification failure preserves merge artifacts and raw occurrences in history", async () => {
  const { specialistTimeoutWorker } = await import("./fixtures/specialist-timeout")
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "cli-failed-merge-"))
  try {
    const repo = join(scratch, "repo"), commits = await createJavaReviewRepository(repo), stdout: string[] = []
    const env = { REVIEW_HISTORY_DIRECTORY: join(scratch, "store"), REVIEW_MODEL_BASE_URL: "http://127.0.0.1:9/v1", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "merge-key" }
    const exit = await dispatchCommand(["--repo", repo, "--base", commits.baseSha, "--head", commits.defectSha, "--out", join(scratch, "run")], { env, stdout: (line) => stdout.push(line), stderr: () => {}, localReview: (input, options) => runReview(input, { ...options, discovery: { kind: "forced-specialists" }, runWorker: specialistTimeoutWorker }) })
    expect(exit).toBe(1)
    expect(JSON.parse(stdout[0]!).history.kind).toBe("committed")
    const merge = JSON.parse(await readFile(join(scratch, "run/discovery-merge.json"), "utf8"))
    expect(merge.rawCandidates).toHaveLength(18)
    expect(merge.candidates).toHaveLength(8)
    expect(merge.dispositions.filter((item: { kind: string }) => item.kind === "candidate-cap")).toHaveLength(2)
    expect(JSON.parse(await readFile(join(scratch, "run/candidate-identities.json"), "utf8"))).toHaveLength(18)
    const history = await readHistory({ location: await resolveStoreLocation({ env, forbiddenCheckouts: [] }), query: { kind: "runs" } })
    expect(history.issues).toEqual([])
    const finished = history.records.find(({ kind }) => kind === "run-finished")
    if (finished?.kind !== "run-finished") throw new Error("expected persisted failure")
    expect(finished.evidence.candidateOccurrences).toHaveLength(18)
    expect(finished.evidence.result.coverage.notes).toContain("Specialist discovery exceeded the eight-candidate admission cap.")
  } finally { await rm(scratch, { recursive: true, force: true }) }
})
