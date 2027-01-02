import { BUDGET_POLICY_VERSION, sessionStepPolicy } from "./budget-policy"
import { emptyUsage } from "./usage"
import type { DiscoveryPolicy, PlannedDiscovery, DiscoveryMerge } from "./orchestration"
import { createHash, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { z } from "zod"
import { prepareContext, type ScopePreparationOptions, type ContextManifest, type ReviewInput, type ReviewLimits } from "./context"
import { buildDiscoveryPrompts, DiscoveryFailure, runDiscoveryAndVerification, validateSpecialistDiscovery, type DiscoveryVerificationResult, type DiscoveryWorker } from "./discovery"
import type { Candidate, ReviewResult, Verification } from "./contracts"
import { recoverableFailureCodes } from "./pr-contracts"
import type { Failure, PhaseCheckpoint, PrReviewResult } from "./pr-contracts"
import { BudgetExhaustedError, createBudget, systemClock, workerPhaseDeadlines, withinDeadline, writeFilesBefore, type ExecutionBudget } from "./budget"
import type { ProgressEvent, ProgressSink } from "./progress"
import { defaultReadLimits, type PhaseDeadlines, type RuntimeResult } from "./runtime/contracts"
import { loadModelConfiguration, RUNTIME_TIMEOUT_MS } from "./runtime/worker-process"
import { createRunArtifacts, writeRunArtifacts, type RunArtifacts } from "./report"
import { hashProductSources } from "./product-identity"
import type { Finding, ValidatedRecheck } from "./finding"
import { planDueFindings } from "./rechecks"
import { validateDiscoveryText } from "./phase-validation"
import { runIsolatedWorker } from "./runtime/worker-process"
import { runtimeResultSchema, type Usage } from "./runtime/contracts"
import { hashJson } from "./canonical-json"

const packagePath = new URL("../package.json", import.meta.url)

export type ReviewRun = {
  context: ContextManifest
  due: Finding[]
  artifacts: RunArtifacts
  discovery?: DiscoveryVerificationResult
  failure?: {
    failure: Failure
    runtime: RuntimeResult | undefined
    candidates: Candidate[]
    verifications: Verification[]
    checkpoint: PhaseCheckpoint
    rechecks: ValidatedRecheck[]
    merge?: DiscoveryVerificationResult["merge"]
  }
  runDirectory: string
  inlinePatchShare?: number | null
}

export type VerifiedReviewHooks = {
  findings?: Finding[]
  scope?: ScopePreparationOptions
  runWorker?: DiscoveryWorker
  progress?: ProgressSink
  gitEnvironment?: Record<string, string>
  attemptStartedAt?: string
  afterExport?: () => Promise<void>
  finalizeReplay?: (run: ReviewRun, signal: AbortSignal) => Promise<PrReviewResult | ReviewResult>
}
export type SharedEngineOptions = {
  model?: () => ReturnType<typeof loadModelConfiguration>
  limits?: ReviewLimits
  discovery?: DiscoveryPolicy
  timing?: { kind: "standalone"; timeoutMs: number } | { kind: "shared"; budget: ExecutionBudget }
  runId?: string
  runWorker?: DiscoveryWorker
}
export type DiscoveryEvidence = {
  context: ContextManifest; candidates: Candidate[]; discoveryDigest: ReturnType<typeof hashJson>; durationMs: number; readBytes: number; usage: Usage
  merge?: DiscoveryMerge
  runtime: RuntimeResult | null; versions: { program: string; sdk: string; discovery: string; verification: string }
  phaseDeadlines: PhaseDeadlines; runDirectory: string; inlinePatchShare?: number | null
}
export type EngineRequest = { input: ReviewInput; options?: SharedEngineOptions } & (
  { purpose: "verified-review"; hooks?: VerifiedReviewHooks } |
  { purpose: "eval-recheck-observation"; prior: Finding } |
  { purpose: "eval-discovery-observation"; experiment: { batchId: string; observationId: string } }
)
export type VerifiedOutcome = { kind: "verified"; run: ReviewRun }
export type CandidateObservation = { kind: "candidate-observation"; evidence: DiscoveryEvidence; terminal: "complete" | "partial" | "budget-truncated" | "failed"; failureCode: string | null }

export function executeReview(request: Extract<EngineRequest, { purpose: "verified-review" }>): Promise<VerifiedOutcome>
export function executeReview(request: Extract<EngineRequest, { purpose: "eval-discovery-observation" }>): Promise<CandidateObservation>
export function executeReview(request: Extract<EngineRequest, { purpose: "eval-recheck-observation" }>): Promise<VerifiedOutcome>
export async function executeReview(request: EngineRequest): Promise<VerifiedOutcome | CandidateObservation> {
  const { input } = request
  const options = { ...request.options, ...(request.purpose === "eval-recheck-observation" ? { findings: [request.prior] } : {}), ...(request.purpose === "verified-review" ? request.hooks : {}) }
  const budget = options.timing?.kind === "shared" ? options.timing.budget : createBudget(systemClock, z.int().min(500).max(RUNTIME_TIMEOUT_MS).parse(options.timing?.timeoutMs ?? RUNTIME_TIMEOUT_MS))
  const started = Date.now()
  const runDirectory = resolve(input.out)
  const runId = options.runId ?? randomUUID()
  const deadline = started + budget.remainingMs()
  let phaseDeadlines: PhaseDeadlines = workerPhaseDeadlines(budget)
  const remainingMs = () => Math.max(0, budget.remainingMs())
  let sequence = 0
  const emit = (event: Omit<ProgressEvent, "runId" | "sequence" | "at" | "remainingMs">): void => {
    if (options.progress === undefined) return
    options.progress({ runId, sequence: sequence++, at: new Date().toISOString(), remainingMs: remainingMs(), ...event })
  }
  const includedChanges = (context: ContextManifest) => context.changes.filter(({ included }) => included).length
  const prepared = await withinDeadline((signal) => Promise.all([readFile(packagePath, { encoding: "utf8", signal }), hashProductSources(signal)]), phaseDeadlines.prepareInitEpochMs)
  if (prepared.kind === "timed-out") throw new BudgetExhaustedError("review exceeded the run deadline during preparation", "prepare-init")
  const [pkg, programVersion] = prepared.value
  const pkgJson = z.object({ dependencies: z.object({ "@opencode/sdk": z.string() }) }).parse(JSON.parse(pkg))
  emit({ phase: "preparation", event: "start", changedFilesIncluded: null, changedFilesTotal: null, candidatesDiscovered: null, candidatesVerified: null, runUrl: null })
  const exported = await withinDeadline((signal) => prepareContext(
    { ...input, out: runDirectory },
    options.limits,
    phaseDeadlines.prepareInitEpochMs,
    { gitEnvironment: options.gitEnvironment, signal, scope: options.scope },
  ), phaseDeadlines.prepareInitEpochMs)
  if (exported.kind === "timed-out") throw new BudgetExhaustedError("review exceeded the run deadline during preparation", "prepare-init")
  const context = exported.value
  const due = request.purpose === "eval-recheck-observation" ? [request.prior] : planDueFindings(options.findings ?? [], context.changes.flatMap(({ oldPath, newPath }) => [oldPath, newPath].filter((path): path is string => path !== null)))
  const sameCheckpoint = context.scope?.kind === "incremental" && context.scope.fromSha === context.scope.toSha
  const profile = request.purpose === "eval-recheck-observation" ? "old-only" : due.length === 0 ? "new-only" : sameCheckpoint ? "old-only" : "mixed"
  phaseDeadlines = workerPhaseDeadlines(budget, profile)
  if (options.afterExport !== undefined) await options.afterExport()
  emit({ phase: "preparation", event: "end", changedFilesIncluded: includedChanges(context), changedFilesTotal: context.changes.length, candidatesDiscovered: null, candidatesVerified: null, runUrl: null })
  const preparationMs = Date.now() - started
  let configuration: ReturnType<typeof loadModelConfiguration> | undefined
  let discovery: DiscoveryVerificationResult | undefined
  let runtime: RuntimeResult | undefined
  let candidates: Candidate[] = []
  let failureData: ReviewRun["failure"] | undefined
  let discoveryMerge: DiscoveryMerge | undefined
  let inlinePatchShare: number | null = null
  let plannedDiscovery: PlannedDiscovery | null = null
  let promptVersions: DiscoveryVerificationResult["versions"] | undefined
  let error: { stage: "preparation" | "discovery" | "verification"; message: string } | undefined
  const analysisStarted = Date.now()
  emit({ phase: "discovery", event: "start", changedFilesIncluded: includedChanges(context), changedFilesTotal: context.changes.length, candidatesDiscovered: null, candidatesVerified: null, runUrl: null })
  if (!budget.canStartRequest("prepare-init", 1)) {
    error = { stage: "preparation", message: "the prepare-init stage exceeded its deadline before model work could start" }
  } else {
    try {
      const includedChanges = request.purpose !== "eval-recheck-observation" && context.changes.some(({ included }) => included)
      const prepared = await withinDeadline((signal) => buildDiscoveryPrompts(context, resolve(runDirectory, "material"), signal, options.findings, options.discovery, {
        discover: includedChanges, verify: includedChanges && request.purpose !== "eval-discovery-observation", recheck: due.length > 0,
      }), phaseDeadlines.prepareInitEpochMs)
      if (prepared.kind === "timed-out") throw new BudgetExhaustedError("prompt preparation exceeded its deadline", "prepare-init")
      const prompts = prepared.value
      promptVersions = prompts.versions
      plannedDiscovery = prompts.discovery.plan
      inlinePatchShare = prompts.inlinePatchShare
      if (!await writeFilesBefore([[join(runDirectory, "prompts.json"), `${JSON.stringify({ discover: prompts.discover, verify: prompts.verify, discovery: prompts.discovery }, null, 2)}\n`]], phaseDeadlines.prepareInitEpochMs)) {
        throw new BudgetExhaustedError("prompt preparation exceeded its deadline", "prepare-init")
      }
      if (context.changes.some(({ included }) => included) || due.length > 0) {
        configuration ??= options.model !== undefined ? options.model() : loadModelConfiguration()
      }
      if (request.purpose === "eval-discovery-observation") {
        let terminal: CandidateObservation["terminal"] = context.status === "partial" ? "partial" : "complete"
        let failureCode: string | null = null
        if (context.changes.some(({ included }) => included)) {
          if (!configuration) throw new Error("model configuration is required for discovery")
          const workerOptions = { ...configuration, purpose: "eval-discovery-observation" as const, materialDirectory: resolve(runDirectory, "material"), runDirectory, timeoutMs: Math.min(RUNTIME_TIMEOUT_MS, Math.max(500, budget.remainingMs())), phaseDeadlines, readLimits: defaultReadLimits, phaseValidation: prompts.phaseValidation, discovery: prompts.discovery, prompts: [prompts.discover] }
          const result = await withinDeadline((signal) => options.runWorker ? options.runWorker(workerOptions, signal) : runIsolatedWorker(workerOptions), phaseDeadlines.finalEpochMs)
          if (result.kind === "timed-out") { terminal = "budget-truncated"; failureCode = "discovery-timeout" }
          else {
            runtime = runtimeResultSchema.parse(result.value)
            if (runtime.sessions.some(({ name }) => name !== "discover" && !prompts.discovery.jobs.some(({ role }) => name === `discover-${role}`))) throw new Error("observation runtime returned a non-discovery phase")
            const first = runtime.sessions[0]
            let hasDiscovery = first?.status === "complete"
            if (prompts.discovery.plan.kind === "specialists") {
              const checked = await validateSpecialistDiscovery(runtime, prompts, resolve(runDirectory, "material"))
              hasDiscovery = checked.hasCompleteRole
              discoveryMerge = checked.merge
              candidates = checked.merge.candidates
              if (checked.merge.incompleteRoles.length || checked.merge.dispositions.some(({ kind }) => kind === "candidate-cap")) terminal = "partial"
            }
            else if (first?.status === "complete") candidates = await validateDiscoveryText(first.text, prompts.phaseValidation, resolve(runDirectory, "material"))
            if (runtime.status !== "complete") { failureCode = runtime.code; terminal = ["discovery-timeout", "read-budget", "request-budget", "step-budget-exhausted"].includes(runtime.code) ? "budget-truncated" : "failed" }
            else if (!hasDiscovery || !runtime.cleanup.hostClosed || runtime.cleanup.forced) { terminal = "failed"; failureCode = "cleanup-failed" }
            else if (runtime.readBudget.exhausted || runtime.readBudget.records.some(({ pending }) => pending)) terminal = "partial"
          }
        }
        const evidence: DiscoveryEvidence = { context, candidates, ...(discoveryMerge ? { merge: discoveryMerge } : {}), discoveryDigest: hashJson(candidates), durationMs: Date.now() - started, readBytes: runtime?.readBudget.consumedBytes ?? 0, usage: runtime?.usage ?? emptyUsage(), runtime: runtime ?? null, versions: { program: programVersion, sdk: pkgJson.dependencies["@opencode/sdk"], discovery: prompts.versions.discoverPrompt, verification: prompts.versions.verifyPrompt }, phaseDeadlines, runDirectory, inlinePatchShare: prompts.inlinePatchShare }
        const outcome: CandidateObservation = { kind: "candidate-observation", evidence, terminal, failureCode }
        if (!await writeFilesBefore([[join(runDirectory, "observation.json"), `${JSON.stringify(outcome, null, 2)}\n`], [join(runDirectory, "candidates.json"), `${JSON.stringify(candidates, null, 2)}\n`]], phaseDeadlines.finalEpochMs)) throw new BudgetExhaustedError("observation evidence exceeded the final deadline", "cleanup")
        return outcome
      }
      if (context.changes.some(({ included }) => included) || due.length > 0) discovery = await runDiscoveryAndVerification({
        due,
        discover: request.purpose !== "eval-recheck-observation" && context.changes.some(({ included }) => included),
        context,
        materialDirectory: resolve(runDirectory, "material"),
        runDirectory,
        timeoutMs: Math.min(RUNTIME_TIMEOUT_MS, Math.max(500, budget.remainingMs())),
        phaseDeadlines,
        runWorker: options.runWorker,
        preparedPrompts: prompts,
        ...configuration,
      })
    } catch (cause) {
      if (cause instanceof DiscoveryFailure) {
        runtime = cause.runtime
        candidates = cause.candidates
        failureData = { failure: cause.failure, runtime: cause.runtime, candidates: cause.candidates, verifications: cause.verifications, checkpoint: cause.checkpoint, rechecks: cause.rechecks, merge: cause.merge }
      }
      error = { stage: cause instanceof DiscoveryFailure ? cause.stage : cause instanceof BudgetExhaustedError ? "preparation" : "discovery", message: cause instanceof Error ? cause.message : String(cause) }
    }
  }
  if (request.purpose === "eval-discovery-observation") {
    const outcome: CandidateObservation = { kind: "candidate-observation", terminal: "failed", failureCode: "observation-failed", evidence: { context, candidates, discoveryDigest: hashJson(candidates), durationMs: Date.now() - started, readBytes: runtime?.readBudget.consumedBytes ?? 0, usage: runtime?.usage ?? { kind: "unknown", reason: "observation failed" }, runtime: runtime ?? null, versions: { program: programVersion, sdk: pkgJson.dependencies["@opencode/sdk"], discovery: promptVersions?.discoverPrompt ?? "unavailable", verification: promptVersions?.verifyPrompt ?? "unavailable" }, phaseDeadlines, runDirectory } }
    await writeFilesBefore([[join(runDirectory, "observation.json"), `${JSON.stringify(outcome, null, 2)}\n`]], phaseDeadlines.finalEpochMs)
    return outcome
  }
  const analysisMs = Date.now() - analysisStarted
  emit({
    phase: "verification",
    event: error === undefined ? "end" : "failure",
    changedFilesIncluded: includedChanges(context),
    changedFilesTotal: context.changes.length,
    candidatesDiscovered: discovery !== undefined ? discovery.candidates.length : (error === undefined ? null : candidates.length),
    candidatesVerified: discovery !== undefined ? discovery.verifications.length : (failureData?.verifications.length ?? null),
    runUrl: null,
  })
  const runConfig = {
    limits: context.limits, routing: configuration?.routing ?? null, orchestration: options.discovery ?? { kind: "monolithic" }, discovery: plannedDiscovery,
    budgetMs: deadline - started, readLimits: defaultReadLimits, sessionStepPolicy, maxCandidates: 8, maxPublishedIssues: 5,
    budgetPolicyVersion: BUDGET_POLICY_VERSION, profile, phaseDeadlines,
  }
  const artifacts = createRunArtifacts({
      context,
      ...(discovery ? { discovery } : {}),
      runtime, candidates, promptVersions, merge: failureData?.merge,
      verifications: failureData?.verifications,
      salvagedPartial: failureData !== undefined && recoverableFailureCodes.has(failureData.failure.code) && failureData.checkpoint.kind !== "none" &&
        (runtime?.sessions.some(({ salvage }) => salvage?.kind === "accepted") || failureData.checkpoint.kind === "verified" && failureData.verifications.some(({ decision }) => decision !== "unknown")),
      runId,
      durationMs: Date.now() - started,
      ...(error ? { error } : {}),
      programVersion,
      sdkVersion: pkgJson.dependencies["@opencode/sdk"],
      configHash: createHash("sha256").update(JSON.stringify(runConfig)).digest("hex"),
    })
  const run: ReviewRun = { context, due, artifacts, discovery, failure: failureData, runDirectory, inlinePatchShare }
  const finalizeReplay = options.finalizeReplay
  let result: ReviewResult | PrReviewResult = artifacts.result
  if (finalizeReplay) {
    const finalized = await withinDeadline((signal) => finalizeReplay(run, signal), phaseDeadlines.finalEpochMs)
    if (finalized.kind === "timed-out") throw new BudgetExhaustedError("replay assembly exceeded the final deadline", "cleanup")
    result = finalized.value
  }
  const written = await writeRunArtifacts(runDirectory, result, {
      discovery, runtime, candidates, merge: failureData?.merge,
      ...(failureData?.verifications.length ? { verifications: failureData.verifications } : {}),
      timing: {
        startedAt: new Date(started).toISOString(),
        deadline: new Date(deadline).toISOString(),
        preparationMs,
        analysisMs,
        ...(options.attemptStartedAt !== undefined ? { attemptStartedAt: options.attemptStartedAt } : {}),
      },
      finalDeadline: phaseDeadlines.finalEpochMs,
      files: [
        ["configuration.json", `${JSON.stringify(runConfig, null, 2)}\n`],
        ["input.json", `${JSON.stringify({ repo: resolve(input.repo), snapshot: context.snapshot, runId }, null, 2)}\n`],
      ],
    })
  if (!written) throw new BudgetExhaustedError("the final artifact writes exceeded the run deadline", "cleanup")
  return { kind: "verified", run }
}
