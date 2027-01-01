import { verificationBatchBytes } from "../prompt-limits"
import { hashText } from "../canonical-json"
import { canonicalizeCandidates, discoveryOutputSchema, normalizeDiscoveryCandidates } from "../contracts"
import { createMetering } from "./metering"
import { mergeDiscovery, specialistSessionName, specialistSessionNameSchema, type SpecialistObservation } from "../orchestration"
import { openSessionEventBus, type SessionEventBus } from "./session-events"
import { createHash } from "node:crypto"
import { OpenCode } from "@opencode/sdk"
import type { SessionMessageInfo } from "@opencode/client"
import { withinDeadline } from "../budget"
import { canStartBatch, requestLimits, sessionStepPolicy, type SessionStepPolicy } from "../budget-policy"
import { batchesOfFour, canContinueRecheckBatches, validateRecheckValue } from "../rechecks"
import type { Sha256 } from "../identity"
import type { Failure } from "../pr-contracts"
import { recoverableFailureCodes } from "../pr-contracts"
import { createContextLimitsPlugin } from "./context-limits"
import { createRequestPolicyPlugin, modelTransportFetch, stageTimeoutCode, type PhaseState, type RequestPolicy, type SessionRequestError } from "./request-policy"
import {
  emptyReadBudget, emptyRequestLedger, submissionSchema, sumUsage, unknownUsage,
  type PhaseDeadlines, type PhaseResult, type RuntimeResult, type Submission, type WorkerInput, type WorkerProgress,
} from "./contracts"
import { validateDiscoveryText, validateVerificationText } from "../phase-validation"
import type { Candidate } from "../contracts"
import { acceptedPhaseText, salvagePhase, terminalRequestFailure, collectReviewOutput, createReviewOutput, reviewOutputTool, type ReviewPhase } from "./review-output"
import { aggregateUsage } from "../usage"

export type RuntimeHost = Pick<OpenCode.Interface, "sessions" | "message" | "events" | "model" | "close">
export function resolvePhasePrompt(prompt: string, previousOutput?: string): string {
  const marker = "{{PREVIOUS_PHASE_OUTPUT}}"
  if (!prompt.includes(marker)) return prompt
  if (previousOutput === undefined) throw new Error("phase prompt requires output from a preceding phase")
  return prompt.replace(marker, () => previousOutput)
}

export function readOnlyPermissions(phaseName?: string) {
  const outputTool = phaseName ? reviewOutputTool(phaseName) : undefined
  return [
    { action: "*", resource: "*", effect: "deny" as const },
    { action: "read", resource: "*", effect: "allow" as const },
    { action: "grep", resource: "*", effect: "allow" as const },
    { action: "glob", resource: "*", effect: "allow" as const },
    ...(outputTool ? [{ action: outputTool, resource: "*", effect: "allow" as const }] : []),
    { action: "external_directory", resource: "*", effect: "deny" as const },
  ]
}

export function completedTurn(messages: SessionMessageInfo[], promptID: string) {
  const start = messages.findIndex((message) => message.type === "user" && message.id === promptID)
  if (start < 0) return undefined
  const turn = messages.slice(start + 1)
  const end = turn.findIndex((message) => message.type === "idle")
  if (end < 0) return undefined
  const idle = turn[end]
  if (idle.type !== "idle") return undefined
  const assistants = turn.slice(0, end).filter((message) => message.type === "assistant")
  return { idle, assistants, last: assistants.at(-1) }
}

export async function listMessages(host: Pick<RuntimeHost, "message">, sessionID: string, signal?: AbortSignal): Promise<SessionMessageInfo[]> {
  const messages: SessionMessageInfo[] = []
  let cursor: string | undefined
  const seen = new Set<string>()
  do {
    signal?.throwIfAborted()
    const page = await host.message.list({ sessionID, ...(cursor ? { cursor } : { order: "asc" }) })
    messages.push(...page.data)
    cursor = page.cursor.next ?? undefined
    if (cursor && seen.has(cursor)) throw new Error("SDK message pagination repeated a cursor")
    if (cursor) seen.add(cursor)
  } while (cursor)
  return messages
}

type SessionErrorSummary = SessionRequestError & { message?: string }

function sessionFailureCode(error: SessionErrorSummary | undefined, policy: RequestPolicy, sessionID: string): Failure["code"] {
  switch (error?.type) {
    case "provider.auth":
    case "provider.quota":
    case "provider.free-limit":
    case "provider.go-limit":
    case "provider.budget-limit":
    case "provider.model-budget-limit":
    case "provider.chatgpt-limit":
      return "model-auth"
    case "provider.no-route":
      return "model-config"
    case "provider.content-filter":
      return "model-refusal"
    default:
      return (error && policy.causedFailure(sessionID, error)) || "model-format"
  }
}

const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex")

export type PromptAcceptance =
  | { kind: "accepted"; userMessageId: string }
  | { kind: "missing" }
  | { kind: "ambiguous"; ids: string[] }

// Same-session acceptance recovery. After a lost or interrupted prompt response, the durable
// message list is the only trustworthy record: a new user message whose exact prompt text hashes
// to the recorded digest proves acceptance, several matching messages break the single-submitter
// invariant, and absence is never concluded from a small number of empty reads.
export async function recoverAcceptedPrompt(options: {
  host: Pick<RuntimeHost, "message">
  sessionID: string
  promptText: string
  baselineUserIds: string[]
  deadlineEpochMs: number
  maxReads?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}): Promise<PromptAcceptance> {
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const digest = sha256Hex(options.promptText)
  const baseline = new Set(options.baselineUserIds)
  const maxReads = options.maxReads ?? Number.POSITIVE_INFINITY
  for (let reads = 0; reads < maxReads; reads++) {
    if (now() >= options.deadlineEpochMs) break
    let messages: SessionMessageInfo[]
    try {
      const read = await withinDeadline((signal) => listMessages(options.host, options.sessionID, signal), options.deadlineEpochMs)
      if (read.kind === "timed-out") break
      messages = read.value
    } catch {
      await sleep(Math.max(0, Math.min(300, options.deadlineEpochMs - now())))
      continue
    }
    const matches = messages
      .filter((message) => message.type === "user" && !baseline.has(message.id) && sha256Hex(message.text) === digest)
      .map((message) => message.id)
    if (matches.length === 1) return { kind: "accepted", userMessageId: matches[0]! }
    if (matches.length > 1) return { kind: "ambiguous", ids: matches }
    await sleep(Math.max(0, Math.min(300, options.deadlineEpochMs - now())))
  }
  return { kind: "missing" }
}

export type PromptSubmission =
  | { kind: "accepted"; userMessageId: string }
  | { kind: "stopped" }
  | { kind: "failed"; code: Failure["code"]; message: string }

const boundedErrorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 500).trim() || "the prompt submission failed without a message"

export async function submitPromptExactlyOnce(options: {
  host: Pick<RuntimeHost, "sessions" | "message">
  sessionID: string
  promptText: string
  baselineUserIds: string[]
  deadlineEpochMs: number
  timeoutCode: Failure["code"]
  interrupted: Promise<unknown>
  isStopped: () => boolean
  report: (submission: Submission) => void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}): Promise<PromptSubmission> {
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  if (options.isStopped()) return { kind: "stopped" }
  if (now() >= options.deadlineEpochMs) {
    return { kind: "failed", code: options.timeoutCode, message: "the phase deadline passed before the prompt was submitted" }
  }
  const promptDigest = sha256Hex(options.promptText) as Sha256
  const report = (submission: Submission) => options.report(submissionSchema.parse(submission))
  report({ kind: "submitting", sessionId: options.sessionID, baselineUserIds: options.baselineUserIds, promptDigest, submittedAt: new Date().toISOString() })
  const submitted = await withinDeadline(() => Promise.race([
    options.host.sessions.prompt({ sessionID: options.sessionID, text: options.promptText }),
    options.interrupted.then(() => undefined),
  ]), options.deadlineEpochMs).catch(() => undefined)
  if (submitted?.kind === "completed" && submitted.value !== undefined) {
    report({ kind: "accepted", sessionId: options.sessionID, userMessageId: submitted.value.id, promptDigest })
    return { kind: "accepted", userMessageId: submitted.value.id }
  }
  const recovered = await recoverAcceptedPrompt({ ...options, now, sleep })
  if (recovered.kind === "accepted") {
    report({ kind: "accepted", sessionId: options.sessionID, userMessageId: recovered.userMessageId, promptDigest })
    if (options.isStopped()) return { kind: "stopped" }
    return { kind: "accepted", userMessageId: recovered.userMessageId }
  }
  report({ kind: "acceptance-unknown", sessionId: options.sessionID, promptDigest })
  return {
    kind: "failed", code: "acceptance-unknown",
    message: recovered.kind === "ambiguous"
      ? `the session recorded multiple new user messages matching the submitted prompt: ${recovered.ids.join(", ")}`
      : "the prompt response was lost and the same session never recorded the submitted prompt",
  }
}

async function runSession(options: {
  metering?: ReturnType<typeof createMetering>
  host: RuntimeHost
  input: WorkerInput
  prompt: WorkerInput["prompts"][number]
  signal: AbortSignal
  stopped: () => "interrupted" | "read-budget-exhausted"
  phase: PhaseState
  policy: RequestPolicy
  registerSession: (sessionId: string) => void
  reportSubmission: (sessionId: string, submission: Submission) => void
  eventBus: SessionEventBus
  steps: SessionStepPolicy
  reviewOutput: ReturnType<typeof createReviewOutput>
  reviewPhase?: ReviewPhase
  now?: () => number
}): Promise<PhaseResult> {
  const { host, input, prompt, signal, stopped, phase, policy, reportSubmission } = options
  const now = options.now ?? (() => Date.now())
  const route = input.routing[phase.phase === "discovery" ? "discovery" : prompt.name.startsWith("recheck-") ? "recheck" : "verification"]
  const session = await host.sessions.create({
    location: { directory: input.materialDirectory }, agent: options.steps === sessionStepPolicy.trivialDiscovery ? "review-trivial" : options.steps === sessionStepPolicy.verification ? "review-verification" : "build", model: { providerID: route.providerId, id: route.id }, permissions: readOnlyPermissions(prompt.name),
  })
  const sessionID = session.id
  policy.register({ sessionId: sessionID, phase, route })
  options.registerSession(sessionID)
  let settleInterrupt: (() => void) | undefined
  const interruption = new Promise<void>((resolve) => { settleInterrupt = resolve })
  let interruptRequested = false
  const onAbort = () => {
    if (interruptRequested) return
    interruptRequested = true
    policy.cancelSession(sessionID)
    options.metering?.cancelSession(sessionID)
    settleInterrupt?.()
    void host.sessions.interrupt({ sessionID }).catch(() => undefined)
  }
  signal.addEventListener("abort", onAbort, { once: true })
  let usage = unknownUsage("session usage was not settled")
  let releaseOutput = () => {}
  const sessionTrace = () => options.reviewOutput.sessionTrace(sessionID)
  const interruptedCode = (): Failure["code"] => stopped() === "read-budget-exhausted" ? "read-budget"
    : signal.reason === "discovery-timeout" || signal.reason === "verification-timeout" ? stageTimeoutCode(phase.phase) : "run-interrupted"
  const unsettledUsage = (reason: string) => options.metering?.unsettledUsage(sessionID, reason) ?? unknownUsage(reason)
  const interruptedResult = (): PhaseResult => ({
    name: prompt.name, sessionID, status: signal.reason === "discovery-timeout" || signal.reason === "verification-timeout" ? "timeout" : stopped(),
    reviewTrace: sessionTrace(), error: "runtime stopped before the session settled", code: interruptedCode(), usage: unsettledUsage("runtime stopped before the session settled"),
  })
  try {
    if (options.reviewPhase) releaseOutput = options.reviewOutput.bind(sessionID, { phase: options.reviewPhase, signal, deadlineEpochMs: phase.deadlineEpochMs, promptDigest: hashText(prompt.text), promptBytes: Buffer.byteLength(prompt.text), steps: options.steps })
    if (signal.aborted) onAbort()
    if (interruptRequested) return interruptedResult()
    // The baseline read happens before submission, so recovery can tell a new user message from
    // every message that already existed.
    const baselineUserIds = (await listMessages(host, sessionID))
      .filter((message) => message.type === "user")
      .map((message) => message.id)
    const submitted = await submitPromptExactlyOnce({
      host, sessionID, promptText: prompt.text, baselineUserIds,
      deadlineEpochMs: phase.deadlineEpochMs,
      timeoutCode: stageTimeoutCode(phase.phase),
      interrupted: interruption,
      isStopped: () => interruptRequested,
      report: (submission) => reportSubmission(sessionID, submission),
      now,
    })
    if (submitted.kind === "stopped") return interruptedResult()
    if (submitted.kind === "failed") {
      return { name: prompt.name, sessionID, status: submitted.code === stageTimeoutCode(phase.phase) ? "timeout" : "failed", error: submitted.message, code: submitted.code, reviewTrace: sessionTrace(), usage: unsettledUsage("the prompt did not settle") }
    }
    const promptID = submitted.userMessageId
    while (true) {
      const messages = await listMessages(host, sessionID)
      const completed = completedTurn(messages, promptID)
      if (options.reviewPhase) {
        const start = messages.findIndex(message => message.type === "user" && message.id === promptID)
        if (start >= 0) options.reviewOutput.observeMessages(sessionID,
          completed?.assistants ?? messages.slice(start + 1).filter(message => message.type === "assistant"), completed !== undefined)
      }
      if (completed) {
        const { idle, last } = completed
        if (idle.outcome === "interrupted") return interruptedResult()
        usage = options.metering?.settledUsage(sessionID) ?? { kind: "unknown", reason: "raw provider usage evidence is unavailable" }
        const steps = { count: completed.assistants.length, source: "assistant-messages" as const }
        const terminalError = idle.error ?? last?.error
        const output = options.reviewPhase ? collectReviewOutput(options.reviewPhase.name, completed.assistants) : undefined
        const outputSubmissions = output?.trace
        const text = output?.kind === "complete" ? output.text : last?.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n").trim()
        if (completed.assistants.some((assistant) => assistant.finish === "content-filter")) {
          return { name: prompt.name, sessionID, status: "failed", error: "the model stopped on the provider content filter", code: "model-refusal", usage, steps, outputSubmissions, reviewTrace: sessionTrace() }
        }
        const outputStop = options.reviewOutput.stops.get(sessionID)
        if (outputStop) return { name: prompt.name, sessionID, status: "failed", code: outputStop, error: "The review step budget ended before a valid submission.", usage, steps, outputSubmissions, reviewTrace: sessionTrace() }
        if (terminalError || idle.outcome !== "succeeded") {
          const code = sessionFailureCode(terminalError, policy, sessionID)
          if (terminalError?.type === "provider.timeout" || terminalError?.type === "provider.transport" || code === stageTimeoutCode(phase.phase)) usage = unsettledUsage("the interrupted request did not settle provider usage")
          return { name: prompt.name, sessionID, status: code === stageTimeoutCode(phase.phase) ? "timeout" : "failed", error: terminalError?.message ?? "model session failed", code, usage, steps, outputSubmissions, reviewTrace: sessionTrace() }
        }
        if (output?.kind === "failed") {
          const error = boundedErrorText(output.error)
          return { name: prompt.name, sessionID, status: "failed", error, code: validationFailureCode(error), usage, steps, outputSubmissions, reviewTrace: sessionTrace(), rawText: output.rawText ?? text?.slice(0, 256 * 1024) }
        }
        if (!text || completed.assistants.some((assistant) => assistant.finish === "length" || assistant.finish === "error") || Buffer.byteLength(text) > 256 * 1024) {
          return { name: prompt.name, sessionID, status: "failed", error: "model returned no usable complete assistant text", code: "model-format", usage, steps, outputSubmissions, reviewTrace: sessionTrace() }
        }
        policy.settleSession(sessionID)
        return { name: prompt.name, sessionID, status: "complete", text, usage, steps, outputSubmissions, reviewTrace: sessionTrace() }
      }
      if (now() >= phase.deadlineEpochMs) {
        return { name: prompt.name, sessionID, status: "timeout", error: "the phase deadline elapsed before the session settled",
          code: stageTimeoutCode(phase.phase), reviewTrace: sessionTrace(), usage: unsettledUsage("the phase deadline elapsed before the session settled") }
      }
      await options.eventBus.wait(sessionID, signal)
    }
  } finally {
    releaseOutput()
    policy.cancelSession(sessionID)
    signal.removeEventListener("abort", onAbort)
  }
}

class RuntimeClassifiedError extends Error {
  constructor(readonly code: Failure["code"], message: string) {
    super(message)
  }
}

function validationFailureCode(message: string): Failure["code"] {
  if (/line range|excerpt|citation|snapshot:/iu.test(message)) return "citation-invalid"
  if (/candidate/iu.test(message)) return "candidate-set-invalid"
  return "model-format"
}

export async function runRuntime(
  input: WorkerInput,
  signal: AbortSignal,
  onProgress: (progress: WorkerProgress) => void,
  discoveryDeadline?: AbortSignal,
  createHost = OpenCode.create,
): Promise<RuntimeResult> {
  const controller = new AbortController()
  const discoveryController = new AbortController()
  let stopped: "interrupted" | "read-budget-exhausted" = "interrupted"
  const budget = emptyReadBudget()
  const ledger = emptyRequestLedger()
  const echoedDeadlines: PhaseDeadlines = { ...input.phaseDeadlines }
  let phaseState: PhaseState = { phase: "initialization", deadlineEpochMs: input.phaseDeadlines.prepareInitEpochMs }
  const forwardAbort = () => controller.abort(
    signal.reason === "supervisor-analysis-stop" ? stageTimeoutCode(phaseState.phase) : signal.reason,
  )
  signal.addEventListener("abort", forwardAbort, { once: true })
  if (signal.aborted) forwardAbort()
  const submissions: RuntimeResult["submissions"] = []
  let eventBus: SessionEventBus | undefined
  let checkpointSequence = 0
  const sessions: PhaseResult[] = []
  const cleanup: RuntimeResult["cleanup"] = { hostClosed: false, forced: false }
  let host: OpenCode.Interface | undefined
  let outcome: RuntimeResult | undefined
  let policy: RequestPolicy | undefined
  let reviewOutput: ReturnType<typeof createReviewOutput> | undefined
  const metering = createMetering()
  const activeSessions = new Set<string>()
  let activePhases = 0
  const outputEvidence = () => reviewOutput?.evidence() ?? { acceptedOutputs: [], acceptedOutputsCapped: false }
  const emitProgress = () => {
    for (const submission of submissions) submission.reviewTrace = reviewOutput?.sessionTrace(submission.sessionId) ?? submission.reviewTrace
    const checkpoint = { sessions: [...sessions], readBudget: budget, cleanup: { ...cleanup }, checkpointSequence: ++checkpointSequence, submissions: submissions.map(submission => ({ ...submission })), requests: ledger, traces: metering.traces(), ...outputEvidence(), ...policy?.evidence(), phaseDeadlines: { ...echoedDeadlines } }
    if (outcome) onProgress({ kind: "terminal", record: { ...outcome, ...checkpoint } })
    else {
      const activeUsages = [...activeSessions].map((id) => metering.unsettledUsage(id, "active session usage is not settled"))
      if (activePhases > activeSessions.size || activeUsages.length === 0) activeUsages.push(unknownUsage("active session usage is not settled"))
      onProgress({ kind: "running", record: { ...checkpoint, usage: aggregateUsage([...sessions.map(({ usage }) => usage), ...activeUsages]) } })
    }
  }
  let phaseActive = false
  const interruptDiscovery = () => discoveryController.abort("discovery-timeout")
  discoveryDeadline?.addEventListener("abort", interruptDiscovery, { once: true })
  // The abandoned create settles after the run gave up on it; closing it then is best effort and
  // prevents an unresolved host from outliving the worker's own exit.
  let abandonedCreate = false
  // Preparation and initialization share one cap, so SDK startup and model resolution are raced
  // against the preparation deadline instead of being checked only after they finish. A hung
  // initialization fails at the cap rather than consuming the analysis window.
  let clearInitTimer: () => void = () => {}
  const initDeadline = new Promise<never>((_, reject) => {
    const timer = setTimeout(
      () => reject(new RuntimeClassifiedError("runtime-init", "runtime initialization exceeded the preparation deadline")),
      Math.max(0, input.phaseDeadlines.prepareInitEpochMs - Date.now()),
    )
    clearInitTimer = () => clearTimeout(timer)
  })
  try {
    if (!process.env.OPENAI_API_KEY?.trim()) throw new RuntimeClassifiedError("model-auth", "model API key must be nonempty")
    policy = createRequestPolicyPlugin({
      ledger,
      onChange: emitProgress,
      onAttempt: metering.registerAttempt,
      limits: input.phaseDeadlines.requestLimits ?? requestLimits,
    })
    reviewOutput = createReviewOutput({
      onChange: emitProgress,
      validation: input.phaseValidation ?? { changedHeadPaths: [], includedFiles: [], deletedAnchors: [], snapshot: { baseSha: "0".repeat(40), headSha: "0".repeat(40), mergeBaseSha: "0".repeat(40) } }, materialDirectory: input.materialDirectory, finalizationMarginMs: 2 * (input.phaseDeadlines.requestLimits ?? requestLimits).sendAdmissionMs,
    })
    const creating = createHost({
      fetch: modelTransportFetch,
      config: {
        directory: input.configDirectory, project: false, claude: false,
        content: JSON.stringify({
          permissions: readOnlyPermissions(), agents: { build: { steps: sessionStepPolicy.discovery.maxSteps }, "review-trivial": { steps: sessionStepPolicy.trivialDiscovery.maxSteps },
            "review-verification": { steps: sessionStepPolicy.verification.maxSteps } },
          experimental: { background_compaction: false },
          plugins: ["-opencode.config.instruction"], snapshots: false, share: "disabled", lsp: false, formatter: false,
          providers: { [input.routing.discovery.providerId]: { package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: input.routing.discovery.endpoint, apiKey: "{env:OPENAI_API_KEY}" }, models: Object.fromEntries([...new Set([input.routing.discovery.id, input.routing.verification.id])].map((id) => [id, { package: "aisdk:@ai-sdk/openai-compatible" }])) } },
        }),
      },
      models: { fetch: false }, fs: { filewatcher: false },
      plugins: [createContextLimitsPlugin({ limits: input.readLimits, budget, materialDirectory: input.materialDirectory,
        onChange: emitProgress, onExhausted: () => { stopped = "read-budget-exhausted"; controller.abort() } }),
        reviewOutput.plugin, policy.plugin, metering.plugin],
    })
    void creating.then((created) => {
      if (abandonedCreate) created.close().catch(() => undefined)
    }, () => undefined)
    host = await Promise.race([creating, initDeadline])
    const models = await Promise.race([
      host.model.list({ location: { directory: input.materialDirectory }, types: ["chat"] }),
      initDeadline,
    ])
    if ([input.routing.discovery, input.routing.verification].some((route) => !models.data.some((model) => model.enabled && model.providerID === route.providerId && model.id === route.id))) {
      throw new RuntimeClassifiedError("model-config", "configured model is not enabled in the isolated runtime")
    }
    // Preparation, initialization, and every capture-side step before this point share the
    // prepare-init cap; an initialization that finishes after the cap has already spent the
    // discovery window's guarantee.
    if (Date.now() > input.phaseDeadlines.prepareInitEpochMs) {
      throw new RuntimeClassifiedError("runtime-init", "runtime initialization exceeded the preparation deadline")
    }
    // The first phase is a durable phase transition, so the initialization timer ends here.
    eventBus = await Promise.race([openSessionEventBus(host), initDeadline])
    clearInitTimer()
    let previousOutput: string | undefined
    let discovered: Candidate[] | undefined
    let discoveryIdentities: ReturnType<typeof canonicalizeCandidates>["occurrences"] | undefined
    let unstarted = false
    let discoveryUnavailable = false
    let fatal = false
    const validation = input.phaseValidation ?? { changedHeadPaths: [], includedFiles: [], deletedAnchors: [], snapshot: { baseSha: "0".repeat(40), headSha: "0".repeat(40), mergeBaseSha: "0".repeat(40) } }
    const limits = input.phaseDeadlines.requestLimits ?? requestLimits
    const runPhase = async (prompt: WorkerInput["prompts"][number], reviewPhase: ReviewPhase | undefined,
      deadline: number, batch: boolean): Promise<PhaseResult | undefined> => {
      if (fatal || controller.signal.aborted || !canStartBatch(Date.now(), deadline, batch ? limits.batchAdmissionMs : limits.sendAdmissionMs)) {
        unstarted = true
        return undefined
      }
      const kind = reviewPhase?.name === "discover" ? "discovery" : "verification"
      if (reviewPhase?.name === "verify" && Buffer.byteLength(prompt.text) > verificationBatchBytes) {
        const result = { name: prompt.name, status: "failed", code: "request-budget",
          error: "rendered verification batch exceeds the serialized prompt byte limit", usage: unknownUsage("verification did not start") } as const
        sessions.push(result)
        return result
      }
      const activeDeadline = Math.min(deadline, input.phaseDeadlines.analysisStopEpochMs,
        batch ? Date.now() + limits.batchMs : deadline)
      const phase: PhaseState = { phase: kind, deadlineEpochMs: activeDeadline }
      phaseState = phase
      activePhases++
      emitProgress()
      phaseActive = true
      const phaseStarted = Date.now()
      let registeredSessionId: string | undefined
      try {
        const attempted = await withinDeadline((deadlineSignal) => runSession({ host: host!, input, prompt, metering,
          signal: AbortSignal.any([controller.signal, deadlineSignal, ...(kind === "discovery" ? [discoveryController.signal] : [])]), stopped: () => stopped,
          phase, policy: policy!, reviewOutput: reviewOutput!, reviewPhase, eventBus: eventBus!, steps: kind !== "discovery" ? sessionStepPolicy.verification : input.discovery?.plan.kind === "monolithic" &&
            input.discovery.plan.maxSteps === sessionStepPolicy.trivialDiscovery.maxSteps ? sessionStepPolicy.trivialDiscovery : sessionStepPolicy.discovery,
          registerSession: (sessionId) => { registeredSessionId = sessionId; activeSessions.add(sessionId); submissions.push({ name: prompt.name, sessionId, submission: { kind: "not-submitted" } }); emitProgress() },
          reportSubmission: (sessionId, value) => { const registration = submissions.find((item) => item.sessionId === sessionId); if (!registration) throw new Error("unregistered prompt submission"); registration.submission = value; emitProgress() } }), activeDeadline)
        let result: PhaseResult = attempted.kind === "completed" ? attempted.value : {
          name: prompt.name, status: "timeout", code: stageTimeoutCode(kind),
          sessionID: registeredSessionId, reviewTrace: submissions.find(item => item.sessionId === registeredSessionId)?.reviewTrace,
          error: "the session exceeded its batch or stage deadline", usage: registeredSessionId === undefined ? unknownUsage("session did not settle before its deadline") : metering.unsettledUsage(registeredSessionId, "session did not settle before its deadline"),
        }
        if (result.status === "complete") {
          const { text, ...phase } = result
          try {
            const checked = await withinDeadline(async () => {
              if (reviewPhase?.name === "discover") { const candidates = await validateDiscoveryText(text, validation, input.materialDirectory); if (prompt.name === "discover") discovered = candidates }
              if (reviewPhase?.name === "verify") await validateVerificationText(text, reviewPhase.candidates, validation, input.materialDirectory)
              if (reviewPhase?.name === "recheck") await validateRecheckValue(JSON.parse(text), reviewPhase.due, reviewPhase.snapshot, validation, input.materialDirectory)
            }, activeDeadline)
            if (checked.kind === "timed-out" || Date.now() >= activeDeadline) result = { ...phase, status: "timeout", code: stageTimeoutCode(kind), error: "result validation exceeded its deadline" }
          } catch (error) {
            const message = boundedErrorText(error)
            result = { ...phase, status: "failed", code: validationFailureCode(message), error: message, rawText: text }
          }
        }
        if (reviewPhase) {
          const rejection = result.sessionID && reviewOutput!.failures.get(result.sessionID)
          const terminalCode = result.sessionID ? terminalRequestFailure(result.sessionID, ledger.records) : undefined
          if ((rejection || terminalCode) && (result.status === "timeout" || result.status === "complete")) {
            const { text: _text, ...evidence } = result.status === "complete" ? result : { ...result, text: undefined }
            result = { ...evidence, status: "failed", code: terminalCode ?? validationFailureCode(rejection!), error: rejection ?? "the model request recorded a terminal failure" }
          }
          result = salvagePhase(result, { ...outputEvidence(), submissions }, { promptDigest: hashText(prompt.text), snapshot: validation.snapshot,
            phase: reviewPhase.name, candidateIds: reviewPhase.name === "verify" ? reviewPhase.candidates.map(({ id }) => id)
              : reviewPhase.name === "recheck" ? reviewPhase.due.map(({ id }) => id) : [] })
          const text = acceptedPhaseText(result, outputEvidence())
          if (text && reviewPhase.name === "discover" && prompt.name === "discover") {
            discovered = normalizeDiscoveryCandidates(discoveryOutputSchema.parse(JSON.parse(text)).candidates)
          }
        }
        if (result.status !== "complete" && (!specialistSessionNameSchema.safeParse(prompt.name).success ? !recoverableFailureCodes.has(result.code) : ["model-auth", "model-config", "model-refusal"].includes(result.code))) {
          fatal = true
          discoveryController.abort("fatal-discovery")
        }
        sessions.push({ ...result, steps: result.steps ?? { count: null, source: "unavailable" }, salvage: result.salvage ?? { kind: "none" }, modelId: input.routing[kind === "discovery" ? "discovery" : "verification"].id, sessionRole: prompt.name, durationMs: Date.now() - phaseStarted })
        return result
      } finally {
        activePhases--
        phaseActive = activePhases > 0
        if (registeredSessionId) activeSessions.delete(registeredSessionId)
        emitProgress()
      }
    }
    const oldBatches = batchesOfFour(input.recheck?.due ?? [])
    let oldIndex = 0
    const runOld = async (deadline: number) => {
      while (oldIndex < oldBatches.length) {
        const due = oldBatches[oldIndex]!
        if (!canStartBatch(Date.now(), deadline, limits.batchAdmissionMs) || controller.signal.aborted) break
        const name = `recheck-${oldIndex++}`
        const result = await runPhase({ name, text: `${input.recheck!.prompt}\n\n${JSON.stringify({ snapshot: input.recheck!.snapshot, findings: due })}` },
          { name: "recheck", due, snapshot: input.recheck!.snapshot }, deadline, true)
        if (!result || result.status !== "complete" && !canContinueRecheckBatches(result.code)) break
      }
    }
    await runOld(input.phaseDeadlines.recheckEpochMs ?? input.phaseDeadlines.analysisStopEpochMs)
    for (const prompt of input.prompts) {
      if (prompt.name === "verify") {
        if (!discovered) break
        const identities = discoveryIdentities ?? canonicalizeCandidates(discovered, validation.snapshot).occurrences
        const remainingIdentities = new Map<string, typeof identities>()
        for (const identity of identities) remainingIdentities.set(identity.modelId, [...remainingIdentities.get(identity.modelId) ?? [], identity])
        const batches = batchesOfFour(discovered)
        for (const [index, candidates] of batches.entries()) {
          const batchIdentities = candidates.map(({ id }) => {
            const identity = remainingIdentities.get(id)?.shift()
            if (!identity) throw new Error("candidate has no global occurrence identity")
            return identity
          })
          const result = await runPhase({ name: index === 0 ? "verify" : `verify-${index}`, text: resolvePhasePrompt(prompt.text, JSON.stringify({ candidates, identities: batchIdentities })) },
            { name: "verify", candidates }, input.phaseDeadlines.analysisStopEpochMs, true)
          if (!result) break
        }
      } else if (prompt.name === "discover" && input.discovery?.plan.kind === "specialists") {
        const group = input.discovery
        const settled = await Promise.allSettled(group.jobs.map((job) => runPhase({ name: specialistSessionName(job.role), text: job.text }, { name: "discover" },
          input.phaseDeadlines.discoveryEpochMs ?? input.phaseDeadlines.analysisStopEpochMs, false)))
        const observations: SpecialistObservation[] = []
        for (const [index, slot] of settled.entries()) {
          const job = group.jobs[index]!
          if (slot.status === "rejected") sessions.push({ name: specialistSessionName(job.role), modelId: input.routing.discovery.id,
            sessionRole: job.role, status: "failed", code: "model-format", error: boundedErrorText(slot.reason), usage: unknownUsage("specialist did not settle") })
          const result = slot.status === "fulfilled" ? slot.value : undefined
          const acceptedText = acceptedPhaseText(result, outputEvidence())
          if (acceptedText) observations.push({ kind: "complete", role: job.role, candidates: await validateDiscoveryText(acceptedText, validation, input.materialDirectory) })
          else observations.push({ kind: "incomplete", role: job.role, cause: !result ? "not-started" : result.status !== "complete" && ["request-budget", "step-budget-exhausted"].includes(result.code) ? "request-limit" : result.status === "timeout" ? "timeout" : "invalid-output", message: result && result.status !== "complete" ? result.error : "specialist did not return a result" })
        }
        const merge = mergeDiscovery({ snapshot: group.snapshot, planned: group.plan, observations })
        discoveryIdentities = merge.identities
        discovered = observations.some(({ kind }) => kind === "complete") ? merge.candidates : undefined
        if (!discovered) { unstarted = true; discoveryUnavailable = true }
      } else {
        const result = await runPhase({ ...prompt, text: resolvePhasePrompt(prompt.text, previousOutput) },
          prompt.name === "discover" ? { name: "discover" } : undefined,
          input.phaseDeadlines.discoveryEpochMs ?? input.phaseDeadlines.analysisStopEpochMs, false)
        const text = acceptedPhaseText(result, outputEvidence())
        if (!text) break
        previousOutput = text
      }
    }
    await runOld(input.phaseDeadlines.analysisStopEpochMs)
    unstarted ||= oldIndex < oldBatches.length
    const failures = sessions.filter((session): session is Exclude<PhaseResult, { status: "complete" }> => session.status !== "complete")
    const relevant = failures.filter((session) => session.salvage?.kind === "accepted" || !specialistSessionNameSchema.safeParse(session.name).success || ["model-auth", "model-config", "model-refusal"].includes(session.code))
    const failed = relevant.find(({ code }) => !recoverableFailureCodes.has(code)) ?? relevant[0] ?? (discoveryUnavailable ? failures[0] : undefined)
    if (failed) outcome = { status: failed.status, error: failed.error, code: failed.code, sessions, usage: sumUsage(sessions), readBudget: budget, cleanup, checkpointSequence: ++checkpointSequence, submissions: submissions.map(submission => ({ ...submission })), requests: ledger, ...outputEvidence(), ...policy?.evidence(), phaseDeadlines: echoedDeadlines }
    else if (unstarted || input.prompts.some((prompt) =>
      !(prompt.name === "verify" && discovered?.length === 0) && !(prompt.name === "discover" && input.discovery?.plan.kind === "specialists" && discovered !== undefined) && !sessions.some((session) => session.name === prompt.name))) {
      // The loop stopped before a phase could start. A time-based stop is the stage timeout of
      // the phase that never ran; an abort carries the stop reason the tool budget recorded.
      const timedOut = !controller.signal.aborted
      outcome = {
        status: timedOut ? "timeout" : stopped,
        error: timedOut ? "the analysis stop was reached before every phase could run" : "runtime stopped before all sessions completed",
        code: timedOut ? discoveryUnavailable ? "discovery-timeout" : "verification-timeout" : budget.exhausted ? "read-budget" : "run-interrupted",
        sessions, usage: sumUsage(sessions), readBudget: budget, cleanup,
        checkpointSequence: ++checkpointSequence, submissions: submissions.map(submission => ({ ...submission })), requests: ledger, ...outputEvidence(), ...policy?.evidence(), phaseDeadlines: echoedDeadlines,
      }
    }
    else outcome = { status: "complete", sessions, usage: sumUsage(sessions), readBudget: budget, cleanup, checkpointSequence: ++checkpointSequence, submissions: submissions.map(submission => ({ ...submission })), requests: ledger, ...outputEvidence(), ...policy?.evidence(), phaseDeadlines: echoedDeadlines }
  } catch (error) {
    // A failed run no longer waits on its pending SDK create: when it settles later, the abandoned
    // host closes instead of keeping the worker's event loop alive.
    abandonedCreate = true
    const message = boundedErrorText(error)
    const code = error instanceof RuntimeClassifiedError ? error.code
      : phaseActive || sessions.length === 0 ? "runtime-init" : validationFailureCode(message)
    outcome = { status: "failed", error: message, code, sessions, usage: !phaseActive && sessions.length ? sumUsage(sessions) : unknownUsage("runtime failed before usage settled"), readBudget: budget, cleanup, checkpointSequence: ++checkpointSequence, submissions: submissions.map(submission => ({ ...submission })), requests: ledger, ...outputEvidence(), ...policy?.evidence(), phaseDeadlines: echoedDeadlines }
  } finally {
    signal.removeEventListener("abort", forwardAbort)
    discoveryDeadline?.removeEventListener("abort", interruptDiscovery)
    clearInitTimer()
    // Save the business outcome before waiting on SDK cleanup, which can hang until the kill.
    try { emitProgress() }
    finally {
      try {
        await eventBus?.close()
        if (host) { await host.close(); cleanup.hostClosed = true }
      } catch (error) {
        cleanup.closeFailure = boundedErrorText(error)
      }
      emitProgress()
    }
  }
  return { ...outcome, traces: metering.traces(), checkpointSequence: ++checkpointSequence }
}
