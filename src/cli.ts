import { BUDGET_POLICY_VERSION } from "./budget-policy"
import { canonicalizeCandidates } from "./contracts"
import { historySessionsSchema } from "./history-wire"
import type { ReviewInput } from "./context"
import type { ReviewResult } from "./contracts"
import { relativePathSchema } from "./contracts"
import { createBudget, systemClock, type ExecutionBudget } from "./budget"
import { PUBLISH_TIMEOUT_MS } from "./budget-policy"
import { createGitHubReader, createGitHubPublisher, readExecutionContext } from "./github"
import { resolveModelRouting } from "./model-routing"
import { canonicalPrInputSchema, repositoryNameSchema } from "./identity"
import { jobResultSchema, type JobResult } from "./pr-contracts"
import type { PrReviewDependencies, ReviewCommandOutcome } from "./pr-review"
import type { PublishDependencies } from "./publish"
import { readProductCommit, readProductIdentity } from "./product-identity"
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { z } from "zod"
import type { HistoryQuery, PruneOptions } from "./local-store"
import { redactFloor } from "./redact"
import { hashJson } from "./canonical-json"

export type Command =
  | { kind: "review-local"; input: Omit<ReviewInput, "out"> & { out?: string } }
  | { kind: "plan-local"; input: Omit<ReviewInput, "out"> }
  | { kind: "plan-pr"; repository: string; pr: number; config: string }
  | { kind: "history-telemetry"; format: "json" | "text"; since?: string }
  | { kind: "review-pr"; repository: string; pr: number; config: string; out: string }
  | { kind: "publish"; repository: string; pr: number; packageDirectory: string; reviewJobResult: JobResult }
  | { kind: "history"; query: HistoryQuery; format: "json" | "text" }
  | { kind: "history-prune"; options: PruneOptions }
  | { kind: "eval"; args: string[] }

export function parseReviewInput(argv: readonly string[], cwd = process.cwd()): Omit<ReviewInput, "out"> & { out?: string } {
  const args = argv[0] === "--" ? argv.slice(1) : argv
  if (args.includes("--help") || args.includes("-h")) {
    throw new Error("usage: bun run src/cli.ts [--repo <path>] --base <revision> [--head <revision>] [--out <new-directory>] [--plan]")
  }
  const values = new Map<string, string>()
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    const value = args[index + 1]
    if (!key || !["--repo", "--base", "--head", "--out"].includes(key) || !value || value.startsWith("--") || values.has(key)) {
      throw new Error("expected unique --repo, --base, --head, and --out options with values")
    }
    values.set(key, value)
  }
  const base = values.get("--base")
  if (base === undefined) throw new Error("--base is required")
  const out = values.get("--out")
  return { repo: values.get("--repo") ?? cwd, base, head: values.get("--head") ?? "HEAD", ...(out !== undefined ? { out } : {}) }
}

const LOCAL_HELP = "usage: bun run src/cli.ts [--repo <path>] --base <revision> [--head <revision>] [--out <new-directory>] [--plan]"
const HELP = [LOCAL_HELP,
  "       bun run src/cli.ts --plan --base <revision> [--repo <path>] [--head <revision>]",
  "       bun run src/cli.ts review --plan --repository <owner/name> --pr <number> [--config <path>]",
  "       bun run history -- telemetry [--format json|text] [--since <date>]",
  "       bun run src/cli.ts review --repository <owner/name> --pr <number> [--config <path>] --out <new-directory>",
  "       bun run src/cli.ts publish --repository <owner/name> --pr <number> --package <directory> --review-job-result <result>",
  "       bun run history -- [--limit <number> | --run <uuid> | --batches [--suite dev|acceptance]] [--format json|text]",
  "       bun run history -- prune [--older-than 90d] [--max-size 200MB] [--keep-min 20] [--apply]",
  "       bun run eval -- --suite dev|acceptance --config <path> --out <new-directory> [--family <id> | --case <id>]",
  "       bun run eval -- preflight --suite dev|acceptance --config <path> --out <new-directory> [--family <id> | --case <id>]",
  "       bun run eval -- import --source swr-bench|aacr-bench-v2 --input <descriptor.json> [--repos <pairs.json>] --out <new-directory>",
  "       bun run eval -- external --snapshot <manifest.json> --config <path> --out <new-directory> [--case <sha256> | --limit <1..N>]",
  "       bun run eval -- freeze-service-context --split development|holdout --config <path> --out <paired.json>",
  "       bun run eval -- service-context --manifest <paired.json> --out <new-directory>",
  "       bun run eval -- service-context --manifest <paired.json> --log <runs.jsonl> [--adjudications <file.json>] [--out <report.json>]",
  "       bun run eval -- validate-corpus --swr <manifest.json> --aacr <manifest.json>",
  "       bun run eval -- pending --batch <uuid>",
  "       bun run eval -- adjudicate|report|compare <options>"].join("\n")

function normalizedArgs(argv: readonly string[]): string[] {
  return argv[0] === "--" ? [...argv.slice(1)] : [...argv]
}

export function isHelpOnlyCommand(argv: readonly string[]): boolean {
  const args = normalizedArgs(argv)
  return args.length === 1 && (args[0] === "--help" || args[0] === "-h") ||
    args.length === 2 && ["review", "publish", "history", "eval"].includes(args[0]!) && (args[1] === "--help" || args[1] === "-h")
}

function parseFlagValues(args: readonly string[], allowed: readonly string[]): Map<string, string> {
  const values = new Map<string, string>()
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index]
    if (key === undefined || !allowed.includes(key)) throw new Error("unknown option or positional argument")
    if (values.has(key)) throw new Error(`duplicate option ${key}`)
    const value = args[index + 1]
    if (value === undefined || value.startsWith("--")) throw new Error(`missing value for ${key}`)
    values.set(key, value)
    index += 1
  }
  return values
}

function required(values: Map<string, string>, key: string): string {
  const value = values.get(key)
  if (value === undefined || value === "") throw new Error(`missing required option ${key}`)
  return value
}

function parseRepository(value: string): string {
  const parsed = repositoryNameSchema.safeParse(value)
  if (!parsed.success) throw new Error("--repository must be an owner/name pair")
  return parsed.data
}

function parsePullRequest(value: string): number {
  const parsed = canonicalPrInputSchema.safeParse(value)
  if (!parsed.success) throw new Error("--pr must be a positive decimal number")
  return parsed.data
}

export function parseCommand(argv: readonly string[], cwd = process.cwd()): Command {
  const args = normalizedArgs(argv)
  if (args.length === 0) throw new Error(HELP)
  if (args.includes("--plan")) {
    if (args.filter((arg) => arg === "--plan").length !== 1 || args.includes("--out")) throw new Error("--plan must occur once and cannot be combined with --out")
    if (args[0] === "review") {
      const values = parseFlagValues(args.slice(1).filter((arg) => arg !== "--plan"), ["--repository", "--pr", "--config"])
      const config = relativePathSchema.parse(values.get("--config") ?? "review.config.json")
      return { kind: "plan-pr", repository: parseRepository(required(values, "--repository")), pr: parsePullRequest(required(values, "--pr")), config }
    }
    const planned = parseCommand(args.filter((arg) => arg !== "--plan"), cwd)
    if (planned.kind === "review-local") return { kind: "plan-local", input: planned.input }
    throw new Error("--plan is supported only for local and PR review")
  }
  if (args[0]!.startsWith("--")) return { kind: "review-local", input: parseReviewInput(args, cwd) }
  const [subcommand, ...flags] = args
  if (subcommand === "eval") return { kind: "eval", args: flags }
  if (subcommand === "history") {
    const number = (text: string, label: string) => {
      if (!/^(?:0|[1-9]\d*)$/u.test(text) || !Number.isSafeInteger(Number(text))) throw new Error(`invalid ${label}`)
      return Number(text)
    }
    if (flags[0] === "telemetry") {
      const values = parseFlagValues(flags.slice(1), ["--format", "--since"])
      return { kind: "history-telemetry", format: z.enum(["json", "text"]).parse(values.get("--format") ?? "json"),
        ...(values.has("--since") ? { since: values.get("--since")! } : {}) }
    }
    if (flags[0] === "prune") {
      const apply = flags.includes("--apply")
      if (flags.filter((value) => value === "--apply").length > 1) throw new Error("duplicate --apply")
      const values = parseFlagValues(flags.slice(1).filter((value) => value !== "--apply"), ["--older-than", "--max-size", "--keep-min"])
      const days = /^(\d+)d$/u.exec(values.get("--older-than") ?? "90d")
      const size = /^(\d+)(B|KB|MB|GB)$/u.exec(values.get("--max-size") ?? "200MB")
      if (!days || !size) throw new Error("invalid prune duration or size")
      const units: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }
      return { kind: "history-prune", options: { apply, olderThanDays: number(days[1]!, "days"), maxSizeBytes: number(size[1]!, "size") * units[size[2]!]!, keepMin: number(values.get("--keep-min") ?? "20", "keep-min") } }
    }
    const batches = flags.includes("--batches")
    if (flags.filter((value) => value === "--batches").length > 1) throw new Error("duplicate --batches")
    const values = parseFlagValues(flags.filter((value) => value !== "--batches"), ["--limit", "--run", "--suite", "--format"])
    const format = z.enum(["json", "text"]).parse(values.get("--format") ?? "json")
    const limit = number(values.get("--limit") ?? (batches ? "10" : "20"), "limit")
    if (limit === 0 || batches && values.has("--run") || !batches && values.has("--suite") || values.has("--run") && values.has("--limit")) throw new Error("incompatible history selection")
    const query: HistoryQuery = batches ? { kind: "batches", limit, ...(values.has("--suite") ? { suite: z.enum(["dev", "acceptance"]).parse(values.get("--suite")) } : {}) }
      : { kind: "runs", limit, ...(values.has("--run") ? { runId: z.uuidv4().parse(values.get("--run")) } : {}) }
    return { kind: "history", query, format }
  }
  if (subcommand === "review") {
    const values = parseFlagValues(flags, ["--repository", "--pr", "--config", "--out"])
    const repository = parseRepository(required(values, "--repository"))
    const pr = parsePullRequest(required(values, "--pr"))
    const config = relativePathSchema.safeParse(values.get("--config") ?? "review.config.json")
    if (!config.success) throw new Error("--config must be a normalized relative path")
    return { kind: "review-pr", repository, pr, config: config.data, out: required(values, "--out") }
  }
  if (subcommand === "publish") {
    const values = parseFlagValues(flags, ["--repository", "--pr", "--package", "--review-job-result"])
    const result = jobResultSchema.safeParse(required(values, "--review-job-result"))
    if (!result.success) throw new Error("--review-job-result must be success, failure, cancelled, or skipped")
    return {
      kind: "publish",
      repository: parseRepository(required(values, "--repository")),
      pr: parsePullRequest(required(values, "--pr")),
      packageDirectory: required(values, "--package"),
      reviewJobResult: result.data,
    }
  }
  throw new Error(HELP)
}

function sanitizeCliDiagnostic(value: string, env: NodeJS.ProcessEnv): string {
  return redactFloor(value, [env.GITHUB_TOKEN ?? "", env.REVIEW_MODEL_API_KEY ?? ""])
    .replaceAll("::", ": :").replace(/[\r\n\u0000-\u001f\u007f]/gu, " ").slice(0, 2_000) || "the command failed"
}

function sanitizeCliError(error: unknown, env: NodeJS.ProcessEnv): string {
  return sanitizeCliDiagnostic(error instanceof Error ? error.message : "the command failed", env)
}

export function localReviewSummary(result: ReviewResult, runDirectory: string, env: NodeJS.ProcessEnv = process.env): string {
  const lines = [
    `Review ${result.status}: ${result.issues.length} verified issue(s).`,
    `Report: ${join(runDirectory, "report.md")}`,
    `Coverage: ${result.coverage.includedPaths.length} included, ${result.coverage.excludedPaths.length} excluded, ${result.coverage.incompletePaths.length} incomplete, ${result.coverage.unverifiedCandidateIds.length} unverified.`,
  ]
  if (result.status !== "complete") {
    const reason = result.stageErrors.map(({ code, message }) => `${code}: ${message}`).join("; ") ||
      result.coverage.notes.join("; ") || `review status is ${result.status}`
    lines.push(`Reason: ${reason}`)
  }
  return lines.map((line) => sanitizeCliDiagnostic(line, env)).join("\n")
}

export function reviewPrSummaryLine(outcome: ReviewCommandOutcome): string {
  return JSON.stringify({
    runDirectory: outcome.runDirectory,
    outcome: outcome.outcome,
    handoffDirectory: outcome.handoffDirectory,
    artifactName: outcome.artifactName,
    replayExportDirectory: outcome.replayExportDirectory,
    replayIncomplete: outcome.replayIncomplete,
    omittedTraceBytes: outcome.omittedTraceBytes,
  })
}

type PrCommand = Extract<Command, { kind: "review-pr" }>
export type CommandDependencies = {
  env?: NodeJS.ProcessEnv
  cwd?: string
  localReview?: typeof import("./review").runReview
  stdout?: (line: string) => void
  stderr?: (line: string) => void
  prDependencies?: (command: PrCommand, budget: ExecutionBudget) => Promise<PrReviewDependencies>
  planDependencies?: { github: ReturnType<typeof createGitHubReader>; budget: ExecutionBudget }
  publishDependencies?: (command: Extract<Command, { kind: "publish" }>, budget: ExecutionBudget) => Promise<PublishDependencies>
}

async function productionPrDependencies(command: PrCommand, budget: ExecutionBudget, env: NodeJS.ProcessEnv, stderr: (line: string) => void): Promise<PrReviewDependencies> {
  const { loadModelConfiguration } = await import("./runtime/worker-process")
  const executionContext = await readExecutionContext(env, budget, {}, { pr: command.pr })
  return {
    github: createGitHubReader(env),
    execution: executionContext.execution,
    progress: (event) => stderr(JSON.stringify(event)),
    modelIdentity: () => resolveModelRouting({ env }),
    model: () => loadModelConfiguration(env),
    budget,
    productCommit: await readProductCommit(),
    ...(env.GITHUB_WORKSPACE !== undefined ? { callerDirectory: env.GITHUB_WORKSPACE } : {}),
    ...(executionContext.attemptStartedAt !== null ? { attemptStartedAt: executionContext.attemptStartedAt } : {}),
  }
}

async function productionPublishDependencies(command: Extract<Command, { kind: "publish" }>, budget: ExecutionBudget, env: NodeJS.ProcessEnv, stderr: (line: string) => void): Promise<PublishDependencies> {
  const context = await readExecutionContext(env, budget, {}, { pr: command.pr })
  if (context.execution.kind !== "actions") throw new Error("an active Actions context is required for publication")
  if (context.execution.runUrl !== `https://github.com/${command.repository}/actions/runs/${context.execution.workflowRunId}`) throw new Error("the command repository differs from the Actions repository")
  return { github: createGitHubPublisher(env), execution: context.execution, progress: (event) => stderr(JSON.stringify(event)),
    ...await readProductIdentity(env), budget }
}

export async function dispatchCommand(argv: readonly string[], deps: CommandDependencies = {}): Promise<0 | 1> {
  const env = deps.env ?? process.env
  const stdout = deps.stdout ?? ((line: string) => console.log(line))
  const stderr = deps.stderr ?? ((line: string) => console.error(line))
  if (isHelpOnlyCommand(argv)) {
    stdout(normalizedArgs(argv).length === 1 ? LOCAL_HELP : HELP)
    return 0
  }
  try {
    const command = parseCommand(argv, deps.cwd ?? process.cwd())
    switch (command.kind) {
      case "plan-local": {
        const { planLocal } = await import("./planning")
        stdout(JSON.stringify(await planLocal(command.input, env))); return 0
      }
      case "plan-pr": {
        const { planPullRequest } = await import("./planning")
        const dependencies = deps.planDependencies ?? { github: createGitHubReader(env), budget: createBudget(systemClock, 600_000) }
        stdout(JSON.stringify(await planPullRequest(command, dependencies, env))); return 0
      }
      case "history-telemetry": {
        const { historyTelemetry, resolveStoreLocation } = await import("./local-store")
        const location = await resolveStoreLocation({ env, forbiddenCheckouts: [import.meta.dir] })
        const summary = await historyTelemetry({ location, since: command.since })
        stdout(command.format === "json" ? JSON.stringify(summary) : `Runs: ${summary.runs}; unfinished: ${summary.unfinishedRuns}\n${JSON.stringify(summary, null, 2)}`)
        return summary.issues.some(({ code }) => code !== "incomplete-tail") ? 1 : 0
      }
      case "eval": {
        const { executeEvalCommand } = await import("./eval")
        const { exitCode, ...summary } = await executeEvalCommand(command.args, env)
        stdout(JSON.stringify(summary)); return exitCode === 0 ? 0 : 1
      }
      case "review-local": {
        const { runReview } = await import("./review")
        const { createAutoRunPath, openJournal, resolveStoreLocation } = await import("./local-store")
        const { loadModelConfiguration, RUNTIME_TIMEOUT_MS } = await import("./runtime/worker-process")
        const location = await resolveStoreLocation({ env, forbiddenCheckouts: [command.input.repo, import.meta.dir] })
        const runId = randomUUID()
        const input: ReviewInput = { ...command.input, out: command.input.out ?? await createAutoRunPath({ location, runId }) }
        const journal = await openJournal({ location, scope: { kind: "review" }, deadlineEpochMs: Date.now() + RUNTIME_TIMEOUT_MS + 30_000, secrets: [env.REVIEW_MODEL_API_KEY ?? "", env.GITHUB_TOKEN ?? ""] })
        const repository = { path: resolve(command.input.repo) }
        try {
          await journal.append({ kind: "run-started", runId, at: new Date().toISOString(), repository, versions: { budgetPolicyVersion: BUDGET_POLICY_VERSION } })
          const run = await (deps.localReview ?? runReview)(input, { runId, model: () => loadModelConfiguration(env) })
          let history: { kind: "committed"; runId: string; recordDigest: string } | { kind: "failed"; runId: string; code: string }
          try {
            const json = async (name: string) => z.json().parse(JSON.parse(await readFile(join(run.runDirectory, name), "utf8")))
            const [configuration, timing, sessionValues] = await Promise.all([json("configuration.json"), json("timing.json"), json("sessions.json")])
            const sessions = historySessionsSchema.parse(sessionValues)
            const rawCandidates = (run.discovery?.merge ?? run.failure?.merge)?.rawCandidates ?? run.discovery?.candidates ?? run.failure?.candidates ?? []
            const identified = canonicalizeCandidates(rawCandidates, run.context.snapshot)
            const candidateOccurrences = identified.occurrences.map((occurrence, index) => ({ ...occurrence, candidate: identified.candidates[index]! }))
            const runtime = run.discovery?.runtime ?? run.failure?.runtime
            const runtimeEvidence = runtime ? { readBudget: runtime.readBudget, acceptedOutputs: runtime.acceptedOutputs ?? [], acceptedOutputsCapped: runtime.acceptedOutputsCapped ?? false, breakerPolicy: runtime.breakerPolicy ?? null, breakerEvents: runtime.breakerEvents ?? [], breakerEventsCapped: runtime.breakerEventsCapped ?? false, traces: runtime.traces ?? [] } : null
            const appended = await journal.append({ kind: "run-finished", evidence: { runId, at: new Date().toISOString(), repository, result: run.artifacts.result, resultDigest: hashJson(run.artifacts.result),
              candidates: run.discovery?.candidates ?? run.failure?.candidates ?? [], verifications: run.discovery?.verifications ?? run.failure?.verifications ?? [], configuration, timing, sessions, candidateOccurrences, runtimeEvidence,
              terminalFailure: ["discovery-timeout", "verification-timeout", "read-budget", "request-budget", "prepare-timeout"].includes(run.failure?.failure.code ?? "") ? "budget-truncated" : run.artifacts.result.status === "failed" ? "run-failed" : "none" } })
            await journal.close()
            history = { kind: "committed", runId, recordDigest: appended.digest }
          } catch { await journal.close().catch(() => {}); history = { kind: "failed", runId, code: "history-persistence-failed" } }
          stdout(JSON.stringify({ runDirectory: run.runDirectory, result: run.artifacts.result, history }))
          stderr(localReviewSummary(run.artifacts.result, run.runDirectory, env))
          return run.artifacts.result.status === "failed" || history.kind === "failed" ? 1 : 0
        } catch (error) {
          try {
            await journal.append({ kind: "run-failed-before-snapshot", evidence: { runId, at: new Date().toISOString(), repository, code: "preparation-failed", message: sanitizeCliError(error, env) } })
          } finally { await journal.close() }
          throw error
        }
      }
      case "history": {
        const { readHistory, resolveStoreLocation } = await import("./local-store")
        const location = await resolveStoreLocation({ env, forbiddenCheckouts: [import.meta.dir] })
        const snapshot = await readHistory({ location, query: command.query })
        stdout(command.format === "json" ? JSON.stringify(snapshot) : snapshot.records.map((event) => JSON.stringify(event)).join("\n"))
        return snapshot.issues.some(({ code }) => code !== "incomplete-tail") ? 1 : 0
      }
      case "history-prune": {
        const { pruneReviewHistory, resolveStoreLocation } = await import("./local-store")
        const location = await resolveStoreLocation({ env, forbiddenCheckouts: [import.meta.dir] })
        const result = await pruneReviewHistory({ location, options: command.options })
        stdout(JSON.stringify(result))
        return result.errors.length ? 1 : 0
      }
      case "review-pr": {
        const startedAt = env.REVIEW_ACTION_STARTED_AT === undefined ? Date.now()
          : z.string().regex(/^[1-9][0-9]{12}$/u).transform(Number).parse(env.REVIEW_ACTION_STARTED_AT)
        const budget = createBudget(systemClock, 600_000, Date.now() - startedAt)
        const prDeps = await (deps.prDependencies === undefined
          ? productionPrDependencies(command, budget, env, stderr)
          : deps.prDependencies(command, budget))
        const { runPrReview } = await import("./pr-review")
        const outcome = await runPrReview(command, prDeps)
        stdout(reviewPrSummaryLine(outcome))
        return outcome.exitCode
      }
      case "publish": {
        const budget = createBudget(systemClock, PUBLISH_TIMEOUT_MS)
        const publishDeps = await (deps.publishDependencies === undefined
          ? productionPublishDependencies(command, budget, env, stderr)
          : deps.publishDependencies(command, budget))
        const { publishReview } = await import("./publish")
        const outcome = await publishReview(command, publishDeps)
        stdout(JSON.stringify(outcome))
        return outcome.exitCode
      }
    }
  } catch (error) {
    stderr(sanitizeCliError(error, env))
    return 1
  }
}

if (import.meta.main) process.exitCode = await dispatchCommand(process.argv.slice(2))
