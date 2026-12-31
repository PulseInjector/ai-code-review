import { Plugin } from "@opencode/plugin"
import type { Failure } from "../pr-contracts"
import { REQUEST_LEDGER_CAP, type PhaseKind, type RequestLedger, type RequestRecord } from "./contracts"
import { requestLimits } from "../budget-policy"
import { modelRouteTargetSchema, type ModelRouteTarget } from "../model-routing"
import type { RuntimeResult } from "./contracts"

export const breakerPolicy = Object.freeze({ failureThreshold: 3 as const, failureWindowMs: 30_000 as const, cooldownMs: 30_000 as const })
type BreakerEvent = NonNullable<RuntimeResult["breakerEvents"]>[number]
type Breaker = { failures: number[]; state: "closed" | "open" | "half-open"; until: number; probe: RequestRecord | null }

export const MODEL_ADMISSION_MS = 15_000
const DEADLINE_HEADER = "x-ai-review-request-deadline"
// OpenCode's HTTP middleware converts the Web Request back to an Effect request and loses redirect mode.
export const modelTransportFetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  if (!headers.has(DEADLINE_HEADER)) return fetch(input, init)
  const deadline = Number(headers.get(DEADLINE_HEADER))
  headers.delete(DEADLINE_HEADER)
  const signals = [init?.signal, input instanceof Request ? input.signal : undefined].filter((signal): signal is AbortSignal => signal != null)
  if (deadline > 0) signals.push(AbortSignal.timeout(Math.max(1, Math.floor(deadline - Date.now()))))
  return fetch(input, { ...init, headers, signal: AbortSignal.any(signals), redirect: "manual", keepalive: false })
}
const RETRY_DELAYS_MS = [1_000, 2_000] as const
const MAX_ATTEMPTS = 3
const RETRIABLE_STATUSES = new Set([429, 500, 502, 503, 504, 529])
const RETRIABLE_ERROR_TYPES = new Set(["provider.rate-limit", "provider.transport", "provider.timeout"])
// Expressly non-retriable classes. They reject a retry before any status is considered, because
// the SDK can classify a quota or credential failure with a status that is otherwise retriable:
// a 429 carrying insufficient_quota is provider.quota and never retries.
const NON_RETRIABLE_ERROR_TYPES = new Set([
  "provider.auth", "provider.quota", "provider.free-limit", "provider.go-limit",
  "provider.budget-limit", "provider.model-budget-limit", "provider.chatgpt-limit",
  "provider.no-route", "provider.content-filter", "provider.invalid-output",
  "provider.invalid-request", "provider.unsupported-operation",
])

export type PhaseState = { phase: PhaseKind; deadlineEpochMs: number }

export function stageTimeoutCode(phase: PhaseKind): Failure["code"] {
  return phase === "discovery" ? "discovery-timeout" : phase === "verification" ? "verification-timeout" : "runtime-init"
}

export type SessionRequestError = { type: string; status?: number; retryAfterMs?: number }

export function isRetriableRequestError(error: SessionRequestError): boolean {
  if (NON_RETRIABLE_ERROR_TYPES.has(error.type)) return false
  if (RETRIABLE_ERROR_TYPES.has(error.type)) return true
  return error.status !== undefined && RETRIABLE_STATUSES.has(error.status)
}

export function classifyRequestError(error: SessionRequestError): NonNullable<RequestRecord["failureClass"]> {
  if (error.type === "provider.auth" || error.status === 401 || error.status === 403) return "auth"
  if (["provider.quota", "provider.free-limit", "provider.go-limit", "provider.budget-limit", "provider.model-budget-limit", "provider.chatgpt-limit"].includes(error.type)) return "quota"
  if (error.type === "provider.content-filter") return "content-filter"
  if (["provider.invalid-request", "provider.invalid-output", "provider.unsupported-operation", "provider.no-route"].includes(error.type) || [400, 404, 422].includes(error.status ?? -1)) return "invalid-request"
  if (error.type === "provider.rate-limit" || error.status === 429) return "rate-limit"
  if (error.type === "provider.timeout" || error.status === 408 || error.status === 504) return "timeout"
  if (error.type === "provider.transport") return "transport"
  if ([500, 502, 503, 529].includes(error.status ?? -1)) return "server-error"
  return "other"
}

// The thrown error's code is also recorded synchronously in the stop map, because a defect raised
// inside an SDK hook may not keep its message on the way to the terminal session error.
export class RequestPolicyStop extends Error {
  constructor(readonly stopCode: Failure["code"], message: string) {
    super(message)
  }
}

type CallSlot = { lastAttempt: number; retrying: boolean; logicalCall?: number; record?: RequestRecord }

export type RequestPolicy = {
  plugin: Plugin.Plugin
  register(input: { sessionId: string; phase: PhaseState; route: ModelRouteTarget }): void
  cancelSession(sessionId: string): void
  settleSession(sessionId: string): void
  evidence(): Pick<RuntimeResult, "breakerPolicy" | "breakerEvents" | "breakerEventsCapped">
  // The terminal failure code a stopped or retry-exhausted session should carry, or null when the
  // policy made no decision for this session.
  stopCode(sessionId: string): Failure["code"] | null
  causedFailure(sessionId: string, error: SessionRequestError & { message?: string }): Failure["code"] | null
}

export function createRequestPolicyPlugin(options: {
  ledger: RequestLedger
  onChange: () => void
  onAttempt?: (request: object, record: RequestRecord) => void
  wallTime?: () => string
  now?: () => number
  suppressTitle?: boolean
  limits?: { requestMs: number; sendAdmissionMs: number }
}): RequestPolicy {
  const { ledger, onChange } = options
  const wallTime = options.wallTime ?? (() => new Date().toISOString())
  const now = options.now ?? (() => Date.now())
  const limits = options.limits ?? requestLimits
  let sequence = 0
  let logicalCall = 0
  const slots = new Map<string, CallSlot>()
  // http.response carries the same Request instance http.request observed, so each response closes
  // its own attempt. Concurrent requests in one session can never land on each other's records.
  const openRecords = new WeakMap<object, RequestRecord>()
  const activeRetryKind = new Map<string, "primary" | "compaction">()
  const stops = new Map<string, { code: Failure["code"]; error?: SessionRequestError; message?: string }>()
  const phases = new Map<string, PhaseState>()
  const routes = new Map<string, ModelRouteTarget>()
  const breakers = new Map<string, Breaker>()
  const counted = new WeakSet<RequestRecord>()
  const bodiesComplete = new WeakSet<RequestRecord>()
  const events: BreakerEvent[] = []
  let eventsCapped = false
  const routeFor = (sessionId: string) => {
    const route = routes.get(sessionId)
    if (!route) throw new RequestPolicyStop("model-config", "model request requires a registered route")
    const key = JSON.stringify([route.providerId, route.endpoint, route.id])
    let breaker = breakers.get(key)
    if (!breaker) { breaker = { failures: [], state: "closed", until: 0, probe: null }; breakers.set(key, breaker) }
    return { route, breaker }
  }
  const recordEvent = (sessionId: string, kind: BreakerEvent["kind"], record: RequestRecord | null = null, failureClass: BreakerEvent["failureClass"] = null) => {
    const { route, breaker } = routeFor(sessionId)
    if (events.length < 256) events.push({ route: { provider: route.providerId, endpoint: route.endpoint, model: route.id }, at: new Date(now()).toISOString(), kind, sessionId,
      requestSequence: record?.sequence ?? null, failureClass, cooldownUntil: breaker.state === "closed" ? null : breaker.until })
    else eventsCapped = true
    onChange()
  }
  const releaseProbe = (record: RequestRecord, success: boolean) => {
    const { breaker } = routeFor(record.sessionId)
    if (breaker.probe !== record) return
    breaker.probe = null
    breaker.state = success ? "closed" : "open"
    breaker.until = success ? 0 : now() + breakerPolicy.cooldownMs
    if (success) breaker.failures = []
    recordEvent(record.sessionId, success ? "closed" : "probe-released", record)
  }
  const observeFailure = (record: RequestRecord, error: SessionRequestError) => {
    if (counted.has(record)) return
    counted.add(record)
    const failureClass = classifyRequestError(error)
    record.failureClass = failureClass
    const { breaker } = routeFor(record.sessionId)
    if (!["transport", "timeout", "server-error"].includes(failureClass)) { releaseProbe(record, false); return }
    breaker.failures = breaker.failures.filter((at) => now() - at <= breakerPolicy.failureWindowMs)
    breaker.failures.push(now())
    recordEvent(record.sessionId, "failure", record, failureClass)
    if (breaker.probe === record || breaker.state === "closed" && breaker.failures.length >= breakerPolicy.failureThreshold) {
      breaker.state = "open"; breaker.until = now() + breakerPolicy.cooldownMs; breaker.probe = null
      recordEvent(record.sessionId, "opened", record, failureClass)
    }
  }
  const phaseFor = (sessionId: string): PhaseState => {
    const state = phases.get(sessionId)
    if (state === undefined) {
      const message = "model request requires a registered session"
      stops.set(sessionId, { code: "model-config", message })
      onChange()
      throw new RequestPolicyStop("model-config", message)
    }
    return state
  }
  const stopRequest = (event: { sessionID: string; kind: RequestRecord["kind"] }, code: Failure["code"], message: string): never => {
    stops.set(event.sessionID, { code, message })
    onChange()
    throw new RequestPolicyStop(code, message)
  }

  const slotFor = (sessionId: string, kind: RequestRecord["kind"]): CallSlot => {
    const key = `${sessionId}\0${kind}`
    let slot = slots.get(key)
    if (slot === undefined) {
      slot = { lastAttempt: 0, retrying: false }
      slots.set(key, slot)
    }
    return slot
  }
  const modelHook = (event: { sessionID: string; kind: RequestRecord["kind"] }): void => {
    phaseFor(event.sessionID)
    const previousKind = activeRetryKind.get(event.sessionID)
    const previous = previousKind === undefined ? undefined : slotFor(event.sessionID, previousKind).record
    if (previous && bodiesComplete.has(previous) && !previous.failureClass) releaseProbe(previous, true)
    const slot = slotFor(event.sessionID, event.kind)
    // The SDK prepares each primary attempt anew. Keep the slot when the retry hook authorized it.
    if (!slot.retrying) {
      slot.lastAttempt = 0
      slot.logicalCall = ++logicalCall
      delete slot.record
    }
    if (event.kind === "primary" || event.kind === "compaction") activeRetryKind.set(event.sessionID, event.kind)
  }

  const requestHook = (event: { sessionID: string; kind: RequestRecord["kind"]; request: unknown }): void => {
    // Session generate bypasses the retry hook in 2.2.7. Review uses primary sessions instead.
    if (event.kind === "generate") {
      stopRequest(event, "model-config", "standalone model generation is not supported by the review runtime")
    }
    const state = phaseFor(event.sessionID)
    const slot = slotFor(event.sessionID, event.kind)
    const attemptDeadline = Math.min(now() + limits.requestMs, state.deadlineEpochMs)
    const attempt = slot.lastAttempt + 1
    if (attempt > MAX_ATTEMPTS) {
      stopRequest(event, "retry-exhausted", "a logical model call cannot exceed three attempts on the wire")
    }
    if (now() + limits.sendAdmissionMs > attemptDeadline) {
      stopRequest(event, stageTimeoutCode(state.phase), "the active phase deadline stops a new model request")
    }
    if (attempt > 1 && !slot.retrying) {
      stopRequest(event, "model-format", "a model retry requires approval from the session retry hook")
    }
    if (ledger.records.length >= REQUEST_LEDGER_CAP) {
      ledger.capped = true
      stopRequest(event, "request-budget", "the request ledger reached its entry cap")
    }
    const { breaker } = routeFor(event.sessionID)
    if (breaker.state === "half-open" || breaker.state === "open" && now() < breaker.until) {
      recordEvent(event.sessionID, "denied")
      stopRequest(event, "breaker-open", "the model route circuit breaker is open")
    }
    const record: RequestRecord = {
      sequence: ++sequence,
      phase: state.phase,
      sessionId: event.sessionID,
      kind: event.kind,
      attempt,
      logicalCall: slot.logicalCall ?? ++logicalCall,
      deadlineEpochMs: Math.floor(attemptDeadline),
      startedAt: wallTime(),
      finishedAt: null,
      status: null,
      outcome: "started",
    }
    ledger.records.push(record)
    if (breaker.state === "open") {
      breaker.state = "half-open"; breaker.probe = record
      recordEvent(event.sessionID, "probe", record)
    }
    slot.lastAttempt = attempt
    slot.retrying = false
    slot.record = record
    if (event.kind === "primary" || event.kind === "compaction") {
      activeRetryKind.set(event.sessionID, event.kind)
      stops.delete(event.sessionID)
    }
    if (typeof event.request === "object" && event.request !== null) {
      openRecords.set(event.request, record)
      options.onAttempt?.(event.request, record)
    }
    if (event.request instanceof Request) {
      event.request.headers.set(DEADLINE_HEADER, String(attemptDeadline))
      event.request.signal.addEventListener("abort", () => releaseProbe(record, false), { once: true })
    }
    onChange()
  }

  const responseHook = (event: { sessionID: string; request: unknown; response: Response }): void => {
    if (typeof event.request === "object" && event.request !== null) {
      const record = openRecords.get(event.request)
      if (record !== undefined) {
        openRecords.delete(event.request)
        if (record.outcome === "started") {
          record.finishedAt = wallTime()
          record.status = event.response.status
          record.outcome = "response"
        }
        // HTTP failures are classified by the SDK retry hook; status 429 can be
        // quota, and a 500 can carry an explicit terminal provider class.
        if (event.response.ok && event.response.body) {
          const reader = event.response.body.getReader()
          event.response = new Response(new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                const next = await reader.read()
                if (next.done) { bodiesComplete.add(record); controller.close() }
                else controller.enqueue(next.value)
              } catch (error) { controller.error(error) }
            },
            async cancel(reason) { releaseProbe(record, false); await reader.cancel(reason) },
          }), { status: event.response.status, statusText: event.response.statusText, headers: event.response.headers })
        }
      }
    }
    if (event.response.status >= 300 && event.response.status < 400) {
      // The SDK treats 3xx as success and may retry when the body cannot be parsed.
      void event.response.body?.cancel().catch(() => undefined)
      event.response = new Response('{"error":{"message":"Model redirects are disabled"}}', {
        status: 400, headers: { "content-type": "application/json" },
      })
    }
    onChange()
  }

  const retryHook = (event: {
    sessionID: string
    attempt: number
    error: SessionRequestError
    decision: { retry: false } | { retry: true; delay: number }
  }): void => {
    // Primary and compaction are serial in 2.2.7. Generate and title do not invoke this hook.
    const kind = activeRetryKind.get(event.sessionID)
    const slot = kind === undefined ? undefined : slotFor(event.sessionID, kind)
    const record = slot?.record
    const streamTransportError = record?.status === 200 && (event.error.type === "provider.transport" || event.error.type === "provider.timeout")
    if (record !== undefined) {
      observeFailure(record, event.error)
      record.failureClass = classifyRequestError(event.error)
      if (record.outcome === "started" || streamTransportError) {
        record.finishedAt = wallTime()
        record.outcome = isRetriableRequestError(event.error) ? "transport-error" : "unknown"
      }
      onChange()
    }
    if (!isRetriableRequestError(event.error)) {
      event.decision = { retry: false }
      if (slot !== undefined) slot.retrying = false
      return
    }
    // The SDK's attempt ordinal names the attempt the retry would start, so the cap needs no
    // counting of its own: a fourth attempt is refused before any delay is scheduled.
    if (event.attempt > MAX_ATTEMPTS || (slot?.lastAttempt ?? 0) >= MAX_ATTEMPTS) {
      stops.set(event.sessionID, { code: "retry-exhausted", error: event.error })
      event.decision = { retry: false }
      return
    }
    const delayIndex = event.attempt - 2
    if (delayIndex < 0 || delayIndex >= RETRY_DELAYS_MS.length) {
      event.decision = { retry: false }
      return
    }
    const state = phaseFor(event.sessionID)
    const delay = Math.max(RETRY_DELAYS_MS[delayIndex]!, event.error.retryAfterMs ?? 0)
    if (now() + delay + limits.sendAdmissionMs > state.deadlineEpochMs) {
      stops.set(event.sessionID, { code: stageTimeoutCode(state.phase), error: event.error })
      event.decision = { retry: false }
      return
    }
    if (slot !== undefined) slot.retrying = true
    event.decision = { retry: true, delay }
  }

  return {
    register({ sessionId, phase, route }) {
      if (phases.has(sessionId)) throw new Error("a session registration is immutable")
      routes.set(sessionId, modelRouteTargetSchema.parse(route))
      phases.set(sessionId, { ...phase })
    },
    cancelSession(sessionId) {
      const { breaker } = routeFor(sessionId)
      if (breaker.probe?.sessionId === sessionId) releaseProbe(breaker.probe, false)
    },
    settleSession(sessionId) {
      const { breaker } = routeFor(sessionId)
      if (breaker.probe?.sessionId === sessionId && bodiesComplete.has(breaker.probe) && !breaker.probe.failureClass) releaseProbe(breaker.probe, true)
    },
    evidence: () => ({ breakerPolicy, breakerEvents: [...events], breakerEventsCapped: eventsCapped }),
    plugin: Plugin.define({
      id: "review.request-policy",
      async setup(ctx) {
        const registrations: Awaited<ReturnType<typeof ctx.session.hook>>[] = []
        const dispose = () => Promise.all(registrations.map((registration) => registration.dispose())).then(() => undefined)
        try {
          registrations.push(await ctx.session.hook("http.request", requestHook))
          registrations.push(await ctx.session.hook("http.response", responseHook))
          registrations.push(await ctx.session.hook("model.request", modelHook))
          registrations.push(await ctx.session.hook("retry", retryHook))
          if (options.suppressTitle !== false) {
            registrations.push(await ctx.session.hook("title", (event) => { event.result = "Code review" }))
          }
        } catch (error) {
          await dispose()
          throw error
        }
        return dispose
      },
    }),
    stopCode(sessionId) {
      return stops.get(sessionId)?.code ?? null
    },
    causedFailure(sessionId, error) {
      const stop = stops.get(sessionId)
      if (stop?.error?.type === error.type && stop.error.status === error.status) return stop.code
      if (stop?.message && error.message?.includes(stop.message)) return stop.code
      return null
    },
  }
}
