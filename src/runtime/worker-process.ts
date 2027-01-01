import { specialistSessionName, specialistSessionNameSchema } from "../orchestration"
import { resolveModelRouting } from "../model-routing"
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { z } from "zod"
import { recoverableFailureCodes } from "../pr-contracts"
import { assertCleanSystemConfig, assertSeparateDirectories, validateMaterialDirectory } from "./isolation"
import {
  defaultReadLimits, phaseDeadlinesSchema, runtimeFailure, runtimeResultSchema,
  workerInputSchema, workerInputBaseSchema, workerProgressSchema, sumUsage, unknownUsage, type PhaseDeadlines, type RuntimeResult, type WorkerProgress,
} from "./contracts"
import { deadlineClock, WORKER_KILL_RESERVE_MS, withinDeadline, writeFilesBefore, type DeadlineClock } from "../budget"
import { scaledRequestLimits, stageOffsets } from "../budget-policy"
import { salvagePhase, terminalRequestFailure } from "./review-output"
import { tokenCategories, type Usage } from "../usage"
export { assertCleanSystemConfig } from "./isolation"

export const RUNTIME_TIMEOUT_MS = 600_000
const PROGRESS_POLL_MS = 250
const workerOptionsSchema = workerInputBaseSchema.omit({ configDirectory: true, phaseDeadlines: true }).extend({
  purpose: z.enum(["verified-review", "eval-discovery-observation"]).default("verified-review"),
  runDirectory: z.string().min(1), apiKey: z.string().trim().min(1),
  timeoutMs: z.int().min(500).max(RUNTIME_TIMEOUT_MS).default(RUNTIME_TIMEOUT_MS),
  cleanupGraceMs: z.int().min(100).max(10_000).default(10_000),
  phaseDeadlines: phaseDeadlinesSchema.optional(),
  readLimits: workerInputBaseSchema.shape.readLimits.default(defaultReadLimits),
}).refine((input) => input.cleanupGraceMs < input.timeoutMs, "cleanup grace must fit inside the run budget")
export type WorkerOptions = z.input<typeof workerOptionsSchema>

// The non-secret model identity resolves once at initialization so a zero-request run records
// its configured model without ever loading the credential.
export function loadModelConfiguration(env: NodeJS.ProcessEnv = process.env) {
  const missing = (["REVIEW_MODEL_BASE_URL", "REVIEW_MODEL_ID", "REVIEW_MODEL_API_KEY"] as const)
    .filter((name) => !env[name]?.trim())
  if (missing.length > 0) {
    throw new Error(`missing model configuration: ${missing.join(", ")}. Copy .env.example to .env.local, set these values, then run bun run verify doctor --live to check their formats.`)
  }
  let routing: ReturnType<typeof resolveModelRouting>
  try {
    routing = resolveModelRouting({ env })
  } catch (error) {
    if (error instanceof Error && error.message.includes("cross-provider")) {
      throw new Error("unsupported model overrides: REVIEW_VERIFICATION_MODEL_PROVIDER_ID, REVIEW_VERIFICATION_MODEL_BASE_URL, REVIEW_VERIFICATION_MODEL_API_KEY, and REVIEW_RECHECK_MODEL_ID are not supported. See .env.example for the supported fields.")
    }
    const variables = error instanceof z.ZodError
      ? [...new Set(error.issues.flatMap(({ path }) => {
        const parts = path.map(String)
        const field = parts.at(-1)
        if (field === "providerId") return ["REVIEW_MODEL_PROVIDER_ID"]
        if (field === "endpoint") return ["REVIEW_MODEL_BASE_URL"]
        if (field === "id") return [parts.includes("verification") || parts.includes("recheck") ? "REVIEW_VERIFICATION_MODEL_ID" : "REVIEW_MODEL_ID"]
        return []
      }))]
      : []
    const names = variables.length > 0 ? variables.join(", ") : "REVIEW_MODEL_PROVIDER_ID, REVIEW_MODEL_BASE_URL, REVIEW_MODEL_ID, and REVIEW_VERIFICATION_MODEL_ID"
    throw new Error(`invalid model configuration (${names}). Check .env.example, then run bun run verify doctor --live to check the field formats.`)
  }
  const apiKey = z.string().trim().min(1).parse(env.REVIEW_MODEL_API_KEY)
  return { routing, apiKey }
}

export function serializeWorkerInput(options: WorkerOptions, phaseDeadlines: PhaseDeadlines): string {
  const { runDirectory, timeoutMs: _timeoutMs, cleanupGraceMs: _cleanupGraceMs, apiKey: _apiKey, phaseDeadlines: _supplied, ...rest } = options
  return JSON.stringify(workerInputSchema.parse({ ...rest, purpose: options.purpose ?? "verified-review", configDirectory: join(runDirectory, "config"), phaseDeadlines }))
}

// A caller without a shared budget still gets an ordered plan: the analysis stop keeps the cleanup
// grace, and the worker kill keeps a proportional slice of that grace for the parent's final
// writes, never more than the two-second reserve of the full-budget plan.
function defaultPhaseDeadlines(started: number, timeoutMs: number, cleanupGraceMs: number): PhaseDeadlines {
  const offsets = stageOffsets(timeoutMs, "new-only")
  const finalEpochMs = started + timeoutMs
  const analysisStopEpochMs = started + offsets.analysis
  const workerKillEpochMs = started + offsets.workerKill
  return {
    profile: "new-only", requestLimits: scaledRequestLimits(timeoutMs),
    prepareInitEpochMs: Math.min(started + offsets.prepare, analysisStopEpochMs),
    recheckEpochMs: started + offsets.recheck,
    discoveryEpochMs: started + offsets.discovery,
    analysisStopEpochMs: Math.max(started + 1, analysisStopEpochMs),
    workerKillEpochMs: Math.max(analysisStopEpochMs, workerKillEpochMs),
    finalEpochMs,
  }
}

export function buildWorkerEnvironment(options: Pick<WorkerOptions, "runDirectory" | "apiKey">, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const directory = options.runDirectory
  const proxy: Record<string, string> = {}
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
    const value = env[key]
    if (value !== undefined) proxy[key] = value
  }
  return {
    ...proxy,
    PATH: [dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    HOME: directory, XDG_CONFIG_HOME: join(directory, "config"), XDG_CACHE_HOME: join(directory, "cache"),
    XDG_DATA_HOME: join(directory, "data"), XDG_STATE_HOME: join(directory, "state"), TMPDIR: join(directory, "tmp"), OPENAI_API_KEY: options.apiKey,
  }
}

type RecordRead<T> = { kind: "missing" } | { kind: "valid"; value: T } | { kind: "invalid" }
async function readRecord<T>(path: string, signal: AbortSignal, schema: z.ZodType<T>): Promise<RecordRead<T>> {
  try {
    if ((await stat(path)).size > 4 * 1024 * 1024) return { kind: "invalid" }
    return { kind: "valid", value: schema.parse(JSON.parse(await readFile(path, { encoding: "utf8", signal }))) }
  } catch (error) { return error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT" ? { kind: "missing" } : { kind: "invalid" } }
}

function forcedUsage(result: RuntimeResult): Usage {
  const settled = (usage: Usage) => usage.kind === "unknown" ? usage.settled : usage.evidence === "no-requests" ? undefined : usage
  const run = settled(result.usage), sessions = settled(sumUsage(result.sessions))
  const reason = "worker did not settle usage before the deadline"
  const evidence = run ?? sessions
  if (!evidence) return unknownUsage(reason)
  const subtotal = { ...evidence, missing: { ...evidence.missing } }
  if (run && sessions) {
    subtotal.evidence = "aggregate"
    for (const key of tokenCategories) {
      subtotal[key] = run[key] === null ? sessions[key] : sessions[key] === null ? run[key] : Math.max(run[key], sessions[key])
      subtotal.missing[key] = Math.max(run.missing[key], sessions.missing[key])
    }
  }
  return { kind: "unknown", reason, settled: subtotal }
}

const progressSchema = workerProgressSchema

const outcomeStrength = (result: RuntimeResult): number =>
  result.status !== "complete" && !recoverableFailureCodes.has(result.code) ? 2 : 1

function strongerOutcome(current: RuntimeResult | undefined, candidate: RuntimeResult): RuntimeResult {
  if (current === undefined || outcomeStrength(candidate) > outcomeStrength(current)) return candidate
  if (outcomeStrength(candidate) === outcomeStrength(current) && candidate.checkpointSequence >= current.checkpointSequence) return candidate
  return current
}

export async function runIsolatedWorker(rawOptions: WorkerOptions, testing?: { clock: DeadlineClock; workerPath: string }): Promise<RuntimeResult> {
  const clock = testing?.clock ?? deadlineClock
  const started = clock.now()
  const options = workerOptionsSchema.parse(rawOptions)
  const discoverySettled = (record: WorkerProgress["record"] | undefined): boolean => {
    if (!record) return false
    if ([...record.sessions, ...record.submissions].some(({ name }) => name === "verify" || name.startsWith("verify-"))) return true
    if (options.discovery?.plan.kind === "specialists") {
      return options.discovery.plan.roles.map(specialistSessionName).every((name) => record.sessions.some((session) => session.name === name))
    }
    return record.sessions.some(({ name }) => name === "discover")
  }
  const supplied = options.phaseDeadlines ?? defaultPhaseDeadlines(started, options.timeoutMs, options.cleanupGraceMs)
  const deadlines = { requestLimits: scaledRequestLimits(supplied.finalEpochMs - started), ...supplied }
  const at = (deadline: number, fn: () => void) => clock.schedule(Math.max(0, deadline - clock.now()), fn)
  const resolved = await withinDeadline(() => realpath(options.runDirectory), deadlines.prepareInitEpochMs, clock)
  if (resolved.kind === "timed-out") return runtimeFailure("the worker missed its setup deadline", "timeout", false, "runtime-init")
  const runtimeDirectory = join(resolved.value, "runtime")
  const home = join(runtimeDirectory, "home")
  const inputPath = join(runtimeDirectory, "input.json")
  const outputPath = join(runtimeDirectory, "result.json")
  const progressPath = `${outputPath}.progress.json`
  let result: RuntimeResult
  let forced = false
  let analysisElapsed = false
  let child: Bun.Subprocess | undefined
  let latest: WorkerProgress["record"] | undefined
  let terminal: RuntimeResult | undefined
  const retain = ({ kind, record }: WorkerProgress) => {
    if (latest === undefined || record.checkpointSequence >= latest.checkpointSequence) latest = record
    // Older workers could settle a phase and then block in cleanup with only a running record.
    // Check nested phase outcomes as well as the top-level outcome; a fatal must not become partial.
    for (const session of record.sessions) {
      if (session.status !== "complete" && (!specialistSessionNameSchema.safeParse(session.name).success || ["model-auth", "model-config", "model-refusal"].includes(session.code))) {
        const { status, code, error } = session
        terminal = strongerOutcome(terminal, { ...record, status, code, error })
      }
    }
    if (kind === "terminal") terminal = strongerOutcome(terminal, record)
  }
  const timers: Array<() => void> = []
  const stopGroup = (pid: number, signal: NodeJS.Signals) => {
    try { process.kill(-pid, signal) } catch { /* process group already exited */ }
  }
  try {
    const setup = await withinDeadline(async (signal) => {
      await assertCleanSystemConfig()
      const material = await validateMaterialDirectory(options.materialDirectory)
      assertSeparateDirectories(material, runtimeDirectory)
      signal.throwIfAborted()
      await mkdir(runtimeDirectory, { mode: 0o700 })
      for (const name of ["config", "cache", "data", "state", "tmp"]) {
        signal.throwIfAborted()
        await mkdir(join(home, name), { recursive: true, mode: 0o700 })
      }
      signal.throwIfAborted()
      await writeFile(inputPath, serializeWorkerInput({ ...options, materialDirectory: material, runDirectory: home }, deadlines), { mode: 0o600, flag: "wx", signal })
      return material
    }, deadlines.prepareInitEpochMs, clock)
    if (setup.kind === "timed-out") return runtimeFailure("the worker missed its setup deadline", "timeout", false, "runtime-init")
    const materialDirectory = setup.value
    const worker = Bun.spawn([process.execPath, "--no-env-file", testing?.workerPath ?? join(import.meta.dir, "worker.ts"), inputPath, outputPath], {
      cwd: materialDirectory, env: buildWorkerEnvironment({ runDirectory: home, apiKey: options.apiKey }),
      stdout: "ignore", stderr: "ignore", stdin: "ignore", detached: true,
    })
    child = worker
    timers.push(at(deadlines.workerKillEpochMs, () => { forced = true; stopGroup(worker.pid, "SIGKILL") }))
    timers.push(at(deadlines.analysisStopEpochMs, () => { analysisElapsed = true; stopGroup(worker.pid, "SIGINT") }))
    const metadata = writeFilesBefore([[join(runtimeDirectory, "process.json"), JSON.stringify({ pid: worker.pid, started, deadlines })]], deadlines.workerKillEpochMs, clock).catch(() => false)
    let discoveryArmed = false
    await withinDeadline(async (signal) => {
      const poll = new AbortController()
      const stopped = AbortSignal.any([signal, poll.signal])
      let cancelPoll = () => {}
      const onStop = () => cancelPoll()
      stopped.addEventListener("abort", onStop, { once: true })
      const observe = async () => {
        const read = await readRecord(progressPath, stopped, progressSchema)
        if (stopped.aborted) return
        const observed = read.kind === "valid" ? read.value : undefined
        if (observed !== undefined) retain(observed)
        const discovery = observed?.record.phaseDeadlines?.discoveryEpochMs
        if (!discoveryArmed && observed?.kind === "running" && discovery != null && discovery < deadlines.analysisStopEpochMs && !discoverySettled(observed.record)) {
          discoveryArmed = true
          timers.push(at(discovery, () => stopGroup(worker.pid, "SIGUSR2")))
        }
        cancelPoll = clock.schedule(PROGRESS_POLL_MS, () => { void observe() })
      }
      cancelPoll = clock.schedule(PROGRESS_POLL_MS, () => { void observe() })
      try { await worker.exited }
      finally { poll.abort() }
    }, deadlines.finalEpochMs, clock)
    let invalidFinalRecord = false
    const finalRead = await withinDeadline((signal) => Promise.all([
      readRecord(progressPath, signal, progressSchema).then((progress) => {
        if (progress.kind === "invalid") invalidFinalRecord = true
        if (progress.kind === "valid" && !signal.aborted) retain(progress.value)
      }),
      readRecord(outputPath, signal, runtimeResultSchema).then((saved) => {
        if (saved.kind === "invalid") invalidFinalRecord = true
        if (saved.kind === "valid" && !signal.aborted) retain({ kind: "terminal", record: saved.value })
      }),
    ]), deadlines.finalEpochMs, clock)
    invalidFinalRecord ||= finalRead.kind === "timed-out"
    const best = latest
    const settled = terminal
    if (invalidFinalRecord) result = { ...runtimeFailure("worker final evidence is invalid", "failed", forced, "model-format"), usage: best?.usage ?? unknownUsage("worker final evidence is invalid") }
    else if (settled) result = settled
    else if (forced || analysisElapsed) {
      const discoveryPending = best?.phaseDeadlines?.discoveryEpochMs != null && !discoverySettled(best)
      const code = discoveryPending ? "discovery-timeout" : "verification-timeout"
      const error = "worker exceeded the analysis deadline"
      result = { ...runtimeFailure(error, "timeout", forced, code), ...best, status: "timeout", error, code }
    } else result = runtimeFailure(`worker exited without a valid result (code ${worker.exitCode})`)
    if (forced) {
      result = {
        ...result,
        usage: forcedUsage(result),
        cleanup: { ...result.cleanup, ...best?.cleanup, hostClosed: result.cleanup.hostClosed || best?.cleanup.hostClosed === true, forced: true },
      }
    }
    if (!invalidFinalRecord && (forced || analysisElapsed)) {
      for (const submission of result.submissions) {
        const code = terminalRequestFailure(submission.sessionId, result.requests.records)
        if (!code) continue
        const error = "the model request recorded a terminal failure before worker exit"
        const session = result.sessions.find(({ sessionID }) => sessionID === submission.sessionId)
        const sessions = !session || session.status !== "failed" || recoverableFailureCodes.has(session.code)
          ? [...result.sessions.filter(({ sessionID }) => sessionID !== submission.sessionId), {
              name: submission.name, sessionID: submission.sessionId, status: "failed" as const, code, error, reviewTrace: session?.reviewTrace ?? submission.reviewTrace, usage: session?.usage ?? unknownUsage("worker did not settle this session before its deadline"),
            }]
          : result.sessions
        const fatalSession = !specialistSessionNameSchema.safeParse(submission.name).success || ["model-auth", "model-config", "model-refusal"].includes(code)
        const promoteRun = fatalSession && (result.status === "complete" ? true : recoverableFailureCodes.has(result.code))
        const acceptedOutputs = result.acceptedOutputs?.filter(({ sessionId }) => sessionId !== submission.sessionId)
        result = promoteRun ? { ...result, status: "failed", code, error, acceptedOutputs, sessions } : { ...result, acceptedOutputs, sessions }
      }
    }
    if (!invalidFinalRecord && (forced || analysisElapsed) && result.status === "timeout" && options.phaseValidation && !result.acceptedOutputsCapped) {
      for (const receipt of result.acceptedOutputs ?? []) {
        const submission = result.submissions.find(({ sessionId }) => sessionId === receipt.sessionId)
        if (!submission || result.sessions.some(({ sessionID }) => sessionID === receipt.sessionId)) continue
        const phase = submission.name === "discover" || specialistSessionNameSchema.safeParse(submission.name).success ? "discover"
          : submission.name.startsWith("verify") ? "verify" : submission.name.startsWith("recheck-") ? "recheck" : undefined
        if (phase !== receipt.phase) continue
        result.sessions.push(salvagePhase({ name: submission.name, sessionID: receipt.sessionId, status: "timeout", reviewTrace: submission.reviewTrace,
          code: phase === "discover" ? "discovery-timeout" : "verification-timeout", error: "worker exceeded the phase deadline after accepted output",
          usage: unknownUsage("worker did not settle this session before its deadline") }, result,
        { promptDigest: receipt.promptDigest, snapshot: options.phaseValidation.snapshot, phase, candidateIds: receipt.candidateIds }))
      }
    }
    if (!invalidFinalRecord && (forced || analysisElapsed) && result.status === "timeout") {
      for (const { name, sessionId, reviewTrace } of result.submissions) {
        if (!reviewTrace || result.sessions.some(({ sessionID }) => sessionID === sessionId)) continue
        const discovery = name === "discover" || specialistSessionNameSchema.safeParse(name).success
        result.sessions.push({ name, sessionID: sessionId, status: "timeout", reviewTrace,
          code: discovery ? "discovery-timeout" : "verification-timeout", error: "worker did not settle this session before its deadline",
          usage: unknownUsage("worker did not settle this session before its deadline") })
      }
    }
    await withinDeadline(() => metadata, deadlines.finalEpochMs, clock)
  } catch (error) {
    result = runtimeFailure(error instanceof Error ? error.message : String(error))
  } finally {
    for (const cancel of timers) cancel()
    if (child) stopGroup(child.pid, "SIGKILL")
    await withinDeadline(() => Promise.all([rm(inputPath, { force: true }), rm(home, { recursive: true, force: true })]), deadlines.finalEpochMs, clock)
  }
  const serialized = JSON.stringify(result).replaceAll(options.apiKey, "[REDACTED]")
  await writeFilesBefore([[outputPath, serialized]], deadlines.finalEpochMs, clock)
  return runtimeResultSchema.parse(JSON.parse(serialized))
}
